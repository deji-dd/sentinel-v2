# Blasted Stocks — production check (28 Dec 2026)

**Captured:** 2026-12-28 09:30 UTC (10:30 Africa/Lagos)
**Method:** read-only SQL against production `sentinel_db`, service health endpoints and worker state. No settings, orders or data were changed.
**Disclosure:** internal, non-public-safe (contains AUM and position sizes).

## Short version

- **The live book is healthy and green.** Book value is **$57.367B**, unit price **1.008237**, **+0.824%** since the $1.00 launch, and **+0.066%** since yesterday's check. Profit since deposits is **+$66.57M** after 21 days. The engine ran all 1,440 minutes in the last 24 h with **zero errors**, data was at most 4 s old, and every service health check is green.
- **No trading activity since yesterday.** No recommendations, orders, fills or audit events; 0 open orders, 0 open reconciliation issues, no withdrawals or payout obligations. The last order/fill was 26 Dec 22:16 UTC (~35 h ago). The engine is still scoring 35 stocks a minute and entries are allowed — this is a quiet signal period, not a stall.
- **ML is still shadow-only and correctly switched off** (`ml_enabled = false`). The first **7 live shadow outcomes** have arrived, all from the **retired** old model: 3 barrier hits out of 7, average predicted probability 0.314, average realised return +1.02%. That is a tiny, non-live diagnostic sample — not evidence about the active model.
- **The evaluation-clock fix is live in the current deploy** (`sha-d0ca23b`, restarted 09:18 UTC): a model can no longer be rotated at 30 days until it has **200 evaluated predictions**. The active model has 92 predictions, **0 evaluated**; its first outcome is due **8 Jan 00:00 UTC**. The 30-day gate will first be tested on **18 Jan 03:17 UTC** and should hold at roughly 100–120 of 200; 200 is reached around **late Jan** at the current ~10–12 predictions/day pace.
- **Unresolved from yesterday:** the sell-execution tail is unchanged — 4 of 14 sells took over an hour (max 5.7 h). Everything else is calm.
- **No production action needed today. Keep ML off.**

---

## What changed since yesterday's check (27 Dec, 13:00 UTC)

