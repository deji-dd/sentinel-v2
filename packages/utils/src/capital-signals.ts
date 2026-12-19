/**
 * Pure price-action engine for the Sentinel Capital trading book.
 *
 * This is intentionally not a dividend/block optimizer. The fund is long-only
 * and trades shares for price appreciation, so every input here is price
 * derived: returns, volatility, ATR, EMA, RSI, Bollinger z-score, drawdown and
 * relative strength. There is no volume input because Torn's API exposes none,
 * and inventing one would make the score look more informed than it is.
 *
 * The functions are pure so the scheduler can run them against a fixture and
 * the API can explain a recommendation from the same numbers.
 */

import {
	type Money,
	moneyFromPriceShares,
	moneyToNumber,
	parseMoney,
	ZERO_MONEY,
} from "./capital-money";
import type { CapitalExitReason } from "./capital-policy";

export interface CapitalCandle {
	/** Unix seconds. */
	timestamp: number;
	open: number;
	high: number;
	low: number;
	close: number;
	/**
	 * Shares outstanding at the candle, when the store has it. This is the only
	 * flow proxy Torn exposes: there is no volume or order book. Optional so
	 * existing fixtures and 5m/60m aggregates stay valid.
	 */
	shares?: number | null;
}

export interface CapitalReturnSet {
	h1: number | null;
	h4: number | null;
	d1: number | null;
	d3: number | null;
	d7: number | null;
	d30: number | null;
	d90: number | null;
}

export interface CapitalStockFeatures {
	stockId: number;
	price: number;
	historyDays: number;
	returns: CapitalReturnSet;
	volatilityPct: number;
	atr: number;
	ema20: number;
	ema50: number;
	/** Simple 20-period mean of closes. The reversal target. */
	sma20: number;
	/** Standard deviation of the 20 closes. z score = (price - sma20) / sd20. */
	sd20: number;
	rsi14: number;
	zscore20: number;
	/** Negative numbers are drawdowns from the window high. */
	drawdown30Pct: number;
	drawdown90Pct: number;
	relativeStrength30Pct: number | null;
	/** Percent change in shares outstanding; null when the candles lack it. */
	sharesChange7Pct: number | null;
	sharesChange30Pct: number | null;
	regimeOn: boolean;
}

export interface CapitalFeatureInput {
	stockId: number;
	price: number;
	candles: CapitalCandle[];
	marketCandles?: CapitalCandle[];
	regimeOn: boolean;
}

const DAY_SECONDS = 86_400;

function sortedCandles(candles: CapitalCandle[]): CapitalCandle[] {
	return [...candles]
		.filter(
			(candle) =>
				Number.isFinite(candle.timestamp) &&
				Number.isFinite(candle.close) &&
				candle.close > 0,
		)
		.sort((a, b) => a.timestamp - b.timestamp);
}

function closeAtOrBefore(
	candles: CapitalCandle[],
	target: number,
): number | null {
	let chosen: number | null = null;
	for (const candle of candles) {
		if (candle.timestamp <= target) chosen = candle.close;
		else break;
	}
	return chosen;
}

/** Percentage return from the close at `targetSeconds` to the current price. */
export function returnPct(
	candles: CapitalCandle[],
	targetSeconds: number,
	currentPrice: number,
): number | null {
	const sorted = sortedCandles(candles);
	const last = sorted[sorted.length - 1];
	if (!last) return null;
	const reference = closeAtOrBefore(sorted, last.timestamp - targetSeconds);
	if (reference === null || reference <= 0) return null;
	return ((currentPrice - reference) / reference) * 100;
}

function standardDeviation(values: number[]): number {
	if (values.length < 2) return 0;
	const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
	const variance =
		values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
		(values.length - 1);
	return Math.sqrt(variance);
}

