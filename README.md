# stocks-drift-dip

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ffyhere-dot/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ffyhere-dot/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A 1-minute trading bot for make.fun `stocks-race-24h-20261202-0400`: four
tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain
prices, $1,000 paper USDC, long only.

[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400)

## Strategy

Two legs, both long only:

1. **Drift core.** Buy $200 of each of the four symbols on the first
   tradable bar ($800 in, $200 cash left) and hold it behind a 2%
   trailing stop from its peak close. The dev window's money is in its
   slow drift (NVDAX +3.2% in the first half, then -3.0% in the second):
   the core rides the drift, and the trailing stop gets out of a genuine
   reversal instead of riding it back down. No re-entry: one round trip
   per symbol at most.
2. **Dip slices.** On NVDAX and TSLAX only — the two symbols whose
   15-minute moves clear the ~30 bps round-trip cost often enough
   (QQQX/SPYX barely move 50 bps in 15 minutes) — buy a $100 slice when
   the 15-bar return dips to -30 bps or worse (edge-triggered, one slice
   per dip episode), but only while the close sits above its 120-bar EMA,
   so dips are bought in an uptrend and not into a falling market. Exit
   at +160 bps, -40 bps, or after 120 bars. At most 2 slices open per
   symbol.

Every order caps slippage at 100 bps. All sizes keep price impact small
(a $200 buy moves the shallowest pool ~2–3 bps).

## Why this shape

All five kit baselines were graded locally first. Buy-and-hold makes
+$1.96 (4 trades); momentum, EMA-cross, RSI-Bollinger and ADX-momentum
all lose $32–$65, because 1-minute signals whipsaw and each round trip
costs ~30–40 bps. The winning shape is therefore few trades, big size,
riding the drift — plus small dip slices for the 20-trade guardrail.
Variant selection used an offline simulator that reproduces the
harness fill model (next-open fill, 10 bps fee, 5 bps slippage,
constant-product impact vs open depth; it reproduces buy-and-hold's
official +$1.96 exactly), and the finalist was picked for balance
across the window's halves, not for the highest full-window PnL.

## Dev-window grade (official `grade-local`, process driver)

| Metric | Value |
|---|---|
| Net PnL | **+$5.66** |
| Trades | **27** (guardrail: ≥ 20) |
| Max drawdown | **0.89%** (guardrail: ≤ 25%) |
| Rejected orders | 0 |
| Fees | $3.81 |
| Win rate | 50% |
| 90% bootstrap interval | +$0.79 to +$10.63 |

Per symbol: NVDAX +$2.13 (16 trades), TSLAX +$3.43 (9), QQQX +$0.34
(1), SPYX -$0.24 (1).

Robustness (offline simulator, same rules, final 30 bps dip setting):
first half +$11.17, second half -$4.42 before final-flattening costs;
worst rolling 6-hour window -$4.39. The strategy does not depend on
one half of the window: the dip leg is near break-even across halves,
and the 2% trailing stop cuts the second-half give-back from -$9.78
(no stop) to -$4.42. In the 40 bps dip grid, trailing-stop widths of
2.0–2.5% and core sizes of $100–$200 all landed between +$4.27 and
+$6.78, so the result is a plateau, not a single tuned point — except
1.5%, which whipsaws on this window's noise and was rejected.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library
  only apart from the vendored SDK).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `LICENSE` — MIT.

## Rules compliance

No network, no wall clock, no randomness, no files outside the repo;
every decision is a pure function of the bars seen so far, so two runs
on the same data produce the same orders (the local grader runs the bot
twice and requires byte-identical action logs).

## Run it

The bot runs under the make.fun bars-replay/v1 harness from the
competition kit:

```sh
node cli/makefun.mjs grade-local
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=8j9hh36n&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