| Item                   | Change                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Book value             | $57.329B → **$57.367B** (+$37.9M, +0.066%)                                                                                                                       |
| Unit price             | 1.00757075 → **1.00823720**                                                                                                                                      |
| Deploy                 | All three services restarted **09:18 UTC** on image `sha-d0ca23b` (today's HEAD). Includes the ML retrain gate (`f90d94d`) and raised NAV-move alert thresholds. |
| ML evals               | 0 → **7** evaluated, all the retired model's first dated predictions. Active model still 0 evaluated.                                                            |
| Service attention flag | API/worker `attentionNeeded` was `true` yesterday (stale failed-queue counters) → **false** now.                                                                 |
| NAV move alerts        | ±0.05% 1 h / ±0.15% 1 d → **±0.09% 1 h / ±0.2% 1 d**. Fewer, more meaningful move alerts.                                                                        |
| Trading                | No new orders or fills. Last activity remains 26 Dec 22:16 UTC.                                                                                                  |

---

## Live book

### Performance snapshot — 09:30 UTC minute tick

| Metric                                         |                                                                Value |
| ---------------------------------------------- | -------------------------------------------------------------------: |
| Book value (cash + positions at last price)    |                                               **$57,366,566,129.44** |
| Cash                                           |                                     $133,108.74 (**0.0002%** of NAV) |
| Active invested principal                      |                                                      $57,300,000,000 |
| Profit since deposits (book value − principal) |                                                         **+$66.57M** |
| Unit price (NAV per unit)                      |                                                      **1.008237196** |
| Return since par ($1.00)                       |                                                          **+0.824%** |
| Return since yesterday 13:00 UTC               |                                                              +0.066% |
| Return over the last 24 h                      |                                                              +0.224% |
| Return today (vs 00:00 UTC open)               |                                                              +0.016% |
| Days running (UTC accounting days)             |                                                                   21 |
| CAGR from unit price                           | ≈ **15.3%** — annualising only a 21-day record; expect this to swing |
| Peak unit price / time                         |                                   1.01080553 at 2026-12-22 19:14 UTC |
| Current drawdown from peak                     |                                **−0.254%** (engine agrees: −0.2548%) |
| Max drawdown (minute series)                   |                           **0.504%** (worst at 2026-12-25 20:15 UTC) |
| Realised P&L (all positions)                   |                                                            +$262.52M |
| Unrealised P&L (10 open positions)             |                                                            −$195.96M |
| Sale fees paid                                 |                                                              $18.79M |
| Distributions / investor fees paid             |                                                                   $0 |

Returns are the flow-insensitive unit-price series. With 21 days of history, Sharpe/CAGR are not statistically meaningful.

### Exposure and stop risk

|    Stock | Weight of NAV | Price above frozen stop | Unrealised P&L |
| -------: | ------------: | ----------------------: | -------------: |
|  5 (IOU) |    **23.85%** |                   0.65% |         −0.59% |
|  8 (YAZ) |    **23.59%** |                   1.74% |         −0.29% |
| 14 (IIL) |    **23.07%** |                   1.89% |         +0.06% |
| 13 (TCP) |    **14.70%** |                   0.65% |         −1.36% |
| 19 (EWM) |         8.63% |                   1.55% |         +0.24% |
|  6 (GRN) |         2.37% |                   2.46% |         +0.41% |
| 33 (CBD) |         1.74% |                   3.10% |         +1.04% |
| 26 (IST) |         1.64% |                   2.76% |         +0.64% |
| 16 (SYM) |         0.23% |                   2.28% |         +0.24% |
|  2 (TCI) |         0.18% |                   1.46% |         −0.58% |

- 10 positions; **top 4 = 85.19%**, top 5 = 93.82%. No position exceeds the 26% per-name cap (`exposurePolicy.maxStockWeightPct = 26`); the top three are close to it.
- **Aggregate loss if every frozen stop fills: $788.5M = 1.374% of NAV.** The nearest stops are stock 5 and stock 13 at 0.65% above the stop.
- Effective engine policy: **100% equity, 26% per-name cap, 0% cash reserve** (`exposurePolicy`). The legacy config columns still read 85 / 12 / 15, but the engine ignores them.
- Engine risk state: entries allowed, size scale 1, no pause reasons, no cooldown names. Drawdown −0.254% vs 10% de-risk / 20% halt; daily return +0.060% vs 5% daily halt.

### Engine, orders and execution

- Last 24 h: **1,440 engine runs, 0 with errors**, average 51 ms / max 430 ms, max data age 4 s. Latest run 09:29:01 UTC. Data freshness is ~1–4 s.
- **0 open orders.** No new orders since 26 Dec 22:16 UTC; last fill at the same time. All-time totals are unchanged: 93 orders (50 filled, 43 expired), 50 fills.
- **Reconciliation: 0 open issues.** Historical rows unchanged (8 ignored unmatched buys, 2 ignored unmatched deposits, 1 resolved cash overdraft, 2 resolved share shortfalls).
- No withdrawals, payout obligations or payment intents. Four investors, all monthly + reinvest; next payout: operator 2027-01-01, the other three 2027-02-01.
- All three service health endpoints are `ok` and `attentionNeeded: false`; all three containers are healthy on `sha-d0ca23b`.
- Execution quality unchanged: sell fills average 52 min delay (4 of 14 > 1 h, max 5.7 h); buys average 3.8 min. Average price versus guide is still slightly favourable on sells (+2.79 bps). The long tail is the one recurring live-book concern.

---

## ML shadow layer

### Configuration (unchanged since 7 Dec 17:13 UTC)

| Setting                   | Value                             |
| ------------------------- | --------------------------------- |
| `signal_mode`             | `reversal`                        |
| `ml_enabled`              | **false**                         |
| `ml_weight`               | 0.25                              |
| `ml_min_confidence`       | 0.25                              |
| `ml_max_model_age_days`   | 120                               |
| `ml_kill_switch_enabled`  | true                              |
| `ml_disabled_at` / reason | null / null (never auto-disabled) |

### Active model

| Field                   | Value                                                                    |
| ----------------------- | ------------------------------------------------------------------------ |
| Model                   | `e8363d84-ee45-463d-87a9-9666dc55bcc9` (only active row; 4 models total) |
| Type                    | `meta_label_logistic` (Platt calibrated)                                 |
| Trained                 | 2026-12-18 21:28 UTC (9.5 days old)                                      |
| Training data           | 2021-07-04 → 2026-11-28                                                  |
| Label                   | `first_trim_r1_v2`, 20-day horizon, +2% target / −2% stop                |
| Predictions / evaluated | **92 / 0**                                                               |
| First outcome due       | **2027-01-08 00:00 UTC** (last 2027-01-17 05:32 UTC)                     |

### Live shadow outcomes — first data

| Model                     | Predictions | Evaluated |      Hits | Mean probability | Avg realised return |
| ------------------------- | ----------: | --------: | --------: | ---------------: | ------------------: |
| Old `8ae7ee8d…` (retired) |         101 |     **7** | 3 (42.9%) |            0.314 |              +1.02% |
| Active `e8363d84…`        |          92 |     **0** |         — |                — |                   — |

The 7 evaluations landed hourly from 27 Dec 17:23 UTC through 28 Dec 07:23 UTC; the hourly scorer is working. 5 of 7 returns were positive; the model's average probability was 31.4%. This is a 7-row sample from a **retired** model, so it cannot count toward the active model's health sample and is not evidence either way. The remaining 94 old-model predictions fall due through 7 Jan; the active model's 92 start evaluating on 8 Jan.

### Health guard and the retrain clock

- `capital_ml_health` has 450 rows (max evaluated count 0, 0 breaches) but the last row is 7 Dec 13:37 UTC. The guard is idle because `ml_enabled = false` — by design.
- Once enabled, the guard needs **200 evaluated predictions from the currently active model in the trailing 90 days**.
- The new gate (`f90d94d`, live in the current image) requires **30 days of age AND 200 evaluated predictions** before rotating. Active model hits 30 days on 17 Jan 21:28 UTC; the first daily check after that (18 Jan 03:17 UTC) should hold at roughly 100–120/200 instead of rotating. At ~10–12 predictions/day and a 20-day label it should reach 200 around **late Jan 2027**.
- **Remaining design gap:** the health guard counts only the _active_ model. After any rotation its evaluated sample is zero again, so a kill switch (if ML were enabled) would be blind for the first several weeks of every new model. Worth fixing before ML is ever switched on.
- The latest holdout and the 27 Dec challenger experiments still show no ML edge: the refreshed holdout was a tie (15.47% vs 15.09% CAGR; paired p 0.74), and the model's earlier holdout was worse than the rule. Keep it off.

### Deterministic alpha re-estimate

Unchanged: the 24 Dec quarterly re-estimate was **held** (no candidate cleared both-window gates, no decay), so `reversal_entry_sigma = 1.25` / `reversal_exit_sigma = 1` stay. Next scheduled run is 1 Jan 2027 03:47 UTC.

---

## Recommendations (priority order)

1. **Do nothing to the live book today.** It is healthy, fully deployed, and inside policy. Avoid changing risk settings while things are calm.
2. **Keep `ml_enabled = false`.** Neither the latest holdout nor the challenger research shows an edge, and the only live outcomes so far are 7 rows from a retired model.
3. **Let the new retrain gate work instead of manually retraining.** Check the 18 Jan 03:17 UTC log for the expected "Holding active ML model … /200" line; review the active model's shadow results after it reaches 200 evaluations (~late Jan) before considering ML.
4. **Before enabling ML, close the post-rotation guard gap.** Either measure the health sample across model generations or require an operator review after each rotation; otherwise the kill switch resets to zero on every new model.
5. **Tighten the sell-execution tail.** 4 of 14 sells > 1 h (max 5.7 h) is still the biggest avoidable live risk. Add a response SLA/escalation (e.g. re-alert after 15–30 min) and keep tracking delay and fill-vs-guide.
6. **Watch liquidity rather than fear it.** Cash is $133k and policy is 0% reserve; there are no current withdrawal/payout obligations. Any future withdrawal will have to be funded by an engine sale — confirm advance notice before agreeing to one.
7. **No need to react to the higher NAV alert thresholds.** They reduce noise (±0.09% 1 h / ±0.2% 1 d now). If the desk has been relying on move alerts, note that smaller moves will no longer page.
8. **Optional cleanup / monitoring:** the stale failed-queue counters are now gone (`attentionNeeded: false` on all services). Keep an eye on the sell-delay metric after any deploy; the engine recovered cleanly from today's restart.

---

## Addendum — precision check and ML guard follow-up (28 Dec 2026)

### Is 12 decimal places enough?

**Yes — after the 18 Dec 12dp migration, the current system does not drift.**

- At the current ~$57.37B book and 56.9B units, one 1e-12 unit-price tick is
  **$0.0569** of book value. Across **10,366 post-fix snapshots**, the largest
  discrepancy between `nav_per_unit × units` and `total_value` is **$0.0284**
  (half a tick; average $0.0135), and the worst NAV-vs-derived value difference
  is one last digit (1e-12). That is ~5e-13 relative — far below any return
  measurement.
- The ledger always derives NAV fresh from `totalValue / units`; a rounded NAV
  is not carried forward into the next NAV, and returns/CAGR come from the
  current NAV against par, not a chain of rounded returns. So the rounding does
  not compound in the ledger. Even the paranoid bound — 0.5e-12 adverse
  rounding on every daily snapshot for 10 years — is 1.8e-9 relative
  (0.00000018%; about $104 on today's book), or about $312 over 30 years. At a
  $1T book one tick would be about $1 and the 10-year paranoid bound ~$1.8k
  (still 1.8e-9 relative).
- The old 4dp system was not fine: **257 pre-18-Dec hourly/daily snapshots**
  carry a residual of up to **$919,663** (0.0048% of the then-$19.3B book).
  Those rows were not rewritten by the migration; they only make old chart
  points slightly imprecise. Post-fix rows are all within one tick. An optional
  one-time backfill of those 257 rows would tidy old history; the live ledger
  is unaffected.
- Caveats found: the old code comment claiming 12dp is "below a cent even at a
  trillion-dollar book" was wrong (it is ~$1 per tick at $1T; still 1e-12
  relative) and has been corrected. The DB `units` columns allow 10dp while
  TypeScript uses 6dp (`UNIT_SCALE`); no production row has >6dp today, so
  there is no current drift, but a direct SQL write of sub-micro-unit values
  would be silently rounded on read. Align the scale before relying on 10dp.

### ML guard follow-up (code changed, not deployed)

The repository now enforces the guard-sample precondition we recommended:

- auto-rotation of the active model is refused while any operating book has
  `ml_enabled = true`; disable ML first, then let the new model earn its own
  200 evaluations in shadow;
- the engine only applies the ML blend/confidence veto once the active model
  has 200 evaluated predictions in the trailing 90 days (otherwise it stays
  shadow-only and records an engine error on the run).

This closes both the post-rotation and the enable-too-early blind window. It is
a deliberately conservative stopgap; the nicer champion/challenger path is
still the planned replacement. Tests added in
`services/worker/tests/stocks-ml-retrain.test.ts` and
`services/worker/tests/stocks-ml-apply-gate.test.ts`; `bun run typecheck`
passes. **None of this was deployed — production is unchanged.**
