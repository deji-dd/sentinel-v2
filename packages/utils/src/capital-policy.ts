/**
 * Trading policy for the Sentinel Capital book.
 *
 * These are code-level invariants, not dashboard settings. They used to live
 * in `capital_book_configs` and could be edited independently, which let the
 * desk drift into incoherent combinations (12 positions × 12.5% of NAV while
 * `max_equity_pct` capped the book at 85%). Keeping the sizing and exit
 * geometry here means the engine, the API and the UI describe the same book.
 *
 * The dashboards still show the operational switches (engine on/off, public
 * visibility, fees) and the *risk overlay* thresholds. They no longer expose
 * position count, per-position weight, max equity or risk-per-trade.
 *
 * Rationale for the numbers (Torn daily ATR is ~0.5–0.7% of price):
 *
 * - stop = clamp(2.5 × ATR, 2%, 2.5%). Torn daily ATR is ~0.55%, so the 2%
 *   floor binds for most names and volatility only widens it slightly. The old
 *   4% floor risked 4% to chase a 0.3–1.4% reversion.
 * - backtest (prod daily bars through 2026-12-19, path-consistent ladder, prod
 *   entry threshold −1.25σ, corrected freeCash accounting): the earlier
 *   no-cap 12%-per-name / 85%-equity variant is 19.88% CAGR, Sharpe 5.60,
 *   1.28% max drawdown, 78.7% win rate, +0.44R average, 10-day hold, 72.2%
 *   average deployment. The current 26%-per-name / 100%-equity + always-on
 *   top-up, 0.75% per-position risk variant is 30.62% CAGR / 5.04 Sharpe /
 *   2.64% max drawdown / 80.95% win / +0.56R / 83.7% deployment *in sample*
 *   (cumulative risk budget enforced). Out of sample (2024 onward) it is
 *   17.8% versus the old baseline's 12.1%; drawdown 1.32% vs 0.90%. See
 *   docs/backtests/2026-12-19-capital-growth.md.
 * - 1/3 off at +1R, full exit at +2R: a 1:1 trim and a 2:1 rest, instead of a
 *   stored +2R target the ladder never used.
 * - The equity budget is 100% and the per-name cap is 26%, so the book runs
 *   roughly four concentrated names. There is no separate position-count
 *   cap. This is a deliberate risk increase from the earlier 85% / 12%
 *   policy to pursue the 30% CAGR target; it is in-sample-led and the
 *   out-of-sample gain is real but smaller. The old 7–12 slot ladder turned a
 *   deposit into idle cash once its ceiling was hit.
 * - Confidence sizing uses a base of cap/1.5 and a 0.5–1.5× multiplier, so the
 *   strongest signal reaches the cap without ever breaching it.
 */
/**
 * Torn money: a new investor's first deposit must be at least 1B.
 * The threshold only gates entry — once an investor has any lot (active or
 * closed), later deposits can be any positive amount. The operator is exempt.
 */
export const CAPITAL_MIN_INITIAL_DEPOSIT = 1_000_000_000n;

/** New-investor entry opens at midnight UTC on 1 January 2027. */
export const CAPITAL_ENTRY_OPENS_AT_ISO = "2027-01-01T00:00:00.000Z";

const ENTRY_OPENS_DATE = new Date(CAPITAL_ENTRY_OPENS_AT_ISO);
const ENTRY_MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

/** Human label for the entry date, e.g. "1 January 2027 at 00:00 UTC". */
export const CAPITAL_ENTRY_OPENS_AT_LABEL = `${ENTRY_OPENS_DATE.getUTCDate()} ${
	ENTRY_MONTHS[ENTRY_OPENS_DATE.getUTCMonth()]
} ${ENTRY_OPENS_DATE.getUTCFullYear()} at ${String(
	ENTRY_OPENS_DATE.getUTCHours(),
).padStart(
	2,
	"0",
)}:${String(ENTRY_OPENS_DATE.getUTCMinutes()).padStart(2, "0")} UTC`;

export function isCapitalEntryOpen(now: Date): boolean {
	return now.getTime() >= ENTRY_OPENS_DATE.getTime();
}

/**
 * Entry gate for new investors. Existing investors (any prior lot) and the
 * operator can deposit before the public entry date.
 */
