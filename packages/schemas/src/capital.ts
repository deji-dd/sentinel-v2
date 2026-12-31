/**
 * Shared contract for Sentinel Capital — the managed Torn stock trading fund.
 *
 * Money and unit balances cross the wire as decimal strings, not numbers:
 * PostgreSQL stores them as `numeric`, and a fund's AUM can exceed the exact
 * integer range a JS number represents. The web client formats them for display
 * and uses numbers only for chart geometry, where a fractional-dollar rounding
 * error is irrelevant.
 *
 * This module is intentionally dependency-free so both the API and the browser
 * can import it. Any new figure the dashboard renders belongs here first.
 */

/** The two books every capital row is scoped to. */
export const CAPITAL_BOOKS = ["live", "paper"] as const;
export type CapitalBook = (typeof CAPITAL_BOOKS)[number];

export function isCapitalBook(value: unknown): value is CapitalBook {
	return value === "live" || value === "paper";
}

/**
 * Rows per page for the desk's recent-trades table.
 *
 * The overview snapshot carries one page; the desk fetches older pages from
 * `/v2/capital/admin/:book/fills`.
 */
export const CAPITAL_TRADES_PAGE_SIZE = 25;

/**
 * Max drawdown below which a Calmar ratio is a division artefact, not a
 * signal: CAGR over a 0.07% dip printed 349 on the live book. Shared by the
 * web KPI cards and the stats card so both withhold it at the same point.
 */
export const CAPITAL_CALMAR_MIN_DRAWDOWN_PCT = 0.5;

export interface CapitalPagination {
	page: number;
	pageSize: number;
	total: number;
	totalPages: number;
	hasNextPage: boolean;
	hasPrevPage: boolean;
}

/** How often an investor lot receives a profit distribution. */
export const CAPITAL_PAYOUT_FREQUENCIES = [
	"daily",
	"weekly",
	"monthly",
] as const;
export type CapitalPayoutFrequency =
	(typeof CAPITAL_PAYOUT_FREQUENCIES)[number];

export function isCapitalPayoutFrequency(
	value: unknown,
): value is CapitalPayoutFrequency {
	return value === "daily" || value === "weekly" || value === "monthly";
}

/** Default performance-fee rates, in basis points of distributed profit. */
export const CAPITAL_DEFAULT_FEE_BPS: Record<CapitalPayoutFrequency, number> = {
	daily: 2500,
	weekly: 1500,
	monthly: 500,
};

/** Frequency labels used in both the dashboard and Discord embeds. */
export const CAPITAL_FREQUENCY_LABELS: Record<CapitalPayoutFrequency, string> =
	{
		daily: "Daily",
		weekly: "Weekly",
		monthly: "Monthly",
	};

export const CAPITAL_INVESTOR_KINDS = [
	"user",
	"faction",
	"operator",
	"test",
] as const;
export type CapitalInvestorKind = (typeof CAPITAL_INVESTOR_KINDS)[number];

export const CAPITAL_ACCESS_ROLES = ["admin", "investor", "viewer"] as const;
export type CapitalAccessRole = (typeof CAPITAL_ACCESS_ROLES)[number];

export const CAPITAL_ORDER_SIDES = ["buy", "sell"] as const;
export type CapitalOrderSide = (typeof CAPITAL_ORDER_SIDES)[number];

export const CAPITAL_ORDER_STATUSES = [
	"recommended",
	"accepted",
	"partially_filled",
	"filled",
	"expired",
	"cancelled",
] as const;
export type CapitalOrderStatus = (typeof CAPITAL_ORDER_STATUSES)[number];

export const CAPITAL_PAYOUT_STATUSES = [
	"scheduled",
	"due",
	"unfunded",
	"partially_paid",
	"paid",
	"skipped_no_profit",
	"cancelled",
] as const;
export type CapitalPayoutStatus = (typeof CAPITAL_PAYOUT_STATUSES)[number];

export const CAPITAL_WITHDRAWAL_STATUSES = [
	"requested",
	"quoted",
	"approved",
	"queued_liquidity",
	"paid",
	"rejected",
	"cancelled",
] as const;
export type CapitalWithdrawalStatus =
	(typeof CAPITAL_WITHDRAWAL_STATUSES)[number];

export const CAPITAL_PAYMENT_KINDS = [
	"deposit",
	"payout",
	"withdrawal",
] as const;
export type CapitalPaymentKind = (typeof CAPITAL_PAYMENT_KINDS)[number];

export const CAPITAL_PAYMENT_INTENT_STATUSES = [
	"pending",
	"matched",
	"paid",
	"ignored",
	"expired",
	"variance",
] as const;
export type CapitalPaymentIntentStatus =
	(typeof CAPITAL_PAYMENT_INTENT_STATUSES)[number];

