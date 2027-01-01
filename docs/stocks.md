# Blasted Stocks

Managed Torn City stock trading fund. Code prefix: `capital`. Host: `stocks.blasted-labs.tech`. The existing `/stocks` dashboard page is unrelated (market alerts).

## Surfaces

- `/` — public fund page for the live book: the **unit price**, completed trades with their realized return, the closed positions and the fee schedule. A CAGR hero with the unit price and since-first-fill return beneath it, a Growth of $1 chart and a Fund pulse rail (growth since first fill, max drawdown, Sharpe, Calmar), each with a plain-language tooltip (the unit price series starting at $1.00; Minute 24h / Hourly 30d / Daily tabs, Hourly by default, with a persisted **Details** toggle that overlays a moving average, blue-toned high/low markers and a drawdown strip). The main chart and drawdown strip share one selection (`syncId`), so hovering or dragging on either selects the same point in both; the drawdown strip reserves the main chart's y-axis gutter with its margin so its plot starts at the same left edge. Below the `sm` breakpoint the closed-positions and investors tables render as two-line lists (ticker tag first, long names truncated, figures on a second line) instead of horizontally scrolling tables, and both charts use numeric time axes with thinned short ticks so the full range fits the viewport without scrolling or squashing. Sharpe and Calmar are toned from their bands, and Calmar shows a dash until max drawdown reaches `CAPITAL_CALMAR_MIN_DRAWDOWN_PCT` (0.5%). The selected chart granularity and Details toggle persist in `localStorage`; help tips open as viewport-clamped tap popovers, and chart tooltips follow touch drag (touch start is bridged to hover so a tap also opens one). Recent trades are no longer shown on the public page, and the former `/v2/capital/public/trades` endpoint has been removed. The retired `/paper` link redirects here. The shareable card at `https://stocks.blasted-labs.tech/card.png` (or `/card.svg`, `?theme=dark|light`) on the stocks host, with the canonical API paths `/v2/capital/public/card.png|svg` as the origin, mirrors the fund page: a CAGR hero with the unit price and since-first-fill return beneath it on the left, the same Fund pulse 2x2 rail (Growth since first fill, max drawdown, Sharpe, Calmar with its plain-language hints and band tones) on the right, and below that the illustrative $1B principal projection numbers (one-year value, implied monthly gain, five-year path and a not-a-forecast caveat) with no graph — never cash figures. The day-count pill and investor count remain. The PNG is rasterised at 3× (3000×2100) for a crisp embed. The generated risks and terms image at `https://stocks.blasted-labs.tech/terms.png` (or `/terms` and `/terms.svg` for the SVG; canonical `/v2/capital/public/terms.*`) is rendered from the live config: first-deposit minimum, cadence payout fees, flat withdrawal fee, exit fee and the withdrawal-quote lock are read from the same values the API enforces. SVG and PNG revalidate every load (`no-cache` plus an ETag hashed from the rendered SVG) and the rendered SVG is memoized in-process for 30s; forums that cache hotlinked images still need a changing `?v=` query to refetch. Forums and Discord should embed the PNG, since neither renders SVG inline. The high-resolution (1800×300) forum signature is at `https://stocks.blasted-labs.tech/forum-sig` (also `/forum-sig.png`), served from `web/shared-assets/forum-sig.png` with ETag revalidation.

Public disclosure is **rates only**, a fixed policy in code rather than a setting: unit price, returns, drawdown, Sharpe/Calmar, percentages and the fee schedule are shown, but AUM, invested capital, cash, position sizes/cost basis/stops and targets, per-lot dollars, trade notionals and per-position P/L charts are withheld. The public book publishes **only completed trades**: open positions and entry fills are never shown. A trade appears once its position has fully closed and the closing fill is older than 24 hours; all active funded live investors (operator, personal and faction) are listed anonymously by return only, with names, contacts and payout settings withheld; the "Closed positions" section shows realized return as a percentage of total buy cost, the public overview's `trades` payload contains only those closing fills, and the P/L history endpoint serves closed terms only. The page states this in plain language. Paper is an internal fixture and keeps full disclosure. There is no public entry/exit signal registration — shipping the live order flow as a subscription would both erase the delayed-disclosure protection and, as an automated trading service, run against Torn's automation rules.

- `/portfolio` — Discord-authenticated investor view: lots, payouts, withdrawals, and personal alert preferences (payout notices and total-return milestones, both on by default). One account can hold several portfolios at once — personal lots, a faction it administers, an operator position — and a portfolio selector switches between them; the lots, payout history, withdrawal form and alert preferences all follow the selection. Personal alerts link back here. A **Send test alert** button DMs the signed-in user through the same path real alerts use, so anyone can check the bot can reach them. Below `sm` the payout history renders as two-line list rows (status + due date, gross/fee/net) instead of a scrolling table, matching the public page. The fund-performance chart pins the viewer's first deposit ("You started") and later deposits as dated markers.
- `/desk` — owner/admin desk for the live book. It carries everything the public page withholds: cash/deployed/portfolio/retained-fee cards, the eight public performance cards, the shareable card links, a Fund pulse card with a **Profit** field (book value minus active invested principal, excluding distributions, matching the daily book digest), a Growth of $1 chart (Minute/Hourly/Daily, fed by `/v2/capital/admin/:book/performance`, same Details toggle), open positions (sorted closest-first by percent move to the adaptive z-exit) with frozen stops/targets and an expandable unrealized P/L chart (`/v2/capital/admin/:book/positions/:stockId/pnl-history`, unfiltered and open-term aware, unlike the public endpoint; it replays top-up buys into the weighted-average cost and shows that as Avg cost), closed positions, the full investor table (principal, value, profit, XIRR plus cadence/payout controls), investor creation (including faction investors with any number of full-access contacts), contact management, deposits, payouts and withdrawals. Investor and contact forms ask only for Torn/faction IDs; display names are resolved from Torn (falling back to ID labels), and contacts require a Torn ID. The Open orders card (accept/cancel actions and their API endpoints) and Settings card (and its save endpoint) were removed; the fee schedule is shown read-only under "How the fund works". Below `sm` the positions, investors, closed-positions and recent-trades tables render as multi-line lists (the closed-position list keeps ticker/name, return, dates, exit and realized P/L on separate wrapping rows). The retired `/desk/paper` link redirects here.

The app lives in `web/stocks`. The API serves it by `Host` header from `services/api/src/middleware/static-spa.ts`; DNS/TLS for the subdomain is an external deployment prerequisite. Only Vite's content-hashed `/assets/*` files are cached immutably; root files such as favicons revalidate. The favicon links carry a `?v=` query so the new Blasted Stocks icons bypass the old Cloudflare-cached Sentinel `/favicon.ico`; bump the query when those icons change.

