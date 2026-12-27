# Production check — Blasted Stocks live book + ML shadow layer

**Captured:** 2026-12-27 13:00 UTC (14:00 Africa/Lagos)
**Method:** read-only SQL against the production `sentinel_db`, plus service health endpoints and worker state. No production settings, orders or data were changed.
**Disclosure:** this is an internal, non-public-safe report (it contains AUM and position sizes).

## Bottom line

- **The live book is healthy and fully deployed.** The engine ran all 1,440 minutes in the last 24 h with zero errors, data was at most 3 s old, and there are no open orders, open reconciliation issues, withdrawals or payout obligations. Book value is **$57.329B**, NAV **1.00757075**, **+0.757%** since the first fill 20 days ago (≈14.76% CAGR). Max drawdown is only **0.50%** on the minute series. Exposure is **100% equity / 0.0002% cash**, 10 positions, top 4 = **85.2%** of NAV — all inside the current code-level 26% per-name / 100% equity policy.
- **ML is shadow-only and correctly switched off** (`ml_enabled = false`). The active model's latest holdout is **worse than the rule it would replace**: 3.59% CAGR / 1.17 Sharpe vs 4.97% / 1.63 for the rule. Keep it off.
- **Before any ML enablement, fix the evaluation clock.** The active model is auto-replaced every 30 days, while the health guard only counts evaluated predictions from the _currently active_ model and requires 200. With a 20-day label horizon and ~10 predictions/day, a model cannot accumulate 200 evaluations before it is replaced (~90–100). The kill switch therefore cannot arm at the current cadence.
- **The one live-book operational concern is sell execution latency.** 4 of 14 sell fills were >1 h after the recommendation (max 5.7 h; mean 52 min). Average price versus guide was still slightly favourable, but the tail is a real risk.
- The 24 Dec quarterly alpha re-estimate was **held** (no candidate passed both-window gates, no decay) and left `reversalEntrySigma = 1.25` / `reversalExitSigma = 1` unchanged.

---

## ML shadow layer

### Configuration (live book)

| Setting                   | Value                                                                |
| ------------------------- | -------------------------------------------------------------------- |
| `signal_mode`             | `reversal`                                                           |
| `ml_enabled`              | **false**                                                            |
| `ml_weight`               | 0.25                                                                 |
| `ml_min_confidence`       | 0.25                                                                 |
| `ml_max_model_age_days`   | 120                                                                  |
| `ml_kill_switch_enabled`  | true                                                                 |
| `ml_disabled_at` / reason | null / null (not auto-disabled; no enable recorded in the audit log) |

Config last written 2026-12-07 17:13 UTC; no ML setting has changed since.

### Active model

| Field          | Value                                                                                   |
| -------------- | --------------------------------------------------------------------------------------- |
| Model          | `e8363d84-ee45-463d-87a9-9666dc55bcc9` (only active row; 4 models total)                |
| Type / version | `meta_label_logistic`                                                                   |
| Trained        | 2026-12-18 21:28 UTC (~8.6 days old)                                                    |
| Training data  | 2021-07-04 → 2026-11-28                                                                 |
| Label          | `first_trim_r1_v2`, 20-day horizon, +2% target / −2% stop                               |
| Candidates     | 9,268 rows; 5 purged walk-forward folds; 20% untouched holdout                          |
| Features       | 12 (zscore20, drawdowns, returns, volatility, shares change, RSI, SMA distance, regime) |

### Latest holdout (2026-12-18 run) — model versus the rule

| Metric                    | Model (top-5 by probability) |            Rule |
| ------------------------- | ---------------------------: | --------------: |
| CAGR                      |                    **3.59%** |       **4.97%** |
| Sharpe                    |                         1.17 |            1.63 |
| Max drawdown              |                        1.92% |           1.80% |
| Calmar                    |                         1.87 |            2.76 |
| Positive-block rate       |                        57.9% |           63.2% |
| Bootstrap 95% CI for CAGR |               −1.97% → 9.87% | −0.42% → 11.23% |

Model quality: holdout AUC **0.577** (fold AUCs 0.536–0.610), calibration error **0.032**, Brier 0.208, log loss 0.606, base target rate 30.1%. The four coarse gates (`auc`, `calibration`, `beatsBaseRate`, `shadowSafe`) pass, which is why it is an active **shadow** model — but it does not beat the rule and its confidence interval includes zero. Deflated Sharpe 0.50; PBO 0.143 but explicitly flagged unreliable (8 slices / 70 combinations). Other holdout baselines: reversal 3.47% CAGR / 1.05 Sharpe / 3.20% max DD; equal-weight −1.13%; buy-and-hold −1.48%.