export const CAPITAL_ISSUE_KINDS = [
	"unmatched_buy",
	"unmatched_sell",
	"share_shortfall",
	"cash_overdraft",
	// Historical only: incoming-payment flagging was removed. Deposits are
	// recorded from the desk, so no new unmatched_deposit issues are created.
	"unmatched_deposit",
	"unmatched_payout",
	"payment_variance",
	"withdrawal_liquidity",
	"unfunded_payout",
] as const;
export type CapitalIssueKind = (typeof CAPITAL_ISSUE_KINDS)[number];

export const CAPITAL_ISSUE_STATUSES = ["open", "resolved", "ignored"] as const;
export type CapitalIssueStatus = (typeof CAPITAL_ISSUE_STATUSES)[number];

export const CAPITAL_TRANSACTION_TYPES = [
	"deposit",
	"withdrawal",
	"buy",
	"sell",
	"dividend",
	"fee",
	"payout",
	"exit_fee",
	"reinvest",
	"adjustment",
	"seed",
] as const;
export type CapitalTransactionType = (typeof CAPITAL_TRANSACTION_TYPES)[number];

export const CAPITAL_ENGINE_RUN_STATUSES = [
	"running",
	"completed",
	"error",
] as const;
export type CapitalEngineRunStatus =
	(typeof CAPITAL_ENGINE_RUN_STATUSES)[number];

/** Where a fill came from. `decision` is an owner-confirmed unmatched trade. */
export const CAPITAL_FILL_SOURCES = [
	"torn_log",
	"manual",
	"paper",
	"decision",
] as const;
export type CapitalFillSource = (typeof CAPITAL_FILL_SOURCES)[number];

/** A decimal money or unit string, exactly as stored by PostgreSQL. */
export type CapitalDecimal = string;

/**
 * Wire-level guard for a `CapitalDecimal`. Money crosses the API as a decimal
 * string so it never passes through a JS `number`; validate the format at the
 * boundary too, otherwise a typo like `"1,000"` would either throw deep in the
 * ledger or silently quote a $0 amount. Keep in sync with `parseDecimal` in
 * `@sentinel/utils`, which accepts an optional sign and any number of digits
 * on either side of the dot (but never exponent notation or separators).
 */
export const CAPITAL_DECIMAL_PATTERN = "^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)$";

/** Directions a Torn money log can take. */
export const CAPITAL_MONEY_LOG_IDS = {
	/** Money send — owner paid someone. */
	send: 4800,
	/** Money receive — someone paid the owner. */
	receive: 4810,
} as const;

// ─── Shared primitives ───────────────────────────────────────────────────────

export interface CapitalPublicFlags {
	showAum: boolean;
	showTrades: boolean;
	showHoldings: boolean;
	showFees: boolean;
	/** Whether cash figures (sizes, dollars, notional) are disclosed publicly. */
	showDollarFigures: boolean;
	/** Minimum age of a disclosed position or fill, in hours. */
	positionDelayHours: number;
}

export interface CapitalSummary {
	book: CapitalBook;
	displayName: string;
	asOfIso: string;
	inceptionIso: string | null;
	daysRunning: number | null;
	aum: CapitalDecimal;
	/** Market value of open positions (AUM minus cash). */
	positionsValue: CapitalDecimal;
	navPerUnit: CapitalDecimal;
	unitsOutstanding: CapitalDecimal;
	investedCapital: CapitalDecimal;
	cash: CapitalDecimal;
	totalReturnPct: number | null;
	sinceInceptionReturnPct: number | null;
	/**
	 * Compound annual growth rate since inception, derived from the unit price
	 * (which is flow-insensitive). Null without a track record.
	 */
	cagrSinceInceptionPct: number | null;
	/** Worst peak-to-trough decline of unit price, as a positive percentage. */
	maxDrawdownPct: number | null;
	/**
	 * Annualized Sharpe of daily unit-price returns with a zero risk-free rate.
	 * Indicative.
	 */
	sharpeSinceInception: number | null;
	/** CAGR ÷ max drawdown. Null when there is no drawdown to divide by. */
	calmarSinceInception: number | null;
	cumulativePayouts: CapitalDecimal;
	cumulativeFees: CapitalDecimal;
	investorCount: number;
	openIssueCount: number;
}

export interface CapitalPerformancePoint {
	capturedAtIso: string;
	navPerUnit: CapitalDecimal;
	returnPct: number;
	aum: CapitalDecimal | null;
	investorCount: number | null;
}

export interface CapitalPublicHolding {
	stockId: number;
	name: string;
	acronym: string;
	shares: number;
	price: CapitalDecimal;
	value: CapitalDecimal;
	weightPct: number;
}