The public and desk surfaces stay live over `/api/ws/capital` (`view=public|portfolio|admin`, `book=live`). The paper book exists only as an internal test fixture (`NODE_ENV=test`): production no longer seeds, schedules, or serves it and rejects `book=paper`. The socket pushes a fresh snapshot every 10 seconds and on connect; the page header shows the connection state and last-updated time, so there is no refresh button. The initial REST load remains the fallback when the socket is reconnecting.

### In Blasted's Script

The personal script's Stocks tab is the personal BB income view. Fund statistics are not duplicated there; the toolbar links out to the Blasted Stocks website. The Blocks to Buy table's **vs fund (eff.)** column fetches only what the comparison needs through the personal-key-authenticated `GET /v2/system/stocks-ledger/blasted-stocks-cagr` (the capital route's origin allowlist rejects userscript requests): the live unit-price CAGR. It reduces both sides to an effective annual return on the same capital: a block's simple income yield compounds at its payout frequency, and the fund's gross unit-price CAGR is used directly because operator lots are fee-free and fees charged to other investors are reinvested into the operator's fee lot. It uses the block's whole cost, not Next-to-Buy; Next-to-Buy remains an explicit sort/filter option only.

The personal portfolio endpoint separates the personal sleeve from the fund. It subtracts the live fund's open share counts (`capital_positions`) from Torn's account-wide holdings, drops the stock fills the fund book matched (`capital_fills.source_log_id`) from the personal event replay, rescales split/merge share totals and dividend payouts to the personal share fraction, and reports the surviving personal-only invested, market value, term ROI, forward income and holdings list.

## Data and accounting

- `capital_books` + `capital_book_configs`: live/paper books and typed settings.
- `capital_investors`, `capital_investor_contacts`, `capital_investments`: one **lot per deposit**; multiple deposits are expected. Cadence (`frequency`) and profit handling (`payout_mode`, `cash` or `reinvest`) are investor-level settings; every new lot inherits them. Payout-mode changes apply to active lots immediately. A cadence change applies to new lots immediately, while each active lot keeps the cadence recorded on it until its current payout period settles and then adopts the investor's current cadence. Every book has exactly one `operator` investor (created automatically) that represents the owner's character: it can take deposits like any investor, and every fee is reinvested into its dedicated fee lot. Live investors are `user`/`faction`/`operator`; users and operators require a Torn ID, factions require a faction ID. Paper investors are `test`, plus the seeded `operator`. A faction investor's people are `capital_investor_contacts`: every added contact has full access to that faction portfolio and is a recipient for its notices. There is no contact role. One person can be linked to several investors, so `/portfolio` lists every portfolio they can see, personal first.
- `capital_transactions`: append-only signed cash ledger; `capital_positions` is a rebuildable materialized view. Append-only is enforced in Postgres for the live book (UPDATE/DELETE/TRUNCATE triggers, migration 0121); corrections are compensating rows, and paper stays mutable for test resets. `capital_audit_log` has the same live guard.
- `capital_orders`, `capital_fills`, `capital_order_outcomes`: recommendations, execution, and variance. A fill's `occurred_at` is the actual Torn trade time from the log — also when an unmatched buy is later recorded as a fund trade from Discord — while `recorded_at` is when the worker booked it. A delayed forward poll therefore cannot shift the trade date shown in the public desk lists, and the order's `generated_at` (alert time) stays a separate field.
- `capital_payout_obligations`, `capital_withdrawal_requests`: profit distributions and capital exits. `capital_withdrawal_quotes` stores the 15-minute locked quote that a request consumes (amounts, fees, rounding and expiry).
- `capital_payment_intents`: reference-coded money-transfer verification.
- `capital_nav_snapshots`: public/admin charts.
- `capital_market_latest`, `capital_market_candles`: global Torn price data.
- `capital_reconciliation_issues`, `capital_access`, `capital_alert_subscriptions` (per-recipient notification switches), `capital_alert_delivery` (last DM result per recipient), `capital_audit_log`.

NAV is `(cash + positions at last price) / units`, shown to clients as the **unit price**. Because deposits and withdrawals issue/redeem units at the prevailing NAV, unit price is flow-insensitive and behaves like a time-weighted return per unit. A deposit issues units at the pre-deposit NAV. Payouts distribute NAV gains above a lot's high-water mark and charge the cadence fee. A `cash` lot redeems units for the net cash paid; a `reinvest` lot compounds the net payout back into the lot (principal rises, the fee is booked to the owner, and no in-game transfer is needed). Cash payouts are rounded **down** to whole dollars because Torn transfers cannot carry cents: the obligation stores the sub-dollar `roundingAmount` separately, settlement leaves it in the investor's lot as `roundingCarry`, and the next payout adds that carry before rounding (so small remainders accumulate and can round up a dollar). The payout identity is `gross = fee + rounding + net`. For withdrawals the sub-dollar remainder is kept in the investor's lot as extra units rather than going to the operator.

Performance and exit fees are booked as `fee`/`exit_fee` cash rows, then immediately reinvested into the operator's fee lot at the current NAV. The reinvestment is a matching positive `reinvest` row plus units issued to the operator, so the fund keeps the cash and the owner's capital compounds; the desk's **Retained fees** card still reports the lifetime fee amount. Operator lots are fee-free: scheduled payouts (cash or reinvest) never book a performance fee, and operator withdrawals waive the performance and exit fees. A `reinvest` investor lot still compounds its net payout automatically; switch the investor to `cash` if you want every payout to be a manual transfer.

**Returns.** The public **Growth since inception** card is the unit-price return, `(unit price − 1.00) / 1.00`, anchored at par, not the first snapshot (the daily bucket is overwritten all day). The Growth of $1 chart likewise starts at the first opened position — the bucket containing the first buy fill — rather than at book creation, so pre-trading snapshots sitting flat at par do not pad the plot and make the early series look stabler than it was. Its tabs are Minute (trailing 24 hours of the minute snapshots `stocks:alerts` records), Hourly (trailing 30 days, the default) and Daily (anchored at the first fill); Minute and Hourly are windowed rather than anchored at inception. It measures the unit price only: cash distributions paid to investors are not included, and it is not any individual investor's ROI (which depends on their purchase price and payouts). The **CAGR** card compounds that unit price: `(unit price)^(365/days) − 1`. It is derived from unit price, so deposits and withdrawals do not distort it. It is shown from the first day. Days running and the CAGR denominator are whole UTC accounting days from the first buy fill; they roll at 00:00 UTC and do not depend on the time of day the first fill happened. The daily digest uses the same first-fill anchor. The **max drawdown** card is the worst peak-to-trough fall of the same unit-price series, so it is a strategy drawdown and not an artefact of deposits. **Sharpe** is the mean daily unit-price return over its standard deviation, annualized by `sqrt(365)` with a zero risk-free rate (Torn has no meaningful risk-free instrument), and **Calmar** is CAGR ÷ max drawdown; both are indicative. The KPI bands are calibrated to the 5.5-year ladder backtest stored at `docs/backtests/2026-12-18-capital-ladder.md`: CAGR <10 / 10–15 / 15–20 / >20%, Sharpe <3 / 3–4.5 / 4.5–6 / >6 and Calmar <5 / 5–10 / 10–15 / >15 for weak/decent/good/excellent. The tone only turns green from "good" upward and is band-based. The corrected live no-cap replay scored 19.88% CAGR / 5.60 Sharpe / 1.28% max drawdown (≈15.5 Calmar); the equal-weight index has a Sharpe of ~3.5. Investor figures now carry a real **XIRR** built from the append-only ledger: deposits are negative flows, cash payouts and withdrawals positive, and the lot's marked value the terminal flow, with reinvestments and fees excluded as internal transfers. Lots without ledger history fall back to the linear "simple annualized" figure, which is labelled as such.

Payout dates are shared per cadence: daily at 00:00 UTC, weekly Monday 00:00 UTC, monthly on the 1st at 00:00 UTC. New deposits and post-payout rescheduling use the same aligned calendar; migration `0074` backfilled existing active lots. A period must accrue at least half a cadence before it can settle (`MIN_PAYOUT_ACCRUAL_FRACTION`), so a deposit made just before a boundary rolls to the following boundary instead of paying a stub period — the batch itself is unchanged. Set the fraction to `1` for a strict one-full-period rule. The accounting worker re-checks eligibility from each lot's accrual start before it pays, so a stale stored `next_payout_at` (for example a lot created before this rule) reschedules instead of paying a stub. Changing an investor's cadence does not rewrite an open period: each lot keeps its recorded cadence, its fee rate for that period, and its already-scheduled payout boundary. When the period settles (cash payout paid, paper payout auto-paid, or a no-profit close), the lot adopts the investor's current cadence and its `next_payout_at` is computed under that cadence. New deposits after the change use the new cadence immediately. This prevents profit accrued under one cadence being settled at another cadence's rate.

New-investor entry is open, with no dated gate: the desk can record a deposit for any investor at any time, including a new investor's first, and the terms image says entry is open. The first live-book deposit must be at least 1,000,000,000; once an investor has any lot, later deposits can be any positive amount (paper stays a small-number test fixture, and the operator is exempt). Withdrawals are quoted first. A quote is stored for 15 minutes (the UI counts it down); the request consumes that exact snapshot instead of re-quoting at the current NAV, and an expired or already-used quote is rejected. A requested amount above the lot's available value is rejected rather than silently clamped. Scheduled payouts keep the cadence performance fee (daily 25% / weekly 15% / monthly 5% of profit). Withdrawals instead use one flat `withdrawalPerformanceFeeBps` (default 1000 = 10% of the positive profit portion), independent of the investor's cadence. In both cases the fee applies only to profit and is waived on a loss, with an optional exit fee (default 0; the quote only shows the row when it is non-zero). Net cash is rounded down to whole dollars because Torn transfers cannot carry cents; the sub-dollar remainder stays in the investor's lot. Liquidity shortfalls queue the request internally, and the investor-facing quote does not expose the queue mechanics. The desk and portfolio keep an open withdrawal quote and its form values in `sessionStorage`, so a reload resumes the same quote and its original 15-minute expiry instead of silently issuing a fresh one; the quote is consumed or cleared when the request is submitted or the form changes.

## Workers

- `stocks:engine` — every 60s: `/torn/stocks`, 1m/5m/60m candles, share-level signals, recommendations, one rotating detail refresh per cycle. The internal paper book auto-fills only while its `engine_enabled` is on; it is off in production.
- `stocks:history` — hourly check that seeds missing stock history once on a fresh deploy, then idles. Disable with `CAPITAL_AUTO_BACKFILL=false`.
- `stocks:ml` — hourly: fills realized return and barrier outcome for shadow ML predictions. Never trades, never trains.
- `stocks:ml_health` — hourly: scores the active shadow model on its own evaluated predictions and auto-disables `ml_enabled` on IC, calibration, shadow-drawdown or live-vs-backtest drift, with an owner alert and audit row. It never enables ML.
- `stocks:alpha_reestimate` — quarterly (01 Jan/Apr/Jul/Oct 03:47 UTC, plus boot catch-up): re-runs the path-consistent reversal backtest over two adjacent 12-month windows, stores the full estimate in `capital_rule_reestimates`, and moves `reversal_entry_sigma` / `reversal_exit_sigma` only when a pre-registered candidate clears the both-window CAGR, Sharpe and max-drawdown gates. The change is CAS-guarded and audited; decay alerts go to the owner. Disable with `CAPITAL_AUTO_ALPHA_REESTIMATE=false`.
- `stocks:accounting` — every 5 minutes: payout obligations, payment intents, hourly/daily NAV snapshots, recommendation outcomes (1d/5d/20d) and the daily 1-minute-candle retention sweep.
- `stocks:alerts` — every minute: records a minute NAV snapshot for the live book (kept 7 days; these feed the public unit-price chart's Minute (24h) tab) and emits unit-price insights — new highs/lows, 1h/1d moves, since-inception return milestones, drawdowns from peak and idle cash/concentration (the 3h hourly trend-streak alert was removed). It also runs the personal-alert pass in `services/worker/src/handlers/stocks/personal-alerts.ts`: payout due/paid notices and per-investor total-return milestone crossings. Thresholds and cooldowns are code-level policy; cooldowns persist in `worker_state` so a restart does not replay alerts. Alerts obey the live book's `alertsEnabled` setting and each recipient's `capital_alert_subscriptions` row.
- `stocks:daily_digest` — fixed 07:00 UTC daily live-book digest. Runs only on its cron tick (never at boot) and dedupes with a persisted 24h cooldown, so a redeploy or manual trigger cannot send a second digest for the same day.
- `stocks:monthly_report` — 08:00 UTC on the 2nd: builds the last complete calendar month and DMs the owner one forum-ready PNG, `blasted-stocks-monthly-YYYY-MM.png`. Firing on the 2nd puts every closed term from the month past the public 24-hour disclosure delay. The image covers the month's unit-price return, best/worst day, positive days, month drawdown, a daily-close curve, a six-month return strip, since-inception return/CAGR/max drawdown/Sharpe/Calmar, the month's closed trades (return on total buy cost, newest first, capped at 8 rows on the image), investor accounts, and the live fee schedule. It is public-safe by construction — no cash, AUM, position sizes, open positions or target weights — and is deduped per reported month through the persisted `capital:alerts` state, so restarts and manual triggers cannot send it twice. Trigger it by hand with `bun run trigger stocks:monthly_report`. The renderer lives in the bot (`capital-monthly-report.ts`); the worker only computes the payload.
- `stocks:reconcile` — every 5 minutes: live account position/cash sanity, plus internal ledger invariants (unit conservation, dangling ledger references, payout arithmetic, negative positions). A breach opens a `capital_*_invariant` issue and auto-resolves when the check passes again.
- `stocks:payments` — event-driven `4810`/`4800` money-log matching, plus completed trades (`4430`) paired with their `4440`/`4441` money lines. Incoming transfers are never turned into reconciliation issues or owner alerts: the desk-recorded deposit is the source of truth. Only an unmatched outgoing payment to a known investor or contact raises an issue and alert.
- `capitalFills` subscriber — event-driven stock-log matching, unmatched-buy decisions.

Market data uses the Subversive key pool in parallel (`pool-key-request.ts`); account-specific calls use the personal key. `TORN_API_KEY` is a last-resort fallback only when the pool is empty.

## Market data

The scheduler owns collection: every 60s poll records a 1-minute tick plus the 5m/60m/1d aggregates, and the rotating detail call also feeds its one-minute history. The daily bar matters: the reversal signal is built on daily features, and the old engine never updated `interval_minutes = 1440`, so the newest daily bar froze at the backfill date. `capitalHistoryReadiness` now treats a daily bar older than 48h as not ready and refills it. Torn itself exposes only the last 60 one-minute points, so a fresh install starts empty. History is stored in Postgres (`capital_market_candles`), not process memory, so a restart keeps every bar already written. A missed tick is repaired too: each engine cycle checks its last-60-minute minute buckets and, if any are missing, re-reads Torn's detail history for only the affected stocks (with a 5-minute retry cooldown) so the 1m/5m/60m bars are restored. The hourly history worker also compares recent-window density (48h of minutes, 30 days of hours, 365 days of daily bars) against the expected bucket count even when span-based readiness is green, and fills holes from the tornsy mirror with `onConflictDoNothing`, leaving scheduler-written candles untouched.

The `stocks:history` worker seeds it automatically on boot, 15 seconds after
start (it does not wait for the next `:17` tick): daily and hourly full history
plus one week of minutes, from the public tornsy.com mirror
(minute OHLC back to the 2021 launch). It validates every stock against Torn's
own `chart.performance` all-time high/low, writes in resumable chunks, and goes
quiet once coverage is ready. After the init the mirror is only used to repair
recent holes; the scheduler is the source of truth.

Readiness (>= 30 stocks, 365 daily days, 60 hourly days, fresh minutes) is
recomputed hour by hour; the recent-window repair above catches short gaps, but
holes older than its window need the full-history audit. That command scans
from each stock's first stored bar to the last complete expected bucket,
reports every missing range, and with `--apply` fills it from tornsy without
overwriting scheduler-written candles:

```bash
bun run stocks:history:gaps                 # read-only audit
bun run stocks:history:gaps --apply         # repair what the mirror can supply
bun run stocks:history:gaps --intervals=m1 --apply
bun run capital:ml:audit                    # coverage + label readiness
```

The mirror can still lack a minute if Torn itself was down then; those holes
are reported but cannot be reconstructed. See
[the ML research assessment](stocks-ml-research.md) for the data audit.

## Signal modes

`capital_book_configs.signal_mode` selects the alpha:

- `reversal` (default) — buys names stretched **1.25σ or more** below their 20-period daily mean, weighted by shares-outstanding inflow. The 1.25σ floor was set on 14 Nov from the path-consistent backtest: 18.3% CAGR / Sharpe 5.6 / 1.05% max DD, versus 17.9% / 5.5 / 1.17% at −1σ, and it excludes the marginal names that sat exactly on the old boundary. The thesis exit is the z-score recovering to **+1σ** (upper band), not merely back to the mean: stopping at the mean capped the win at ~0.3–1.4% against a 4% stop. This is the mode the 5.5-year study supports (docs/stocks-ml-research.md).
- `momentum` — the original trend-following score (EMA20/50, RSI, relative strength). Kept so the two can be compared on the paper book.

Both use the same risk overlay; only the entry score and the thesis exit differ.

### Scoring

The reversal score is `0.50 × stretch + 0.25 × flow + 0.20 × risk + 0.05 × regime`.

- **Flow** is the 7-day shares-outstanding change (the study's strongest
  predictor, IC +0.116) on a ±1% band. It still saturates for most candidates —
  Torn issuance moves in whole percent — so it acts as an outflow filter.
- **Risk** is 100 at ≤10% annualised volatility, falling to 0 at 60%. Most Torn
  names sit under 10%, so this is a low-vol gate.

The stretch term therefore dominates the ranking. That was measured, not
assumed: widening flow to ±5% or switching risk to ATR% (both tried on the older
close-only replay) cut that replay from 15.6% to 10.9% CAGR and Sharpe from 4.9
to 4.3. Those two component experiments predate the path-consistent rebuild, so
treat the absolute numbers as indicative and re-measure before relying on them.
The saturation is deliberate until a genuinely different component (not a
rescaled linear one) is validated. Confidence sizing still uses the score, so
the six buy candidates that used to receive an identical 12.5% now receive
10.5–11.1%.

### Sizing and the exit ladder

Two units are easy to conflate and worth stating plainly:

- **z-score** is `(price − SMA20) / σ20` over the last 20 daily closes. It is a volatility-normalised distance from the stock's own recent mean, not a percentage move: a quiet stock can be 1.25σ below its mean at −0.8%, a noisy one at −6%. The engine buys at z ≤ −1.25 and exits at z ≥ +1.
- **R** is the initial risk per share, `entry price − frozen stop price`. It is not a fixed 2% target. Because the stop is `clamp(2.5 × ATR, 2%, 2.5%)` and Torn's daily ATR is ~0.55%, 2.5 × ATR ≈ 1.4% is below the floor, so the 2% floor binds for most names — hence 1R ≈ 2% of the entry price, +2R ≈ +4%, and −1R is the stop. An 8.7–26% NAV position risks roughly 0.17–0.65% of the fund at a 2–2.5% stop. The 0.75% `risk_per_trade_pct` therefore rarely binds at the 26% per-name cap; top-ups draw from the same cumulative per-position budget.

Position count and per-name weight are **code-level policy**, not dashboard
settings (`packages/utils/src/capital-policy.ts`):

- **No position-count cap; 100% equity, 26% per-name cap.** No cash reserve is
  held beyond unpaid payouts, so the book runs roughly four
  concentrated names. A held name can be **topped up** whenever its weight is
  at least 1 percentage point of NAV below its confidence target (8.7–26%);
  the entry signal is no longer required for the top-up. An open buy or sell
  order blocks it, scaled-out or unplanned positions are skipped, and added
  shares keep the original entry, stop, target and scale-out state. The old
  7–12 slot ladder grew slots with NAV only until 12; a deposit then stayed in
  cash and triggered the idle-cash alert. The 12%/85% policy that replaced it
  is the baseline in the backtests; the top-up is what lets a larger cap
  actually be used.
  The corrected prod-candle replay (35 stocks, 70,626 daily bars through
  2026-12-19, at the prod entry threshold of −1.25σ, with the cumulative risk
  budget enforced) puts the earlier
  12%/85% variant at 19.88% CAGR / 5.60 Sharpe / 1.28% max drawdown / 78.7%
  win / +0.44R over 2,169 trades at 72.2% average deployment. The current
  26%/100%/always-top-up, 0.75%-risk policy is **30.62% CAGR / 5.04 Sharpe /
  2.64% max drawdown / 80.95% win / +0.62R over 903 exits at 83.7% average
  deployment** _in sample_. Out of sample (starting 2024-01-01) it is 17.76%
  versus the old baseline's 12.10% (drawdown 1.32% vs 0.90%); from 2025 it
  is 17.41% vs 11.88%. The 30% headline is full-sample, not a promise. Details:
  `docs/backtests/2026-12-19-capital-growth.md`.
- The per-name cap is the hard 26%. Confidence sizing derives its base from
  that cap (17.33%), so the strongest signal reaches the cap and a weak one
  uses a third of it.
- Entry stop = `clamp(2.5 × ATR, 2%, 2.5%)`. Torn daily ATR is ~0.55%, so the 2%
  floor binds for most names. The stop, target and **initial risk are frozen on
  the position at entry** (`capital_positions.stop_price/target_price/entry_price`);
  the engine never recomputes the stop from today's ATR. That keeps R stable:
  ATR moves widen the trail, not the risk budget.
- First third off at **+1R**, full exit at the stored **+2R target**. The order's
  `target_price` is now an exit the engine actually takes.
- The trailing stop uses the **since-entry high-water mark** (`peak_price`),
  updated every cycle. It is separate from the hard stop. The old code derived a
  "peak" from the 30-day high, which could be a pre-entry price and trigger a
  trail on a position that never made a new high.
- Time stop after 20 days without +1R.
- Confidence sizing: `0.5 + score/100` → 0.5–1.5× on a base of `per-name cap / 1.5`
  (17.33% when the cap is 26%). The entry floor is 65, so the _effective_ range is
  1.15–1.5× of that base, not the full 0.5–1.5× it implies at score 0.
  Rescaling over 65–100 was tested and rejected: it cuts deployment to ~40% of
  NAV and CAGR from 18.3% to 10.5% because the low-score names it halves are
  still profitable.
- The thesis (z-score) exit is **not** gated behind +1R. Gating it was tested:
  average R rises from +0.49 to +0.63, but CAGR falls from 18.3% to 16.0% and
  the 20-day time stops go from 121 to 372. The early z-exit is where the
  mean-reversion edge is realised. `CAPITAL_EXIT.zExitMinR` remains as a knob
  for future testing; production keeps it at 0.

The exact ladder is replayed by `bun run scripts/capital-ladder-backtest.ts`
(read-only, local daily candles). The replay is **path-consistent**: every exit
level is compared on the same bar (open → stop → each upside level in ascending
price order → close for trail/time), because the engine checks the whole ladder
on the same 60-second path. The earlier version checked the +2R target against
the daily high but the z-exit only against the close, and it leaked the final
20-day mean/σ into every historical bar. On 2021-2026 data the current ladder
(entry −1.25σ) returns **18.3% CAGR / Sharpe 5.6 / max drawdown 1.05% / 79.5%
wins / +0.50R average / 10-day hold**, versus 18.9% / 4.9 / 1.6% / 79.2% /
+0.13R for the legacy 4%-stop, mean-exit ladder. The legacy configuration
deploys more (72% vs 60%) but earns a quarter of the R per trade.

### Risk overlay (enforced, not cosmetic)

`stocks:engine` reads every risk setting:

- `stale_data_seconds` — new entries pause when the last market tick is older
  than the limit or the fetch failed. Exits still run against the last known
  price, so a stop or trail is never switched off by an outage.
- `stop_cooldown_days` — a name stopped out inside the window is not re-bought,
  however oversold it still screens.
- `daily_loss_halt_pct` — entries pause when the unit price is down that much
  since the UTC day's last snapshot.
- `drawdown_derisk_pct` / `drawdown_halt_pct` — new entries are halved at the
  de-risk threshold and paused at the halt. Drawdown uses the unit price, so
  deposits and withdrawals do not look like performance.
- `regime_sma_days` — an equal-weight index of the stored daily closes is
  compared with its N-day SMA. The previous code used the median 30-day return
  and ignored the setting.

The current overlay state is exposed on the desk (`engine.risk`); there is no risk-overlay editing card on the desk. A pause/resume transition sends a Discord risk alert.

### Data and order safety

- Every market poll compares each print with the last accepted price. A move above **25%** in one cycle is treated as a corrupt tick: the stock is skipped for entries, exits use the last accepted quote, the run is marked degraded, and the owner gets a throttled risk alert.
- Sell orders past `expires_at` are marked `expired` at the start of each book cycle. Buy recommendations are revalidated every cycle instead of lapsing on a clock: while the entry screen still passes at the current price and the price is under the order's ceiling (and above its stop), the order's expiry lease is rolled forward and its Discord alert is replaced with a current one. When the setup stops qualifying (`signal_ineligible`), the order is held for up to three consecutive engine checks before expiry while the lease keeps rolling; price and position invalidations (above the ceiling, at/below the stop, or a position already open) close immediately and replace the alert with a cancellation that states why. **Top-up buys are validated as add-ons:** the position must remain open and price must stay under the ceiling and above the stop, but an open position is expected and a fresh entry signal is not required; the order is cancelled if the position closes. Sell recommendations are revalidated the same way against the live exit decision (a liquidity sale stays open while the withdrawal or negative-cash need it funds is present): while a sell is still indicated the lease is rolled, and when the exit setup disappears (`exit_no_longer_indicated`) the order is held for up to three consecutive engine checks before expiry while the lease keeps rolling; hard invalidation closes immediately and replaces the alert with a cancellation. The stored expiry is only a dead-man switch for both sides: if the engine stops running, the order lapses instead of blocking that stock forever.
- **Cash safety:** open buy orders reserve their remaining notional at the order ceiling before anything new is sized, and each new order is sized with a 1% execution cushion, so a fill at its ceiling cannot spend more cash than was available and two recommendations cannot spend the same cash. If a fill still leaves the book's cash negative, the same liquidity-sale ranking (at-target first, weak score, smaller loss) raises enough to cover it and tags the sell `cash_overdraft`.
- Manual fills validate the order's book, stock and side, and a sell is clamped to the held shares. A manual over-sell can no longer book cash for shares the fund does not own.
- The engine cycle takes a PostgreSQL advisory lock, so the cron tick and the manual API trigger cannot run concurrently.

## ML shadow layer

The `stocks:ml:train` worker builds a meta-label dataset from the stored daily
candles (candidates filtered with the live book config, currently z <= -1.25σ
and score >= 65), enters at the next bar's open with a delay cost, labels with
`first_trim_r1_v2` (+2%/-2% over 20 days on daily high/low, stop-first on
same-bar ambiguity, 0.1% sale fee, timeout as a distinct outcome), and selects
an L2 logistic model with a **purged expanding walk-forward**: five folds, a
25-day embargo between train and test, and a final untouched 20% holdout used
once for the gates. Features, label, model family and the l2 grid are
pre-registered before the holdout is evaluated; selection uses the mean of
per-fold AUCs, not a pooled AUC that mixes calibration scales. It runs
on boot once history is ready (checked 10 minutes after start) and retrains when
the active model is older than 30 days and has at least 200 evaluated predictions
in the trailing 90 days — the same sample the health guard requires. A model with
too short a scored shadow record is held (logged, not rotated), because the
20-day label horizon means a 30-day retrain clock would otherwise replace it
before the guard could ever arm. `bun run capital:ml:train` remains for an immediate
run or an experiment (`--activate` to store it). Disable with
`CAPITAL_AUTO_ML_TRAIN=false`.

**Guard-sample precondition — do not remove this without a challenger flow.**
The health guard counts only the _currently active_ model's evaluated
predictions. A fresh model therefore starts at 0/200 and cannot be disabled
until it has earned a full sample. Two guards now make that safe:

- The trainer never rotates the active model while any operating book has
  `ml_enabled = true`; the worker log records the hold. To rotate, disable ML
  first and let the new active model accumulate its own 200 evaluated
  predictions in shadow.
- The engine only applies the ML blend/confidence veto once the active model
  has 200 evaluated predictions in the trailing 90 days. Enabling ML early
  leaves it shadow-only (and records an engine error) instead of creating a
  live model with an unarmed kill switch.

This is deliberately conservative. The planned replacement is a
champion/challenger path: log a challenger's shadow predictions alongside the
incumbent and promote only after the challenger's own 200-evaluation record
passes the guard gates. Tests: `services/worker/tests/stocks-ml-retrain.test.ts`
and `services/worker/tests/stocks-ml-apply-gate.test.ts`.

Baselines are replayed on the same holdout dates and costs: rule, model, simple
reversal, equal-weight and buy-and-hold. Every run reports net Sharpe, Sortino,
MaxDD, Calmar, hit rate, payoff, turnover, exposure, Brier/log loss, a bootstrap
95% CI on CAGR and Sharpe, deflated Sharpe and CSCV probability of backtest
overfitting. Each run is persisted in `capital_ml_runs` with its feature hash,
fold boundaries, hyperparameters, gates and metrics so it is reproducible. PBO
is marked unreliable below 40 blocks; with the current holdout it is a thin
sample and must not be read as evidence either way.

The same report includes diagnostics: per-fold rule/model/reversal backtests,
per-feature IC across folds and holdout, and top-5 candidate overlap. These are
research-only — the candidate regime-feature vector they use is deliberately
not part of the deployed feature spec, so the active model and shadow logging
are unaffected. Current finding: the model and rule pick almost the same names
(4.1/5 overlap) and the regime features show no usable IC, so further ranking
complexity is not the next move.

The report also contains a **`minConfidenceSweep`**: the holdout model arm
replayed at a grid of `ml_min_confidence` floors (plus holdout probability
quantiles), reporting candidates retained, blocks, CAGR, Sharpe and max drawdown
for each. It is research-only and never changes the live setting; it exists so a
floor can be chosen from evidence instead of picked in the config. The trainer's
model-vs-rule arm itself does not apply the floor.

A research-only HAR model on log realised volatility (5/20/60-day components)
and inverse-vol position sizing are also reported from the same run. Neither is
wired into the engine. On the local dataset the HAR R² is negative (though better
than the vol20 baseline), and vol-scaled sizing underperforms equal weight, so
there is no case for changing live sizing either.

The kill switch is configured by `ml_kill_switch_enabled` (default on); a breach
sets `ml_enabled = false`, stamps `ml_disabled_at`/`ml_disabled_reason`, writes an
audit row and sends a `risk` alert. Re-enabling is always a manual operator
decision. Health snapshots are kept in `capital_ml_health`.

The deterministic reversal alpha has its own automatic re-estimation, separate
from the ML overlay. Every quarter the `stocks:alpha_reestimate` worker replays
the same path-consistent ladder simulator as the research backtest on two
adjacent 12-month windows and compares the incumbent (`reversal_entry_sigma`
1.25, `reversal_exit_sigma` 1) with a small pre-registered grid of one-knob
changes. A candidate is applied only when it beats the incumbent by at least
20% CAGR in **both** windows, keeps at least the same Sharpe, does not worsen
max drawdown by more than 25%, and each window has at least 30 trades — the
stop/score/risk policy and the score weights are never auto-changed. A config
write is a compare-and-swap on `updated_at` (a concurrent operator edit wins),
commits with an audit row and the immutable estimate, and sends an owner alert.
Every run is stored as applied/held in `capital_rule_reestimates`, including
the candidate reasons; decay (latest-window CAGR ≤ 0, Sharpe < 0.5 or recent
CAGR less than half the prior year's) always sends an alert. The handler
self-guards on the latest row's age, so a restart cannot re-run inside the same
quarter. Disable with `CAPITAL_AUTO_ALPHA_REESTIMATE=false`.

Activation is safe by default: the engine computes a probability for every
reversal candidate and writes it to `capital_ml_predictions`, but does **not**
change orders until the book sets `ml_enabled = true`. `ml_weight` blends the
probability into the ranking, `ml_min_confidence` is the enable-time veto
(it is not applied to the model-vs-rule backtest), and
`ml_max_model_age_days` expires a stale model. The active model is ignored
automatically if its feature spec or label spec does not match the running code.

The current holdout slice gives AUC ~0.57 and passes calibration and
beats-base-rate on the local dataset, but the bootstrap CIs for rule and model
CAGR overlap heavily and the PBO estimate is too thin to trust. Do not enable
until the shadow period produces live outcomes and the edge survives those
uncertainty checks.

## Bot

No new slash commands. The bot receives `capital_alert` and `capital_personal_alert` bot-events queue messages. Every capital alert is delivered to Discord DMs — there is no channel-ID setting.

Paper trade and risk alerts are internal-test messages only: the paper book is retired in production, and its `alertsEnabled` mute drops every paper alert while trading, fills and accounting keep running in test environments. The **Send test alert** button on `/portfolio` proves the API → bot-events queue → bot → DM path for any Discord-linked user: kind `test` bypasses the mute gate. Owner alerts record their DM result in `capital_alert_delivery`, so the portfolio page can show a closed-DM warning and the test button verifies the full path end to end. Trade alerts are titled `[ACRONYM] Buy/Sell N shares` and carry Stock, Fill, Score, Size, Stop and Target fields (the Mode field was removed); buy alerts also state the generic reason in the message body (`Buy the dip: 1.6σ below its 20-day mean; 7-day shares +1.2% (net inflow)` in reversal mode, `Trending up: …` in momentum mode) and sell alerts carry the exit reason. Neither the title nor the fields include a numeric stock id. Unmatched stock buys expose **Personal — ignore** / **Record as fund trade** buttons; payment issues expose Ignore + desk link.

Both buy and sell alerts now attach a generated PNG chart, rendered in the bot from the scheduler's own daily candles with the same `@resvg/resvg-js` SVG→PNG path the map commands use. The top panel shows the daily close, SMA20 and the ±1σ band; the lower panel shows the 20-day z-score with the −1.25σ entry and +1σ exit thresholds. Buy charts mark the fill and the frozen stop/target; sell charts also mark the original entry, shade the holding window, and annotate R and P/L. A missing candle series or a renderer failure only drops the image — the embed and its fields are still delivered.

Buy fields add **Signal** (z, RSI, 7-day share flow), **Score parts** (stretch/flow/risk/regime in reversal mode, trend/timing/risk/regime in momentum) and **1R** (per-share risk and its percentage of entry). Sell fields add **Entry**, **This sale**, **P/L (position)**, **R**, **Held** and **Exit**. The position P/L is flat across the whole holding: prior partial sells are included, and the percentage denominator is rebuilt from the position's buy fills because `cost_basis` shrinks on every trim. Unfilled live sell recommendations label the P/L figures `(est.)`; paper auto-fills in the internal test book are exact.

**Personal alerts.** Investors receive their own DMs via `capital_personal_alert`: a payout notice when an obligation becomes due and another when it is paid (cash or compounded), plus total-return milestone crossings at +10/+25/+50% and −10/−20%. Payout notices stay one message per lot; each carries that lot's Gross/Fee/Rounding/Net plus a **Total** field for the investor's combined net across all lots settling in that run. The owner's desk payout alerts use the same per-lot fields and Total field, for both cash and reinvested payouts: titles describe only the event (`Payout due`, `Payout unfunded`, `Payout reinvested`), Gross, Fee, Rounding carried and Net are separate grouped-USD fields, Due is a human-readable Discord timestamp, and Total is `$X net across N lot(s)`. Cadence, lot id and contacts are omitted; the link button opens that investor's portfolio. The default-on daily digest reports **Profit** (your value − principal, excluding payouts) alongside your value, principal, total return and the investor's XIRR (money-weighted); each recipient can turn it off for themselves. Every full-access contact is a recipient, along with non-viewer `capital_access` rows, the investor's own Torn identity and the operator owner. Torn IDs resolve through the `tornUsers` cache and then a live `/user` lookup. Notification preferences are per **investor and Discord recipient**, edited by that recipient on `/portfolio`: payout, return and daily digest all default on; each recipient can turn their own copy off. Digests are per portfolio, so a person linked to several portfolios gets one message per portfolio, each with a Portfolio field and an `investorId` deep link. The operator is included in personal digests. Paper-book personal alerts exist only in test environments and go to the owner, silenced by the same `alertsEnabled` mute as every other paper message. `/portfolio` has per-category toggles; both categories default on. Every personal embed carries an **Open portfolio** button; owner capital alerts use an **Open portfolio** (payout) or **Open desk** (digest, move and other insights) link button, with a plain, non-hyperlinked title. A rejected DM (`50007`/`50278`) is recorded in `capital_alert_delivery`; `/portfolio` then shows resolution steps with a bot-DM deep link and a Discord privacy-settings link. The flag clears on the next successful delivery, so the hint is self-healing. Desk actions also send transactional investor DMs through the same path: creating an investor or adding a faction contact tells that person they were added, a deposit credits their portfolio, and a withdrawal request/approval/rejection/payment updates them at each step. These notices go to every recipient with access (or only the newly added contact) and are not controlled by the payout/return/digest toggles. When an investor DM fails, the bot DMs the owner a `dm_failure` alert naming the recipient, Discord ID, original alert and reason so they can follow up; the owner alert is skipped when the owner was the failed recipient.

Beyond trades and risk, `stocks:alerts` sends `insight` alerts for the live book: a new unit-price high/low (beating the old extreme by at least 0.02%), a ±0.09% 1-hour or ±0.2% 1-day move, since-inception return crossings at +1/+2/+5/+10% and −1/−2/−5%, 0.5/1/2% drawdowns from the all-time high, idle cash below 50% deployed and a position above 45% of NAV. The idle-cash alert is suppressed for 10 minutes after a deposit while entries settle, so a transient post-deposit cash balance does not consume its six-hour cooldown. The thresholds are calibrated to the near-par NAV series the books actually produce. The `stocks:daily_digest` worker sends the separate 07:00 UTC digest for the last complete accounting day (capital, profit, unit price, "Yesterday" change, since-inception return, CAGR, open positions and deployment), keyed by the reported day so a manual trigger and the 07:00 cron cannot both send the same day's digest. **Capital** is the book's current total value (cash + positions at last price) and **Profit** is that value minus active invested principal, excluding distributions. Paper versions (test environments only) are prefixed `TEST` and colored yellow. Moves, return milestones and drawdowns are **rising-edge alerts**: the first evaluation seeds the condition's state, then an alert needs a genuine false→true crossing. They re-arm only after the condition falls to half its trigger (hysteresis), so a unit price parked around 1% does not re-alert on every sub-cent oscillation; the per-kind cooldown is only a backstop. Both the cooldown timestamps and the edge memory persist in `worker_state` across restarts. Highs/lows, moves, return milestones, drawdowns and the digest carry a unit-price history chart (hourly for short windows, daily for the digest), and trade alerts carry a price/z-score chart. Both are drawn in the bot with Chart.js on a server-side canvas (plus annotation lines for reference levels and entry/exit markers), replacing the hand-built SVG renderer. Exposure alerts stay text-only. Move charts dot the "1h ago" / "1d ago" reference sample as well as now, and the new-high chart omits its previous-high line. Dollar fields in the book digest, personal digest and payout notices render as grouped two-decimal USD, e.g. `$1,234,567.89`.

An alert for an **open** (unfilled) order carries a `Limit` field with the stored execution band (buy orders only). Open alerts have no expiry timestamp: each engine cycle re-runs the entry screen for buys and the exit decision for sells at the current price and, while it still holds, rolls the order's lease forward; buy messages are also replaced (delete + resend, at most every 5 minutes or after a 0.25% price move) with the current price and `(still valid)` in the title. When the signal stops qualifying (buy), the price rises above the order's ceiling or reaches the stop (buy), or the exit setup no longer holds (sell), the order is closed and the alert is replaced with a cancellation naming the reason. A buy whose signal merely flickers off (`signal_ineligible`), or a sell whose setup merely flickers off (`exit_no_longer_indicated`), is held for up to three consecutive engine checks before cancellation while its lease keeps rolling; price and position invalidations are immediate. Sell alerts keep a reminder cadence derived from `order_validity_minutes` (15/30/45 minutes for a 60-minute configuration) as a throttle, not as a validity window. A paper auto-fill (internal test book) is already filled and gets a single alert.

## The internal paper book

The paper book is retained only as an isolated test fixture (`NODE_ENV=test`). Production seeds only the live book, the accounting and alert cycles iterate only the operating books, and migration `0115_teardown_paper_book` removes the paper history and book/config rows. The API and worker test suites still use paper as a sandbox. It has no UI.

`POST /v2/capital/admin/paper/reset` (owner-only, no UI) deletes every paper investor, lot, position, order, fill, payout, snapshot, engine run, ML prediction and audit row. It recreates the paper operator investor with no lot and no cash, and resets the book's `started_at`. The route is available only to the test fixture; in production it returns 404. The live book is never touched.

## Enabling live

The live book is enabled in production. Paper is not a control any more: strategy selection is done with historical backtests (purged walk-forward folds, bootstrap CIs and PBO in `packages/database/src/lib/capital-ml-train.ts`), and execution quality is reviewed from live fills.

**Coverage gate (must pass):**

1. **Forced payout** on the isolated test DB — a due lot compounds a
   `reinvest` payout (fee to the operator fee lot, unchanged NAV) and a `cash`
   payout (obligation paid, cash and units redeemed, fee retained).
   `bun test --parallel=1 services/api/tests/capital-money-paths.test.ts`.
2. **Forced withdrawal** — quote → request → approve → pay with performance and
   exit fees, units redemption and unchanged unit price; a request larger than
   cash queues `liquidity` and the engine queues/executes a liquidity sale. Same
   suite plus `services/worker/tests/stocks-liquidity-engine.test.ts`.
3. **Exit branches** — stop, trailing, +1R scale-out, target, tightened trail,
   time stop and reversal each map to their own `exit_reason`.
   `packages/utils/tests/capital-signals.test.ts`.
4. **Alert delivery** — a personal DM records success/closed-DM state, and an
   owner test alert records its delivery.
   `services/bot/tests/capital-alert-delivery.test.ts`.
5. **Restart/idempotency** — an open order is re-read from the DB, reminders are
   derived from it, and a duplicate Torn log id cannot book a second fill.
   `services/api/tests/capital-money-paths.test.ts`.
6. Review realized R, exit mix and stop-outs as the live trade count grows
   (30–50 remains the useful review sample, not a prerequisite).

**Live canary (small, operator-only):**

1. Apply migrations (`bun run db:migrate`).
2. Set `capital_book_configs.live_enabled = true` via config (the desk settings card was removed).
3. Seed a small operator deposit (e.g. 1–2B), not full size.
4. Execute one buy and one sell manually from the live desk; fills come from
   Torn stock logs or the manual fill endpoint.
5. Verify the Torn log matched `capital_fills` exactly once, reconciliation sees
   the cash/position, P&L and fees are correct, and the alert arrived in DM.
6. Compare the fill with the recommendation and record `slippage_bps` and
   `delay_seconds`.
7. Restart the scheduler with the position open; confirm no duplicate order or
   fill and that reminders resume.
8. Scale in January only if the canary is clean and the coverage gate stays
   green. Roll back by setting `live_enabled = false`; reconcile open orders and
   positions before changing anything else.

Keep `/desk` open during the canary for unfunded payouts, reconciliation issues,
and withdrawal quotes.

## Known limits / next steps

- Signals need self-recorded candle history: `d7` needs ~7 days, `d30` ~30 days.
- An off-recommendation buy recorded as an **error trade** is flagged `is_unplanned`; the engine uses half the normal stop distance and exits immediately if the setup does not qualify, otherwise it manages the position normally with a tighter risk budget.
- Payout/withdrawal log matches currently verify the transfer and alert the owner; the desk confirmation records the ledger settlement.
- Rule thresholds are configured defaults; per-name weight, max equity and
  risk-per-trade are fixed policy and are not editable on the desk. Re-run
  `scripts/capital-ladder-backtest.ts` before changing them; the 10-slot
  (8.5%) and 12-slot (7.08%) variants remain in the backtest as historical
  breadths, but the live engine no longer enforces a slot count.
- Target-weight top-ups are always on. A held name is topped up whenever it
  is at least 1% of NAV below its confidence target, without needing a fresh
  entry signal; the engine never trims a position back down, and never tops
  up a scaled-out or unplanned position. See
  `docs/backtests/2026-12-19-capital-topup.md` for the top-up-vs-signal
  evidence.
- **Current live policy (2026-12-19 growth decision): 26% per-name cap, 100%
  equity, 0% cash reserve, always-on 1%-gap top-ups, 0.75% risk budget.**
  This is the best configuration after the cumulative-risk correction:
  full-sample 30.62% CAGR / 5.04 Sharpe / 2.64% max drawdown; the 2024-onward
  window is 17.76% versus the old baseline's 12.10%, with drawdown 1.32%
  versus 0.90%. The 30% result is in-sample; the risk increase is deliberate.
  See `docs/backtests/2026-12-19-capital-growth.md`.
- `risk_per_trade_pct = 0.75` is a **cumulative per-position** budget: top-ups
  consume the unused part of the same budget (existing risk is cost basis less
  the stop value of the shares), rather than each top-up getting a fresh
  budget. At the 26% cap a 2–2.5% stop uses 0.52–0.65% of NAV, so the weight
  cap usually binds first.
- Sells persist an `exit_reason` (`stop`, `trail`, `scale_out`, `target`,
  `tighten_trail`, `reversal`, `time`, `error_review`) on the order and the fill;
  the desk and the public fills table display it.
- The reversal signal and the history backfill are implemented (see **Signal modes** and **Market data**); the ML meta-label layer is still deferred. See [the ML research assessment](stocks-ml.md) and the [empirical feasibility study](stocks-ml-research.md) for the evidence behind the mode default.
- 1-minute candles are retained for **180 days** and pruned once a day by the accounting worker. Daily/hourly bars are kept indefinitely; they are what the signals and the research use.
- DNS/TLS/edge routing for `stocks.blasted-labs.tech` is outside this repository. Point the tunnel hostname at the existing API service port; the API selects `web/stocks/dist` by Host header. Static assets do not bleed between apps. API data is protected by session/access checks plus a browser-Origin allowlist on `/v2/capital`: the capital public endpoints are intentionally public, investor views need a linked investor/allowlist entry, and admin views need owner/admin. Another dashboard origin is rejected with 403.
