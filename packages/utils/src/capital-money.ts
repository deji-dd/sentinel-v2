/**
 * Exact decimal arithmetic for Sentinel Capital.
 *
 * PostgreSQL stores money and units as `numeric`, which arrives in TypeScript
 * as a decimal string. Converting those strings to `number` loses cents (and,
 * at fund scale, dollars), so every monetary path parses to a scaled `bigint`
 * first. Two scales are used:
 *
 * - Money: 12 decimal places, matching the `numeric(38, 12)` columns. NAV needs
 *   the full precision: at a $19B book, 4 decimals rounded the unit price by
 *   enough to shift investor values by hundreds of thousands of dollars, and
 *   6 decimals would still leave a ~$10k rounding step at that scale. At the
 *   ~$57B book one 1e-12 NAV step is about $0.06; at a $1T book it is about
 *   $1 (still 1e-12 relative). The ledger derives NAV fresh rather than
 *   chaining rounded values, so the rounding does not accumulate.
 * - Units: 6 decimal places. Unit balances are ownership fractions, not cash.
 *
 * The scale is part of the contract: a `Money` is always scaled by
 * `MONEY_SCALE`, a `Units` by `UNIT_SCALE`. Mixing them is a bug, and the
 * helpers below are the only intended bridge. (`ZERO_MONEY`, `PAR_MONEY` and
 * `ZERO_UNITS` are named constants so callers rarely need a bare literal.)
 */

/** Cash, scaled by {@link MONEY_SCALE} (12 decimal places). */
export type Money = bigint;
/** An ownership fraction, scaled by {@link UNIT_SCALE} (6 decimal places). */
export type Units = bigint;

/** 12 decimal places, matching PostgreSQL's money columns. */
export const MONEY_SCALE = 1_000_000_000_000n;
/** 6 decimal places. */
export const UNIT_SCALE = 1_000_000n;
/** The display standard for the unit price / NAV. */
export const NAV_DISPLAY_DECIMALS = 6;

/** Named zeros, so callers rarely need a bare `0n`. */
export const ZERO_MONEY: Money = 0n;
export const ZERO_UNITS: Units = 0n;
/** $1.00 — the NAV of an empty book and the issue price at inception. */
export const PAR_MONEY: Money = MONEY_SCALE;

/** The only scales this module knows; every other scale is a programming error. */
const SCALE_DECIMALS: ReadonlyMap<bigint, number> = new Map([
	[MONEY_SCALE, 12],
	[UNIT_SCALE, 6],
]);

function decimalsForScale(scale: bigint): number {
	const decimals = SCALE_DECIMALS.get(scale);
	if (decimals === undefined) {
		throw new Error(`Unsupported decimal scale: ${scale.toString()}`);
	}
	return decimals;
}

/**
 * Parses a decimal string to a scaled integer, rounding half-up on the last
 * retained digit. Accepts a leading sign, integer-only values and values with
 * fewer fractional digits than the scale.
 *
 * An empty value means "no amount" and returns `0n`. Any other malformed value
 * throws: silently turning `"1,234.56"` or `"N/A"` into zero would book a
 * $0 deposit or payout. Exponent notation is rejected rather than guessing
 * what `1e21` means.
 */
export function parseDecimal(value: string | number, scale: bigint): bigint {
	const raw = typeof value === "number" ? String(value) : value.trim();
	if (!raw) return 0n;

	if (raw.includes("e") || raw.includes("E")) {
		throw new Error(`Unsupported decimal notation: ${raw}`);
	}

	const negative = raw.startsWith("-");
	const unsigned = negative
		? raw.slice(1)
		: raw.startsWith("+")
			? raw.slice(1)
			: raw;
	if (!/^\d*(\.\d*)?$/.test(unsigned) || unsigned === ".") {
		throw new Error(`Invalid decimal value: ${raw}`);
	}

	const decimals = decimalsForScale(scale);
	const [integerPart = "0", fractionPart = ""] = unsigned.split(".");
	const fraction = (fractionPart + "0".repeat(decimals + 1)).slice(
		0,
		decimals + 1,
	);

	let scaled = BigInt(integerPart || "0") * scale;
	const kept = fraction.slice(0, decimals);
	if (kept) scaled += BigInt(kept);

	const next = fraction[decimals];
	if (next && Number.parseInt(next, 10) >= 5) {
		scaled += 1n;
	}

	return negative ? -scaled : scaled;
}

/** Formats a scaled integer as a plain decimal string with no exponent. */
export function formatScaledDecimal(value: bigint, scale: bigint): string {
	const negative = value < 0n;
	const absolute = negative ? -value : value;
	const integer = absolute / scale;
	const fraction = absolute % scale;
	const decimals = decimalsForScale(scale);
	const padded = fraction.toString().padStart(decimals, "0").replace(/0+$/, "");
	const body = padded.length > 0 ? `${integer}.${padded}` : integer.toString();
	return negative ? `-${body}` : body;
}