### Shadow outcome log

| Item                                          |                                                   Value |
| --------------------------------------------- | ------------------------------------------------------: |
| Predictions                                   |                                                 **183** |
| Evaluated                                     |                               **0** (all still pending) |
| Mean / range probability                      |                                     0.323 / 0.234–0.452 |
| Below configured 0.25 floor                   |                                         7 of 183 (3.8%) |
| Previous active model (`8ae7ee8d…`, 7–18 Dec) |          101 predictions, first due **today 17:14 UTC** |
| Current active model (`e8363d84…`, 19–27 Dec) |      82 predictions, first due **2027-01-08 00:00 UTC** |
| Scorer schedule                               | hourly at :23 UTC — first old-model run today 17:23 UTC |

All 183 predictions are pending simply because the 20-day horizon has not elapsed yet. The 101 old-model predictions belong to the replaced model; they will be scored but can no longer count toward the active model's health sample.

### Why the health guard cannot arm

- `capital_ml_health` has 450 rows, all zero-evaluated, ending 2026-12-07 13:37 UTC. Since `ml_enabled` is false the guard is idle and intentionally writes no rows now. No breach/action has ever been recorded.
- Once ML is enabled, the guard needs **200 evaluated predictions from the current active model in the trailing 90 days**.
- The trainer retrains and activates a new model whenever the active one is >30 days old (daily at 03:17 UTC). The next rotation is ~**2027-01-18 03:17 UTC**.
- At ~10 predictions/day (82 in 8.1 days), only predictions older than 20 days count. The current model can therefore have roughly **90–100 evaluated predictions** by its next rotation — under half the required 200. The guard would stay in "only N evaluated" mode indefinitely while models keep rotating.

This is a design issue in the shadow pipeline, not a production incident today (ML is off and cannot trade).

### Alpha re-estimate (deterministic rule, separate from ML)

`capital_rule_reestimates` has one live row (2026-12-24): decision **held**, `applied=false`, `decayed=false`, reason "no candidate cleared the both-window gates". Incumbent: prior window 13.47% CAGR / 3.71 Sharpe / 1.32% max DD; recent window 20.67% CAGR / 5.82 Sharpe / 0.93% max DD. Live thresholds are unchanged.

---

## Live book

### Current state (latest 13:00 UTC tick)

| Item                                          |                                                  Value |
| --------------------------------------------- | -----------------------------------------------------: |
| Book value (`cash + positions at last price`) |                                 **$57,328,646,594.38** |
| Cash                                          |                       **$133,108.74** (0.0002% of NAV) |
| Positions market value                        |                          $57,328,513,485.64 (99.9998%) |
| Units outstanding                             |                                     56,897,887,079.224 |
| NAV / unit price                              |                                         **1.00757075** |
| Active invested principal                     |                                        $57,300,000,000 |
| Profit since deposits                         |                                           **+$28.65M** |
| Realized P&L (all positions)                  |                                              +$262.52M |
| Unrealized P&L (10 open positions)            |                                              −$233.88M |
| Trading sale fees paid                        |                                                $18.79M |
| Investor payout fees / distributions          |                                                $0 / $0 |
| First fill                                    |               2026-12-07 17:17 UTC (20 whole UTC days) |
| Unit-price return since par                   |                                            **+0.757%** |
| CAGR from unit price                          |                                           ≈ **14.76%** |
| Peak NAV / time                               |                     1.01080553 at 2026-12-22 19:14 UTC |
| Current drawdown from peak                    |                  **−0.32%** (engine risk state agrees) |
| Max drawdown (minute series)                  |                0.50% (hourly 0.44%; daily close 0.31%) |
| Daily Sharpe (20 daily observations)          | 6.48 — statistically meaningless at this sample length |

