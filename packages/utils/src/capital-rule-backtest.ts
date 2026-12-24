/**
 * Path-consistent simulation of the live Sentinel Capital exit ladder.
 *
 * Extracted from scripts/capital-ladder-backtest.ts so the scheduled
 * semi-annual re-estimation worker runs the exact same code path as the
 * research backtest. This module is pure: it takes candles in and returns
 * metrics/equity out; no database access belongs here.
 *
 * The simulator replays the same pure functions as the live engine:
 * computeFeatures, scoreStock, planEntry and evaluateExit. Daily bars are used
 * for the reversal signal; intraday stops are approximated with the day high/low.
 */
import { formatMoney, parseMoney } from "./capital-money";
import {
	CAPITAL_CONFIDENCE,
	CAPITAL_SIZING,
	confidenceMultiplier,
} from "./capital-policy";
import {
	type CapitalCandle,
	type CapitalSignalMode,
	computeFeatures,
	entryStopDistance,
	evaluateExit,
	planEntry,
	scoreStock,
} from "./capital-signals";

const DAY = 86_400;
const SALE_FEE_BPS = 10;
const SLIPPAGE_BPS = 5;
const START_NAV = 150_000_000_000;
const MIN_HISTORY = 120;

export interface CapitalRuleVariant {
	name: string;
	stopAtrMultiplier: number;
	stopMinPct: number;
	stopMaxPct: number;
	targetR: number;
	scaleOutR: number;
	scaleOutFraction: number;
	trailingTriggerR: number;
	trailingAtrMultiplier: number;
	trailingPct: number;
	tightenTrailPct: number;
	timeStopDays: number;
	reversalExitSigma: number;
	/** Minimum R before the z-score thesis exit may fire (0 = legacy). */
	zExitMinR: number;
	/** Entry requires z <= -entrySigma. */
	entrySigma: number;
	/** Alternative entry alpha; all still use the same exit ladder. */
	strategy: "reversal" | "flow" | "dual" | "flow_tilt";
	/** Scoring/exit mode: reversal uses the z-score exit, momentum the thesis exit. */
	signalMode: CapitalSignalMode;
	minEntryScore: number;
	confidence: boolean;
	/** Rescale confidence over minEntryScore..100 instead of 0..100. */
	confidenceRescale: boolean;
	/** `null` means no count cap; the exposure budget is the only limit. */
	maxPositions: number | null;
	maxStockWeightPct: number;
	maxEquityPct: number;
	minCashReservePct: number;
	/**
	 * Whether a held name may be added to when it is below its confidence
	 * target weight. "eligible" only tops up while the entry signal still
	 * qualifies; "always" rebalances toward the target without the signal.
	 */
	topUp: "off" | "eligible" | "always";
	/** Skip top-ups smaller than this many percentage points of NAV. */
	topUpMinGapPct: number;
	/** Synthetic inflow schedule for testing a deposit-diluted book. */
	depositEveryDays: number | null;
	depositPctOfNav: number;
	riskPerTradePct: number;
}

function sizeMultiplier(score: number, variant: CapitalRuleVariant): number {
	if (!variant.confidence) return 1;
	if (!variant.confidenceRescale) return confidenceMultiplier(score);
	const span = Math.max(1, 100 - variant.minEntryScore);
	const t = Math.min(1, Math.max(0, (score - variant.minEntryScore) / span));
	return 0.5 + t;
}

export interface CandleRow {
	stock_id: number;
	bucket_start: Date;
	open: string;
	high: string;
	low: string;
	close: string;
	shares: number | null;
}

interface OpenPosition {
	stockId: number;
	shares: number;
	/** Actual cash cost of the shares still open, including later top-ups. */
	costBasis: number;
	entryPrice: number;
	stopPrice: number;
	targetPrice: number;
	peakPrice: number;
	scaledOut: boolean;
	openedIndex: number;
	initialShares: number;
	riskPerShare: number;
}

