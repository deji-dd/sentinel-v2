# Blasted Stocks — production check (29 Dec 2026)

**Captured:** 2026-12-29 11:10–11:13 UTC (12:10–12:13 Africa/Lagos). Performance figures are the 11:13 UTC minute snapshot, using the 11:12 engine marks.
**Method:** read-only SQL against production `sentinel_db`, service health endpoints, and Docker logs. No settings, orders or data were changed.
**Disclosure:** internal, non-public-safe (contains AUM and position sizes).

## Short version

- **The live book is healthy and green.** Book value is **$57.3908B**, unit price **1.008663846866**, **+0.866%** since the $1.00 launch, and **+0.042%** since yesterday's check. Profit since deposits is **+$90.84M**, up **$24.28M** in a day. The engine ran all 1,440 minutes in the last 24 h with **zero errors**, data was at most 2 s old, and every service health check is green.
- **There was one small, orderly rebalance yesterday.** At 10:21 UTC the fund sold the whole EWM position on its time stop, then put the proceeds into TCP in two top-up orders (10:22–10:23 UTC). Cash is still only $489k. The most important side effect is **concentration: the top four names are now 93.83% of NAV (up from 85.19%)**; each is ~23–24%, still below the 26% per-name cap. That is inside the rules, not an engine fault, but a noticeably more concentrated book.
- **ML is still off and shadow-only.** The active model has **101 predictions and 0 outcomes**; its first outcome is due **8 January 00:00 UTC**. Seven more outcomes arrived for the **retired** old model: 14 evaluated, 4 barrier hits, average realised return **+0.31%** (the newest seven averaged −0.41%). That is small, retired-model data, not evidence about the active model.
- **The extra ML guard from yesterday is now deployed** (`sha-42a18e6`, restarted 12:08 UTC yesterday). It has not yet been exercised: the 30-day retrain check on 18 January should still hold the active model at roughly 100 of the required 200 evaluations.
- **No production action is needed. Keep ML off.** Continue watching the sell-execution tail (still 4 of 15 sells took over an hour, max 5.7 h), and decide whether 94% in the top four names is the risk shape you want.

---

## What changed since yesterday's check (28 Dec, 09:30 UTC)

| Item                        | Change                                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Book value                  | $57.366566B → **$57.390842B** (+$24.28M, +0.042%)                                                                                                  |
| Unit price                  | 1.008237196041 → **1.008663846866**                                                                                                                |
| Profit since deposits       | +$66.57M → **+$90.84M** (+$24.28M)                                                                                                                 |
| Cash                        | $133,108.74 → **$489,414.30**                                                                                                                      |
| Positions / top-four weight | 10 / 85.19% → **9 / 93.83%**                                                                                                                       |
| Trading                     | 3 new recommendations and 3 fills, all at **10:21–10:23 UTC on 28 Dec**; no activity since                                                         |
| Orders / fills              | 93 → **96 orders** (53 filled, 43 expired) and 50 → **53 fills**                                                                                   |
| Reconciliation              | Still **0 open**. One new unmatched-buy alert was marked personal in 13 s; ignored unmatched buys are now 9.                                       |
| ML: active model            | 92 → **101 predictions**, still **0 evaluated**                                                                                                    |
| ML: retired model           | 7 → **14 evaluated** (4 hits); 87 still pending                                                                                                    |
| Deploy                      | `sha-d0ca23b` → **`sha-42a18e6`**, all three services restarted **28 Dec 12:08 UTC**. Includes the stricter ML scoring/rotation guard (`dbf7bdd`). |
| Services                    | All healthy, `attentionNeeded: false`; no restart since the deploy                                                                                 |

---

## Live book

### Performance snapshot — 11:13 UTC minute tick

| Metric                                         |                                                               Value |
| ---------------------------------------------- | ------------------------------------------------------------------: |
| Book value (cash + positions at last price)    |                                              **$57,390,841,659.88** |
| Cash (0.00085% of NAV)                         |                                                         $489,414.30 |
| Active invested principal                      |                                                     $57,300,000,000 |
| Profit since deposits (book value − principal) |                                      **+$90,841,659.88** (+$90.84M) |
| Unit price (NAV per unit)                      |                                                  **1.008663846866** |
| Return since par ($1.00)                       |                                                         **+0.866%** |
| Return since yesterday's check (09:30 UTC)     |                                                             +0.042% |
| Return over the last 24 h                      |                                                             +0.109% |
| Return today (vs 00:00 UTC)                    |                                                             −0.022% |
| Days since first fill                          |                                  21.75 (first fill 7 Dec 17:17 UTC) |
| CAGR from unit price                           | ≈ **15.6%** — annualising only a 22-day record; expect large swings |
| Peak unit price / time                         |                              1.010805529849 at 2026-12-22 19:14 UTC |
| Current drawdown from peak                     |                                         **−0.212%** (engine agrees) |
| Max drawdown (minute series)                   |                          **0.504%** (worst at 2026-12-25 20:15 UTC) |
| Realised P&L (all 21 position rows)            |                                                           +$269.33M |
| Unrealised P&L (9 open positions)              |                                                           −$178.49M |
| Realised + unrealised = profit since deposits  |                                                        **+$90.84M** |
| Sale fees paid to date                         |                                                             $23.74M |
| Distributions / investor fees paid             |                                                                  $0 |

