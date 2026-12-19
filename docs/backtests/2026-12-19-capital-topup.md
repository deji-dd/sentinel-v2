# Capital target-weight top-up backtest — 2026-12-19

Question: should the engine be allowed to add to an existing position, up to its
confidence-derived target weight, instead of only opening new names? This is the
deposit-dilution case: cash arrives, existing weights fall below target, and the
book can otherwise only deploy it through a new eligible ticker.

## Setup

- Read-only production daily candles: 35 stocks, 70,626 rows, through 2026-12-19.
- Same ladder, costs and constraints as `2026-12-18-capital-ladder.md`: entry
  z ≤ −1.25, 12% per-name cap, 85% equity cap, 15% cash reserve, 0.5% risk per
  trade, 0.1% sale fee, 0.5 bps entry slippage.
- Command (run inside the `sentinel-worker` container):
  `bun run scripts/capital-ladder-backtest.ts`.
- **Harness correction:** the backtest used to leave `freeCash` unchanged after
  an entry, so a day with many signals could overshoot the 85% equity cap.
  `freeCash` is now decremented after each order and the cap holds (max
  deployment 85.1%). The corrected baseline is 19.86%; the 19.98% in the first
  version of this note was from the pre-fix run.

### Variant definition

- **Target weight** = `min(12%, (12% / 1.5) × confidenceMultiplier(score))`,
  the same 4–12% weight a fresh entry would get at the current score.
- **Signal top-up**: add only while the normal entry setup still qualifies.
- **Always top-up**: add whenever a held name is below target, even without a
  fresh entry signal. Positions already marked `scaledOut` are never topped up.
- Only top up when the gap is at least **0.5% of NAV** (a 1% variant is shown
  as a sensitivity check), while remaining inside the 85% equity cap and the
  15% cash reserve, and while the new notional clears the 10M minimum.
- **Same ladder**: added shares join the existing position. Its original
  entry, stop, target, peak and scale-out state stay frozen; PnL uses the
  increased cost basis. This matches the ledger's one-row-per-stock buy-fill
  upsert, which preserves the original entry/stop/target.
- **Deposit scenario**: a synthetic 25% of NAV arrives every 90 trading days.
  Returns are unitised (time-weighted), so the deposits themselves do not
  inflate CAGR, Sharpe or drawdown.

## Results

```text
variant                                          CAGR   Sharpe    MaxDD  Trades    Win%    AvgR   Hold  Deploy
live: no position cap (entry -1.25)           +19.86%     5.60   -1.28%    2169 +78.70%    0.44    10d +72.15%
no-cap: reversal + top-up (signal)            +20.90%     5.68   -1.51%    1920 +79.43%    0.46    10d +73.81%
no-cap: reversal + top-up (always)            +21.08%     5.74   -1.51%    1883 +79.08%    0.46    10d +74.11%
no-cap: reversal + top-up (signal, 1% gap)    +20.66%     5.60   -1.51%    1921 +79.44%    0.46    10d +73.79%
no-cap: reversal + top-up (always, 1% gap)    +20.80%     5.65   -1.51%    1899 +78.88%    0.46    10d +74.15%
no-cap + 25% deposit/90d (no top-up)          +20.14%     5.74   -1.19%    2209 +78.68%    0.43    10d +71.65%
no-cap + 25% deposit/90d + top-up (signal)    +21.02%     5.71   -1.30%    1917 +79.39%    0.46    10d +73.63%
no-cap + 25% deposit/90d + top-up (always)    +21.13%     5.73   -1.35%    1894 +78.99%    0.46    10d +74.00%
```

Top-up counts: signal 703, always 810, signal with 1% gap 528, always with
1% gap 660; with the synthetic deposits: signal 779, always 912.

## Read

- **It helps deployment modestly.** The signal-gated rule adds about **1.7
  points of average deployment** (72.15% → 73.81%) and lifts CAGR from
  **19.86% to 20.90%**. With the synthetic deposit schedule, deployment rises
  from 71.65% to 73.63% and CAGR from 20.14% to 21.02%.
- **It is not free risk.** Max drawdown rises from 1.28% to 1.51% (1.19% to
  1.30% with deposits). Calmar falls from 15.5 to 13.8 (16.9 to 16.2 with
  deposits); Sharpe is essentially flat.
- **Signal gating beats always-on on a risk-adjusted basis.** The always-on
  rule adds more top-ups and slightly more return, with the same drawdown.
  The 0.5% gap is better than the 1% gap on the full sample.
- **Out-of-sample is weaker.** Starting the replay at 2024-01-01, the
  no-deposit baseline is 12.06% CAGR and the signal top-up is 12.21%; the
  deposit scenario goes from 11.01% to 12.48% (always 12.56%). Starting at
  2025-01-01, the deposit scenario goes from 12.15% to 12.40% (always 12.48%).
  The lift is real in the deposit case but much smaller than the full-sample
  numbers.
- **Decision:** this note was the evidence for enabling the signal-gated 0.5%
  gap rule. After the growth experiments it was superseded by the current live
  configuration: 40% per-name cap, 100% equity, always-on top-up with a 1% gap
  (`2026-12-19-capital-growth.md`). Top-up alone was a deployment fix, not a
  path to 30% CAGR.

## Raw output (new variants)

```text
no-cap: reversal + top-up (signal): stops 243, targets 34, reversals 1175, trail 9, time 164, top-ups 703, max deploy 85.1%
no-cap: reversal + top-up (always): stops 237, targets 34, reversals 1148, trail 9, time 162, top-ups 810, max deploy 85.1%
no-cap: reversal + top-up (signal, 1% gap): stops 242, targets 34, reversals 1176, trail 9, time 167, top-ups 528, max deploy 85.1%
no-cap: reversal + top-up (always, 1% gap): stops 240, targets 34, reversals 1159, trail 9, time 167, top-ups 660, max deploy 85.1%
no-cap + 25% deposit/90d (no top-up): stops 286, targets 34, reversals 1390, trail 9, time 179, top-ups 0, max deploy 85.1%
no-cap + 25% deposit/90d + top-up (signal): stops 243, targets 34, reversals 1169, trail 9, time 166, top-ups 779, max deploy 85.1%
no-cap + 25% deposit/90d + top-up (always): stops 239, targets 34, reversals 1150, trail 9, time 166, top-ups 912, max deploy 85.1%
```
