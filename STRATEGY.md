# STRATEGY.md — BTC Ledger bot (Akun 3)

## Idea in one line

Buy once, early, with a cash reserve, then protect the downside with a
trailing stop. No timing signals, no rebuys, no take-profit.

## Rules

1. **Entry (first step only).** On the first 15-minute step, buy 20% of
   total holdings in each of ETH, SOL and RAY. That is 60% invested and 40%
   kept in BTC as a reserve. No further buys, ever — except one retry: if
   an asset had no candle at the next step, its buy is rejected, so the
   bot retries that single buy while the window is still young (up to
   step 2).
2. **Trailing stop.** The bot tracks its own total holdings — BTC balance
   plus every position marked at its latest close — and the highest value
   those holdings have reached. If holdings fall more than 5% below that
   peak, it sells every position (100% of each) and stays in BTC for the
   rest of the window.
3. **No rebuy.** Once stopped out, the bot never trades again. Buying back
   into a market that just stopped it out paid the 0.3% fee again for
   nothing in every stress test.
4. **Nothing else.** No momentum, mean-reversion, rotation, moving-average
   or take-profit rule. The fee is 0.3% per trade and a 15-minute candle
   usually moves less than that, so active timing rules scored below
   buy-and-hold in testing: their signals whipsaw and the fees eat the
   moves. This bot makes at most 3 buys, plus 3 sells only if the stop
   fires.

## Why 60% invested instead of all-in

Going all-in on the first candle risks the whole stake on one unconfirmed
print, and 99% exposure turns a normal alt/BTC dip into a deep drawdown.
Keeping 40% in BTC cuts the drawdown of any fall by almost half while
keeping most of the upside. The score is final BTC × (1 − worst
drawdown), so drawdown protection is worth nearly as much as return.

## Why the 5% stop

It bounds the worst drawdown near 5% plus one candle of slippage instead
of letting a falling market grind the account down. A tighter stop (3%)
fired on normal noise and paid fees for nothing; a looser one (8%) let
too much of a real fall through.

## Bookkeeping

The bot never sees its balance — it keeps its own books in exact integer
(BigInt) arithmetic, mirroring the rules: a buy spends
floor(E × pct / 100) of total holdings E, fills at the next candle's open
with the 0.3% fee, and the BTC balance falls by the spend; a sell of 100%
closes the whole position. If an asset has no candle at the next step,
its pending order is rejected and the books drop it. The bot is fully
deterministic: no randomness, no clock, no network.

## Tested results (local simulator, exact integer replay)

Practice (dev) window, 1–4 Dec 2026:

| Variant | Score | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| This bot (20% × 3, stop 5%) | 1.0334 | 1.0490 | 1.49% | 3 |
| All-in 33% × 3, stop 5% (reference) | 1.0544 | 1.0809 | 2.45% | 3 |
| All-in 33% × 3, no stop | 1.0544 | 1.0809 | 2.45% | 3 |

The all-in reference scores higher on the dev window because all three
assets rose ~7–10% against BTC there and rallied late. This bot was
chosen for robustness, not the dev score: on stress windows built from
the same data (time-reversed, return-inverted, rotated, block-shuffled)
it had the best worst-case score (0.888 vs 0.847 for the all-in
reference) and the best mean score (0.937 vs 0.905). The dev window is
one 72-hour sample; the live window (11–14 Dec) is a different one, and
a bot that loses least when alts fall against BTC is the one that keeps
the most BTC across windows.