export function parseMoney(value: string | number): Money {
	return parseDecimal(value, MONEY_SCALE) as Money;
}

export function formatMoney(value: Money): string {
	return formatScaledDecimal(value, MONEY_SCALE);
}

/**
 * Display-only USD for alert embeds: grouped thousands and two decimals
 * (`$1,234,567.89`). Ledger arithmetic stays in `Money`; this is purely for
 * human-facing strings.
 */
export function formatUsdWithCommas(value: Money): string {
	const amount = moneyToNumber(value);
	if (!Number.isFinite(amount)) return "—";
	const absolute = Math.abs(amount).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	});
	return `${amount < 0 && absolute !== "0.00" ? "-" : ""}$${absolute}`;
}

/**
 * Formats a unit price / NAV for human-facing strings at the fixed 6-decimal
 * display standard. Internal arithmetic and storage use the full 12 decimals;
 * every API, card, chart and alert should render through this or an equivalent
 * fixed-6 formatter so the visible precision cannot drift between surfaces.
 */
export function formatNavPerUnit(value: Money): string {
	const numeric = moneyToNumber(value);
	if (!Number.isFinite(numeric)) return "—";
	return numeric.toFixed(NAV_DISPLAY_DECIMALS);
}

export function parseUnits(value: string | number): Units {
	return parseDecimal(value, UNIT_SCALE) as Units;
}

export function formatUnits(value: Units): string {
	return formatScaledDecimal(value, UNIT_SCALE);
}

/** `toNumber` is for display and rates only; never for ledger arithmetic. */
export function toNumber(value: bigint, scale: bigint): number {
	return Number(value) / Number(scale);
}

export function moneyToNumber(value: Money): number {
	return toNumber(value, MONEY_SCALE);
}

export function unitsToNumber(value: Units): number {
	return toNumber(value, UNIT_SCALE);
}

export function addMoney(...values: Money[]): Money {
	let total = 0n;
	for (const value of values) total += value;
	return total as Money;
}

export function addUnits(...values: Units[]): Units {
	let total = 0n;
	for (const value of values) total += value;
	return total as Units;
}

export function absMoney(value: Money): Money {
	return (value < 0n ? -value : value) as Money;
}

export function maxMoney(a: Money, b: Money): Money {
	return (a > b ? a : b) as Money;
}

export function minMoney(a: Money, b: Money): Money {
	return (a < b ? a : b) as Money;
}

/** Rounds a money amount down to a whole dollar. */
export function floorMoney(value: Money): Money {
	const remainder = value % MONEY_SCALE;
	const whole = value - remainder;
	return (remainder < 0n ? whole - MONEY_SCALE : whole) as Money;
}

/** Integer division with half-up rounding; returns 0 for a zero denominator. */
export function divideRound(numerator: bigint, denominator: bigint): bigint {
	if (denominator === 0n) return 0n;
	const negative = numerator < 0n !== denominator < 0n;
	const absNumerator = numerator < 0n ? -numerator : numerator;
	const absDenominator = denominator < 0n ? -denominator : denominator;
	const quotient = absNumerator / absDenominator;
	const remainder = absNumerator % absDenominator;
	const rounded = remainder * 2n >= absDenominator ? quotient + 1n : quotient;
	return negative ? -rounded : rounded;
}

/** Scales a money amount by fractional basis points, rounding half-up. */
export function mulBps(amount: Money, bps: number): Money {
	if (!Number.isFinite(bps) || bps === 0) return ZERO_MONEY;
	// Keep fractional bps (e.g. 12.5) instead of truncating them to 12. One
	// extra 10^4 factor carries the bps fraction until the final division.
	const scaledBps = Math.round(bps * 10_000);
	if (!Number.isSafeInteger(scaledBps)) {
		throw new Error(`Basis-point value out of range: ${bps}`);
	}
	return divideRound(amount * BigInt(scaledBps), 100_000_000n) as Money;
}

/**
 * Scales a money amount by a percentage (e.g. 0.5 for 0.5%). The percentage is
 * converted to basis points without losing fractional precision.
 */
export function mulPct(amount: Money, pct: number): Money {
	return mulBps(amount, pct * 100);
}

/** Notional money for an integer share quantity at a quoted price. */
export function moneyFromPriceShares(
	price: string | number,
	shares: number,
): Money {
	if (!Number.isFinite(shares) || shares <= 0) return ZERO_MONEY;
	return (parseMoney(price) * BigInt(Math.trunc(shares))) as Money;
}

/** Market value of a unit balance at a unit price. */
export function valueOfUnits(navPerUnit: Money, units: Units): Money {
	return divideRound(navPerUnit * units, UNIT_SCALE) as Money;
}

/** Units to issue for a cash amount at the given unit price. */
export function unitsForAmount(amount: Money, navPerUnit: Money): Units {
	if (navPerUnit <= 0n) return ZERO_UNITS;
	return divideRound(amount * UNIT_SCALE, navPerUnit) as Units;
}