Returns are the flow-insensitive unit-price series. Twenty-two days is far too short for a meaningful Sharpe or CAGR signal.

### Exposure and stop risk

| Stock (ticker) | Weight of NAV | Price above frozen stop | Unrealised P&L |
| -------------: | ------------: | ----------------------: | -------------: |
|        5 (IOU) |    **23.89%** |                   0.87% |       −$51.10M |
|        8 (YAZ) |    **23.52%** |                   1.48% |       −$74.02M |
|       13 (TCP) |    **23.35%** |                   0.88% |       −$86.66M |
|       14 (IIL) |    **23.07%** |                   1.93% |       +$13.58M |
|        6 (GRN) |         2.37% |                   2.40% |        +$4.74M |
|       33 (CBD) |         1.74% |                   2.75% |        +$6.91M |
|       26 (IST) |         1.65% |                   3.04% |        +$8.52M |
|       16 (SYM) |         0.24% |                   2.51% |        +$0.62M |
|        2 (TCI) |         0.18% |                   1.00% |        −$1.08M |

- **Top four = 93.83%** (yesterday 85.19%); top five = 96.20%; top three = 70.76%. The largest single name is 23.89%, leaving 2.11 percentage points of headroom to the 26% per-name cap. There is no aggregate top-four cap in the current policy, so this is allowed — but it is the main new risk footprint.
- **If every frozen stop filled, the aggregate shortfall from current marks would be $775.0M = 1.35% of NAV.** Nearest stops: stock 5 at 0.87%, stock 13 at 0.88%, stock 2 at 1.00%. (Gaps or slippage could make actual exits worse.)
- Effective engine policy: **100% equity, 26% per-name cap, 0% cash reserve**. The legacy config columns still read 85 / 12 / 15; the engine ignores them. Current cash is effectively zero.
- Engine risk state is calm: entries allowed, size scale 1, no pause reasons or cooldowns. Drawdown −0.212% vs 10% de-risk / 20% halt; daily return −0.017% vs a 5% daily halt.

### What traded — 28 Dec, all times UTC

| Time     |    Stock | Action     |     Shares | Fill price | Price guide | Delay | Reason                     |
| -------- | -------: | ---------- | ---------: | ---------: | ----------: | ----: | -------------------------- |
| 10:21:16 | 19 (EWM) | sell all   | 17,126,746 |     288.97 |      288.93 |  15 s | time stop                  |
| 10:22:17 | 13 (TCP) | buy top-up |  8,878,353 |     551.37 |      551.38 |  16 s | top-up toward 24.2% target |
| 10:23:13 | 13 (TCP) | buy top-up |     88,065 |     551.33 |      551.37 |  12 s | top-up toward 24.2% target |

- The EWM sale realised **+$6.80M** and paid a **$4.95M** sale fee, for net proceeds of $4,944,166,675.62. The two TCP buys cost $4,943,810,370.06 in total. Net cash rose by **$356,305.56**, exactly explaining the cash balance from $133,108.74 to $489,414.30.
- This was a **reallocation, not a withdrawal**: the engine closed EWM after its holding window and moved the freed money into an existing winner. TCP's weight rose from 14.70% to 23.35%; its frozen entry, stop and target stayed unchanged.
- No recommendations or fills since **10:23 UTC**, about 24 h 50 min before this check. All three orders filled within seconds. All-time execution quality is still dominated by the older sell tail: **4 of 15 sells took over an hour** (average 48.6 min, max 5.7 h); all 38 buys took under an hour (average 3.6 min). Average sell price versus guide is still slightly favourable (+2.70 bps). The tail is unchanged from yesterday and remains the main recurring execution risk.

### Engine, operations and obligations

- Last 24 h through 11:11 UTC: **1,440 engine runs, all completed, 0 errors**, average 47.7 ms / max 235 ms, max data age 2 s (average 0.4 s), 35 stocks scored every minute. Latest run 11:12:01 UTC: 48 ms, data age 0 s, no errors, entries allowed, 0 recommendations.
- Latest market pull: all 35 stock prices updated together at 11:12:00 UTC; data is fresh.
- **0 open orders.** All-time: 96 orders = 53 filled + 43 expired; 53 fills.
- **0 open reconciliation issues.** One new item was raised at 10:54:28 UTC: a Torn buy log for 1,000,000 MUN shares at 546.40 with no fund order. It was marked **personal** at 10:54:41 UTC, 13 seconds later, and is ignored for the fund. No fund position or cash was affected. That is why ignored unmatched buys are now 9 rather than 8.
- No withdrawal requests and no payout obligations. Four investors, all monthly + reinvest; next scheduled payout is the operator's on **1 Jan 2027**, the other three on **1 Feb 2027**.
- API, worker and bot all return `status: ok`, `attentionNeeded: false`, and all three containers are healthy on `sha-42a18e6` (started 28 Dec 12:08 UTC). No restart or failed health check since.

