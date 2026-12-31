# Blasted Stocks — production check (31 Dec 2026)

**Captured:** 2026-12-31 07:11–07:18 UTC (08:11–08:18 Africa/Lagos). Performance figures use the 07:14 UTC minute snapshot.
**Method:** read-only SQL against production `sentinel_db`, the API/worker/bot health endpoints, and container state. No settings, orders or data were changed.
**Disclosure:** internal, non-public-safe (contains AUM and position sizes).

## Verdict: FAIR

**Overall: FAIR — operationally sound, but not yet "good" as a live track record.**

- **Operations are good.** All three services are healthy, 1,435 of the last 1,440 expected engine minutes completed with zero errors, and every recent order that was accepted filled quickly. The five-minute engine gap on 30 Dec (16:23–16:27 UTC) was provider maintenance, confirmed by the operator; no orders were missed and it was not an engine incident.
- **Performance is fair/soft.** The unit price is up **0.685%** since launch but down **0.180%** since the last check and **0.101%** today. The book is now **$21.33M below paid-in capital**. The drawdown from the all-time high is only **0.392%**, so this is softness, not a loss of control.
- **The 89.18% top-four weight is by design, not a breach.** The rule deliberately runs a fully invested, roughly four-name book: 100% equity, a 26% per-name cap, no position-count cap, and always-on top-ups to confidence targets near 24%. One investor now provides **68.9% of principal** after adding **$8B**; that is a separate balance-sheet concentration to assess, not a trading-rule fault. YAZ is only **0.33% above its frozen stop**.
- **Not bad:** there is no rule breach, no failed fill, no open reconciliation issue, no open order, and no withdrawal or payout obligation.

This is a risk/quality assessment, not a market forecast. A 24-day record is too short to call the strategy proven.

---

## Short version

- **Book value is $65.2787B**, up **$7.8878B** since the 29 Dec check, but almost all of that is a new **$8B deposit**. Excluding the deposit, performance was slightly negative.
- **Profit since deposits is −$21.33M**, from **+$90.84M** at the last check — a **$112.17M** deterioration. Unit price: **1.006847469748**, **+0.685%** since the $1.00 launch.
- **An existing investor put in $3B at 23:01 UTC and $5B at 23:05 UTC on 30 Dec.** The fund issued 7.9368B units at the then-current NAV and deployed almost all of it through nine buys at 23:03–23:09 UTC. Cash ended at **$372,282.93**; the cash bridge reconciles to the cent.
- **There was 13-fill trading activity** after the last check: two reversal sells (IST, SYM) and eleven buys (GRN, TCI, YAZ, TCP, LOS), including the nine buys funded by the deposit. All 13 fills were at the guide or within 1.24 bps of it.
- **Sell execution is still the recurring operational concern.** The SYM sell generated four expired orders between 03:36 and 06:11 UTC before finally filling at 06:55 UTC — 3h19m after the first signal. No newly accepted order took over an hour to fill.
- **Zero engine errors in the last 24 h**, with **five missing runs: 30 Dec 16:23–16:27 UTC**. Those were provider maintenance (operator-confirmed). The next run was at 16:28:30 UTC and caught up with 19-second-old data. No order existed in the gap.
- **Deploy:** all three Sentinel containers moved from `sha-42a18e6` to **`sha-1352274`** at 30 Dec 21:53 UTC. This includes the engine-run-row ordering fix and the capital-ledger FK/integrity migration.
- **ML remains off** (`ml_enabled = false`). There are still no evaluated outcomes for the active model; keep it off.

---

## What changed since the 29 Dec check (11:13 UTC)

| Item                                     |                     29 Dec |                     31 Dec (07:14 UTC) |                               Change |
| ---------------------------------------- | -------------------------: | -------------------------------------: | -----------------------------------: |
| Book value                               |                $57.390842B |                        **$65.278668B** |                +$7.887826B (+13.74%) |
| Unit price                               |             1.008663846866 |                     **1.006847469748** |                         **−0.1801%** |
| Profit since deposits                    |                   +$90.84M |                           **−$21.33M** |                        **−$112.17M** |
| Cash                                     |                $489,414.30 |                        **$372,282.93** |                         −$117,131.37 |
| Positions / top-four weight              |                 9 / 93.83% |                         **8 / 89.18%** |               −1 position / −4.65 pp |
| Orders and fills since prior check       |                          — |    **17 orders: 13 filled, 4 expired** |                                    — |
| Orders all-time                          | 96 (53 filled, 43 expired) |        **113 (66 filled, 47 expired)** |                             66 fills |
| Reconciliation                           |                     0 open |                             **0 open** |                            unchanged |
| Engine runs, last 24 h                   |            1,440 completed | **1,435 completed; 5 minutes missing** | five-minute provider-maintenance gap |
| Deploy                                   |              `sha-42a18e6` |                      **`sha-1352274`** |           restarted 30 Dec 21:53 UTC |
| ML: active model predictions / evaluated |                    101 / 0 |                            **116 / 0** |                    +15 / no outcomes |
| ML: retired model evaluated              |                         14 |                                 **34** |   +20, still retired-model data only |