export interface CapitalPublicTrade {
	id: string;
	stockId: number;
	name: string;
	acronym: string;
	side: CapitalOrderSide;
	shares: number;
	price: CapitalDecimal;
	notional: CapitalDecimal;
	/** Why this sell happened; null for buys and legacy fills. */
	exitReason: string | null;
	fees: CapitalDecimal;
	occurredAtIso: string;
}

/** Investor-level result shown on a public book page. No contacts or IDs. */
export interface CapitalPublicInvestor {
	principal: CapitalDecimal;
	currentValue: CapitalDecimal;
	totalProfit: CapitalDecimal;
	totalReturnPct: number | null;
	/**
	 * Total return linearly annualized (`totalReturnPct × 365 / days`), not
	 * compounded. Shown as "simple annualized"; XIRR is the money-weighted
	 * figure for lots with dated cash flows.
	 */
	simpleAnnualizedPct: number | null;
	/** Money-weighted annualized return from dated external cash flows. */
	xirrPct: number | null;
}

/** A completed trade: a position is only published once it has closed. */
export interface CapitalClosedPositionView {
	stockId: number;
	name: string;
	acronym: string;
	openedAtIso: string;
	closedAtIso: string;
	holdingDays: number;
	/** Realized profit/loss in cash; zeroed when dollar figures are private. */
	realizedPnl: CapitalDecimal;
	/** Realized P/L as a percentage of the term's total buy cost. */
	realizedPct: number | null;
	exitReason: string | null;
}

export interface CapitalPublicOverview {
	success: boolean;
	summary: CapitalSummary;
	flags: CapitalPublicFlags;
	performance: CapitalPerformancePoint[];
	holdings: CapitalPublicHolding[];
	closedPositions: CapitalClosedPositionView[];
	investors: CapitalPublicInvestor[];
	/** Delayed closing fills only; the public page renders closed positions. */
	trades: CapitalPublicTrade[];
	tradesTotal: number;
	feeSchedule: Array<{
		frequency: CapitalPayoutFrequency;
		label: string;
		feeBps: number;
	}>;
	/** Flat performance fee bps on the profit portion of a withdrawal. */
	withdrawalPerformanceFeeBps: number;
	warnings: string[];
}

/** One mark for an open position's unrealized profit/loss. */
export interface CapitalPositionPnlPoint {
	capturedAtIso: string;
	price: CapitalDecimal;
	unrealizedPnl: CapitalDecimal;
	unrealizedPnlPct: number | null;
	shares: number;
}

/**
 * Unrealized P/L history for one open fund position, marked to market each
 * minute from the stock's 1-minute closes (see the API service for how fills
 * shape the held shares/cost basis over time). Hourly and daily views use the
 * last mark in each bucket, so the returned point is always a real mark rather
 * than a bucket average.
 */
export interface CapitalPositionPnlHistory {
	success: boolean;
	book: CapitalBook;
	stockId: number;
	stockName: string;
	acronym: string;
	/** Resolution of the returned marks; every granularity spans the full term. */
	granularity: CapitalPerformanceGranularity;
	openedAtIso: string | null;
	/** First buy fill price for the term; not the average cost after top-ups. */
	entryPrice: CapitalDecimal | null;
	/**
	 * Weighted average cost per share of the term's buys, including buy fees.
	 * This is the break-even used for unrealized P/L after a top-up.
	 */
	averageCost: CapitalDecimal | null;
	currentPrice: CapitalDecimal | null;
	/** Current price at which the adaptive z-score thesis exit would trigger. */
	zExitPrice: CapitalDecimal | null;
	/** The z-score exit threshold in standard deviations (for the label). */
	zExitSigma: number | null;
	/** True when a long-lived position was sampled down for display. */
	sampled: boolean;
	points: CapitalPositionPnlPoint[];
	warnings: string[];
}

// ─── Investor-facing ────────────────────────────────────────────────────────

export interface CapitalContactView {
	id: string;
	tornId: number | null;
	discordId: string | null;
	name: string | null;
}

export interface CapitalInvestorView {
	id: string;
	book: CapitalBook;
	kind: CapitalInvestorKind;
	displayName: string;
	/** Default cadence inherited by every new deposit. */
	frequency: CapitalPayoutFrequency;
	/** Default profit handling inherited by every new deposit. */
	payoutMode: "cash" | "reinvest";
	tornId: number | null;
	factionId: number | null;
	status: string;
	contacts: CapitalContactView[];
}

