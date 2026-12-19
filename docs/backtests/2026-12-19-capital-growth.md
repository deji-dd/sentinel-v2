# Capital CAGR growth experiments — 2026-12-19

Question: is there a robust way to push the no-position-cap book from ~20% toward
30% CAGR? This replays the same daily candles and the same entry/exit ladder,
changing only exposure policy: the per-name cap and how much of NAV may be
deployed.

## Setup

- Read-only production daily candles: 35 stocks, 70,626 rows, through 2026-12-19.
- Baseline: the live no-cap policy — entry z ≤ −1.25, 12% per-name cap, 85%
  equity cap, 15% cash reserve, 0.5% risk per trade, 0.1% sale fee, 0.5 bps
  entry slippage.
- All variants use the same ladder. Only the **exposure levers** change:
  - `maxEquityPct` / `minCashReservePct` (100% equity = no cash reserve);
  - `maxStockWeightPct` (15–50% per name);
  - optionally the signal-gated or always-on target-weight top-up from
    `2026-12-19-capital-topup.md`.
- The harness now decrements `freeCash` after every order; max deployment is
  exactly the configured cap in every row (85.1% for the baseline).
- Study the full table as a menu, not as proof: these are in-sample parameter
  search on the same data that set the entry thresholds.

## Full-sample results

```text
variant                                          CAGR   Sharpe    MaxDD  Trades    Win%    AvgR   Hold  Deploy
live: no position cap (entry -1.25)           +19.86%     5.60   -1.28%    2169 +78.70%    0.44    10d +72.15%
no-cap: 100% equity, 0% reserve               +22.71%     5.76   -1.72%    1884 +78.45%    0.45    10d +81.93%
no-cap: 15% name cap                          +21.89%     5.46   -1.26%    2052 +79.09%    0.45    10d +73.59%
no-cap: 20% name cap                          +21.35%     4.74   -2.14%    1849 +78.58%    0.46    10d +75.04%
no-cap: 25% name cap                          +21.56%     4.65   -2.45%    1710 +78.60%    0.47    10d +75.39%
no-cap: 15% cap + 100% equity                 +26.02%     5.76   -1.53%    1526 +79.29%    0.49    10d +83.17%
no-cap: 20% cap + 100% equity                 +26.75%     5.24   -2.05%    1120 +80.09%    0.53    10d +80.79%
no-cap: 25% cap + 100% equity                 +27.17%     4.81   -2.38%     985 +79.70%    0.55    10d +81.17%
no-cap: 30% cap + 100% equity                 +27.37%     4.83   -2.38%     979 +79.47%    0.55     9d +84.24%
no-cap: 40% cap + 100% equity                 +27.07%     4.73   -2.38%     963 +79.44%    0.55     9d +82.56%
no-cap: 25% cap + 100% + top-up (1%)          +27.99%     4.82   -2.91%     900 +81.00%    0.56    10d +81.29%
no-cap: 30% cap + 100% + top-up (1%)          +26.92%     4.37   -2.90%     782 +79.67%    0.56     9d +76.99%
no-cap: 35% cap + 100% + top-up always        +27.66%     4.19   -3.93%     731 +80.57%    0.57    10d +83.72%
no-cap: 40% cap + 100% + top-up (1%)          +28.60%     4.25   -3.00%     750 +80.27%    0.56    10d +84.58%
no-cap: 40% cap + 100% + top-up always        +30.35%     4.43   -3.00%     743 +81.70%    0.58    10d +85.50%
no-cap: 50% cap + 100% + top-up always        +27.35%     3.87   -3.56%     709 +81.38%    0.55    10d +84.48%
```

Top-up counts for the aggressive variants: 40% cap + top-up always 586,
40% cap + top-up (1%) 341, 50% cap + top-up always 532.

## Does 30% survive out of sample?

Starting the replay at 2024-01-01 (about the last three years) and at
2025-01-01 (last two years):

| Window       | Baseline CAGR | Baseline Sharpe | Baseline MaxDD | 40% cap + 100% + top-up always | That variant's Sharpe / MaxDD |
| ------------ | ------------: | --------------: | -------------: | -----------------------------: | ----------------------------: |
| Full sample  |        19.86% |            5.60 |          1.28% |                     **30.35%** |                  4.43 / 3.00% |
| 2024-01-01 → |        12.06% |            5.69 |          0.90% |                         19.51% |                  4.53 / 1.59% |
| 2025-01-01 → |        11.84% |            5.68 |          0.89% |                         19.07% |                  4.39 / 1.36% |

The 30% print is a full-sample outcome; the same settings return 19.5% and
19.1% in the two shorter windows. The concentrated configuration still beats
the baseline out of sample, but it is not a 30% strategy. The baseline itself
also drops to ~12% in those windows, so the full-sample result includes a
favourable period and should not be the expectation used for planning.

## Read

- **Concentration is the lever that moves the number.** 100% equity plus
  per-name caps around 15–25% gets to 26–27% in-sample; 40% + full equity +
  top-up reaches 30.35%. It needs only about 2–3 names and has a 3.0% max
  drawdown, 4.43 Sharpe and 10.1 Calmar versus the baseline's 5.60 Sharpe and
  15.5 Calmar. More of the return comes from fewer bets, not from a better
  signal.
- **100% equity alone** lifts full-sample CAGR from 19.86% to 22.71% with
  drawdown 1.28% → 1.72%. Higher per-name caps alone do not help much.
- **Top-up is not the path to 30%.** Its benefit is in
  `2026-12-19-capital-topup.md`; the always-on variant is now part of the
  live 40%/100% configuration. It is not, by itself, a reason to raise
  concentration.
- **Not tested here:** dividends (excluded from the daily-candle dataset),
  leverage (not available in the model), and exit/threshold retuning after the
  exposure change. The last is the next branch worth exploring before accepting
  that 30% needs materially more risk.

## Decision

The 30% target was accepted as a deliberate risk increase, so the live policy
is now **40% per-name cap / 100% equity / no cash reserve / always-on top-up
with a 1% gap**. That is the `no-cap: 40% cap + 100% + top-up always` row
above: 30.35% CAGR / 4.43 Sharpe / 3.00% max drawdown in sample; 19.51% in the
2024-onward window (baseline 12.06%, drawdown 1.59% vs 0.90%). The 30% figure
is a full-sample outcome and should not be treated as a promise.

The next useful work is a walk-forward study of the exposure plus exit rules
(and dividends if they can be reconstructed), not more in-sample tuning of the
same 5.5 years.