The ML counts are from the separate [31 Dec ML progress check](/Users/mac/Dev/Repos/sentinel-v2/reports/2026-12-31-ml-progress-check.md), captured at 06:59 UTC; this live-book check independently confirmed `ml_enabled = false`.

---

## Live book

### Performance snapshot — 07:14 UTC minute tick

| Metric                                         |                                                      Value |
| ---------------------------------------------- | ---------------------------------------------------------: |
| Book value (cash + positions at last price)    |                                     **$65,278,668,039.64** |
| Cash (0.00057% of NAV)                         |                                            **$372,282.93** |
| Active invested principal                      |                                        **$65,300,000,000** |
| Profit since deposits (book value − principal) |                                        **−$21,331,960.36** |
| Unit price (NAV per unit)                      |                                         **1.006847469748** |
| Return since par ($1.00)                       |                                                **+0.685%** |
| Return since 29 Dec check (11:13 UTC)          |                                                **−0.180%** |
| Return over the last 24 h                      |                                                **−0.039%** |
| Return today (vs 00:00 UTC)                    |                                                **−0.101%** |
| Days since first fill                          |                                                      23.58 |
| CAGR from unit price                           | **≈11.1%** — annualising only 24 days; expect large swings |
| All-time high unit price / time                |                     1.010805529849 at 2026-12-22 19:14 UTC |
| Current drawdown from high                     |                                                **−0.392%** |
| Max drawdown (prior minute series)             |                    ≈0.504% (worst at 2026-12-25 20:15 UTC) |
| Realised P&L (all position rows)               |                                                  +$278.60M |
| Unrealised P&L (8 open positions)              |                                                  −$300.39M |
| Sale fees paid to date                         |                                                    $24.82M |
| Distributions / investor fees paid             |                                                         $0 |
| Investors                                      |                                                          4 |

The return is measured on the unit-price series, which is unaffected by deposits and withdrawals. It is **not** a $7.89B profit: that increase is new capital. The 07:14 snapshot reports −$21.33M profit since deposits; realised plus unrealised at the engine's slightly earlier marks is −$21.79M. The $0.46M difference is mark timing (the two calculations use marks a minute apart), not a reconciliation break.

The 0.504% max drawdown is the figure recorded in the prior minute-series check. The database now retains minute snapshots only from 23 Dec 21:55 UTC, so the current retained minute window shows a max drawdown of 0.370%; the 22 Dec peak is no longer present in that table. The drawdown from that known high is still −0.392%.

### The $8B deposit and immediate deployment

An existing investor (Mysteria) added **$8.0B in two manual deposits**:

| Time (UTC)      |        Deposit |         Units issued | NAV at deposit |
| --------------- | -------------: | -------------------: | -------------: |
| 30 Dec 23:01:17 | $3,000,000,000 | 2,976,240,779.693870 | 1.007982963095 |
| 30 Dec 23:05:47 | $5,000,000,000 | 4,960,586,435.995995 | 1.007945343663 |

Both issues were at the prevailing NAV, so the deposit itself did not transfer value between investors. Investor count is still four; Mysteria's principal rises from roughly $37B to **$45B**, or **68.9% of the $65.3B paid-in capital**.

From 23:03 to 23:09 UTC the engine placed nine buys totalling **$8,001,060,866.79**:

| Stock    |     Shares |          Notional |     VWAP |
| -------- | ---------: | ----------------: | -------: |
| 2 (TCI)  |  3,070,816 | $3,481,634,250.71 | 1,133.79 |
| 8 (YAZ)  | 46,531,969 | $2,354,982,951.09 |    50.61 |
| 13 (TCP) |  3,885,932 | $2,152,520,500.75 |   553.93 |
| 34 (LOS) |    109,972 |    $11,923,164.24 |   108.42 |

This was funded from the new cash, not from existing investors selling. The full cash bridge from the prior check is:

```
$489,414.30 opening cash
+ $8,000,000,000.00 deposits
+ $1,079,805,478.50 net sale proceeds (IST $944,425,859.40; SYM $135,379,619.10)
− $9,079,922,609.87 buys
= $372,282.93 closing cash
```

The nine deposit-funded orders filled in 20–62 seconds after being recommended. Four of them were TCI top-ups, two YAZ, two TCP, and one new small LOS position. There was no large adverse move on the deposit trades: the worst fill versus guide was 1.24 bps on one TCI order.

### What traded — since the 29 Dec check