export interface CapitalLotView {
	id: string;
	book: CapitalBook;
	status: "active" | "closed";
	frequency: CapitalPayoutFrequency;
	payoutMode: "cash" | "reinvest";
	principal: CapitalDecimal;
	units: CapitalDecimal;
	navAtDeposit: CapitalDecimal;
	highWaterNav: CapitalDecimal;
	currentValue: CapitalDecimal;
	profit: CapitalDecimal;
	totalProfit: CapitalDecimal;
	returnPct: number | null;
	/** Linear annualization of `returnPct`, not a compound rate. */
	simpleAnnualizedPct: number | null;
	xirrPct: number | null;
	daysInvested: number | null;
	cumulativePayouts: CapitalDecimal;
	cumulativeFees: CapitalDecimal;
	openedAtIso: string;
	lastPayoutAtIso: string | null;
	nextPayoutAtIso: string | null;
}

export interface CapitalPayoutView {
	id: string;
	book: CapitalBook;
	investmentId: string;
	investorId: string;
	investorName: string;
	frequency: CapitalPayoutFrequency;
	periodStartIso: string;
	periodEndIso: string;
	dueAtIso: string;
	grossAmount: CapitalDecimal;
	feeAmount: CapitalDecimal;
	/** Sub-dollar cash remainder retained for the operator. */
	roundingAmount: CapitalDecimal;
	netAmount: CapitalDecimal;
	paidAmount: CapitalDecimal;
	remainingAmount: CapitalDecimal;
	status: CapitalPayoutStatus;
	paidAtIso: string | null;
	paymentReference: string | null;
}

export interface CapitalWithdrawalView {
	id: string;
	book: CapitalBook;
	investmentId: string;
	investorId: string;
	investorName: string;
	requestedAmount: CapitalDecimal;
	unitsToRedeem: CapitalDecimal;
	grossValue: CapitalDecimal;
	principalBasis: CapitalDecimal;
	profitAmount: CapitalDecimal;
	lossAmount: CapitalDecimal;
	performanceFee: CapitalDecimal;
	exitFee: CapitalDecimal;
	/** Sub-dollar net remainder retained for the operator. */
	roundingAmount: CapitalDecimal;
	netAmount: CapitalDecimal;
	liquidityWarning: string | null;
	status: CapitalWithdrawalStatus;
	requestedAtIso: string;
	quotedAtIso: string | null;
	approvedAtIso: string | null;
	paidAtIso: string | null;
	referenceCode: string | null;
	note: string | null;
}

export interface CapitalInvestorTotals {
	principal: CapitalDecimal;
	currentValue: CapitalDecimal;
	totalProfit: CapitalDecimal;
	totalReturnPct: number | null;
	/** Linear annualization of `totalReturnPct`, not a compound rate. */
	simpleAnnualizedPct: number | null;
	xirrPct: number | null;
	daysInvested: number | null;
	cumulativePayouts: CapitalDecimal;
	cumulativeFees: CapitalDecimal;
	activeLots: number;
}

/**
 * One investor portfolio the signed-in account can see. A person can hold
 * several: their own personal lots, a faction they administer, and so on.
 */
export interface CapitalPortfolioEntry {
	investor: CapitalInvestorView;
	/** The account's access level for this portfolio. */
	role: CapitalAccessRole;
	totals: CapitalInvestorTotals | null;
	lots: CapitalLotView[];
	payouts: CapitalPayoutView[];
	withdrawals: CapitalWithdrawalView[];
	warnings: string[];
}

export interface CapitalInvestorPortfolio {
	success: boolean;
	investor: CapitalInvestorView | null;
	totals: CapitalInvestorTotals | null;
	lots: CapitalLotView[];
	payouts: CapitalPayoutView[];
	withdrawals: CapitalWithdrawalView[];
	performance: CapitalPerformancePoint[];
	warnings: string[];
	/**
	 * Every portfolio linked to the signed-in account, personal first. The
	 * top-level fields mirror the first entry so single-portfolio clients and
	 * the live stream keep working unchanged.
	 */
	portfolios: CapitalPortfolioEntry[];
}

export interface CapitalWithdrawalQuote {
	success: boolean;
	/** Stored quote; the request endpoint consumes this exact snapshot. */
	quoteId: string;
	investmentId: string;
	requestedAmount: CapitalDecimal;
	unitsToRedeem: CapitalDecimal;
	grossValue: CapitalDecimal;
	principalBasis: CapitalDecimal;
	profitAmount: CapitalDecimal;
	lossAmount: CapitalDecimal;
	performanceFee: CapitalDecimal;
	exitFee: CapitalDecimal;
	/** Sub-dollar net remainder retained for the operator. */
	roundingAmount: CapitalDecimal;
	netAmount: CapitalDecimal;
	liquidityWarning: string | null;
	validUntilIso: string;
}

// ─── Admin-facing ───────────────────────────────────────────────────────────

