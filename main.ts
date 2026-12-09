// BTC Ledger bot — Akun 3 (Joy Boy Office).
//
// Strategy, in one paragraph: buy once, early, with a cash reserve, and cap
// the downside with a trailing stop. On the first step it buys 20% of total
// holdings in each of ETH, SOL and RAY (60% invested, 40% kept in BTC), then
// it never buys again. It tracks its own total holdings (BTC balance plus
// every position marked at its latest close) and the highest value those
// holdings have reached; if holdings fall more than 5% below that peak it
// sells every position and stays in BTC for the rest of the window.
//
// Why this shape:
//   - The fee is 0.3% per trade and a 15-minute candle usually moves less
//     than that, so frequent trading (momentum, mean-reversion, rotation,
//     moving-average crosses) loses to simply holding through the window.
//     This bot therefore makes at most four filled trades: three buys and,
//     only if the market turns against it, three sells from one stop-out.
//   - Going all-in on the first candle risks the whole stake on one
//     unconfirmed print, and 99% exposure turns a normal alt/BTC dip into a
//     deep drawdown. Keeping 40% in BTC cuts the drawdown of any fall by
//     almost half while still leaving most of the upside on the table. If
//     an asset had no candle at the step after the entry its buy is
//     rejected, so the bot retries that one buy while the window is still
//     young (up to step 2); in the practice window every asset has its
//     candles, so the retry never fires there.
//   - The 5% trailing stop bounds the worst drawdown near 5% plus one
//     candle of slippage instead of letting a falling market grind the
//     account down, which matters because the score is final BTC times
//     (1 - worst drawdown).
//   - No rebuy after a stop-out: in testing, buying back into a market that
//     just stopped the bot out whipsawed and paid the 0.3% fee again for
//     nothing. Once stopped out, the bot accepts the cash position.
//   - No take-profit and no per-asset timing: the three assets move
//     together against BTC most of the time, and picking a "strongest" one
//     from a few 15-minute candles added nothing in stress tests.
//
// Determinism: pure integer (BigInt) arithmetic, no randomness, no clock,
// no network, no input besides the candle lines. Two runs answer every
// line identically.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle line on stdin,
// one JSON decision line on stdout, in lockstep, until stdin closes.
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//        Prices are decimal integer strings in pBTC (10^-12 BTC) per unit.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        with N a whole number from 20 to 100.
//
// The bot keeps its own books so it can value its holdings: a buy or sell
// decided on one line fills at the open of the same asset's next candle
// (the next step, 15 minutes later). If that asset has no candle at the
// next step the order is rejected and nothing changes; an order on the
// last step never fills. The books mirror the rules exactly: a buy spends
// floor(E * pct / 100) of total holdings E, pays the 0.3% fee at the fill,
// and the BTC balance falls by the spend; a sell of 100% closes the whole
// position. value(qty, price) = floor(qty * price / 10^12).

const PBTC = 10n ** 12n; // pBTC per BTC; also 10^-12 units per whole unit.
const START_PBTC = PBTC;
const STEP_MS = 15 * 60_000;
const FEE_NUM = 9970n; // keep 99.7% after the 0.3% fee.
const FEE_DEN = 10000n;

const BUY_PCT = 20; // 20% of total holdings into each asset on the first step.
const ENTRY_RETRY_LAST_STEP = 2; // If an asset had no candle at the next step its first buy is rejected; retry it once while the window is still young.
const STOP_PCT = 5; // sell everything if holdings fall more than 5% below peak.
const SELL_PCT = 100;

const HOLD_LINE = '{"action":"hold"}\n';

interface Pending {
  side: 'buy' | 'sell';
  /** Buy: the pBTC spend. Sell: the quantity in 10^-12 units. */
  amount: bigint;
  /** The close time (ms) of the line the order was decided on. */
  t: number;
}