| Time (UTC)      |    Stock | Side       |     Shares | Fill price |    Guide | Delay | Reason             |
| --------------- | -------: | ---------- | ---------: | ---------: | -------: | ----: | ------------------ |
| 29 Dec 13:12:20 | 26 (IST) | sell all   |  1,753,415 |     539.16 |   539.16 |  19 s | reversal complete  |
| 29 Dec 13:13:15 |  6 (GRN) | buy top-up |  2,835,544 |     329.94 |   329.94 |  14 s | top-up             |
| 30 Dec 06:55:34 | 16 (SYM) | sell all   |    179,495 |     754.98 |   754.98 |  33 s | reversal complete  |
| 30 Dec 06:57:34 |  2 (TCI) | buy top-up |    126,311 |   1,134.52 | 1,134.52 |  32 s | top-up             |
| 30 Dec 23:03:30 |  8 (YAZ) | buy top-up | 22,739,273 |      50.61 |    50.61 |  29 s | top-up             |
| 30 Dec 23:03:47 | 13 (TCP) | buy top-up |  1,755,711 |     553.91 |   553.91 |  46 s | top-up             |
| 30 Dec 23:04:02 |  2 (TCI) | buy top-up |    748,423 |   1,133.69 | 1,133.55 |  61 s | top-up             |
| 30 Dec 23:05:26 |  2 (TCI) | buy top-up |     25,860 |   1,133.78 | 1,133.78 |  25 s | top-up             |
| 30 Dec 23:07:26 |  8 (YAZ) | buy top-up | 23,792,696 |      50.61 |    50.61 |  25 s | top-up             |
| 30 Dec 23:07:43 | 13 (TCP) | buy top-up |  2,130,221 |     553.94 |   553.94 |  42 s | top-up             |
| 30 Dec 23:08:03 |  2 (TCI) | buy top-up |  2,263,774 |   1,133.81 | 1,133.78 |  62 s | top-up             |
| 30 Dec 23:08:26 | 34 (LOS) | buy new    |    109,972 |     108.42 |   108.42 |  25 s | new reversal entry |
| 30 Dec 23:09:21 |  2 (TCI) | buy top-up |     32,759 |   1,133.90 | 1,133.90 |  20 s | top-up             |

Delay is from the order recommendation to the fill. There have been no orders or fills since 30 Dec 23:09 UTC.

- **The successful SYM exit is not the whole story.** The engine generated four SYM sell recommendations at 03:36, 05:04, 05:25 and 06:11 UTC; all four expired unfilled (order validity is 60 minutes; these were not accepted during their individual windows). A fifth SYM sell at 06:55 UTC was accepted and filled 33 seconds later. Measuring from the first 03:36 signal, the exit took 3h19m. This is a manual-acceptance latency, not a failed exchange fill.
- **All-time execution:** fills average 42.9 minutes for sells and 2.9 minutes for buys. **4 of 17 sells took more than one hour** (23.5%), with a maximum of 5.7 hours. None of the 49 buys took over an hour; four buys took more than five minutes.
- **Sell price versus guide:** all 17 sell fills average **−2.38 bps** equal-weighted and **−2.05 bps** notional-weighted, i.e. slightly worse than the guide, not better. The prior report described the same magnitude as favourable. The sign there was reversed; the magnitude is small either way.
- **All-time order ledger:** 113 orders, 66 filled (49 buys, 17 sells), 47 expired (36 buys, 11 sells). No cancelled orders and no open orders.

### Exposure and stop risk — marks read at 07:13–07:15 UTC

| Stock (ticker) | Weight of NAV | Price above frozen stop | Unrealised P&L |
| -------------: | ------------: | ----------------------: | -------------: |
|        8 (YAZ) |    **24.03%** |               **0.33%** |      −$233.86M |
|       13 (TCP) |    **23.90%** |                   1.20% |       −$42.20M |
|        5 (IOU) |    **20.98%** |                   0.74% |       −$69.07M |
|       14 (IIL) |    **20.27%** |                   1.91% |       +$10.59M |
|        2 (TCI) |         5.72% |                   1.14% |        +$1.49M |
|        6 (GRN) |         3.56% |                   3.55% |       +$30.47M |
|       33 (CBD) |         1.52% |                   2.31% |        +$2.64M |
|       34 (LOS) |         0.02% |                   2.03% |        −$0.00M |