/** An open fund position, including cost basis and live P/L. */
export interface CapitalPositionView {
	book: CapitalBook;
	stockId: number;
	stockName: string;
	acronym: string;
	shares: number;
	averageCost: CapitalDecimal;
	price: CapitalDecimal;
	costBasis: CapitalDecimal;
	marketValue: CapitalDecimal;
	unrealizedPnl: CapitalDecimal;
	unrealizedPnlPct: number | null;
	realizedPnl: CapitalDecimal;
	weightPct: number;
	/** Frozen entry stop, frozen target and since-entry high water mark. */
	stopPrice: CapitalDecimal | null;
	targetPrice: CapitalDecimal | null;
	peakPrice: CapitalDecimal | null;
	/** Current adaptive z-score thesis-exit price and threshold. */
	zExitPrice: CapitalDecimal | null;
	zExitSigma: number | null;
	/**
	 * Percent price move from the current price to the z-exit price, using the
	 * same signed definition as the chart's "To z-exit" metric. Negative when
	 * the price has already moved through the exit; null when no level exists.
	 */
	zExitDistancePct: number | null;
	openedAtIso: string | null;
	/** Whole days since the position opened; null when the open time is unknown. */
	holdingDays: number | null;
}

export interface CapitalInvestorAdminRow {
	investor: CapitalInvestorView;
	principal: CapitalDecimal;
	currentValue: CapitalDecimal;
	totalProfit: CapitalDecimal;
	totalReturnPct: number | null;
	/** Linear annualization of `totalReturnPct`, not a compound rate. */
	simpleAnnualizedPct: number | null;
	/** Money-weighted annualized return from dated external cash flows. */
	xirrPct: number | null;
	daysInvested: number | null;
	cumulativePayouts: CapitalDecimal;
	cumulativeFees: CapitalDecimal;
	activeLots: number;
	nextPayoutAtIso: string | null;
}

export interface CapitalFillView {
	id: string;
	book: CapitalBook;
	orderId: string | null;
	stockId: number;
	stockName: string;
	side: CapitalOrderSide;
	shares: number;
	price: CapitalDecimal;
	notional: CapitalDecimal;
	/** Why this sell happened; null for buys and legacy fills. */
	exitReason: string | null;
	fees: CapitalDecimal;
	source: CapitalFillSource;
	occurredAtIso: string;
	variance: {
		sharesDelta: number;
		priceDelta: CapitalDecimal;
		slippageBps: number;
		delaySeconds: number;
		notionalDelta: CapitalDecimal;
	} | null;
	note: string | null;
}

export interface CapitalOrderView {
	id: string;
	book: CapitalBook;
	stockId: number;
	stockName: string;
	acronym: string;
	side: CapitalOrderSide;
	status: CapitalOrderStatus;
	recommendedShares: number;
	filledShares: number;
	averageFillPrice: CapitalDecimal | null;
	priceGuide: CapitalDecimal;
	minPrice: CapitalDecimal | null;
	maxPrice: CapitalDecimal | null;
	score: number;
	rationale: string;
	stopPrice: CapitalDecimal | null;
	targetPrice: CapitalDecimal | null;
	exitReason: string | null;
	expectedAnnualIncome: CapitalDecimal | null;
	riskFlags: string[];
	generatedAtIso: string;
	expiresAtIso: string;
	fill: CapitalFillView | null;
}

export interface CapitalReconciliationIssueView {
	id: string;
	book: CapitalBook;
	kind: CapitalIssueKind;
	status: CapitalIssueStatus;
	stockId: number | null;
	investorId: string | null;
	title: string;
	detail: string;
	amount: CapitalDecimal | null;
	details: Record<string, unknown>;
	discordMessageId: string | null;
	discordChannelId: string | null;
	detectedAtIso: string;
	resolvedAtIso: string | null;
	resolvedBy: string | null;
	resolutionNote: string | null;
}

export interface CapitalPaymentIntentView {
	id: string;
	book: CapitalBook;
	kind: CapitalPaymentKind;
	status: CapitalPaymentIntentStatus;
	investorId: string | null;
	investorName: string | null;
	investmentId: string | null;
	payoutIds: string[];
	counterpartyTornId: number | null;
	expectedAmount: CapitalDecimal;
	matchedAmount: CapitalDecimal | null;
	tolerancePct: number;
	referenceCode: string;
	expiresAtIso: string;
	matchedLogId: string | null;
	createdAtIso: string;
	note: string | null;
}