export function capitalEntryGateError(input: {
	now: Date;
	hasPriorLot: boolean;
	isOperator: boolean;
}): string | null {
	if (input.isOperator || input.hasPriorLot) return null;
	if (isCapitalEntryOpen(input.now)) return null;
	return `New investor entry opens ${CAPITAL_ENTRY_OPENS_AT_LABEL}.`;
}

/** Public error for a deposit that breaks the first-deposit minimum, if any. */
export function depositMinimumError(input: {
	amount: bigint;
	hasPriorLot: boolean;
	isOperator: boolean;
}): string | null {
	if (input.isOperator || input.hasPriorLot) return null;
	if (input.amount >= CAPITAL_MIN_INITIAL_DEPOSIT) return null;
	return "The first deposit for a new investor must be at least $1,000,000,000. Later deposits can be any positive amount.";
}

export const CAPITAL_SIZING = {
	/** Total share of NAV that may be invested at once. */
	maxEquityPct: 100,
	/** Hard per-name cap. Position count is not capped separately. */
	maxStockWeightPct: 26,
	minCashReservePct: 0,
	riskPerTradePct: 0.75,
	minNotional: "10000000",
} as const;

export const CAPITAL_ENTRY_STOP = {
	/** Stop distance in ATRs at entry. */
	atrMultiplier: 2.5,
	/** Never tighter than this percentage of price (noise guard). */
	minPct: 2,
	/** Never wider than this percentage of price (risk-budget guard). */
	maxPct: 2.5,
	/** Full take-profit distance in initial-risk units (R). */
	targetR: 2,
} as const;

export const CAPITAL_EXIT = {
	trailingTriggerR: 1,
	trailingAtrMultiplier: 2,
	trailingPct: 2,
	tightenTrailPct: 1.5,
	scaleOutR: 1,
	scaleOutFraction: 0.3333,
	timeStopDays: 20,
	/**
	 * Minimum R before the z-score thesis exit may fire.
	 *
	 * The thesis exit is volatility-scaled (+1σ) but the stop is a fixed 2%
	 * floor, so in a quiet market the +1σ level can sit at +0.3R. Gating it at
	 * +1R was tested and **rejected**: it raises the average trade from +0.49R
	 * to +0.63R but lowers CAGR from 18.3% to 16.0% and lifts the 20-day time
	 * stops from 121 to 372, because the early z-exit is where the mean-reversion
	 * edge is realised. 0 keeps the thesis exit unconstrained.
	 */
	zExitMinR: 0,
} as const;

export const CAPITAL_CONFIDENCE = {
	minMultiplier: 0.5,
	maxMultiplier: 1.5,
	/** Confidence multiplier applied to new entries while in drawdown. */
	deriskMultiplier: 0.5,
} as const;

/**
 * Target-weight top-ups for existing positions.
 *
 * "eligible" adds only while the normal entry signal still qualifies;
 * "always" restores the confidence target without waiting for a fresh
 * signal. Either way the gap must be at least `minGapPct` percentage points
 * of NAV, which stops tiny round-off top-ups from becoming daily orders.
 */
export const CAPITAL_TOP_UP = {
	mode: "always" as "eligible" | "always",
	minGapPct: 1,
} as const;

/**
 * Reminder cadence for an open trade order.
 *
 * A live recommendation only helps if the owner sees it while it can still be
 * executed. The first alert is sent when the order is created; this derives how
 * often to repeat it until the order fills, is cancelled, or expires. Tied to
 * the validity window (a quarter of it) so a shorter window cannot produce more
 * reminders than the order can survive, with floors/ceilings to keep a 60-minute
 * order at a useful 15-minute cadence instead of a per-cycle ping.
 */
export const CAPITAL_ALERT = {
	minReminderMinutes: 5,
	maxReminderMinutes: 30,
	reminderFraction: 0.25,
	/**
	 * Minimum minutes between replacements of a still-valid buy alert.
	 *
	 * This is a throttle, not a validity window: the order stays open while
	 * `evaluateBuyOrderValidity` passes, no matter how long that takes.
	 */
	buyOrderRefreshMinutes: 5,
	/** Replace a still-valid buy alert sooner when price moved this far. */
	buyOrderRefreshMovePct: 0.25,
} as const;

export function capitalOrderReminderMinutes(
	orderValidityMinutes: number,
): number {
	const validity = Number.isFinite(orderValidityMinutes)
		? orderValidityMinutes
		: 0;
	if (validity <= 0) return CAPITAL_ALERT.minReminderMinutes;
	return Math.min(
		CAPITAL_ALERT.maxReminderMinutes,
		Math.max(
			CAPITAL_ALERT.minReminderMinutes,
			Math.round(validity * CAPITAL_ALERT.reminderFraction),
		),
	);
}