- **Top four = 89.18%** (previous check 93.83%), top three = 68.91%, top five = 94.90%. The largest name is YAZ at about 24.0%, leaving roughly two percentage points of headroom to the 26% per-name cap. This is the policy working as intended: 100% equity with a 26% per-name cap and no position-count cap necessarily produces a roughly four-name book, and the always-on top-up restores strong names to about 24% confidence targets. The rule is doing what it was designed to do; whether to run a more diversified shape is a separate policy preference.
- **If every frozen stop filled at its stop price, the aggregate shortfall from current marks would be $730.6M, or 1.12% of NAV.** Gaps or slippage could make the realised figure worse. YAZ is the immediate watch: at 50.47 against a stop of 50.3034, an ordinary 0.33% move triggers its stop. TCP (1.20%) and TCI (1.14%) are the next closest.
- Engine policy is **100% equity, 26% per-name cap, 0% cash reserve**. Cash is actually 0.00057% of NAV.
- Latest engine risk state: **entries allowed**, size scale 1, no pause reasons or cooldowns. Engine-reported drawdown is −0.366% and daily return −0.097%, far from the 10% de-risk / 20% halt and 5% daily halt.

### Engine, operations and obligations

- **Last 24 h through the 07:14 snapshot: 1,435 completed runs of 1,440 expected minutes, 0 errors**, average 49.2 ms / max 230 ms, average data age 0.42 s / max 19 s, 35 stocks scored each run. There were nine recommendations in the window; all filled.
- **Five consecutive missing minutes: 30 Dec 16:23–16:27 UTC**, caused by provider maintenance (operator-confirmed). Next run was 16:28:30 UTC, then the normal :01 cadence resumed. It was the only gap in the 24-hour window and no order was generated inside it. The health endpoints returned green in the later checks and still report `attentionNeeded: false`.
- Latest run 07:14:01 UTC: completed, 37 ms, 1-second-old data, 35 stocks, 0 recommendations. Latest market pull updated all 35 stocks at 07:14:00 UTC.
- **Nothing open:** 0 open orders; 0 open reconciliation issues (nothing new since 29 Dec; nine unmatched buys remain ignored, unchanged); 0 withdrawal requests; 0 payout obligations.
- All four investors are monthly + reinvest; no distributions paid. The next scheduled payout is the operator's on **1 Jan 2027**; the other three are due **1 Feb 2027**.
- API, worker and bot all return `status: ok`, `attentionNeeded: false`; all three containers are healthy on **`sha-1352274`**, started **30 Dec 21:53 UTC**, with no restart since. During the deploy window every engine minute still completed.

### Deployment note

The 30 Dec deployment contains commit `511727e` (create the engine-run row before the cycle's orders, then update it with the outcome) and `1352274` (capital-ledger integrity constraints and FK indexes). The new path had its first real exercise in the 23:03–23:09 buying cycle: nine orders were created and filled without an error, and no service has restarted since. There is no evidence of a regression from either change.

---

## ML shadow layer

`ml_enabled = false` was confirmed directly from `capital_book_configs`; the live book's ML settings are unchanged. The separate 31 Dec ML report has the full detail: the active model has **116 predictions and 0 evaluated outcomes** (first outcome due 8 Jan 00:00 UTC), while the 34 evaluated outcomes all belong to the retired model. **Keep ML off.** No live evidence exists for the active model yet, and the retirement/retrain gates should remain in place.

---

## Recommendations (priority order)

1. **Do not change the strategy or risk settings today.** The book is healthy and inside its rules; this is a fair result, not a failure. Keep `ml_enabled = false`.
2. **Treat YAZ as an immediate operational watch.** At just 0.33% above its frozen stop, it can trigger soon. Make sure sell alerts reach the operator and are accepted promptly; do not override or widen the frozen stop by hand.
3. **Fix the sell-acceptance tail.** Four expired SYM sell orders cost 3h19m from first signal to actual exit. Set an explicit acceptance SLA and escalation path (or a separate on-call responder) so a stop can be enforced when the operator is unavailable. This matters more now that YAZ is near its stop.
4. **No incident action on the 30 Dec engine gap:** it was provider maintenance, and no order was missed. A missing-run alert is still useful for distinguishing planned outages from real failures, but it is not a finding against the book.
5. **Treat the top-four concentration as policy, not a warning.** 89.18% is the expected output of the 100% / 26% / always-top-up design; do not change it on the strength of this report. If you want a more diversified shape, that is a deliberate rule change (for example an aggregate cap), not an engine fault. Separately, 68.9% of capital now comes from one investor; that balance-sheet concentration is worth a stress test while the book is fully invested.
6. **Leave the deployment and accounting alone.** The $8B deposit cash bridge reconciles exactly, all nine buys linked to completed runs, and there is no open reconciliation or obligation.

## Bottom line

The live book is **operationally healthy**: the five-minute gap was provider maintenance with no missed order, and the risk controls are holding. Performance has cooled: the unit price is slightly down since the last check and the book is modestly below its deposits, but the drawdown is under 0.4% and no rule or accounting control has failed. The 89% top-four weight is the rule's intended shape, not a finding. **That is fair, not bad — but not yet good enough to call a proven live edge.**