export interface CapitalEngineStatus {
	book: CapitalBook;
	enabled: boolean;
	liveEnabled: boolean;
	status: string | null;
	lastRunAtIso: string | null;
	lastSuccessAtIso: string | null;
	dataAgeSeconds: number | null;
	stocksScored: number;
	recommendations: number;
	paperFills: number;
	lastError: string | null;
	/** Live drawdown/daily-loss/cooldown state from the last cycle. */
	risk: {
		drawdownPct: number | null;
		dailyReturnPct: number | null;
		entriesPaused: boolean;
		sizeScale: number;
		cooldownStockCount: number;
		pauseReasons: string[];
	};
}

/** Which alpha the capital desk trades. */
export const CAPITAL_SIGNAL_MODES = ["reversal", "momentum"] as const;
export type CapitalSignalMode = (typeof CAPITAL_SIGNAL_MODES)[number];

export function isCapitalSignalMode(
	value: unknown,
): value is CapitalSignalMode {
	return value === "reversal" || value === "momentum";
}

export interface CapitalSettings {
	book: CapitalBook;
	feeRateDailyBps: number;
	feeRateWeeklyBps: number;
	feeRateMonthlyBps: number;
	minCashReservePct: number;
	maxEquityPct: number;
	maxStockWeightPct: number;
	riskPerTradePct: number;
	stopAtrMultiplier: number;
	stopMinPct: number;
	trailingTriggerR: number;
	trailingAtrMultiplier: number;
	trailingPct: number;
	tightenTrailPct: number;
	scaleOutR: number;
	scaleOutFraction: number;
	timeStopDays: number;
	minEntryScore: number;
	maxRsi: number;
	overboughtSigma: number;
	signalMode: CapitalSignalMode;
	reversalEntrySigma: number;
	reversalExitSigma: number;
	maxVolatilityPct: number;
	mlEnabled: boolean;
	mlWeight: number;
	mlMinConfidence: number;
	mlMaxModelAgeDays: number;
	mlKillSwitchEnabled: boolean;
	mlDisabledAtIso: string | null;
	mlDisabledReason: string | null;
	regimeSmaDays: number;
	drawdownHaltPct: number;
	drawdownDeriskPct: number;
	dailyLossHaltPct: number;
	stopCooldownDays: number;
	orderValidityMinutes: number;
	staleDataSeconds: number;
	saleFeeBps: number;
	withdrawalPerformanceFeeEnabled: boolean;
	/** Flat performance fee bps on a withdrawal's profit portion. */
	withdrawalPerformanceFeeBps: number;
	withdrawalExitFeeBps: number;
	withdrawalMinAmount: CapitalDecimal;
	withdrawalNoticeDays: number;
	paymentMatchTolerancePct: number;
	notifyUnmatchedBuys: boolean;
	/** When false, Discord alerts for this book are silenced (trading continues). */
	alertsEnabled: boolean;
	paperStartingCash: CapitalDecimal;
	paperSlippageBps: number;
	paperAutoFill: boolean;
	engineEnabled: boolean;
	liveEnabled: boolean;
	updatedAtIso: string;
	updatedBy: string | null;
}

export interface CapitalAdminOverview {
	success: boolean;
	summary: CapitalSummary;
	settings: CapitalSettings;
	engine: CapitalEngineStatus;
	investors: CapitalInvestorAdminRow[];
	payoutsDue: CapitalPayoutView[];
	withdrawalsPending: CapitalWithdrawalView[];
	openIssues: CapitalReconciliationIssueView[];
	paymentIntentsPending: CapitalPaymentIntentView[];
	orders: CapitalOrderView[];
	recentFills: CapitalFillView[];
	/** Total fills in the book, so the table can paginate past the snapshot. */
	recentFillsTotal: number;
	performance: CapitalPerformancePoint[];
	holdings: CapitalPublicHolding[];
	positions: CapitalPositionView[];
	/** Completed trades, newest first; dollars are always shown on the desk. */
	closedPositions: CapitalClosedPositionView[];
	notifications: {
		unfundedPayouts: number;
		openIssues: number;
		pendingWithdrawals: number;
		pendingPayments: number;
	};
}

export interface CapitalAdminFillsPage {
	success: boolean;
	fills: CapitalFillView[];
	pagination: CapitalPagination;
}

export interface CapitalAccessRow {
	id: string;
	book: CapitalBook;
	tornId: number | null;
	discordId: string | null;
	role: CapitalAccessRole;
	investorId: string | null;
	note: string | null;
	createdAtIso: string;
	createdBy: string | null;
}

export interface CapitalAuditRow {
	id: string;
	book: CapitalBook;
	actorDiscordId: string | null;
	action: string;
	entityType: string;
	entityId: string;
	before: Record<string, unknown> | null;
	after: Record<string, unknown> | null;
	note: string | null;
	createdAtIso: string;
}

// ─── Live WebSocket stream ──────────────────────────────────────────────────

export type CapitalLiveView = "public" | "portfolio" | "admin";

