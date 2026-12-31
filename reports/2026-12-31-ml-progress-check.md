# Blasted Stocks — ML progress check (31 Dec 2026)

**Captured:** 2026-12-31 06:58–07:00 UTC (07:58–08:00 Africa/Lagos).
**Method:** read-only SQL against production `sentinel_db`, worker logs, container state, and the read-only health endpoint. No settings, orders or data were changed.
**Scope:** the ML shadow layer only. This is not a full book/performance check.

## Short version

- **ML is still off and shadow-only.** `ml_enabled = false`; the ML settings are untouched since 7 Dec 17:13 UTC. No ML code has changed since the 29 Dec check.
- **The active model has 116 predictions and still 0 evaluated outcomes** (up from 101 predictions on 29 Dec). Its first outcome is due **8 January 00:00 UTC** and should land in the 00:23 UTC scoring run. Its last current-batch outcome is due **20 January 00:00 UTC**. There is still no live evidence about this model.
- **The retired model gained 20 more outcomes: 34 evaluated now** (was 14). It is 15 target hits / 2 stops / 17 timeouts, average realised return **+0.85%** (was +0.31%). The newest 20 averaged **+1.24%**, with 11 target hits and 17 of 20 positive. This is the **old** model and its outcomes still do not count toward the active model's guard sample. Do not enable ML on the strength of them.
- **No retrain happened and none is due yet.** The active model is 12.4 days old (trained 18 Dec 21:28 UTC). It hits 30 days on 17 Jan 21:28 UTC; the next daily check, **18 Jan 03:17 UTC**, should see about **97/200** evaluated active-model predictions and **hold** rather than rotate.
- **The scorer is working**: it scored 7 outcomes at 00:23 UTC and 1 at 01:23 UTC today; no pending prediction is overdue.
- **No action is needed.** Keep ML off, leave the active model alone, and let the shadow sample mature.

---

## Numbers at the snapshot (06:59 UTC)

| Model       | Status                               | Predictions | Evaluated | Pending | Target hits | Stops | Timeouts | Avg predicted prob | Avg realised return |
| ----------- | ------------------------------------ | ----------: | --------: | ------: | ----------: | ----: | -------: | -----------------: | ------------------: |
| `e8363d84…` | **active**, trained 18 Dec 21:28 UTC |     **116** |     **0** |     116 |           — |     — |        — |        32.2% (all) |                   — |
| `8ae7ee8d…` | retired (was active 18 Nov–18 Dec)   |         101 |    **34** |      67 |          15 |     2 |       17 |  31.2% (evaluated) |          **+0.85%** |

- Active model data range: 2021-07-04 → 2026-11-28, 9,268 candidate rows, 5 walk-forward folds, 25-day embargo, L2 = 5. Holdout AUC **0.577**, calibration error **0.032**, holdout base hit rate 30.1%. Its own holdout compares model **3.59% CAGR** vs rule **4.97%** — the model did not beat the rule there.
- Retired model's evaluated hit rate is 15/34 = **44.1%** against a mean predicted probability of 31.2%. Tiny and stale; read it as an observation, not evidence.
- All 116 active-model predictions came from shadow logging on rule-eligible candidates. No order was influenced by them.

### What changed since the 29 Dec check (11:13 UTC)

| Item                        |                          29 Dec |                  31 Dec (06:59 UTC) |                     Change |
| --------------------------- | ------------------------------: | ----------------------------------: | -------------------------: |
| `ml_enabled`                |                           false |                               false |                  unchanged |
| Active model                |                     `e8363d84…` |                         `e8363d84…` |                 same model |
| Active predictions          |                             101 |                             **116** |                        +15 |
| Active evaluated            |                               0 |                               **0** |                          — |
| Retired evaluated           |                              14 |                              **34** |                        +20 |
| Retired target hits         |                               4 |                              **15** |                        +11 |
| Retired avg realised return |                          +0.31% |                          **+0.85%** |                   +0.54 pp |
| Retired pending             |                              87 |                              **67** |                        −20 |
| Health rows (last row)      |                     450 (7 Dec) |                         450 (7 Dec) |            idle, unchanged |
| Deploy                      | `sha-42a18e6`, 28 Dec 12:08 UTC | **`sha-1352274`, 30 Dec 21:53 UTC** | worker/bot/API all healthy |

