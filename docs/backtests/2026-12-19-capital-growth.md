# Capital CAGR growth experiments — 2026-12-19

Question: is there a robust way to push the no-position-cap book from ~20% toward
30% CAGR? This replays the same daily candles and the same entry/exit ladder,
changing exposure policy: per-name cap, deployed equity, the risk budget and a
small set of entry/exit levers.

## Setup

- Read-only production daily candles: 35 stocks, 70,626 rows, through 2026-12-19.
- Frozen comparison baseline: entry z ≤ −1.25, 12% per-name cap, 85% equity,
  15% cash reserve, 0.5% risk per trade, 0.1% sale fee, 0.5 bps entry slippage.
- All variants use the same ladder. Exposure levers tested: 100% equity/no cash
  reserve, per-name caps 15–50%, and always-on target-weight top-ups. Exit
  levers tested around the best exposure config: entry sigma ±, score floor,
  z-exit width, z-exit R gate, time stop, scale-out and target/trim.
- **Cumulative-risk correction:** the original growth table treated each top-up
  as a fresh 0.5% risk budget, which let a 40% position carry ~0.8% of NAV of
  stop risk. Top-ups now consume the position's unused **entry-risk** budget:
  existing risk = cost basis − (shares × stop), and the increment risks current
  price − stop. A 40%/100% variant that scored 30.35% before this correction
  scores 26.08% after it, so that result is withdrawn.
- The harness decrements `freeCash` after every order; max deployment equals the
  configured cap in every row. These remain in-sample results on the same data
  that set the entry thresholds.

## Full-sample results

```text
variant                                                   CAGR   Sharpe   MaxDD   Deploy
live: no position cap (entry -1.25)                    +19.88%    5.60   -1.28%   +72.15%
no-cap: 100% equity, 0% reserve                        +22.73%    5.76   -1.72%   +81.94%
no-cap: 15% cap + 100% equity                          +26.04%    5.77   -1.53%   +83.17%
no-cap: 20% cap + 100% equity                          +26.78%    5.24   -2.05%   +80.79%
no-cap: 25% cap + 100% equity                          +27.20%    4.81   -2.38%   +81.17%
no-cap: 40% cap + 100% + top-up always                 +26.08%    4.67   -2.38%   +79.17%
no-cap: 25% cap + 100% + top-up always, risk 0.75%     +29.67%    4.99   -2.54%   +80.95%
no-cap: 40% cap + 100% + top-up always, risk 0.75%      +27.27%    4.35   -3.68%   +70.06%
no-cap: 26% cap + 100% + top-up always, risk 0.75%     +30.62%    5.04   -2.64%   +83.69%
```

The 26% row has 903 exits, 80.95% win rate, +0.56R average and 10-day hold.

Exit/entry levers around the 26% config (all 26% / 100% / always top-up / 0.75%
risk):

```text
26% growth: entry -1.5                   +28.11%   Sharpe 4.67   MaxDD -2.43%
26% growth: entry -1.0                   +28.31%   Sharpe 4.53   MaxDD -2.63%
26% growth: score 72                     +30.49%   Sharpe 5.01   MaxDD -2.64%
26% growth: z-exit +1.5σ                 +27.15%   Sharpe 4.69   MaxDD -2.27%
26% growth: z-exit at +1R                +26.40%   Sharpe 4.53   MaxDD -2.64%
26% growth: time stop 30d                +28.65%   Sharpe 4.73   MaxDD -2.64%
26% growth: no scale-out                 +29.02%   Sharpe 4.51   MaxDD -3.75%
26% growth: target 3R, trim 2R           +29.30%   Sharpe 4.53   MaxDD -3.78%
```

None beats the 30.62% base meaningfully; a 72 score floor ties it at 30.49%.

## Does 30% survive out of sample?

| Window       | Baseline CAGR | Baseline Sharpe | Baseline MaxDD | 26% cap / 100% / top-up / 0.75% | That variant's Sharpe / MaxDD |
| ------------ | ------------: | --------------: | -------------: | ------------------------------: | ----------------------------: |
| Full sample  |        19.88% |            5.60 |          1.28% |                      **30.62%** |                  5.04 / 2.64% |
| 2024-01-01 → |        12.10% |            5.70 |          0.90% |                          17.76% |                  4.91 / 1.32% |
| 2025-01-01 → |        11.88% |            5.69 |          0.89% |                          17.41% |                  4.78 / 1.32% |

The 30% print is a full-sample outcome; the same settings return ~17.5% in the
two shorter windows. The configuration still beats the baseline out of sample,
but 30% is not a robust expectation.

## Read

- **Concentration is the lever that moves the number.** 100% equity alone goes
  from 19.88% to 22.73%; the best risk-corrected concentration is 26% per name,
  not the earlier 40%. The 40% cap with top-ups is actually lower (26–27%),
  because the cumulative risk budget stops larger positions from being filled.
- **Top-ups are no longer free leverage.** Under the cumulative budget the
  top-up benefit is small in the 26% / 0.75% configuration; most of the gain
  comes from the 26% cap plus full equity. The signal-gated top-up standalone
  remains documented in `2026-12-19-capital-topup.md`.
- **No exit lever improved the result.** Raising the score floor tied the base;
  wider/narrower z-exits, a +1R gate, a 30-day time stop, disabling scale-out
  and a 3R target all scored lower.
- **Not tested here:** dividends (no full historical series available), leverage
  (not modelled), and a proper walk-forward re-fit of the entry/exit ladder.

## Decision

The live policy is **26% per-name cap / 100% equity / no cash reserve / always-on
top-up with a 1% gap / 0.75% cumulative per-position risk budget**. That is the
`26% cap + 100% + top-up always, risk 0.75%` row above: 30.62% CAGR / 5.04
Sharpe / 2.64% max drawdown in sample; 17.76% in the 2024-onward window
(baseline 12.10%, drawdown 1.32% vs 0.90%). The 30% figure is a full-sample
outcome and should not be treated as a promise.