/** Snapshot buckets the unit-price chart can be drawn at. */
export type CapitalPerformanceGranularity = "minute" | "hourly" | "daily";

export interface CapitalLiveSnapshot<T = unknown> {
	type: "capital_snapshot";
	view: CapitalLiveView;
	book: CapitalBook;
	granularity: CapitalPerformanceGranularity;
	data: T;
	/** Server time when the snapshot was generated. */
	updatedAtIso: string;
}

// ─── Discord alert payloads ─────────────────────────────────────────────────

/**
 * Every capital alert kind. Single source for the union below and the
 * valibot schema in `validate.ts` — the hand-duplicated Set that lived
 * beside the guard (and could drift from this type) is gone.
 */
export const CAPITAL_ALERT_KINDS = [
	"recommendation",
	"payout_due",
	"withdrawal_request",
	"risk",
	"reconciliation",
	"payment",
	"key_failure",
	/** NAV milestones, trends, drawdowns, exposure and the daily digest. */
	"insight",
	/** The monthly, forum-postable image report for the live book. */
	"monthly_report",
	/** A personal investor DM could not be delivered; sent to the owner. */
	"dm_failure",
	/** Manual desk test: always delivered, even when a book's alerts are muted. */
	"test",
] as const;

export type CapitalAlertKind = (typeof CAPITAL_ALERT_KINDS)[number];

export interface CapitalAlertField {
	name: string;
	value: string;
	inline?: boolean;
}

/**
 * Extra context that lets the bot draw a trade chart and state the trade's
 * result. It is deliberately numeric rather than pre-rendered: the bot owns the
 * presentation, and an alert's fields and image must agree.
 *
 * All prices are per-share decimals; all money figures are display strings
 * produced by the scheduler's exact money helpers.
 */
export interface CapitalTradeContext {
	side: "buy" | "sell";
	/** Price the position was opened at. Present on sell alerts. */
	entryPrice?: number | null;
	/** Current fill or recommended execution price. */
	exitPrice: number;
	/** Frozen entry stop, when the trade has one. */
	stopPrice?: number | null;
	/** Frozen take-profit, when the trade has one. */
	targetPrice?: number | null;
	/** Whether the alert describes a completed fill or an open recommendation. */
	filled: boolean;
	entryAt?: string | null;
	exitAt?: string | null;
	/** Signal context, so the chart can annotate the decision. */
	score?: number | null;
	zscore20?: number | null;
	sma20?: number | null;
	sd20?: number | null;
	rsi14?: number | null;
	sharesChange7Pct?: number | null;
	drawdown30Pct?: number | null;
	/** Sell result. `totalPnl` is the whole position, including prior trims. */
	rMultiple?: number | null;
	salePnl?: string | null;
	totalPnl?: string | null;
	totalPnlPct?: number | null;
	heldDays?: number | null;
	exitReason?: string | null;
}

/** A unit-price series sent to the bot so it can draw a contextual chart. */
export interface CapitalAlertChartPoint {
	capturedAtIso: string;
	/** Unit price as a plain number; charts render it at the 6dp display standard. */
	navPerUnit: number;
}

export interface CapitalAlertChartContext {
	title: string;
	subtitle?: string;
	points: CapitalAlertChartPoint[];
	/** Timestamp of the event, marked on the line. */
	eventAtIso?: string | null;
	/** Optional horizontal reference, e.g. par ($1.00) or the previous extreme. */
	reference?: { value: number; label: string } | null;
	/**
	 * When the reference is a historical sample (e.g. "1h ago"), its timestamp
	 * so the chart can put a dot on the series at that point as well.
	 */
	referenceAtIso?: string | null;
}

/** One completed trade term listed in the monthly report. */
export interface CapitalMonthlyReportTrade {
	stockId: number;
	acronym: string;
	name: string;
	openedAtIso: string;
	closedAtIso: string;
	holdingDays: number;
	/** Realized return as a percentage of the term's total buy cost. */
	realizedPct: number | null;
}

/** One month in the recent-month track record strip. */
export interface CapitalMonthlyReportMonth {
	monthKey: string;
	/** Short label, e.g. "Nov". */
	label: string;
	returnPct: number | null;
}

/**
 * Everything the bot needs to draw the monthly report image.
 *
 * Deliberately public-safe: unit price, percentages, ratios, closed-term
 * returns and the public fee schedule only. No cash balances, AUM, position
 * sizes, open positions or target weights ever enter this payload.
 */