---

## ML shadow layer

### Current settings — unchanged since 7 Dec 17:13 UTC

| Setting                           | Value                                                           |
| --------------------------------- | --------------------------------------------------------------- |
| `signal_mode`                     | reversal (`reversal_entry_sigma` 1.25, `reversal_exit_sigma` 1) |
| `ml_enabled`                      | **false**                                                       |
| `ml_weight` / `ml_min_confidence` | 0.25 / 0.25                                                     |
| `ml_max_model_age_days`           | 120                                                             |
| `ml_kill_switch_enabled`          | true                                                            |
| `ml_disabled_at` / reason         | null / null (never auto-disabled)                               |

### Models and live outcomes

| Model                                    | Predictions | Pending | Evaluated | Barrier hits |      Avg predicted prob | Avg realised return |
| ---------------------------------------- | ----------: | ------: | --------: | -----------: | ----------------------: | ------------------: |
| Active `e8363d84…` (l2 logistic + Platt) |     **101** |     101 |     **0** |            — | 32.1% (all predictions) |                   — |
| Retired `8ae7ee8d…`                      |         101 |      87 |    **14** |    4 (28.6%) |  30.9% (evaluated only) |          **+0.31%** |

- The active model was trained 18 Dec 21:28 UTC on data through 28 Nov, label `first_trim_r1_v2` (20-day horizon, +2% target / −2% stop). It has been logging predictions since 19 Dec 00:00 UTC. **First outcome due 8 Jan 00:00 UTC; last of the current batch due 18 Jan 11:10 UTC.**
- The 14 outcomes are **entirely from the retired model**. The first seven averaged +1.02% with 3 hits; the newest seven averaged **−0.41% with 1 hit** (only 1 positive return). The cumulative average has fallen to +0.31%, with 6 of 14 positive. This is a tiny, stale-model diagnostic sample — not evidence for or against the active model.
- The hourly scorer is working: it scored 1 prediction at 13:23 and 21:23 UTC on 28 Dec, and 4 at 00:23 UTC today. The next retired-model outcome is due 12:24 UTC today. No pending outcome was overdue at capture.
- The active model is receiving roughly **10 predictions a day** (101 over 10.5 days). At that pace its 200th evaluated outcome should arrive around **late January** — a projection, not a guarantee.

### Deployment progress and the guard

- **Current image `sha-42a18e6` contains the stricter guard from yesterday's addendum** (`dbf7bdd`, after the earlier retrain gate `f90d94d`). This is now live in both the engine and the worker, not just in the checkout.
- What it enforces from now on: the engine may apply the ML blend/confidence veto only after the **active** model has **200 evaluated predictions in the trailing 90 days**; automatic rotation is refused while any operating book has ML enabled; routine rotation needs **30 days AND 200 evaluations**.
- The active model reaches 30 days on **17 Jan 21:28 UTC**. The next daily retrain check is **18 Jan 03:17 UTC**, when only about **100 of the required 200** outcomes will have matured. It should log a “Holding active ML model … /200” line rather than rotate. This is the first live test of the new gate; watch that log line. With the current ~10/day pace, 200 evaluations should be reached around **late January**.
- `capital_ml_health` is unchanged (450 rows, last row 7 Dec 13:37 UTC, max evaluated 0, 0 breaches). It is **idle because `ml_enabled = false`** — the zero-breach history says nothing about current model safety. This is expected, not a failure.
- The deterministic alpha re-estimate remains **held** (last run 24 Dec); no config change. Next check 1 Jan 2027 03:47 UTC.
- Latest research remains unchanged: previous holdout was a tie and the challenger experiments showed no ML edge. **Do not enable ML** on the strength of the retired-model outcomes or the 101 pending active predictions.

---

## Recommendations (priority order)

1. **Do nothing to the live book today.** It is healthy, fully invested, and inside policy. No open reconciliation, order, withdrawal or payout work.
2. **Keep `ml_enabled = false`.** No active-model outcomes exist yet and the only outcomes available are 14 from a retired model whose recent batch was negative.
3. **Watch the concentration change.** Top four names rose from 85.19% to **93.83%** of NAV after the EWM→TCP reallocation. No rule is broken; confirm that is the intended risk profile. If not, change the policy deliberately rather than overriding the engine by hand.
4. **Leave the new ML gate alone and check its first real test on 18 January 03:17 UTC.** It should hold at roughly 100/200 evaluations; then review active-model outcomes after ~200 (late January) before discussing enabling ML. Closed-loop sample of only the active model is still required.
5. **Keep the sell-execution tail on the watchlist.** Yesterday's sale filled in 15 s, but 4 of 15 all-time sells still took >1 h (max 5.7 h). An escalation/SLA is still the sensible follow-up.
6. **No action on the MUN alert.** The 1M-share purchase was reviewed and marked personal; the fund has no MUN position and reconciliation has no open issue.