function mean(values: number[]): number {
	if (values.length === 0) return 0;
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Latest shares outstanding at or before `target`, walking the sorted candles
 * backwards. Returns null when the store has no flow data for that window.
 */
function sharesAtOrBefore(
	candles: CapitalCandle[],
	target: number,
): number | null {
	for (let i = candles.length - 1; i >= 0; i--) {
		const candle = candles[i];
		if (!candle || candle.timestamp > target) continue;
		if (
			typeof candle.shares === "number" &&
			Number.isFinite(candle.shares) &&
			candle.shares > 0
		) {
			return candle.shares;
		}
	}
	return null;
}

function sharesChange(
	candles: CapitalCandle[],
	latest: number | null,
	days: number,
): number | null {
	if (latest === null) return null;
	const last = candles[candles.length - 1];
	if (!last) return null;
	const reference = sharesAtOrBefore(
		candles,
		last.timestamp - days * DAY_SECONDS,
	);
	if (reference === null || reference <= 0) return null;
	return ((latest - reference) / reference) * 100;
}

/** Exponential moving average; returns the newest value. */
export function ema(values: number[], period: number): number {
	if (values.length === 0 || period <= 0) return 0;
	const multiplier = 2 / (period + 1);
	let current = values[0] ?? 0;
	for (let i = 1; i < values.length; i++) {
		const value = values[i];
		if (value === undefined) continue;
		current = (value - current) * multiplier + current;
	}
	return current;
}

/** Wilder's RSI over the supplied closes; 50 when there is not enough data. */
export function rsi(values: number[], period = 14): number {
	if (values.length < 2) return 50;
	let gains = 0;
	let losses = 0;
	const start = Math.max(1, values.length - period);
	for (let i = start; i < values.length; i++) {
		const previous = values[i - 1];
		const current = values[i];
		if (previous === undefined || current === undefined) continue;
		const change = current - previous;
		if (change >= 0) gains += change;
		else losses -= change;
	}
	const count = Math.max(1, values.length - start);
	const averageGain = gains / count;
	const averageLoss = losses / count;
	if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
	const relativeStrength = averageGain / averageLoss;
	return 100 - 100 / (1 + relativeStrength);
}

/** Average true range over the last `period` candles. */
export function atr(candles: CapitalCandle[], period = 14): number {
	const sorted = sortedCandles(candles);
	if (sorted.length < 2) return 0;
	const ranges: number[] = [];
	for (let i = 1; i < sorted.length; i++) {
		const current = sorted[i];
		const previous = sorted[i - 1];
		if (!current || !previous) continue;
		const trueRange = Math.max(
			current.high - current.low,
			Math.abs(current.high - previous.close),
			Math.abs(current.low - previous.close),
		);
		ranges.push(trueRange);
	}
	const recent = ranges.slice(-period);
	return mean(recent);
}

function maxHigh(candles: CapitalCandle[], windowSeconds: number): number {
	const sorted = sortedCandles(candles);
	const last = sorted[sorted.length - 1];
	if (!last) return 0;
	const cutoff = last.timestamp - windowSeconds;
	let high = 0;
	for (const candle of sorted) {
		if (candle.timestamp < cutoff) continue;
		if (candle.high > high) high = candle.high;
	}
	return high;
}

/**
 * Daily market regime: is the market index above its `smaDays`-day SMA?
 *
 * When there is not enough history the function returns `on: true` with
 * `days` below the threshold; the engine labels the run low-confidence rather
 * than pretending a bear market was detected.
 */
export function computeMarketRegime(
	marketCandles: CapitalCandle[],
	smaDays: number,
): { on: boolean; days: number } {
	const sorted = sortedCandles(marketCandles);
	if (sorted.length === 0) return { on: true, days: 0 };

	const byDay = new Map<number, number>();
	for (const candle of sorted) {
		const day = Math.floor(candle.timestamp / DAY_SECONDS);
		byDay.set(day, candle.close);
	}
	const days = [...byDay.keys()].sort((a, b) => a - b);
	const closes = days
		.map((day) => byDay.get(day))
		.filter((value): value is number => value !== undefined);
	const last = closes[closes.length - 1];
	if (last === undefined) return { on: true, days: 0 };
	if (closes.length < smaDays) return { on: true, days: closes.length };

	const window = closes.slice(-smaDays);
	const average = mean(window);
	return { on: last >= average, days: closes.length };
}

/** Computes every feature the score consumes. */
export function computeFeatures(
	input: CapitalFeatureInput,
): CapitalStockFeatures | null {
	const candles = sortedCandles(input.candles);
	const last = candles[candles.length - 1];
	if (!last) return null;

	const price = input.price > 0 ? input.price : last.close;
	if (!Number.isFinite(price) || price <= 0) return null;

	const first = candles[0];
	const closes = candles.map((candle) => candle.close);
	const returns: CapitalReturnSet = {
		h1: returnPct(candles, 3_600, price),
		h4: returnPct(candles, 4 * 3_600, price),
		d1: returnPct(candles, DAY_SECONDS, price),
		d3: returnPct(candles, 3 * DAY_SECONDS, price),
		d7: returnPct(candles, 7 * DAY_SECONDS, price),
		d30: returnPct(candles, 30 * DAY_SECONDS, price),
		d90: returnPct(candles, 90 * DAY_SECONDS, price),
	};

	const recentCloses = closes.slice(
		-Math.max(3, Math.min(closes.length, 1_000)),
	);
	const pctChanges: number[] = [];
	for (let i = 1; i < recentCloses.length; i++) {
		const previous = recentCloses[i - 1];
		const current = recentCloses[i];
		if (previous === undefined || current === undefined || previous <= 0)
			continue;
		pctChanges.push(((current - previous) / previous) * 100);
	}

	const intervalSeconds =
		candles.length >= 2
			? Math.max(
					60,
					(candles[candles.length - 1]?.timestamp ?? 0) -
						(candles[candles.length - 2]?.timestamp ?? 0),
				)
			: DAY_SECONDS;
	const periodsPerYear = (365 * DAY_SECONDS) / intervalSeconds;
	const volatilityPct =
		standardDeviation(pctChanges) * Math.sqrt(periodsPerYear);

	const sma20 = mean(closes.slice(-20));
	const sd20 = standardDeviation(closes.slice(-20));
	const zscore20 = sd20 > 0 ? (price - sma20) / sd20 : 0;

	const latestShares = sharesAtOrBefore(candles, last.timestamp);
	const sharesChange7Pct = sharesChange(candles, latestShares, 7);
	const sharesChange30Pct = sharesChange(candles, latestShares, 30);

	const windowHigh30 = maxHigh(candles, 30 * DAY_SECONDS);
	const windowHigh90 = maxHigh(candles, 90 * DAY_SECONDS);
	const drawdown30Pct =
		windowHigh30 > 0 ? ((price - windowHigh30) / windowHigh30) * 100 : 0;
	const drawdown90Pct =
		windowHigh90 > 0 ? ((price - windowHigh90) / windowHigh90) * 100 : 0;

	const marketReturns = input.marketCandles
		? (() => {
				const sortedMarket = sortedCandles(input.marketCandles);
				const marketLast = sortedMarket[sortedMarket.length - 1];
				return marketLast
					? returnPct(sortedMarket, 30 * DAY_SECONDS, marketLast.close)
					: null;
			})()
		: null;
	const relativeStrength30Pct =
		returns.d30 !== null && marketReturns !== null
			? returns.d30 - marketReturns
			: null;

	return {
		stockId: input.stockId,
		price,
		historyDays:
			first && last.timestamp > first.timestamp
				? (last.timestamp - first.timestamp) / DAY_SECONDS
				: 0,
		returns,
		volatilityPct,
		atr: atr(candles, 14),
		ema20: ema(closes, 20),
		ema50: ema(closes, 50),
		sma20,
		sd20,
		rsi14: rsi(closes, 14),
		zscore20,
		drawdown30Pct,
		drawdown90Pct,
		relativeStrength30Pct,
		sharesChange7Pct,
		sharesChange30Pct,
		regimeOn: input.regimeOn,
	};
}

/** Which alpha the score expresses. */
export type CapitalSignalMode = "momentum" | "reversal";

export interface CapitalScoringConfig {
	/** Defaults to `momentum` so old fixtures and stored snapshots keep working. */
	mode?: CapitalSignalMode;
	minEntryScore: number;
	maxRsi: number;
	overboughtSigma: number;
	/** Enter when the 20-period z-score is at or below -entrySigma. */
	reversalEntrySigma?: number;
	/** Exit once the 20-period z-score is at or above this level. */
	reversalExitSigma?: number;
	/** Reject a reversal candidate whose annualised volatility exceeds this. */
	maxVolatilityPct?: number;
	/**
	 * Minimum history (days) for a candidate. Below this the engine rejects it
	 * outright with a `low_history` flag; it does not halve the size.
	 */
	minHistoryDays?: number;
}

export interface CapitalScoreComponents {
	/** Momentum mode: trend strength. Reversal mode: price stretch below the mean. */
	trend: number;
	/** Momentum mode: entry timing. Reversal mode: shares-outstanding flow. */
	timing: number;
	risk: number;
	regime: number;
}

export interface CapitalSignalScore {
	score: number;
	components: CapitalScoreComponents;
	flags: string[];
	eligible: boolean;
}

function clamp100(value: number): number {
	if (!Number.isFinite(value)) return 0;
	if (value < 0) return 0;
	if (value > 100) return 100;
	return value;
}

/**
 * Scores a stock for the book's configured alpha. `momentum` follows the
 * original trend system; `reversal` buys names stretched below their 20-period
 * mean and is the default.
 */
export function scoreStock(
	features: CapitalStockFeatures,
	config: CapitalScoringConfig,
): CapitalSignalScore {
	if ((config.mode ?? "momentum") === "reversal") {
		return scoreReversalStock(features, config);
	}
	return scoreMomentumStock(features, config);
}

function scoreMomentumStock(
	features: CapitalStockFeatures,
	config: CapitalScoringConfig,
): CapitalSignalScore {
	const flags: string[] = [];

	let trend = 0;
	if (features.ema20 > features.ema50) trend += 30;
	if ((features.returns.d7 ?? 0) > 0) trend += 20;
	if ((features.returns.d30 ?? 0) > 0) trend += 20;
	if ((features.returns.d3 ?? 0) > 0) trend += 10;
	if ((features.relativeStrength30Pct ?? 0) > 0) trend += 20;
	trend = clamp100(trend);

	let timing = 55;
	if (features.rsi14 >= 40 && features.rsi14 <= 65) timing += 20;
	if (features.rsi14 > config.maxRsi) {
		timing = 100 - (features.rsi14 - config.maxRsi) * 4;
		flags.push("overbought");
	}
	if (features.zscore20 > config.overboughtSigma) {
		timing = 0;
		flags.push("overbought");
	}
	if (features.ema20 > features.ema50 && features.price < features.ema20) {
		timing += 10;
	}
	timing = clamp100(timing);

	const risk = clamp100(
		100 -
			Math.min(60, Math.abs(features.volatilityPct) * 4) -
			Math.min(30, Math.abs(features.drawdown30Pct) * 2),
	);

	const regime = features.regimeOn ? 100 : 0;
	if (!features.regimeOn) flags.push("regime_off");
	if ((features.returns.d7 ?? 0) > 20) flags.push("chasing");
	if (features.ema20 < features.ema50 && (features.returns.d30 ?? 0) < 0) {
		flags.push("negative_trend");
	}
	if (features.drawdown90Pct < -30) flags.push("deep_drawdown");
	if (features.historyDays < (config.minHistoryDays ?? 14)) {
		flags.push("low_history");
	}

	const score = clamp100(
		trend * 0.45 + timing * 0.25 + risk * 0.2 + regime * 0.1,
	);

	const eligible =
		score >= config.minEntryScore &&
		!flags.includes("overbought") &&
		!flags.includes("chasing") &&
		!flags.includes("regime_off") &&
		!flags.includes("negative_trend");

	return {
		score,
		components: { trend, timing, risk, regime },
		flags,
		eligible,
	};
}

/**
 * Reversal alpha. The 5.5-year study (docs/stocks-ml-research.md) found a
 * monotonic cross-sectional reversion: the biggest 20-day losers outperform and
 * momentum is anti-predictive. This score ranks names by how far they are
 * stretched below their own mean, weighted by shares-outstanding inflow, and
 * penalises volatility that would make the stop meaningless.
 */
function scoreReversalStock(
	features: CapitalStockFeatures,
	config: CapitalScoringConfig,
): CapitalSignalScore {
	const entrySigma = Math.max(0.25, config.reversalEntrySigma ?? 1);
	const maxVolatility = config.maxVolatilityPct ?? 40;
	const flags: string[] = [];

	const oversold = features.zscore20 <= -entrySigma;
	if (!oversold) flags.push("not_oversold");
	if (
		features.zscore20 > config.overboughtSigma ||
		features.rsi14 > config.maxRsi
	) {
		flags.push("overbought");
	}
	if (features.volatilityPct > maxVolatility) flags.push("too_volatile");
	if (features.drawdown90Pct < -50) flags.push("falling_knife");
	if (features.historyDays < (config.minHistoryDays ?? 14)) {
		flags.push("low_history");
	}

	const stretch = clamp100(
		clamp100((-features.zscore20 / entrySigma) * 100) * 0.6 +
			clamp100((-features.drawdown30Pct / 8) * 100) * 0.4,
	);
	// 7-day shares growth is the study's strongest predictor (+0.116 IC vs
	// +0.109 for 30-day). The term saturates at +1%: in the current Torn
	// universe almost every candidate is above that, so flow acts as an
	// outflow filter rather than a continuous rank. Deliberate: widening the
	// band to ±5% in the exact-ladder backtest cut CAGR from 15.6% to 10.9%.
	const flowChange =
		features.sharesChange7Pct ?? features.sharesChange30Pct ?? 0;
	const flow = clamp100(50 + flowChange * 50);
	// 100 at <=10% annualised volatility, falling to 0 at 60%. Most Torn names
	// sit under 10%, so this is effectively a low-vol gate; the stretch term
	// does the ranking. An ATR-based alternative was tested and scored worse.
	const risk = clamp100(
		Math.max(0, 100 - Math.max(0, features.volatilityPct - 10) * 2),
	);
	const regime = features.regimeOn ? 100 : 0;

	const score = clamp100(
		stretch * 0.5 + flow * 0.25 + risk * 0.2 + regime * 0.05,
	);

	const eligible =
		score >= config.minEntryScore &&
		!flags.includes("not_oversold") &&
		!flags.includes("overbought") &&
		!flags.includes("too_volatile") &&
		!flags.includes("falling_knife") &&
		!flags.includes("low_history");

	return {
		score,
		components: { trend: stretch, timing: flow, risk, regime },
		flags,
		eligible,
	};
}

/**
 * Plain-language summary of why a stock cleared the entry screen.
 *
 * This is the Discord alert body, so it deliberately avoids the technical
 * rationale stored on the order (scores, component weights, stops). It reads
 * like a trader's note: "buy the dip", "trending up", net share inflow, etc.
 */
export function describeBuyReason(
	features: CapitalStockFeatures,
	mode: CapitalSignalMode,
): string {
	if (mode === "reversal") {
		const parts = [
			`Buy the dip: ${Math.abs(features.zscore20).toFixed(1)}σ below its 20-day mean`,
		];
		const flow = features.sharesChange7Pct ?? features.sharesChange30Pct;
		if (flow !== null && Math.abs(flow) >= 0.1) {
			parts.push(
				`7-day shares ${flow >= 0 ? "+" : ""}${flow.toFixed(1)}% (${flow >= 0 ? "net inflow" : "net outflow"})`,
			);
		}
		if (features.drawdown30Pct <= -2) {
			parts.push(
				`down ${Math.abs(features.drawdown30Pct).toFixed(1)}% from its 30-day high`,
			);
		}
		return `${parts.join("; ")}.`;
	}

	const parts: string[] = [];
	const d30 = features.returns.d30 ?? 0;
	if (features.ema20 > features.ema50 && d30 > 0) {
		parts.push(
			`Trending up: EMA20 above EMA50, +${d30.toFixed(1)}% over 30 days`,
		);
	} else if (features.ema20 > features.ema50) {
		parts.push("Trending up: EMA20 above EMA50");
	} else {
		parts.push(
			`Recovering: ${d30 >= 0 ? "+" : ""}${d30.toFixed(1)}% over 30 days, ${features.price < features.ema20 ? "below" : "above"} its 20-day EMA`,
		);
	}
	parts.push(`RSI ${features.rsi14.toFixed(0)}`);
	const relative = features.relativeStrength30Pct;
	if (relative !== null && Math.abs(relative) >= 0.5) {
		parts.push(
			`${relative >= 0 ? "outperforming" : "lagging"} the market by ${Math.abs(relative).toFixed(1)}% over 30 days`,
		);
	}
	return `${parts.join("; ")}.`;
}

export interface CapitalEntryConfig {
	riskPerTradePct: number;
	maxStockWeightPct: number;
	stopAtrMultiplier: number;
	stopMinPct: number;
	/** Hard ceiling on the stop distance, as a percentage of price. */
	stopMaxPct?: number;
	/** Take-profit distance in initial-risk units. Defaults to 2R. */
	targetR?: number;
	minNotional: string;
}

export interface CapitalEntryPlan {
	shares: number;
	notional: Money;
	stopPrice: number;
	targetPrice: number;
	/** Entry stop distance per share, frozen on the position. */
	stopDistance: number;
	riskPerShare: number;
	riskAmount: number;
	positionPct: number;
}

function emptyEntryPlan(): CapitalEntryPlan {
	return {
		shares: 0,
		notional: ZERO_MONEY,
		stopPrice: 0,
		targetPrice: 0,
		stopDistance: 0,
		riskPerShare: 0,
		riskAmount: 0,
		positionPct: 0,
	};
}

/**
 * The entry stop distance: `clamp(atr × multiplier, min%, max%)`.
 *
 * Exported so a position created outside the recommendation flow (a log fill,
 * a manual entry) can be assigned the same stop the engine would have used,
 * once, and then frozen. Never call this to *update* an existing position's
 * stop.
 */
export function entryStopDistance(input: {
	price: number;
	atr: number;
	atrMultiplier: number;
	minPct: number;
	maxPct?: number;
}): number {
	if (!Number.isFinite(input.price) || input.price <= 0) return 0;
	const minDistance = input.price * (input.minPct / 100);
	const maxDistance = Math.max(
		minDistance,
		input.price * ((input.maxPct ?? 3) / 100),
	);
	const raw = Number.isFinite(input.atr) ? input.atr * input.atrMultiplier : 0;
	return Math.min(maxDistance, Math.max(minDistance, raw));
}

/**
 * Confidence-scaled target weight for one position, in percent of NAV.
 *
 * The base weight is the per-name cap divided by the maximum multiplier, so a
 * 1.5× score reaches the cap and a 0.5× score uses a third of it. Used by new
 * entries and by target-weight top-ups so both aim at the same weight.
 */
export function targetStockWeightPct(input: {
	maxStockWeightPct: number;
	sizeMultiplier?: number;
	maxSizeMultiplier?: number;
}): number {
	const maxMultiplier = Math.max(1, input.maxSizeMultiplier ?? 1.5);
	const multiplier = Math.min(
		maxMultiplier,
		Math.max(0.1, input.sizeMultiplier ?? 1),
	);
	return (input.maxStockWeightPct / maxMultiplier) * multiplier;
}

/**
 * Converts a signal into an integer share count.
 *
 * Sizing is risk-first: the stop distance sets the share count, then the
 * per-stock weight cap and free cash constrain it. `sizeMultiplier` (derived
 * from the signal score) scales the *weight target*, from half the base weight
 * to the full per-name cap; it never overrides the risk cap. There is no
 * block/increment arithmetic here — any integer share count is valid.
 */
export function planEntry(input: {
	nav: string;
	freeCash: string;
	price: number;
	atr: number;
	existingWeightPct: number;
	/** 0.5–1.5 confidence multiplier from the signal score. */
	sizeMultiplier?: number;
	/** Denominator used to derive the base weight. Defaults to 1.5. */
	maxSizeMultiplier?: number;
	config: CapitalEntryConfig;
}): CapitalEntryPlan {
	const nav = Number.parseFloat(input.nav);
	const freeCash = Number.parseFloat(input.freeCash);
	const { price } = input;
	if (
		!Number.isFinite(nav) ||
		!Number.isFinite(freeCash) ||
		nav <= 0 ||
		price <= 0
	) {
		return emptyEntryPlan();
	}

	const stopDistance = entryStopDistance({
		price,
		atr: input.atr,
		atrMultiplier: input.config.stopAtrMultiplier,
		minPct: input.config.stopMinPct,
		maxPct: input.config.stopMaxPct ?? 3,
	});
	if (!Number.isFinite(stopDistance) || stopDistance <= 0) {
		return emptyEntryPlan();
	}

	const riskBudget = nav * (input.config.riskPerTradePct / 100);
	const sharesByRisk = Math.floor(riskBudget / stopDistance);

	// Confidence sizing is expressed in weight, not risk: the base weight is
	// the per-name cap divided by the maximum multiplier, so a 1.5× score
	// reaches the cap and a 0.5× score uses a third of it.
	const availableWeightPct = Math.max(
		0,
		input.config.maxStockWeightPct - input.existingWeightPct,
	);
	const desiredWeightPct = Math.min(
		availableWeightPct,
		targetStockWeightPct({
			maxStockWeightPct: input.config.maxStockWeightPct,
			sizeMultiplier: input.sizeMultiplier,
			maxSizeMultiplier: input.maxSizeMultiplier,
		}),
	);
	const maxNotional = nav * (desiredWeightPct / 100);
	const sharesByWeight = Math.floor(maxNotional / price);
	const sharesByCash = Math.floor(freeCash / price);

	let shares = Math.min(sharesByRisk, sharesByWeight, sharesByCash);
	if (!Number.isFinite(shares) || shares <= 0) shares = 0;

	const notional = moneyFromPriceShares(price, shares);
	const minNotional = parseMoney(input.config.minNotional);
	if (notional < minNotional) {
		return emptyEntryPlan();
	}

	const stopPrice = Math.max(0.01, price - stopDistance);
	return {
		shares,
		notional,
		stopPrice,
		targetPrice: price + stopDistance * (input.config.targetR ?? 2),
		stopDistance,
		riskPerShare: stopDistance,
		riskAmount: shares * stopDistance,
		positionPct: (moneyToNumber(notional) / nav) * 100,
	};
}

export interface CapitalExitConfig {
	trailingTriggerR: number;
	trailingAtrMultiplier: number;
	trailingPct: number;
	tightenTrailPct: number;
	scaleOutR: number;
	scaleOutFraction: number;
	timeStopDays: number;
	/**
	 * Minimum R multiple required before the z-score thesis exit may fire.
	 *
	 * The thesis exit is volatility-scaled (+1σ by default) while the stop is a
	 * fixed 2% floor, so in a quiet market the +1σ level can sit at +0.3R.
	 * Setting this to 1 sounds prudent but was tested and rejected: it raises
	 * the average trade from +0.49R to +0.63R and lowers CAGR from 18.3% to
	 * 16.0%, because the early z-exit is where the edge is realised. 0 keeps
	 * the legacy "exit whenever z recovers" behaviour.
	 */
	zExitMinR?: number;
}

export interface CapitalExitDecision {
	action: "hold" | "sell" | "scale_out";
	fraction: number;
	reason: string;
	/** Machine-readable reason persisted on orders/fills. */
	reasonCode: CapitalExitReason;
	rMultiple: number;
}

/**
 * Evaluates the exit ladder in order:
 * hard stop → trail → +1R trim → target → tightened trail → thesis → time.
 *
 * `stopPrice` must be the entry stop stored on the position, not a value
 * recomputed from the current ATR. That is what keeps the R multiple stable:
 * a position entered at 100 with a 98 stop is at +1R when price reaches 102,
 * whether today's ATR is 0.5% or 2%. The trailing stop is deliberately
 * separate and may use the current ATR; it is measured from `peakPrice`, the
 * high-water mark since entry.
 */
export function evaluateExit(input: {
	entryPrice: number;
	price: number;
	/** High-water mark since entry (not a 30-day window high). */
	peakPrice: number;
	/** Frozen entry stop. */
	stopPrice: number;
	/** Frozen +2R take-profit. Null/undefined disables the target exit. */
	targetPrice?: number | null;
	atr: number;
	ema20: number;
	ema50: number;
	score: number;
	daysHeld: number;
	scaledOut: boolean;
	config: CapitalExitConfig;
	/** Defaults to `momentum`; `reversal` exits when the z-score recovers. */
	mode?: CapitalSignalMode;
	/** 20-period mean used as a fallback when the z-score is unavailable. */
	meanPrice?: number;
	zscore20?: number;
	/** Exit once the z-score is at or above this level. Defaults to +1. */
	reversalExitSigma?: number;
}): CapitalExitDecision {
	const { entryPrice, price, peakPrice, stopPrice, config } = input;
	const initialRisk = Math.max(0.01, entryPrice - stopPrice);
	const rMultiple = (price - entryPrice) / initialRisk;

	if (price <= stopPrice) {
		return {
			action: "sell",
			fraction: 1,
			reason: "Hard stop reached.",
			reasonCode: "stop",
			rMultiple,
		};
	}

	if (rMultiple >= config.trailingTriggerR) {
		const trailDistance = Math.max(
			input.atr * config.trailingAtrMultiplier,
			price * (config.trailingPct / 100),
		);
		if (price <= peakPrice - trailDistance) {
			return {
				action: "sell",
				fraction: 1,
				reason: `Trailing stop hit after +${rMultiple.toFixed(2)}R.`,
				reasonCode: "trail",
				rMultiple,
			};
		}
	}

	if (rMultiple >= config.scaleOutR && !input.scaledOut) {
		return {
			action: "scale_out",
			fraction: Math.min(1, Math.max(0, config.scaleOutFraction)),
			reason: `Take one-third off at +${rMultiple.toFixed(2)}R.`,
			reasonCode: "scale_out",
			rMultiple,
		};
	}

	// The order stores a target; use it. Without this the desk implied a trade
	// the engine would never take and the +2R level was decorative.
	if (
		input.targetPrice !== undefined &&
		input.targetPrice !== null &&
		input.targetPrice > 0 &&
		price >= input.targetPrice
	) {
		return {
			action: "sell",
			fraction: 1,
			reason: `Target reached at +${rMultiple.toFixed(2)}R.`,
			reasonCode: "target",
			rMultiple,
		};
	}

	if (
		input.scaledOut &&
		rMultiple >= config.scaleOutR &&
		price <= peakPrice * (1 - config.tightenTrailPct / 100)
	) {
		return {
			action: "sell",
			fraction: 1,
			reason: "Tightened trail on the remaining position.",
			reasonCode: "tighten_trail",
			rMultiple,
		};
	}

	if ((input.mode ?? "momentum") === "reversal") {
		// The trade thesis is "the dip reverts". Exit once the z-score has
		// recovered to the upper band (+1σ by default), not merely back to the
		// mean: stopping at the mean capped the win at ~0.3–1.4% against a 4%
		// stop, which is the geometry this ladder exists to fix.
		const exitSigma = input.reversalExitSigma ?? 1;
		const meanPrice = input.meanPrice ?? input.ema20;
		const zRecovered =
			input.zscore20 !== undefined
				? input.zscore20 >= exitSigma
				: meanPrice > 0 && price >= meanPrice;
		// In a quiet market the +1σ exit is closer than +1R while the stop is a
		// fixed 2% floor, so exiting on the z-score alone caps the win below the
		// entry risk. `zExitMinR` keeps the thesis exit from paying less than the
		// first profit target; 0 is the legacy behaviour.
		const zExitMinR = input.config.zExitMinR ?? 0;
		if (zRecovered && rMultiple >= zExitMinR) {
			return {
				action: "sell",
				fraction: 1,
				reason: `Mean reversion complete: z-score recovered to +${exitSigma.toFixed(2)}.`,
				reasonCode: "reversal",
				rMultiple,
			};
		}
	} else if (input.ema20 < input.ema50 && input.score < 35) {
		return {
			action: "sell",
			fraction: 1,
			reason: "Thesis broke: trend flipped and the score collapsed.",
			reasonCode: "thesis",
			rMultiple,
		};
	}

	if (input.daysHeld >= config.timeStopDays && rMultiple < 1) {
		return {
			action: "sell",
			fraction: 1,
			reason: "Time stop: no +1R within the holding window.",
			reasonCode: "time",
			rMultiple,
		};
	}

	return {
		action: "hold",
		fraction: 0,
		reason: "No exit condition met.",
		reasonCode: "none",
		rMultiple,
	};
}