const btc = { balance: START_PBTC };
const positions = new Map<string, bigint>(); // asset -> qty in 10^-12 units.
const latestClose = new Map<string, bigint>(); // asset -> latest close, pBTC.
const pending = new Map<string, Pending>(); // asset -> one order waiting to fill.

let lastT: number | null = null;
let step = 0;
let peak = START_PBTC; // highest total holdings seen at any decision.
let stoppedOut = false; // latched once the stop fires; no trade ever after.

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btc.balance;
  for (const [asset, qty] of positions) {
    const close = latestClose.get(asset);
    if (qty > 0n && close !== undefined) e += (qty * close) / PBTC;
  }
  return e;
}

/** Settle the pending order for this asset against this line, if it fills now. */
function settlePending(asset: string, t: number, open: bigint): void {
  const p = pending.get(asset);
  if (p === undefined) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const qty = ((p.amount * FEE_NUM) / FEE_DEN) * PBTC / open;
      if (qty > 0n) {
        btc.balance -= p.amount;
        positions.set(asset, (positions.get(asset) ?? 0n) + qty);
      }
    } else {
      const gross = (p.amount * open) / PBTC;
      btc.balance += (gross * FEE_NUM) / FEE_DEN;
      positions.set(asset, (positions.get(asset) ?? 0n) - p.amount);
    }
  }
  // Either it filled (t is exactly the next step) or it was rejected: the
  // asset had no candle at the next step, so the order is gone either way.
  pending.delete(asset);
}

function decide(line: string): string {
  let candle: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    candle = JSON.parse(line) as typeof candle;
  } catch {
    return HOLD_LINE;
  }
  if (
    typeof candle !== 'object' ||
    candle === null ||
    typeof candle.asset !== 'string' ||
    typeof candle.t !== 'number' ||
    typeof candle.open !== 'string' ||
    typeof candle.close !== 'string' ||
    !/^\d+$/.test(candle.open) ||
    !/^\d+$/.test(candle.close)
  ) {
    return HOLD_LINE;
  }
  const asset = candle.asset;
  const t = candle.t;
  const open = BigInt(candle.open);
  const close = BigInt(candle.close);
  if (open <= 0n || close <= 0n) return HOLD_LINE;

  if (lastT === null) {
    lastT = t;
    step = 0;
  } else if (t > lastT) {
    lastT = t;
    step += 1;
  }

  settlePending(asset, t, open);
  latestClose.set(asset, close);

  const e = totalHoldings();
  if (e > peak) peak = e;

  const held = positions.get(asset) ?? 0n;

  // The one entry: 20% of total holdings into each asset on the first step.
  // If that buy was rejected because the asset had no candle at the next
  // step, retry it once while the window is still young (step <= 2).
  if (step <= ENTRY_RETRY_LAST_STEP && !stoppedOut && held === 0n && !pending.has(asset)) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    let pendingSpend = 0n;
    for (const p of pending.values()) if (p.side === 'buy') pendingSpend += p.amount;
    if (spend > 0n && spend <= btc.balance - pendingSpend) {
      pending.set(asset, { side: 'buy', amount: spend, t });
      return `{"action":"buy","pct":${BUY_PCT}}\n`;
    }
    return HOLD_LINE;
  }

  // The trailing stop: holdings more than 5% below their peak -> sell all.
  if (!stoppedOut && held > 0n && e * 100n < peak * BigInt(100 - STOP_PCT)) {
    stoppedOut = true;
  }
  if (stoppedOut && held > 0n) {
    let already = 0n;
    const p = pending.get(asset);
    if (p !== undefined && p.side === 'sell') already = p.amount;
    const qty = held - already;
    if (qty > 0n) {
      pending.set(asset, { side: 'sell', amount: qty, t });
      return `{"action":"sell","pct":${SELL_PCT}}\n`;
    }
  }

  return HOLD_LINE;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line, an empty line is a line, and a last line with no newline
 * is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = decide(line);
  // Wait for the pipe to take the answer before reading on: one line out
  // per line in, in lockstep.
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