interface TradeExit {
	stockId: number;
	rMultiple: number;
	pnl: number;
	reason: string;
	holdDays: number;
}

export interface RuleBacktestMetrics {
	label: string;
	cagrPct: number;
	sharpe: number;
	maxDrawdownPct: number;
	trades: number;
	winRatePct: number;
	avgRPct: number;
	avgHoldDays: number;
	avgDeployedPct: number;
	maxDeployedPct: number;
	stops: number;
	targets: number;
	reversals: number;
	timeStops: number;
	trails: number;
	topUps: number;
}

function clamp100(value: number): number {
	return Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function price(
	row: CandleRow,
	field: "open" | "high" | "low" | "close",
) {
	return Number(row[field]);
}

function buildRegimeSeries(
	byStock: Map<number, CapitalCandle[]>,
	smaDays: number,
): Map<number, boolean> {
	const sums = new Map<number, { sum: number; count: number }>();
	for (const candles of byStock.values()) {
		for (const candle of candles) {
			const day = Math.floor(candle.timestamp / DAY) * DAY;
			const bucket = sums.get(day) ?? { sum: 0, count: 0 };
			bucket.sum += candle.close;
			bucket.count += 1;
			sums.set(day, bucket);
		}
	}
	const days = [...sums.keys()].sort((a, b) => a - b);
	const closes = days.map(
		(day) => (sums.get(day)?.sum ?? 0) / Math.max(1, sums.get(day)?.count ?? 1),
	);
	const regime = new Map<number, boolean>();
	for (let i = 0; i < days.length; i++) {
		const day = days[i];
		if (day === undefined) continue;
		if (i < smaDays) {
			regime.set(day, true);
			continue;
		}
		const window = closes.slice(i - smaDays + 1, i + 1);
		const average =
			window.reduce((sum, value) => sum + value, 0) / window.length;
		regime.set(day, (closes[i] ?? 0) >= average);
	}
	return regime;
}

/**
 * Entry selection for the alternative alphas. Flow and dual-horizon ranks are
 * deliberately simple: the point is to test a different predictor, not to
 * re-fit the same linear score. Exits, sizing and the overlay are unchanged.
 */
function selectCandidate(
	features: NonNullable<ReturnType<typeof computeFeatures>>,
	variant: CapitalRuleVariant,
	z5: number,
): { eligible: boolean; score: number } {
	if (variant.strategy === "flow") {
		const flow = features.sharesChange7Pct ?? features.sharesChange30Pct ?? 0;
		const eligible =
			flow >= variant.minEntryScore &&
			features.volatilityPct <= 40 &&
			features.drawdown90Pct > -50 &&
			features.historyDays >= 14;
		return { eligible, score: clamp100(50 + flow * 50) };
	}
	if (variant.strategy === "dual") {
		const eligible =
			features.zscore20 <= -variant.entrySigma &&
			z5 <= -1 &&
			features.volatilityPct <= 40 &&
			features.drawdown90Pct > -50 &&
			features.historyDays >= 14;
		if (!eligible) return { eligible: false, score: 0 };
		const stretch = clamp100(
			(-features.zscore20 / variant.entrySigma) * 60 + -z5 * 40,
		);
		return {
			eligible: true,
			score: clamp100(
				stretch * 0.6 + clamp100(features.sharesChange7Pct ?? 0) * 0.25 + 25,
			),
		};
	}
	if (variant.strategy === "flow_tilt") {
		const scored = scoreStock(features, {
			mode: "reversal",
			minEntryScore: variant.minEntryScore,
			maxRsi: 75,
			overboughtSigma: 2,
			reversalEntrySigma: variant.entrySigma,
			reversalExitSigma: variant.reversalExitSigma,
			maxVolatilityPct: 40,
		});
		const flow = clamp100(50 + (features.sharesChange7Pct ?? 0) * 50);
		const stretch = scored.components.trend;
		const score = clamp100(
			stretch * 0.3 + flow * 0.5 + scored.components.risk * 0.2,
		);
		return { eligible: scored.eligible && flow >= 60, score };
	}
	const scored = scoreStock(features, {
		mode: variant.signalMode,
		minEntryScore: variant.minEntryScore,
		maxRsi: 75,
		overboughtSigma: 2,
		reversalEntrySigma: variant.entrySigma,
		reversalExitSigma: variant.reversalExitSigma,
		maxVolatilityPct: 40,
	});
	return { eligible: scored.eligible, score: scored.score };
}

export function simulateRuleVariant(
	byStock: Map<number, CapitalCandle[]>,
	variant: CapitalRuleVariant,
	options: { fromTs?: number } = {},
): {
	metrics: RuleBacktestMetrics;
	equity: number[];
} {
	const allDays = [
		...new Set(
			[...byStock.values()].flatMap((candles) =>
				candles.map((candle) => Math.floor(candle.timestamp / DAY) * DAY),
			),
		),
	].sort((a, b) => a - b);
	const regime = buildRegimeSeries(byStock, 50);
	// Feature computation is O(n log n) per call because the pure helpers sort
	// their input, so feed it a 120-day window instead of the full five years.
	const FEATURE_WINDOW = 120;
	const indexByStock = new Map<number, Map<number, number>>();
	const candleByDay = new Map<number, Map<number, CapitalCandle>>();
	for (const [stockId, candles] of byStock) {
		const indexes = new Map<number, number>();
		const byDay = new Map<number, CapitalCandle>();
		candles.forEach((candle, index) => {
			const day = Math.floor(candle.timestamp / DAY) * DAY;
			indexes.set(day, index);
			byDay.set(day, candle);
		});
		indexByStock.set(stockId, indexes);
		candleByDay.set(stockId, byDay);
	}

	let cash = START_NAV;
	// Unit count for the synthetic-deposit variants. With no deposits the unit
	// price is simply NAV / START_NAV and the reported series is unchanged.
	let units = START_NAV;
	const depositMode =
		variant.depositEveryDays !== null &&
		variant.depositEveryDays > 0 &&
		variant.depositPctOfNav > 0;
	const positions = new Map<number, OpenPosition>();
	const exits: TradeExit[] = [];
	const equity: number[] = [];
	let peakEquity = START_NAV;
	let maxDrawdown = 0;
	let stopCount = 0;
	let targetCount = 0;
	let reversalCount = 0;
	let timeCount = 0;
	let trailCount = 0;
	let topUpCount = 0;
	const deployedPct: number[] = [];

	const priceAt = (stockId: number, day: number) =>
		candleByDay.get(stockId)?.get(day) ?? null;

	const recordExit = (
		position: OpenPosition,
		shares: number,
		exitPrice: number,
		reason: string,
		feeRate: number,
		holdDays: number,
	) => {
		const gross = exitPrice * shares;
		const fee = gross * feeRate;
		const costRemoved = position.costBasis * (shares / position.shares);
		cash += gross - fee;
		const pnl = gross - fee - costRemoved;
		const rMultiple =
			(exitPrice - position.entryPrice) / Math.max(0.01, position.riskPerShare);
		exits.push({
			stockId: position.stockId,
			rMultiple,
			pnl,
			reason,
			holdDays,
		});
		position.costBasis -= costRemoved;
		position.shares -= shares;
		if (position.shares <= 0) positions.delete(position.stockId);
		if (reason === "stop") stopCount += 1;
		if (reason === "target") targetCount += 1;
		if (reason === "reversal") reversalCount += 1;
		if (reason === "time") timeCount += 1;
		if (reason === "trail" || reason === "tighten_trail") trailCount += 1;
	};

	const fromTs = options.fromTs ?? 0;
	const found = allDays.findIndex((day) => day >= fromTs);
	const firstIndex = found < 0 ? MIN_HISTORY : Math.max(MIN_HISTORY, found);
	for (let dayIndex = firstIndex; dayIndex < allDays.length; dayIndex++) {
		const day = allDays[dayIndex];
		if (day === undefined) continue;
		const regimeOn = regime.get(day) ?? true;

		// Exits first, exactly like the engine.
		//
		// Live evaluates the whole ladder on the same 60-second path, so the
		// cheapest triggered level wins. The old replay booked the +2R target
		// against the daily high but the z-exit against the close, which handed
		// the target wins the engine would have taken at the (always lower)
		// thesis level. This keeps every level on one path: the open, then the
		// stop (adverse first), then each upside level in ascending price order,
		// then the close for trail/time.
		for (const position of [...positions.values()]) {
			const candle = priceAt(position.stockId, day);
			if (!candle) continue;
			const index = indexByStock.get(position.stockId)?.get(day);
			if (index === undefined) continue;
			const series = byStock.get(position.stockId) ?? [];
			// Features known at the start of the day: closes through yesterday.
			// The old code passed the last 120 candles of the *whole* series,
			// leaking the final 20-day mean and sigma into every historical bar.
			const known = series.slice(Math.max(0, index - FEATURE_WINDOW), index);
			const features = computeFeatures({
				stockId: position.stockId,
				price: candle.close,
				candles: known,
				regimeOn,
			});
			if (!features) continue;
			const daysHeld = Math.floor(
				(day - (allDays[position.openedIndex] ?? day)) / DAY,
			);
			const feeRate = (SALE_FEE_BPS + SLIPPAGE_BPS) / 10_000;
			const risk = Math.max(0.01, position.riskPerShare);
			const score = scoreStock(features, {
				mode: variant.signalMode,
				minEntryScore: variant.minEntryScore,
				maxRsi: 75,
				overboughtSigma: 2,
				reversalEntrySigma: variant.entrySigma,
				reversalExitSigma: variant.reversalExitSigma,
				maxVolatilityPct: 40,
			}).score;
			const config = {
				trailingTriggerR: variant.trailingTriggerR,
				trailingAtrMultiplier: variant.trailingAtrMultiplier,
				trailingPct: variant.trailingPct,
				tightenTrailPct: variant.tightenTrailPct,
				scaleOutR: variant.scaleOutR,
				scaleOutFraction: variant.scaleOutFraction,
				timeStopDays: variant.timeStopDays,
				zExitMinR: variant.zExitMinR,
			};
			const zAt = (value: number) =>
				features.sd20 > 0 ? (value - features.sma20) / features.sd20 : 0;
			const decide = (price: number, peak: number) =>
				evaluateExit({
					entryPrice: position.entryPrice,
					price,
					peakPrice: peak,
					stopPrice: position.stopPrice,
					targetPrice: position.targetPrice,
					atr: features.atr,
					ema20: features.ema20,
					ema50: features.ema50,
					score,
					daysHeld,
					scaledOut: position.scaledOut,
					mode: variant.signalMode,
					meanPrice: features.sma20,
					zscore20: zAt(price),
					reversalExitSigma: variant.reversalExitSigma,
					config,
				});

			// 1. The open. Gaps fill beyond the stop or the target.
			const openPeak = Math.max(position.peakPrice, candle.open);
			const openDecision = decide(candle.open, openPeak);
			if (openDecision.action === "sell") {
				recordExit(
					position,
					position.shares,
					candle.open,
					openDecision.reasonCode,
					feeRate,
					daysHeld,
				);
				continue;
			}
			if (openDecision.action === "scale_out") {
				recordExit(
					position,
					Math.max(1, Math.floor(position.shares * openDecision.fraction)),
					candle.open,
					"scale_out",
					feeRate,
					daysHeld,
				);
				position.scaledOut = true;
			}

			// 2. Adverse excursion first. When the low and an upside level are
			// both inside one bar, assume the stop was reached first.
			if (candle.low <= position.stopPrice) {
				recordExit(
					position,
					position.shares,
					position.stopPrice,
					"stop",
					feeRate,
					daysHeld,
				);
				continue;
			}

			// 3. Upside levels, cheapest first. The thesis exit is a price level
			// (`sma20 + sd20 * sigma`, gated by `zExitMinR`), so it can be ranked
			// against the trim and the target on the same path.
			const zLevel =
				features.sd20 > 0
					? features.sma20 + features.sd20 * variant.reversalExitSigma
					: features.sma20;
			const zGate = position.entryPrice + variant.zExitMinR * risk;
			const levels: Array<{
				price: number;
				kind: "scale_out" | "target" | "reversal";
			}> = [];
			if (!position.scaledOut && variant.scaleOutFraction > 0) {
				levels.push({
					price: position.entryPrice + variant.scaleOutR * risk,
					kind: "scale_out",
				});
			}
			if (position.targetPrice > 0) {
				levels.push({ price: position.targetPrice, kind: "target" });
			}
			levels.push({ price: Math.max(zLevel, zGate), kind: "reversal" });
			// Same priority as `evaluateExit` when two levels share a price:
			// trim, then target, then thesis.
			const rank = { scale_out: 0, target: 1, reversal: 2 } as const;
			levels.sort((a, b) => a.price - b.price || rank[a.kind] - rank[b.kind]);
			let exited = false;
			for (const level of levels) {
				if (candle.high < level.price) continue;
				if (level.kind === "scale_out") {
					recordExit(
						position,
						Math.max(1, Math.floor(position.shares * variant.scaleOutFraction)),
						level.price,
						"scale_out",
						feeRate,
						daysHeld,
					);
					position.scaledOut = true;
					continue;
				}
				recordExit(
					position,
					position.shares,
					level.price,
					level.kind,
					feeRate,
					daysHeld,
				);
				exited = true;
				break;
			}
			if (exited) continue;

			// 4. The close carries the trail, the tightened trail and the time
			// stop, with the bar high as the since-entry peak.
			const peak = Math.max(position.peakPrice, candle.open, candle.high);
			position.peakPrice = peak;
			const closeDecision = decide(candle.close, peak);
			if (closeDecision.action === "sell") {
				recordExit(
					position,
					position.shares,
					candle.close,
					closeDecision.reasonCode,
					feeRate,
					daysHeld,
				);
			} else if (closeDecision.action === "scale_out") {
				recordExit(
					position,
					Math.max(1, Math.floor(position.shares * closeDecision.fraction)),
					candle.close,
					"scale_out",
					feeRate,
					daysHeld,
				);
				position.scaledOut = true;
			}
		}

		// Mark to market before sizing new entries.
		let positionsValue = 0;
		for (const position of positions.values()) {
			const candle = priceAt(position.stockId, day);
			if (candle) positionsValue += candle.close * position.shares;
		}
		let nav = cash + positionsValue;
		if (
			depositMode &&
			variant.depositEveryDays !== null &&
			dayIndex > firstIndex &&
			(dayIndex - firstIndex) % variant.depositEveryDays === 0
		) {
			const unitPrice = nav / units;
			const deposit = nav * (variant.depositPctOfNav / 100);
			units += deposit / unitPrice;
			cash += deposit;
			nav = cash + positionsValue;
		}
		// Deposit variants report the unit-price series (time-weighted), so the
		// inflows themselves cannot inflate CAGR, Sharpe or the drawdown.
		const equityDay = depositMode ? (nav / units) * START_NAV : nav;
		equity.push(equityDay);
		peakEquity = Math.max(peakEquity, equityDay);
		maxDrawdown = Math.max(
			maxDrawdown,
			((peakEquity - equityDay) / peakEquity) * 100,
		);

		// Entries: respect the 15% cash reserve and the 85% equity cap, as the
		// live book does.
		const equityPct = nav > 0 ? (positionsValue / nav) * 100 : 0;
		deployedPct.push(equityPct);
		let freeCash = Math.max(0, cash - nav * (variant.minCashReservePct / 100));
		const candidates: Array<{
			stockId: number;
			features: ReturnType<typeof computeFeatures>;
			score: number;
			/** Percentage points to add for a target-weight top-up. */
			topUpWeightPct?: number;
		}> = [];
		for (const [stockId, candles] of byStock) {
			const position = positions.get(stockId);
			if (position && (variant.topUp === "off" || position.scaledOut)) continue;
			const candle = priceAt(stockId, day);
			if (!candle) continue;
			const index = indexByStock.get(stockId)?.get(day);
			if (index === undefined || index + 1 < MIN_HISTORY) continue;
			const known = candles.slice(
				Math.max(0, index + 1 - FEATURE_WINDOW),
				index + 1,
			);
			const features = computeFeatures({
				stockId,
				price: candle.close,
				candles: known,
				regimeOn,
			});
			if (!features) continue;
			const recent = known.slice(-5).map((c) => Number(c.close));
			const mean5 =
				recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length);
			const sd5 = Math.sqrt(
				recent.reduce((a, b) => a + (b - mean5) ** 2, 0) /
					Math.max(1, recent.length - 1),
			);
			const z5 = sd5 > 0 ? (features.price - mean5) / sd5 : 0;
			const scored = selectCandidate(features, variant, z5);
			if (position) {
				if (variant.topUp === "eligible" && !scored.eligible) continue;
				const multiplier = sizeMultiplier(scored.score, variant);
				const targetWeightPct = Math.min(
					variant.maxStockWeightPct,
					(variant.maxStockWeightPct / CAPITAL_CONFIDENCE.maxMultiplier) *
						multiplier,
				);
				const existingWeightPct =
					((position.shares * features.price) / nav) * 100;
				const gapPct = targetWeightPct - existingWeightPct;
				if (gapPct < variant.topUpMinGapPct) continue;
				candidates.push({
					stockId,
					features,
					score: scored.score,
					topUpWeightPct: gapPct,
				});
				continue;
			}
			if (!scored.eligible) continue;
			candidates.push({ stockId, features, score: scored.score });
		}
		candidates.sort((a, b) => b.score - a.score);

		if (equityPct < variant.maxEquityPct) {
			for (const candidate of candidates) {
				if (
					variant.maxPositions !== null &&
					positions.size >= variant.maxPositions
				) {
					break;
				}
				const features = candidate.features;
				if (!features) continue;
				const multiplier = sizeMultiplier(candidate.score, variant);
				const existingPosition = positions.get(candidate.stockId);
				let riskPerTradePct = variant.riskPerTradePct;
				let stopAtrMultiplier = variant.stopAtrMultiplier;
				let stopMinPct = variant.stopMinPct;
				let stopMaxPct = variant.stopMaxPct;
				if (existingPosition) {
					// Top-ups share the position's risk budget. Every share
					// rides the original stop. Existing risk is cost basis
					// minus stop value; the increment risks the current price.
					const existingStopPrice =
						existingPosition.entryPrice - existingPosition.riskPerShare;
					const stopDistanceNow = features.price - existingStopPrice;
					if (!(stopDistanceNow > 0)) continue;
					const riskBudget = (nav * variant.riskPerTradePct) / 100;
					const existingRisk =
						existingPosition.costBasis -
						existingStopPrice * existingPosition.shares;
					const remainingRisk = riskBudget - existingRisk;
					if (!(remainingRisk > 0)) continue;
					riskPerTradePct = (remainingRisk / nav) * 100;
					stopAtrMultiplier = 0;
					stopMinPct = (stopDistanceNow / features.price) * 100;
					stopMaxPct = stopMinPct;
				}
				const plan = planEntry({
					// Money is scaled by 10^12 (not the old 4-decimal scale); passing
					// 10_000 here made NAV look ~$1,500 and blocked every entry on
					// the 10M minimum notional.
					nav: formatMoney(parseMoney(nav.toFixed(6))),
					freeCash: formatMoney(parseMoney(freeCash.toFixed(6))),
					price: features.price,
					atr: features.atr,
					existingWeightPct: 0,
					sizeMultiplier: existingPosition ? 1 : multiplier,
					maxSizeMultiplier: existingPosition
						? 1
						: CAPITAL_CONFIDENCE.maxMultiplier,
					config: {
						riskPerTradePct,
						maxStockWeightPct: existingPosition
							? (candidate.topUpWeightPct ?? 0)
							: variant.maxStockWeightPct,
						stopAtrMultiplier,
						stopMinPct,
						stopMaxPct,
						targetR: variant.targetR,
						minNotional: CAPITAL_SIZING.minNotional,
					},
				});
				if (plan.shares <= 0) continue;
				const fillPrice = features.price * (1 + SLIPPAGE_BPS / 10_000);
				const cost = fillPrice * plan.shares;
				if (cost > cash) continue;
				cash -= cost;
				freeCash = Math.max(0, freeCash - cost);
				if (existingPosition) {
					// Add shares but keep the original entry/stop/target ladder,
					// exactly as the ledger's buy-fill upsert does.
					existingPosition.shares += plan.shares;
					existingPosition.costBasis += cost;
					topUpCount += 1;
					continue;
				}
				const stopDistance = entryStopDistance({
					price: features.price,
					atr: features.atr,
					atrMultiplier: variant.stopAtrMultiplier,
					minPct: variant.stopMinPct,
					maxPct: variant.stopMaxPct,
				});
				positions.set(candidate.stockId, {
					stockId: candidate.stockId,
					shares: plan.shares,
					costBasis: cost,
					entryPrice: fillPrice,
					stopPrice: fillPrice - stopDistance,
					targetPrice: fillPrice + stopDistance * variant.targetR,
					peakPrice: fillPrice,
					scaledOut: false,
					openedIndex: dayIndex,
					initialShares: plan.shares,
					riskPerShare: stopDistance,
				});
			}
		}
	}

	const days = Math.max(1, allDays.length - firstIndex);
	const finalNav = equity[equity.length - 1] ?? START_NAV;
	const cagrPct = (Math.pow(finalNav / START_NAV, 365 / days) - 1) * 100;
	const dailyReturns: number[] = [];
	for (let i = 1; i < equity.length; i++) {
		const previous = equity[i - 1] ?? 1;
		const current = equity[i] ?? previous;
		dailyReturns.push(current / previous - 1);
	}
	const mean =
		dailyReturns.reduce((sum, value) => sum + value, 0) /
		Math.max(1, dailyReturns.length);
	const variance =
		dailyReturns.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
		Math.max(1, dailyReturns.length - 1);
	const sharpe =
		variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(365) : 0;
	const wins = exits.filter((exit) => exit.pnl > 0).length;
	const avgHoldDays =
		exits.length > 0
			? exits.reduce((sum, exit) => sum + exit.holdDays, 0) / exits.length
			: 0;
	const avgDeployedPct =
		deployedPct.length > 0
			? deployedPct.reduce((sum, value) => sum + value, 0) / deployedPct.length
			: 0;
	const maxDeployedPct = deployedPct.length > 0 ? Math.max(...deployedPct) : 0;
	return {
		metrics: {
			label: variant.name,
			cagrPct,
			sharpe,
			maxDrawdownPct: maxDrawdown,
			trades: exits.length,
			winRatePct: exits.length > 0 ? (wins / exits.length) * 100 : 0,
			avgRPct:
				exits.length > 0
					? exits.reduce((sum, exit) => sum + exit.rMultiple, 0) / exits.length
					: 0,
			avgHoldDays,
			avgDeployedPct,
			maxDeployedPct,
			stops: stopCount,
			targets: targetCount,
			reversals: reversalCount,
			timeStops: timeCount,
			trails: trailCount,
			topUps: topUpCount,
		},
		equity,
	};
}