/** Why an open buy recommendation stopped being a valid entry. */
export type CapitalBuyOrderInvalidReason =
	| "position_open"
	| "position_closed"
	| "top_up_not_needed"
	| "signal_ineligible"
	| "price_above_limit"
	| "price_at_or_below_stop";

export interface CapitalBuyOrderValidityInput {
	price: number;
	/** Upper execution limit stored on the order; null means uncapped. */
	maxPrice?: number | null;
	/** Frozen stop; buying at or below it inverts the trade's risk. */
	stopPrice?: number | null;
	/** The stock still passes the book's entry screen at the current price. */
	signalEligible: boolean;
	/** The book already holds this stock, so a second entry is not wanted. */
	positionOpen?: boolean;
	/**
	 * This buy is a target-weight top-up for an existing position, not a new
	 * entry. It needs the position open but does not need the entry signal.
	 */
	topUp?: boolean;
	/** Current gap to the top-up's target weight, in percentage points of NAV. */
	topUpGapPct?: number;
}

export interface CapitalBuyOrderValidity {
	valid: boolean;
	reason: CapitalBuyOrderInvalidReason | null;
}

/**
 * Decides whether an open buy recommendation is still worth buying.
 *
 * The lower edge of the stored limit band is deliberately not a cancellation
 * trigger: a price below it is a cheaper entry against the same frozen stop,
 * so the trade's risk is smaller, not worse. The upper edge is a hard ceiling
 * (never pay more than planned), and a price at or below the stop means the
 * trade no longer has a sensible risk-reward.
 */
export function evaluateBuyOrderValidity(
	input: CapitalBuyOrderValidityInput,
): CapitalBuyOrderValidity {
	if (input.topUp) {
		if (!input.positionOpen) {
			return { valid: false, reason: "position_closed" };
		}
		if (
			input.topUpGapPct !== undefined &&
			input.topUpGapPct < CAPITAL_TOP_UP.minGapPct
		) {
			return { valid: false, reason: "top_up_not_needed" };
		}
	} else {
		if (input.positionOpen) return { valid: false, reason: "position_open" };
		if (!input.signalEligible) {
			return { valid: false, reason: "signal_ineligible" };
		}
	}
	if (
		input.maxPrice !== null &&
		input.maxPrice !== undefined &&
		input.price > input.maxPrice
	) {
		return { valid: false, reason: "price_above_limit" };
	}
	if (
		input.stopPrice !== null &&
		input.stopPrice !== undefined &&
		input.stopPrice > 0 &&
		input.price <= input.stopPrice
	) {
		return { valid: false, reason: "price_at_or_below_stop" };
	}
	return { valid: true, reason: null };
}

/**
 * Whether a still-valid buy alert should be replaced (delete + resend) now.
 *
 * Time only throttles the refresh; it never closes the order. A material price
 * move refreshes sooner so the owner never acts on a stale quote.
 */
export function shouldRefreshBuyAlert(input: {
	nowMs: number;
	lastAlertAtMs: number;
	lastAlertPrice: number;
	price: number;
	refreshMinutes?: number;
	movePct?: number;
}): boolean {
	const refreshMs =
		(input.refreshMinutes ?? CAPITAL_ALERT.buyOrderRefreshMinutes) * 60_000;
	if (input.nowMs - input.lastAlertAtMs >= refreshMs) return true;
	if (input.lastAlertPrice > 0 && input.price > 0) {
		const movePct = Math.abs(input.price / input.lastAlertPrice - 1) * 100;
		return movePct >= (input.movePct ?? CAPITAL_ALERT.buyOrderRefreshMovePct);
	}
	return false;
}

/** Why an open sell recommendation stopped being worth executing. */
export type CapitalSellOrderInvalidReason =
	"position_closed" | "exit_no_longer_indicated" | "withdrawal_covered";

/**
 * Consecutive soft-invalid checks before a sell alert is withdrawn. The engine
 * runs once a minute, so three checks give the owner roughly three minutes to
 * fill by hand after the alert, while a setup that is genuinely gone still
 * closes promptly.
 */
export const SELL_SOFT_INVALID_CHECKS = 3;