Returns are the flow-insensitive unit-price series; “Profit since deposits” is book value minus active invested principal (the desk's definition). Investors: 4, all `monthly` + `reinvest`, $57.3B principal, zero payouts/fees booked so far. Next payout dates: operator 2027-01-01, the other three 2027-02-01. There are no open payout obligations, withdrawals or payment intents.

### Exposure and stop risk

| Stock | Weight of NAV | Price above frozen stop | Unrealized P&L |
| ----: | ------------: | ----------------------: | -------------: |
|     5 |    **23.83%** |                   0.52% |         −0.72% |
|     8 |    **23.59%** |                   1.68% |         −0.35% |
|    14 |    **23.02%** |                   1.60% |         −0.23% |
|    13 |    **14.78%** |                   1.15% |         −0.88% |
|    19 |         8.61% |                   1.32% |         +0.02% |
|     6 |         2.37% |                   2.34% |         +0.30% |
|    33 |         1.74% |                   2.66% |         +0.61% |
|    26 |         1.64% |                   2.86% |         +0.73% |
|    16 |         0.24% |                   2.65% |         +0.60% |
|     2 |         0.18% |                   1.92% |         −0.13% |

- 10 open positions; **top 4 = 85.2%**, top 5 = 93.8%. No position exceeds the 26% per-name cap; the first three are close to it.
- Aggregate loss if every frozen stop fills: **$747.7M = 1.30% of NAV**. Nearest stop is stock 5 at 0.52% above it.
- Effective engine policy: **100% equity, 26% per-name cap, 0% cash reserve**. The legacy config columns still read 85 / 12 / 15 but the engine's `exposurePolicy` shows 100 / 26 and ignores them.
- Risk state at 13:00 UTC: entries allowed, size scale 1, no pause reasons, no cooldown names. Drawdown −0.32% vs 10% de-risk / 20% halt; daily return +0.10% vs 5% daily halt.

### Engine, orders and execution

- Last 24 h: **1,440 engine runs, 0 with errors**, avg 52 ms/max 171 ms, max data age 3 s. Latest run 13:00:02 UTC. All three service health endpoints report `status: ok`.
- **0 open orders.** Last recommendation run was 2026-12-26 22:16 UTC. 93 orders all-time: 50 filled, 43 expired (36 buys, 7 sells); 30 of the expired buys were a one-day top-up burst on 19 Dec. Of the 7 expired sells, 6 were reissued and later filled; the remaining one was a 14 Dec `data_repair` order.
- Fills: 36 buys and 14 sells. Mean delay 3.8 min for buys (max 55.9 min) vs **52.1 min for sells** (6 of 14 >30 min, 4 of 14 >1 h, max **5.7 h**).
- Fill price vs guide: buys averaged +0.08 bps (above guide = mildly adverse), sells averaged +2.79 bps (above guide = favourable); 3 of 14 sells got an adverse price. The long delays did not cost on average, but rely on price drift staying helpful.
- Reconciliation: **0 open issues**. Historical rows are 8 ignored unmatched buys, 2 ignored unmatched deposits, 1 resolved cash overdraft (19 Dec) and 2 resolved share shortfalls (12–14 Dec).
- Note: API/worker `/health` currently sets `attentionNeeded: true` because of accumulated historical failed-queue counters (sentinel-fast 92, sentinel-standard 5) while `recentFailed` is 0. No capital engine run has failed.

---

## Recommendations (priority order)

1. **Keep `ml_enabled = false`.** The latest active model loses to the rule on CAGR, Sharpe and drawdown, and its bootstrap CAGR interval includes zero. Passing the coarse shadow gates is not a live-deployment mandate.
2. **Fix the shadow evaluation cadence before enabling anything.** Do not rotate the active model at 30 days until it has a full evaluation sample, or make the health guard span the last N model generations (with an explicit reset/alert on promotion). As it stands, the 200-evaluation kill-switch guard can never arm.
3. **Read the first live shadow outcomes once they exist.** Old-model predictions score from today 17:23 UTC; current-model predictions from 2027-01-08 00:23 UTC. Compare calibrated hit rate, IC and return with the holdout before revisiting ML. Today's 101 outcomes belong to the retired model, so treat them as diagnostic only.
4. **If ML is ever enabled, recalibrate `ml_min_confidence`.** 0.25 rejects only 7 of 183 live predictions (3.8%) and is not a meaningful veto. Set it from the calibrated holdout score distribution, not the default.
5. **Leave the live rule and risk settings alone.** The quarterly re-estimate held with no decay signal, and the engine is clean. The current concentration is deliberate policy (100% equity, 26% cap), not a breach.
6. **Tighten the sell-execution tail.** Put an explicit response SLA on sell alerts (consider escalation/re-alert after e.g. 15–30 min) and keep tracking delay and fill-vs-guide. The 5.7 h tail is the largest avoidable live risk; the mean slippage is not currently a problem.
7. **Watch cash/liquidity, don't panic about it.** Cash is $133k and policy is 0% reserve; there are no current withdrawals or payouts (all investors are reinvest/monthly). Any future withdrawal will have to be funded by an engine sale — confirm the desk has advance notice before agreeing to one.
8. **Optional hygiene:** clear or verify the stale failed-queue counters behind `attentionNeeded` so real alerts are not lost in noise.