The 20 new outcomes all belong to the retired model: **11 target hits, 1 stop, 8 timeouts; average +1.24%; 17 of 20 positive.** Broken out by evaluation day (UTC): 29 Dec n=7 (+0.77%), 30 Dec n=9 (+0.81%), 31 Dec n=8 (+1.55%). The 31 Dec run is still in progress, so the day totals can grow.

- The retired model still has 67 pending outcomes (all due by 7 Jan 20:03 UTC). It will keep producing outcomes while its last predictions mature; those outcomes can never be attributed to the active model.
- The upcoming 29 Dec→8 Jan stretch is the only period with no active-model outcomes: the first active-model prediction was created 19 Dec 00:00 UTC and its 20-day horizon ends 8 Jan 00:00 UTC.

### Health guard state

- `capital_ml_health` is unchanged: 450 rows, last row 7 Dec 13:37 UTC, 0 breaches ever. **The guard is idle because `ml_enabled = false`** — it writes no hourly rows while ML is disabled. That zero-breach history says nothing about the current model.
- The engine's _apply_ gate (`canApplyCapitalMlModel`) needs the active model to have **200 evaluated predictions in the trailing 90 days**. Active model: **0**. So even if someone flipped `ml_enabled = true`, nothing would change orders yet (the engine would log an error saying it is keeping ML shadow-only).

## Retrain clock and projections

| When (UTC)       | What                                                  | Expected                                                                                                                                            |
| ---------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| now (31 Dec)     | Active model age                                      | 12.4 days; 116 predictions, 0 evaluated                                                                                                             |
| **8 Jan 00:00**  | First active-model outcome due (19 Dec prediction)    | Scored by the 00:23 run; first real signal about `e8363d84…`                                                                                        |
| 17 Jan 21:28     | Active model reaches 30 days                          | Retrain is now _eligible_ by age but not by sample                                                                                                  |
| **18 Jan 03:17** | First daily retrain check after 30 days               | **~97/200** evaluated active predictions → logs `Holding active ML model …: 97/200 evaluated in the last 90 days; not retraining yet.` No rotation. |
| 20 Jan 00:00     | Last current-batch active prediction's horizon ends   | All 116 current predictions can be evaluated by then                                                                                                |
| **~29 Jan**      | 200th active-model outcome reaches its 20-day horizon | Projection; ~9–10 predictions/day × 20-day lag. Next 03:17 UTC check can then retrain.                                                              |
| 17 Apr 21:28     | Active model reaches `ml_max_model_age_days` = 120    | Ignored by the engine after that; not relevant before the 200-sample gate.                                                                          |

- The **18 Jan check** is the first live test of the guard: the 30-day clock fires while the sample is only ~97 of the 200 required. The log line above is the thing to watch. It should **not** rotate.
- With the current rate (116 predictions over 12.4 days, ≈9.4/day) the 200th evaluated outcome is a **late-January projection** — the 200th prediction was not created yet. Treat the exact date as an estimate; the gate is the requirement, not the calendar.
- After the 18 Jan hold, the model is re-checked daily at 03:17 UTC. The first check after the 200th evaluation matures is the one that can retrain (if its gates pass).
- Retraining would **not** happen while `ml_enabled = true` (none of the operating books has it enabled); a rotation is what would reset the active model's guard sample to 0.
- The separate deterministic-alpha re-estimation (`stocks:alpha_reestimate`, quarterly) is **not** ML. Its next run is 1 Jan 03:47 UTC. Do not confuse it with the ML retrain.

## Recommendations