/**
 * Consecutive soft-invalid checks before a buy alert is withdrawn. The entry
 * score is a threshold on a moving price, so a sub-cent move near the cutoff
 * can flip eligibility off and on; the same grace the sell side gets keeps a
 * flicker from cancelling an order the owner is in the middle of executing.
 */
export const BUY_SOFT_INVALID_CHECKS = 3;

export interface SellSoftInvalidationDecision {
	/** True once the order should be expired and its alert cancelled. */
	expire: boolean;
	/** Counter to retain for the next check; zero after a clear or expiry. */
	count: number;
}

/**
 * Applies one revalidation check to the soft-invalidation counter for a sell
 * order. Only `exit_no_longer_indicated` gets the grace period; the other
 * invalidation reasons are structural and expire immediately. A still-valid
 * check resets the counter.
 */
export function advanceSellSoftInvalidation(input: {
	valid: boolean;
	reason: CapitalSellOrderInvalidReason | null;
	priorCount: number;
	requiredChecks?: number;
}): SellSoftInvalidationDecision {
	if (input.valid) return { expire: false, count: 0 };
	if (input.reason !== "exit_no_longer_indicated") {
		return { expire: true, count: 0 };
	}
	const next = Math.max(0, input.priorCount) + 1;
	const required = input.requiredChecks ?? SELL_SOFT_INVALID_CHECKS;
	if (next < required) return { expire: false, count: next };
	return { expire: true, count: 0 };
}

/**
 * Applies one revalidation check to the soft-invalidation counter for a buy
 * order. Only `signal_ineligible` gets the grace period; price and position
 * reasons are hard invalidations and expire immediately. A still-valid check
 * resets the counter.
 */
export function advanceBuySoftInvalidation(input: {
	valid: boolean;
	reason: CapitalBuyOrderInvalidReason | null;
	priorCount: number;
	requiredChecks?: number;
}): SellSoftInvalidationDecision {
	if (input.valid) return { expire: false, count: 0 };
	if (input.reason !== "signal_ineligible") {
		return { expire: true, count: 0 };
	}
	const next = Math.max(0, input.priorCount) + 1;
	const required = input.requiredChecks ?? BUY_SOFT_INVALID_CHECKS;
	if (next < required) return { expire: false, count: next };
	return { expire: true, count: 0 };
}

export interface CapitalSellOrderValidityInput {
	/** Shares still held in the book for this stock. */
	positionShares: number;
	/** Shares already executed against this order. */
	filledShares?: number;
	/** What the exit evaluator says about the position right now. */
	exitAction: "hold" | "sell" | "scale_out";
	/** The order's own reason; `liquidity` is driven by withdrawals, not price. */
	exitReason: string | null;
	/** Approved redemptions still waiting for cash. */
	pendingWithdrawals: boolean;
	/** The book's cash is negative; a liquidity sale is also needed then. */
	cashDeficit?: boolean;
}

export interface CapitalSellOrderValidity {
	valid: boolean;
	reason: CapitalSellOrderInvalidReason | null;
}

/**
 * Decides whether an open sell recommendation still has a reason to exist.
 *
 * Like a buy, a sell alert is not a coupon with an expiry date: it is valid
 * while the exit setup that produced it still holds at the current price.
 * A liquidity sale is tied to the cash need it funds (pending withdrawals or
 * an overdrawn book) rather than the exit signal.
 */
export function evaluateSellOrderValidity(
	input: CapitalSellOrderValidityInput,
): CapitalSellOrderValidity {
	if (input.positionShares <= 0) {
		return { valid: false, reason: "position_closed" };
	}
	// A partly executed order is an execution in progress: the exit was
	// already acted on, so letting it finish is safer than cancelling it.
	if ((input.filledShares ?? 0) > 0) {
		return { valid: true, reason: null };
	}
	if (input.exitReason === "liquidity") {
		return input.pendingWithdrawals || input.cashDeficit
			? { valid: true, reason: null }
			: { valid: false, reason: "withdrawal_covered" };
	}
	if (input.exitAction === "hold") {
		return { valid: false, reason: "exit_no_longer_indicated" };
	}
	return { valid: true, reason: null };
}

/** Base weight before the confidence multiplier; 17.33% × 1.5 = 26%. */
export const CAPITAL_BASE_WEIGHT_PCT =
	CAPITAL_SIZING.maxStockWeightPct / CAPITAL_CONFIDENCE.maxMultiplier;