export interface CapitalMonthlyReport {
	/** "YYYY-MM" of the month the report covers. */
	monthKey: string;
	/** "November 2026". */
	monthLabel: string;
	periodStartIso: string;
	periodEndIso: string;
	generatedAtIso: string;
	/** Unit price at the previous month's close, 6dp display string. */
	unitPriceOpen: string;
	/** Unit price at this month's close, 6dp display string. */
	unitPriceClose: string;
	monthReturnPct: number | null;
	/** True for the launch month, where the opening mark is par ($1.00). */
	openingFromPar: boolean;
	bestDayPct: number | null;
	worstDayPct: number | null;
	positiveDays: number;
	observedDays: number;
	monthMaxDrawdownPct: number | null;
	/** Daily close series for the month, opening mark first. */
	series: CapitalAlertChartPoint[];
	/** Total closed trades in the month (the list below may be capped). */
	closedTradeCount: number;
	winRatePct: number | null;
	averageClosedPct: number | null;
	averageHoldingDays: number | null;
	closedTrades: CapitalMonthlyReportTrade[];
	sinceInception: {
		unitPrice: string;
		returnPct: number | null;
		days: number;
		cagrPct: number | null;
		maxDrawdownPct: number | null;
		sharpe: number | null;
		calmar: number | null;
	};
	monthlyHistory: CapitalMonthlyReportMonth[];
	feeSchedule: Array<{ label: string; feeBps: number }>;
	withdrawalPerformanceFeeBps: number;
	exitFeeBps: number;
	investorCount: number | null;
}

export interface CapitalAlertPayload {
	kind: CapitalAlertKind;
	book: CapitalBook;
	/** Torn stock id, when the alert is about a specific stock. */
	stockId?: number | null;
	title: string;
	body: string;
	fields?: CapitalAlertField[];
	/** Deep link into the dashboard, e.g. `/desk` or `/desk/paper`. */
	link?: string;
	/** Decision buttons the bot should render, if any. */
	decision?: {
		type: "unmatched_buy" | "payment";
		id: string;
		actions: string[];
	};
	/** Trade metadata for a generated chart; absent on non-trade alerts. */
	trade?: CapitalTradeContext;
	/** Unit-price history for a generated chart on insight alerts. */
	chart?: CapitalAlertChartContext;
	/** Full report context; the bot renders this as one image attachment. */
	monthlyReport?: CapitalMonthlyReport;
	/**
	 * Order this alert is about, when it has one. The bot stores the sent
	 * message's channel/id back onto the order so a later fill can replace
	 * (delete + resend) the original message instead of leaving a stale
	 * open recommendation in the owner's DMs.
	 */
	orderId?: string | null;
}

/** Deletes a previously sent alert message, then delivers `alert` instead. */
export interface CapitalAlertReplacePayload {
	channelId?: string | null;
	messageId?: string | null;
	alert: CapitalAlertPayload;
}

/** Deep link to a stock's owned-shares tab in Torn. */
export function tornStockUrl(stockId: number): string {
	return `https://www.torn.com/page.php?sid=stocks&stockID=${encodeURIComponent(String(stockId))}&tab=owned`;
}

// ─── Personal (investor) alerts ──────────────────────────────────────────────

export const CAPITAL_PERSONAL_ALERT_KINDS = [
	"payout_due",
	"payout_paid",
	"return",
	"digest",
	/** Transactional notices: the investor was added, credited, or withdrew. */
	"investor_added",
	"deposit",
	"withdrawal_requested",
	"withdrawal_approved",
	"withdrawal_paid",
	"withdrawal_rejected",
	"test",
] as const;

export type CapitalPersonalAlertKind =
	(typeof CAPITAL_PERSONAL_ALERT_KINDS)[number];

/** A DM to one investor, routed through a dedicated bot-events action. */
export interface CapitalPersonalAlertPayload {
	recipientDiscordId: string;
	/** The investor the alert is about; absent on the generic test alert. */
	investorId?: string;
	/** Human-readable names used when reporting a failed DM to the owner. */
	investorName?: string;
	recipientName?: string;
	book: CapitalBook;
	kind: CapitalPersonalAlertKind;
	title: string;
	body: string;
	fields?: CapitalAlertField[];
	/** Deep link to the portfolio page (or paper desk for simulations). */
	link: string;
}

/** One person's notification preferences for one portfolio, editable from `/portfolio`. */
export interface CapitalAlertPreferences {
	investorId: string;
	discordId: string;
	payoutsEnabled: boolean;
	/** Total-return milestone crossings (the column predates the rename). */
	returnEnabled: boolean;
	/** Daily digest of the investor's own position; opt-out, on by default. */
	digestEnabled: boolean;
	updatedAtIso: string;
}

/** Last DM result, so the UI can explain why an investor got no alert. */
export interface CapitalAlertDeliveryStatus {
	discordUserId: string;
	dmClosed: boolean;
	dmClosedAtIso: string | null;
	lastSuccessAtIso: string | null;
}