1. **Keep `ml_enabled = false`.** The active model has 0 evaluated outcomes; the 34 available outcomes all belong to a retired model.
2. **Do not rotate or edit the active model.** Let the shadow sample mature.
3. **Watch 8 Jan** for the first active-model outcomes, and **18 Jan 03:17** for the expected `Holding active ML model … 97/200` line. At ~200 evaluated (projected late Jan), review the active model's own results before discussing enabling.
4. **No code or production change is needed today.** All three sentinel containers are healthy on `sha-1352274` (started 30 Dec 21:53 UTC); the scorer is running.

---

## Appendix A — how the ML pipeline works, in plain words

### In one sentence

The ML layer is a **probability grader for the existing dip-buying rule**: it answers "given this rule-picked candidate, how likely is it to reach +2% before −2% over the next 20 days?" It is not a price predictor and, right now, it cannot place or change a single order.

### The loop, step by step

1. **Collect the data.** The engine polls Torn's 35 stock prices every minute and the history worker stores 1m/5m/60m/1d candles in `capital_market_candles`. Training uses **only the daily candles**. Splits and merges are detected from the shares-outstanding series and adjusted before use.
2. **Let the deterministic rule choose candidates.** The live reversal rule (price at least 1.25σ below its 20-day mean, score ≥ 65, etc.) produces the list of stocks it would consider buying. The ML layer only scores those eligible candidates; it never invents its own universe.
3. **Turn history into labelled examples.** For every past day + stock that the rule would have accepted (from 2021-07-04 onward) compute **12 features** from data known at that day's close: 20-day z-score, 30/90-day drawdown, 7/30/90-day returns, volatility, 7/30-day shares change, RSI-14, distance from the 20-day SMA, and a market-regime flag. Then look forward:
   - buy at the **next day's open** plus a 5 bps execution-delay cost;
   - the **first** touch of +2% is a success (label 1);
   - the first touch of −2% is a failure (label 0);
   - if neither is touched in **20 trading days**, it is a **timeout** (kept as its own outcome, counted as label 0);
   - if a day's high and low touch both barriers, assume the **stop** was hit first (conservative);
   - apply the **0.1% Torn sale fee** to the exit proceeds.
     This is a "triple-barrier" or meta-label: it labels whether the existing rule's trade worked, not whether the raw price goes up.