/** Units to redeem for a cash amount at the given unit price. */
export function unitsForRedemption(amount: Money, navPerUnit: Money): Units {
	return unitsForAmount(amount, navPerUnit);
}

/**
 * Value of `units` when the whole fund is worth `totalValue` across
 * `totalUnits`. Uses the exact ownership share instead of multiplying by a
 * rounded unit price, so investor values sum back to the fund's NAV.
 */
export function allocateValue(
	totalValue: Money,
	totalUnits: Units,
	units: Units,
): Money {
	if (totalUnits <= 0n || units <= 0n) return ZERO_MONEY;
	return divideRound(totalValue * units, totalUnits) as Money;
}

/** Unit price from total fund value and outstanding units. */
export function navFromValueUnits(totalValue: Money, units: Units): Money {
	if (units <= 0n) return PAR_MONEY;
	return divideRound(totalValue * UNIT_SCALE, units) as Money;
}

/**
 * Return since inception as a percentage.
 *
 * Units are struck at par ($1.00), and later deposits are issued at the
 * prevailing NAV, so par is the only correct inception anchor. The earliest
 * stored snapshot is not: the accounting worker floors daily buckets to 00:00
 * and overwrites them during the day, so a new book's first daily row holds
 * the first day's *close*, not the value at inception.
 */
export function navReturnFromParPct(navPerUnit: Money): number {
	const par = moneyToNumber(PAR_MONEY);
	return ((moneyToNumber(navPerUnit) - par) / par) * 100;
}

/**
 * Compound annual growth rate from the $1.00 par anchor, as a percentage.
 *
 * Unlike a simple annualization (`return × 365 / days`), this compounds the
 * unit-price factor: it is the constant yearly rate that turns par into today's
 * unit price over the track record. Two years of +21% is 10% CAGR, while the
 * simple version would claim 10.5%. Null below one day, where no annualization
 * is meaningful.
 */
export function cagrFromParPct(navPerUnit: Money, days: number): number | null {
	if (!Number.isFinite(days) || days < 1) return null;
	const factor = moneyToNumber(navPerUnit);
	if (!Number.isFinite(factor) || factor <= 0) return null;
	return (factor ** (365 / days) - 1) * 100;
}

/**
 * Worst peak-to-trough decline of a chronological value series, as a positive
 * percentage (30 means the series fell 30% from its running peak).
 *
 * Non-positive and non-finite points are skipped: a unit price cannot be zero
 * or negative, so such a row is bad data rather than a total loss. Null when
 * the series has no usable point.
 */
export function maxDrawdownPct(values: readonly number[]): number | null {
	let peak = Number.NEGATIVE_INFINITY;
	let worst = 0;
	let seen = 0;
	for (const value of values) {
		if (!Number.isFinite(value) || value <= 0) continue;
		seen += 1;
		if (value > peak) peak = value;
		worst = Math.max(worst, (peak - value) / peak);
	}
	return seen > 0 ? worst * 100 : null;
}

/**
 * Annualized Sharpe ratio of a chronological value series.
 *
 * The risk-free rate is zero: Torn has no meaningful risk-free instrument, and
 * the backtest metrics use the same convention. Returns are simple
 * period-over-period changes, annualized by `sqrt(periodsPerYear)`. Null with
 * fewer than two returns or zero volatility (a flat series has no ratio).
 */
export function sharpeFromValues(
	values: readonly number[],
	periodsPerYear = 365,
): number | null {
	const returns: number[] = [];
	for (let index = 1; index < values.length; index++) {
		const previous = values[index - 1];
		const current = values[index];
		if (
			previous === undefined ||
			current === undefined ||
			!Number.isFinite(previous) ||
			!Number.isFinite(current) ||
			previous <= 0 ||
			current <= 0
		) {
			continue;
		}
		returns.push(current / previous - 1);
	}
	if (returns.length < 2) return null;
	const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
	const variance =
		returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
		(returns.length - 1);
	const std = Math.sqrt(variance);
	if (!Number.isFinite(std) || std <= 0) return null;
	return (mean / std) * Math.sqrt(periodsPerYear);
}

/** Clamps a value into `[0, max]`; useful for partial payments. */
export function clampMoney(value: Money, max: Money): Money {
	if (value <= 0n) return ZERO_MONEY;
	if (value > max) return max;
	return value;
}

/** Formats a percentage for Discord/dashboard copy. */
export function formatPct(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return `${value.toFixed(digits)}%`;
}

/** Formats a money string for compact display (used by Discord embeds). */
export function formatCompactMoney(value: Money): string {
	const amount = moneyToNumber(value);
	const abs = Math.abs(amount);
	if (abs >= 1_000_000_000_000)
		return `$${(amount / 1_000_000_000_000).toFixed(2)}T`;
	if (abs >= 1_000_000_000) return `$${(amount / 1_000_000_000).toFixed(2)}B`;
	if (abs >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}M`;
	if (abs >= 1_000) return `$${(amount / 1_000).toFixed(2)}K`;
	return `$${amount.toFixed(2)}`;
}