/**
 * Maps a 0–100 signal score to a 0.5–1.5 position-size multiplier.
 *
 * Deliberately simple so a score change is auditable: `0.5 + score/100`.
 * A score of 65 (the entry floor) sizes at ~1.15×, 82 at ~1.32×, 100 at 1.5×.
 */
export function confidenceMultiplier(score: number): number {
	if (!Number.isFinite(score)) return CAPITAL_CONFIDENCE.minMultiplier;
	const normalized = Math.min(1, Math.max(0, score / 100));
	return (
		CAPITAL_CONFIDENCE.minMultiplier +
		normalized *
			(CAPITAL_CONFIDENCE.maxMultiplier - CAPITAL_CONFIDENCE.minMultiplier)
	);
}

/** Machine-readable exit reasons, persisted on orders/fills and shown in the UI. */
export const CAPITAL_EXIT_REASONS = [
	"stop",
	"trail",
	"scale_out",
	"target",
	"tighten_trail",
	"reversal",
	"thesis",
	"time",
	"error_review",
	"liquidity",
	"manual",
	"none",
	"unknown",
] as const;
export type CapitalExitReason = (typeof CAPITAL_EXIT_REASONS)[number];

export const CAPITAL_EXIT_REASON_LABELS: Record<CapitalExitReason, string> = {
	stop: "Hard stop",
	trail: "Trailing stop",
	scale_out: "Scale out",
	target: "Target hit",
	tighten_trail: "Tightened trail",
	reversal: "Mean reversion",
	thesis: "Thesis broke",
	time: "Time stop",
	error_review: "Error-trade review",
	liquidity: "Withdrawal liquidity",
	manual: "Manual",
	none: "—",
	unknown: "Unknown",
};

export function capitalExitReasonLabel(
	reason: string | null | undefined,
): string | null {
	if (!reason) return null;
	return isCapitalExitReason(reason)
		? CAPITAL_EXIT_REASON_LABELS[reason]
		: reason;
}

export function isCapitalExitReason(
	value: unknown,
): value is CapitalExitReason {
	return (
		typeof value === "string" &&
		(CAPITAL_EXIT_REASONS as readonly string[]).includes(value)
	);
}

/**
 * True when a stop-out is recent enough to keep the name out of the book.
 *
 * After a stop-out the same oversold stock often still screens; without this
 * gate the engine can re-buy it on the next cycle and pay the spread twice.
 */
export function isStopCooldownActive(
	lastStopOutAt: Date | null | undefined,
	now: Date,
	cooldownDays: number,
): boolean {
	if (!lastStopOutAt || !Number.isFinite(cooldownDays) || cooldownDays <= 0) {
		return false;
	}
	const elapsedMs = now.getTime() - lastStopOutAt.getTime();
	return elapsedMs >= 0 && elapsedMs < cooldownDays * 86_400_000;
}

/** Percentage drawdown from a per-unit NAV peak (flow-insensitive). */
export function drawdownPctFromPeak(
	currentNavPerUnit: number,
	peakNavPerUnit: number,
): number | null {
	if (
		!Number.isFinite(currentNavPerUnit) ||
		!Number.isFinite(peakNavPerUnit) ||
		peakNavPerUnit <= 0
	) {
		return null;
	}
	return ((currentNavPerUnit - peakNavPerUnit) / peakNavPerUnit) * 100;
}

/** Percentage return since the start of the current UTC day. */
export function dailyReturnPct(
	currentNavPerUnit: number,
	dayStartNavPerUnit: number,
): number | null {
	if (
		!Number.isFinite(currentNavPerUnit) ||
		!Number.isFinite(dayStartNavPerUnit) ||
		dayStartNavPerUnit <= 0
	) {
		return null;
	}
	return ((currentNavPerUnit - dayStartNavPerUnit) / dayStartNavPerUnit) * 100;
}

/**
 * A single market poll that moves more than this percentage is treated as a
 * bad print and skipped for the cycle. Torn stocks can gap on news, so the
 * band is deliberately wide; the point is to catch obviously corrupt ticks,
 * not to smooth normal volatility.
 */
export const CAPITAL_PRICE_GUARD_PCT = 25;

export function isPriceOutlier(
	previous: number,
	next: number,
	maxPct = CAPITAL_PRICE_GUARD_PCT,
): boolean {
	if (
		!Number.isFinite(previous) ||
		!Number.isFinite(next) ||
		previous <= 0 ||
		next <= 0
	) {
		return true;
	}
	return Math.abs(next / previous - 1) * 100 > maxPct;
}