4. **Fit the model.** A **logistic regression** (L2-regularised, standardised features) with **Platt calibration**. Small and interpretable on purpose. Five L2 strengths are tried; the one with the best mean AUC across walk-forward folds wins. Everything about the experiment (feature list, label, model family, L2 grid, folds, embargo) is pre-registered in code and hashed.
5. **Test it honestly (time-ordered, no leakage).**
   - No random train/test split. Data is split by date.
   - **Five expanding walk-forward folds**: train on everything before a date, skip a **25-day embargo**, test on the next slice. The embargo is longer than the 20-day label, so a training label cannot overlap a test label.
   - The **newest 20% of dates is an untouched holdout**, evaluated once for the gates.
   - Every candidate is compared with the deterministic rule and simple baselines on the same dates and costs: net CAGR, Sharpe, Sortino, drawdown, Calmar, hit rate, Brier/log loss, bootstrap CIs, deflated Sharpe, PBO.
   - Gate: holdout AUC ≥ 0.55, calibration error ≤ 0.05, Brier better than the base rate. But passing the gate only makes a model _shadow-safe_ — not live. The latest evidence shows **no demonstrated edge** (27 Dec challenger: 15.47% model vs 15.09% rule CAGR, paired p = 0.74 — a tie; the active model's own holdout was 3.59% vs 4.97%). That is why ML stays off.
6. **Shadow predictions while the engine runs.** Every minute the engine computes the active model's probability for every rule-eligible candidate. It logs **at most one prediction per stock per UTC day** to `capital_ml_predictions`: model, stock, entry price, probability, rule score, horizon, the 12 feature values. With `ml_enabled = false` this is **recording only** — no ranking change, no veto, no order change. (If it were enabled: blend = 75% rule score + 25% × probability×100, and drop candidates below the 25% confidence floor — but only after the 200-sample guard passes.)
7. **Grade the predictions later.** The hourly `stocks:ml` worker looks at predictions whose 20-day horizon has passed, loads the daily candles, re-applies split/merge adjustment, and writes `realized_return_pct` and `barrier_hit` (1 target / 0 stop / −1 timeout) plus `evaluated_at`. It never trains and never trades. A prediction is only scored if its model was trained on the same label definition (`first_trim_r1_v2`).
8. **Arm the kill switch.** The hourly `stocks:ml_health` worker (idle while ML is off) would, once a model has 200 evaluated predictions in the trailing 90 days, watch IC, calibration, hit rate, shadow drawdown and live-vs-backtest drift. On a corroborated breach (two metrics at once, or the same metric two cycles running) it sets `ml_enabled = false`, records when/why, audits and alerts. Re-enabling is always manual.

### Where the "edge" stands

The pipeline is built and self-running; the gate refuses live money. The active model is only shadow-logging. Its holdout AUC 0.577 is mildly better than a coin flip, but its top-5 strategy did not beat the rule's top-5 after costs. The 27 Dec challenger experiments (confidence floor, probability sizing, extra features, blend weight, magnitude target) also found no statistically supported improvement.

### Key files

- `packages/database/src/lib/capital-ml-train.ts` — dataset builder, walk-forward, training, gates, metrics, run recording.
- `packages/utils/src/capital-ml.ts` — feature list, label spec, logistic/Platt maths, triple-barrier evaluator, metrics.
- `services/worker/src/handlers/stocks/engine.handler.ts` — computes/logs shadow predictions; the enable/blend/guard logic.
- `services/worker/src/handlers/stocks/ml.handler.ts` — hourly outcome scoring.
- `services/worker/src/handlers/stocks/ml-train.handler.ts` — the retrain clock and rotation gate.
- `services/worker/src/handlers/stocks/ml-health.handler.ts` — the kill switch.
- `docs/stocks.md` § "ML shadow layer" — the design statement.

## Appendix B — how ML retraining works

Retraining is **not online learning**. The active model is frozen: new outcomes and new prices do not change its weights. It only changes at a scheduled retrain.

The `stocks:ml:train` worker runs **daily at 03:17 UTC** (slow lane) and once after a boot (after a 10-minute minimum delay, when the history store is ready). Each run is a cheap check that usually exits silently:

1. **Is the daily history store ready?** (≥30 stocks, ≥365 days, fresh within 48h). If not, stop.
2. **Is the active model younger than 30 days?** If yes, stop silently. This is why there are no log lines on most days.
3. **If it is ≥30 days old**, count the active model's **own** evaluated predictions in the trailing 90 days.
   - If any operating book has `ml_enabled = true` → **never rotate** (a new model's guard sample would start at 0). Log a hold.
   - If the count is **< 200** → log `Holding active ML model …: N/200 evaluated in the last 90 days; not retraining yet.` and stop.
4. **Otherwise retrain from scratch.** Rebuild the dataset from the stored daily candles up to the latest day that has a full 20-day label window, re-run the same 5-fold purged walk-forward + holdout, pick L2, fit Platt, and check the gates (holdout AUC ≥ 0.55, Brier better than base rate). On success it writes a new `capital_ml_models` row (the old one becomes inactive) and an immutable `capital_ml_runs` record. If the gates fail, the old model stays active and the error is logged.
5. **The new model starts at 0 evaluated predictions.** It is shadow-only until it accumulates its own 200 in the trailing 90 days; the engine will not apply it before then. A human then decides whether to enable ML.

So the safe loop is: **shadow → 200 outcomes → 30-day clock → retrain → new shadow → 200 new outcomes → a human decides.** The gates exist so a fresh model can never reset the only sample that would arm its kill switch.

For the current model that means: **18 Jan 03:17 UTC hold (~97/200) → around the 200th outcome (~late Jan) → next 03:17 UTC check can retrain.** Nothing to do until then.

_Separate from all this:_ every quarter the `stocks:alpha_reestimate` worker re-estimates the deterministic reversal rule's thresholds on two adjacent 12-month windows (next: 1 Jan 03:47 UTC). That is rule tuning, not ML retraining, and is not discussed further here.
