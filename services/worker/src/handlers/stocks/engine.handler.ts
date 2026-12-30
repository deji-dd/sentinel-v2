import {
	and,
	applyCapitalFill,
	capitalBookConfigs,
	capitalEngineRuns,
	capitalFills,
	capitalMarketCandles,
	capitalMarketLatest,
	capitalMlPredictions,
	capitalOrders,
	capitalPositions,
	capitalWithdrawalRequests,
	db,
	ensureCapitalBooks,
	eq,
	expireCapitalOrders,
	getActiveCapitalMlModel,
	getCapitalConfig,
	getCapitalOrders,
	getCapitalRiskContext,
	getCapitalState,
	getEvaluatedCapitalMlPredictions,
	getWorkerState,
	gte,
	inArray,
	insertCapitalMlPrediction,
	readCapitalDepositAt,
	setWorkerInitFlag,
	sql,
	tornStocks,
	tryAcquireCapitalEngineLock,
	upsertWorkerState,
	withCapitalTransaction,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type {
	CapitalAlertPayload,
	CapitalBook,
	CapitalTradeContext,
	TornSchema,
} from "@sentinel/schemas";
import { tornApi } from "@sentinel/torn-api";
import {
	advanceBuySoftInvalidation,
	advanceSellSoftInvalidation,
	CAPITAL_CONFIDENCE,
	CAPITAL_ENTRY_STOP,
	CAPITAL_EXIT,
	CAPITAL_ML_FEATURES,
	CAPITAL_ML_LABEL_SPEC,
	CAPITAL_PRICE_GUARD_PCT,
	CAPITAL_SIZING,
	CAPITAL_TOP_UP,
	type CapitalBuyOrderInvalidReason,
	type CapitalCandle,
	capitalDayStart,
	type CapitalExitDecision,
	type CapitalExitReason,
	capitalExitReasonLabel,
	type CapitalLiquidityCandidate,
	capitalMlFeatureVector,
	capitalOrderReminderMinutes,
	type CapitalScoreComponents,
	type CapitalScoringConfig,
	type CapitalSellOrderInvalidReason,
	type CapitalSignalMode,
	type CapitalSignalScore,
	type CapitalStockFeatures,
	computeFeatures,
	computeInvestorMetrics,
	computeMarketRegime,
	computeNav,
	confidenceMultiplier,
	dailyReturnPct,
	daysBetween,
	describeBuyReason,
	drawdownPctFromPeak,
	entryStopDistance,
	evaluateBuyOrderValidity,
	evaluateExit,
	evaluateSellOrderValidity,
	floorToUtcBucket,
	formatMoney,
	isPriceOutlier,
	isStopCooldownActive,
	Logger,
	type LogisticModel,
	type Money,
	moneyFromPriceShares,
	moneyToNumber,
	mulBps,
	mulPct,
	parseMoney,
	planEntry,
	planWithdrawalLiquiditySales,
	predictProbability,
	scoreStock,
	shouldRefreshBuyAlert,
	targetStockWeightPct,
} from "@sentinel/utils";

import { mapWithPool, requestWithPool } from "../../lib/pool-key-request";
import { MIN_EVALUATIONS, WINDOW_DAYS } from "./ml-health.handler";

const logger = new Logger("Worker", "StockEngine");

/** New entries wait this long after a deposit so the new money settles first. */
export const CAPITAL_DEPOSIT_ENTRY_DELAY_MS = 60_000;

export interface CapitalDepositEntryPause {
	/** Time since the deposit, clamped at zero for a future-dated deposit. */
	elapsedMs: number;
	/** Time left before entries resume. */
	remainingMs: number;
	/** Human-readable reason for `entryPauseReasons`. */
	reason: string;
}

/**
 * Decides whether a book is still inside its post-deposit entry delay.
 *
 * Only new entry recommendations are paused; exits and marking run regardless,
 * so this is evaluated separately from the exit path. Returns `null` when
 * entries may proceed.
 */
export function capitalDepositEntryPause(
	lastDepositAt: Date | null,
	now: Date,
): CapitalDepositEntryPause | null {
	if (!lastDepositAt) return null;
	const elapsedMs = Math.max(0, now.getTime() - lastDepositAt.getTime());
	if (elapsedMs >= CAPITAL_DEPOSIT_ENTRY_DELAY_MS) return null;
	return {
		elapsedMs,
		remainingMs: CAPITAL_DEPOSIT_ENTRY_DELAY_MS - elapsedMs,
		reason: `recent deposit ${Math.ceil(elapsedMs / 1000)}s ago (1m delay)`,
	};
}

type TornStockWire = TornSchema<"TornStock">;
type TornStockDetailedWire = TornSchema<"TornStockDetailed">;

interface MarketStock {
	id: number;
	acronym: string;
	name: string;
	price: number;
	cap: number;
	shares: number;
	investors: number;
	history: Array<{ timestamp: number; price: number }>;
	performance: Record<string, unknown>;
}

interface EngineRunResult {
	stocksPolled: number;
	stocksScored: number;
	recommendations: number;
	paperFills: number;
	dataAgeSeconds: number | null;
	errors: string[];
}

function toNumber(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : 0;
	}
	return 0;
}

function readStocks(payload: unknown): TornStockWire[] {
	if (!payload || typeof payload !== "object") return [];
	const stocks = (payload as { stocks?: unknown }).stocks;
	return Array.isArray(stocks) ? (stocks as TornStockWire[]) : [];
}

function readDetailed(payload: unknown): TornStockDetailedWire | null {
	if (!payload || typeof payload !== "object") return null;
	const stocks = (payload as { stocks?: unknown }).stocks;
	if (!stocks || typeof stocks !== "object" || Array.isArray(stocks))
		return null;
	return stocks as TornStockDetailedWire;
}

async function recordCandle(
	stock: { id: number; shares: number; investors: number },
	price: number,
	at: Date,
	intervalMinutes: number,
): Promise<void> {
	const bucket = floorToUtcBucket(at, intervalMinutes);
	const priceString = String(price);
	await db
		.insert(capitalMarketCandles)
		.values({
			stockId: stock.id,
			intervalMinutes,
			bucketStart: bucket,
			open: priceString,
			high: priceString,
			low: priceString,
			close: priceString,
			shares: stock.shares,
			investors: stock.investors,
			samples: 1,
			updatedAt: new Date(),
		})
		.onConflictDoUpdate({
			target: [
				capitalMarketCandles.stockId,
				capitalMarketCandles.intervalMinutes,
				capitalMarketCandles.bucketStart,
			],
			set: {
				high: sql`GREATEST(${capitalMarketCandles.high}, ${priceString}::numeric)`,
				low: sql`LEAST(${capitalMarketCandles.low}, ${priceString}::numeric)`,
				close: priceString,
				shares: stock.shares,
				investors: stock.investors,
				samples: sql`${capitalMarketCandles.samples} + 1`,
				updatedAt: new Date(),
			},
		});
}

interface PriceGuardEvent {
	stockId: number;
	previous: number;
	next: number;
	/** True when a second consecutive print confirmed the move. */
	confirmed: boolean;
}

/**
 * A single anomalous print is ignored; the same price on the next cycle is
 * accepted as a real gap. Without this, a legitimate >25% move would be
 * rejected forever because the last accepted price never changes.
 */
const pendingGuardedPrices = new Map<number, number>();
const PRICE_GUARD_CONFIRM_PCT = 5;

/**
 * The last time the engine asked Torn for detail history to repair a hole in
 * the recent minute series. Bounds retries if a gap cannot be filled (for
 * example Torn itself omitted that minute).
 */
let lastRecentDetailRepairAt = 0;
const RECENT_DETAIL_REPAIR_COOLDOWN_MS = 5 * 60_000;
const RECENT_MINUTE_WINDOW = 60;

/**
 * Polls `/torn/stocks`, updates the latest snapshot and the OHLC candles.
 *
 * One call returns every tradable stock; the per-stock detail endpoint is only
 * used to seed history/performance, never for the price every minute.
 *
 * A print that moves more than `CAPITAL_PRICE_GUARD_PCT` from the last accepted
 * price is skipped for the cycle. The stock is absent from the returned market,
 * so the engine's fallback uses the last accepted quote for exits and the fresh
 * id set excludes it from entries. `guardEvents` is surfaced as a risk alert.
 */
async function fetchMarket(
	guardEvents: PriceGuardEvent[],
): Promise<MarketStock[]> {
	const payload = await requestWithPool("/torn/stocks", (key) =>
		tornApi.get("/torn/stocks", { apiKey: key.apiKey, userId: key.userId }),
	);
	const stocks = readStocks(payload);
	const previousRows = await db
		.select({
			stockId: capitalMarketLatest.stockId,
			price: capitalMarketLatest.price,
		})
		.from(capitalMarketLatest);
	const previousPrices = new Map(
		previousRows.map((row) => [row.stockId, Number(row.price)]),
	);
	const now = new Date();
	const market: MarketStock[] = [];

	for (const stock of stocks) {
		const price = toNumber(stock.market?.price);
		if (price <= 0) continue;
		const previous = previousPrices.get(stock.id);
		if (
			previous !== undefined &&
			previous > 0 &&
			isPriceOutlier(previous, price)
		) {
			const pending = pendingGuardedPrices.get(stock.id);
			const confirmed =
				pending !== undefined &&
				Math.abs(price / pending - 1) * 100 <= PRICE_GUARD_CONFIRM_PCT;
			if (!confirmed) {
				pendingGuardedPrices.set(stock.id, price);
				guardEvents.push({
					stockId: stock.id,
					previous,
					next: price,
					confirmed: false,
				});
				continue;
			}
			pendingGuardedPrices.delete(stock.id);
			guardEvents.push({
				stockId: stock.id,
				previous,
				next: price,
				confirmed: true,
			});
		} else {
			pendingGuardedPrices.delete(stock.id);
		}
		const shares = Math.trunc(toNumber(stock.market?.shares));
		const investors = Math.trunc(toNumber(stock.market?.investors));
		const cap = toNumber(stock.market?.cap);
		market.push({
			id: stock.id,
			acronym: stock.acronym,
			name: stock.name,
			price,
			cap,
			shares,
			investors,
			history: [],
			performance: {},
		});

		await db
			.insert(capitalMarketLatest)
			.values({
				stockId: stock.id,
				price: String(price),
				cap: String(cap),
				shares,
				investors,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: capitalMarketLatest.stockId,
				set: {
					price: String(price),
					cap: String(cap),
					shares,
					investors,
					updatedAt: now,
				},
			});

		await recordCandle({ id: stock.id, shares, investors }, price, now, 1);
		await recordCandle({ id: stock.id, shares, investors }, price, now, 5);
		await recordCandle({ id: stock.id, shares, investors }, price, now, 60);
		// Daily bars drive the reversal features. The one-time history backfill
		// seeds them, but without this upsert the newest daily bar would freeze
		// at the backfill date and every SMA/z-score would quietly drift stale.
		await recordCandle({ id: stock.id, shares, investors }, price, now, 1_440);
	}

	return market;
}

/** Seeds the one-minute detail history into 5m/60m candles on first run. */
async function bootstrapDetailHistory(market: MarketStock[]): Promise<void> {
	const results = await mapWithPool(
		market,
		"/torn/{stockId}/stocks",
		async (stock, key) => {
			const payload = await tornApi.get("/torn/{stockId}/stocks", {
				apiKey: key.apiKey,
				userId: key.userId,
				pathParams: { stockId: stock.id },
			});
			return readDetailed(payload);
		},
		{
			onError: (item, error) => {
				const stock = item as MarketStock;
				logger.warn(
					`Detail seed failed for ${stock.acronym}: ${error instanceof Error ? error.message : String(error)}`,
				);
			},
		},
	);

	for (let i = 0; i < results.length; i++) {
		const detail = results[i];
		const stock = market[i];
		if (!detail || !stock) continue;
		const performance = detail.chart?.performance;
		await db
			.update(capitalMarketLatest)
			.set({
				performance:
					performance && typeof performance === "object"
						? (performance as Record<string, unknown>)
						: {},
				detailUpdatedAt: new Date(),
			})
			.where(eq(capitalMarketLatest.stockId, stock.id));

		const history = detail.chart?.history ?? [];
		for (const point of history) {
			if (
				!Number.isFinite(point.timestamp) ||
				!Number.isFinite(point.price) ||
				point.price <= 0
			) {
				continue;
			}
			const at = new Date(point.timestamp * 1000);
			await recordCandle(stock, point.price, at, 1);
			await recordCandle(stock, point.price, at, 5);
			await recordCandle(stock, point.price, at, 60);
		}
	}
}

/**
 * Which fresh stocks are missing an expected minute bucket in the last hour.
 *
 * The engine writes a bucket on every cycle, so a restart may leave only one
 * or two buckets absent. Torn's detail response carries the last 60 minutes of
 * minute history; fetching just the affected stocks fills those holes without
 * spending 35 detail calls on a normal boot. Gaps older than an hour are the
 * history worker's job (tornsy mirror).
 */
async function missingRecentDetailStocks(
	market: MarketStock[],
): Promise<MarketStock[]> {
	if (market.length === 0) return [];
	const minuteMs = 60_000;
	const currentBucket = Math.floor(Date.now() / minuteMs) * minuteMs;
	const startMs = currentBucket - (RECENT_MINUTE_WINDOW - 1) * minuteMs;
	const rows = await db
		.select({
			stockId: capitalMarketCandles.stockId,
			bucketStart: capitalMarketCandles.bucketStart,
		})
		.from(capitalMarketCandles)
		.where(
			and(
				eq(capitalMarketCandles.intervalMinutes, 1),
				gte(capitalMarketCandles.bucketStart, new Date(startMs)),
				inArray(
					capitalMarketCandles.stockId,
					market.map((stock) => stock.id),
				),
			),
		);
	const present = new Map<number, Set<number>>();
	for (const row of rows) {
		let buckets = present.get(row.stockId);
		if (!buckets) {
			buckets = new Set<number>();
			present.set(row.stockId, buckets);
		}
		buckets.add(row.bucketStart.getTime());
	}
	return market.filter((stock) => {
		const buckets = present.get(stock.id);
		if (!buckets) return true;
		for (let at = startMs; at <= currentBucket; at += minuteMs) {
			if (!buckets.has(at)) return true;
		}
		return false;
	});
}

/**
 * Refreshes one stock's detail response per cycle.
 *
 * The first boot seeds all 35; after that a single rotating call per minute is
 * enough to keep performance windows and the one-minute history current without
 * spending 35 requests every cycle.
 */
async function refreshOneDetail(stock: MarketStock): Promise<void> {
	try {
		const detail = await requestWithPool(`/torn/${stock.id}/stocks`, (key) =>
			tornApi.get("/torn/{stockId}/stocks", {
				apiKey: key.apiKey,
				userId: key.userId,
				pathParams: { stockId: stock.id },
			}),
		);
		const parsed = readDetailed(detail);
		if (!parsed) return;
		const performance = parsed.chart?.performance;
		await db
			.update(capitalMarketLatest)
			.set({
				performance:
					performance && typeof performance === "object"
						? (performance as Record<string, unknown>)
						: {},
				detailUpdatedAt: new Date(),
			})
			.where(eq(capitalMarketLatest.stockId, stock.id));
		for (const point of parsed.chart?.history ?? []) {
			if (
				!Number.isFinite(point.timestamp) ||
				!Number.isFinite(point.price) ||
				point.price <= 0
			) {
				continue;
			}
			const at = new Date(point.timestamp * 1000);
			await recordCandle(stock, point.price, at, 1);
			await recordCandle(stock, point.price, at, 5);
			await recordCandle(stock, point.price, at, 60);
		}
	} catch (error) {
		logger.warn(
			`Detail refresh failed for ${stock.acronym}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Cost of a candle map load grows with the table, and the engine rebuilds the
 * hourly/daily maps on every 60s cycle even though those candles only change
 * once per hour/day. A short TTL keeps the repeated full-window scan out of
 * the steady-state path without meaningfully staling the features. The
 * five-minute map is deliberately uncached: it is cheap and feeds entries.
 */
const SLOW_CANDLE_CACHE_TTL_MS = 5 * 60_000;
const slowCandleCache = new Map<
	string,
	{ rows: Map<number, CapitalCandle[]>; loadedAt: number }
>();

/** Clears the hourly/daily candle cache, e.g. after a backfill or in tests. */
export function clearSlowCandleCache(): void {
	slowCandleCache.clear();
	// A backfill may have closed the hole that the retry cooldown was covering.
	lastRecentDetailRepairAt = 0;
}

async function loadCandleMap(
	intervalMinutes: number,
	days: number,
): Promise<Map<number, CapitalCandle[]>> {
	const cacheKey = `${intervalMinutes}:${days}`;
	const cached = slowCandleCache.get(cacheKey);
	if (
		intervalMinutes >= 60 &&
		cached &&
		Date.now() - cached.loadedAt < SLOW_CANDLE_CACHE_TTL_MS
	) {
		return cached.rows;
	}
	const cutoff = new Date(Date.now() - days * 86_400_000);
	const rows = await db
		.select()
		.from(capitalMarketCandles)
		.where(
			and(
				eq(capitalMarketCandles.intervalMinutes, intervalMinutes),
				gte(capitalMarketCandles.bucketStart, cutoff),
			),
		)
		.orderBy(capitalMarketCandles.bucketStart);
	const map = new Map<number, CapitalCandle[]>();
	for (const row of rows) {
		const list = map.get(row.stockId) ?? [];
		list.push({
			timestamp: row.bucketStart.getTime() / 1000,
			open: Number(row.open),
			high: Number(row.high),
			low: Number(row.low),
			close: Number(row.close),
			shares: row.shares ?? null,
		});
		map.set(row.stockId, list);
	}
	if (intervalMinutes >= 60) {
		slowCandleCache.set(cacheKey, { rows: map, loadedAt: Date.now() });
	}
	return map;
}

/**
 * Equal-weight market index from the stored daily closes.
 *
 * `computeMarketRegime` expects a single series. Torn has no index endpoint, so
 * the average close of every stock on each UTC day is the closest honest proxy
 * and it is what makes `regimeSmaDays` meaningful.
 */
function buildMarketIndexCandles(
	daily: Map<number, CapitalCandle[]>,
): CapitalCandle[] {
	const byDay = new Map<number, { sum: number; count: number }>();
	for (const candles of daily.values()) {
		for (const candle of candles) {
			if (!Number.isFinite(candle.close) || candle.close <= 0) continue;
			const day = Math.floor(candle.timestamp / 86_400) * 86_400;
			const bucket = byDay.get(day) ?? { sum: 0, count: 0 };
			bucket.sum += candle.close;
			bucket.count += 1;
			byDay.set(day, bucket);
		}
	}
	return [...byDay.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([timestamp, bucket]) => {
			const close = bucket.sum / Math.max(1, bucket.count);
			return {
				timestamp,
				open: close,
				high: close,
				low: close,
				close,
			};
		});
}

type BookConfig = typeof capitalBookConfigs.$inferSelect;

function signalModeFor(config: BookConfig): CapitalSignalMode {
	return config.signalMode === "momentum" ? "momentum" : "reversal";
}

function scoringConfigFor(config: BookConfig): CapitalScoringConfig {
	return {
		mode: signalModeFor(config),
		minEntryScore: config.minEntryScore,
		maxRsi: config.maxRsi,
		overboughtSigma: config.overboughtSigma,
		reversalEntrySigma: config.reversalEntrySigma,
		reversalExitSigma: config.reversalExitSigma,
		maxVolatilityPct: config.maxVolatilityPct,
	};
}

/**
 * The ML blend may only change orders once the health guard can actually arm
 * on this model (same 200-evaluation / 90-day sample). Enabling ML early, or
 * after a rotation, would otherwise leave a live model with no kill switch.
 */
export function canApplyCapitalMlModel(input: {
	ageDays: number;
	maxAgeDays: number;
	evaluatedCount: number;
}): boolean {
	return (
		input.ageDays <= input.maxAgeDays && input.evaluatedCount >= MIN_EVALUATIONS
	);
}

interface LoadedMlModel {
	id: string;
	trainedAt: Date;
	model: LogisticModel;
}

const CURRENT_ML_LABEL_SPEC = CAPITAL_ML_LABEL_SPEC;

/** Loads and validates the active model; a shape mismatch disables it safely. */
async function loadMlModel(): Promise<LoadedMlModel | null> {
	const row = await getActiveCapitalMlModel();
	if (!row) return null;
	const artifact = row.artifact as Partial<LogisticModel>;
	const features = artifact.features;
	if (
		!Array.isArray(features) ||
		features.join(",") !== CAPITAL_ML_FEATURES.join(",") ||
		!Array.isArray(artifact.weights) ||
		!Array.isArray(artifact.mean) ||
		!Array.isArray(artifact.std) ||
		artifact.weights.length !== CAPITAL_ML_FEATURES.length
	) {
		logger.warn(
			`ML model ${row.id} does not match the current feature spec; ignoring it.`,
		);
		return null;
	}
	if (artifact.labelSpec !== CURRENT_ML_LABEL_SPEC) {
		logger.warn(
			`ML model ${row.id} was trained on label '${artifact.labelSpec ?? "missing"}', not '${CURRENT_ML_LABEL_SPEC}'; ignoring it.`,
		);
		return null;
	}
	return {
		id: row.id,
		trainedAt: row.trainedAt,
		model: artifact as LogisticModel,
	};
}

function featureSnapshot(
	features: CapitalStockFeatures,
): Record<string, unknown> {
	return {
		price: features.price,
		historyDays: features.historyDays,
		returns: features.returns,
		volatilityPct: features.volatilityPct,
		atr: features.atr,
		ema20: features.ema20,
		ema50: features.ema50,
		sma20: features.sma20,
		rsi14: features.rsi14,
		zscore20: features.zscore20,
		drawdown30Pct: features.drawdown30Pct,
		drawdown90Pct: features.drawdown90Pct,
		relativeStrength30Pct: features.relativeStrength30Pct,
		sharesChange7Pct: features.sharesChange7Pct,
		sharesChange30Pct: features.sharesChange30Pct,
		regimeOn: features.regimeOn,
	};
}

function broadcastAlert(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital alert:", err),
	);
}

/** Deletes a previously delivered alert and replaces it with a fresh one. */
function broadcastAlertReplace(input: {
	channelId: string;
	messageId: string;
	alert: CapitalAlertPayload;
}): void {
	void enqueueBotEvent("capital_alert_replace", input).catch((err) =>
		logger.warn("Could not enqueue capital alert replacement:", err),
	);
}

/** Drawdown / daily-loss / cooldown state for one book's cycle. */
interface BookRiskState {
	drawdownPct: number | null;
	dailyReturnPct: number | null;
	entriesPaused: boolean;
	sizeScale: number;
	cooldownStockIds: number[];
	pauseReasons: string[];
}

function numberOrNull(value: string | null): number | null {
	if (value === null) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Target weight frozen on a top-up order's factor snapshot, when present. */
function topUpTargetWeightPct(
	factorSnapshot: Record<string, unknown>,
): number | null {
	const meta = factorSnapshot.topUp;
	if (typeof meta !== "object" || meta === null) return null;
	const target = (meta as { targetWeightPct?: unknown }).targetWeightPct;
	return typeof target === "number" && Number.isFinite(target) ? target : null;
}

/**
 * Reads the risk overlay inputs and turns them into entry gates.
 *
 * The drawdown and daily-loss checks use the unit price, so a deposit or a
 * withdrawal cannot look like performance. Exits are never paused: the point of
 * the overlay is to stop adding risk, not to trap the book in falling names.
 */
async function assessBookRisk(
	book: CapitalBook,
	config: typeof capitalBookConfigs.$inferSelect,
	navPerUnit: string,
	now: Date,
): Promise<BookRiskState> {
	const context = await getCapitalRiskContext(
		book,
		now,
		config.stopCooldownDays,
	);
	const current = numberOrNull(navPerUnit);
	const peak = numberOrNull(context.peakNavPerUnit);
	const dayStart = numberOrNull(context.dayStartNavPerUnit);
	const drawdownPct =
		current !== null && peak !== null
			? drawdownPctFromPeak(current, peak)
			: null;
	const dailyPct =
		current !== null && dayStart !== null
			? dailyReturnPct(current, dayStart)
			: null;

	const pauseReasons: string[] = [];
	if (
		drawdownPct !== null &&
		config.drawdownHaltPct > 0 &&
		drawdownPct <= -config.drawdownHaltPct
	) {
		pauseReasons.push(
			`drawdown ${drawdownPct.toFixed(2)}% reached the ${config.drawdownHaltPct}% halt`,
		);
	}
	if (
		dailyPct !== null &&
		config.dailyLossHaltPct > 0 &&
		dailyPct <= -config.dailyLossHaltPct
	) {
		pauseReasons.push(
			`daily loss ${dailyPct.toFixed(2)}% reached the ${config.dailyLossHaltPct}% halt`,
		);
	}
	const derisked =
		drawdownPct !== null &&
		config.drawdownDeriskPct > 0 &&
		drawdownPct <= -config.drawdownDeriskPct;

	return {
		drawdownPct,
		dailyReturnPct: dailyPct,
		entriesPaused: pauseReasons.length > 0,
		sizeScale: derisked ? CAPITAL_CONFIDENCE.deriskMultiplier : 1,
		cooldownStockIds: context.stoppedOutStockIds,
		pauseReasons,
	};
}

const DESK_URL = "https://stocks.blasted-labs.tech/desk";
const PAPER_DESK_URL = "https://stocks.blasted-labs.tech/desk/paper";

/** `[ACRONYM] Stock name`, falling back gracefully when either is missing. */
function stockDisplayName(acronym: string, name: string): string {
	const trimmedAcronym = acronym.trim();
	const trimmedName = name.trim();
	if (trimmedAcronym && trimmedName)
		return `[${trimmedAcronym}] ${trimmedName}`;
	if (trimmedAcronym) return `[${trimmedAcronym}]`;
	return trimmedName || "Unknown stock";
}

/** Trade notional as a percentage of NAV, or null when NAV is unusable. */
function sizePctOfNav(
	navTotal: bigint,
	price: number,
	shares: number,
): number | null {
	const nav = moneyToNumber(navTotal);
	if (!(nav > 0)) return null;
	const notional = moneyToNumber(
		moneyFromPriceShares(price.toFixed(6), shares),
	);
	return (notional / nav) * 100;
}

/** Signed dollar amount for an alert field, e.g. `+$1,234.56`. */
function signedUsd(amount: Money): string {
	const value = moneyToNumber(amount);
	const sign = value > 0 ? "+" : value < 0 ? "-" : "";
	return `${sign}$${Math.abs(value).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

/**
 * Original cost of the position, from its buy fills since the current entry.
 *
 * `capital_positions.cost_basis` shrinks on every partial sell, so it cannot be
 * used as the denominator for a whole-position P/L percentage. The fills are
 * append-only, which makes them the only honest source for that figure.
 */
async function positionOriginalCost(input: {
	book: CapitalBook;
	stockId: number;
	openedAt: Date | null;
}): Promise<string | null> {
	// Without an entry timestamp there is no way to tell this holding's buys
	// from an earlier, fully closed trade in the same stock.
	if (!input.openedAt) return null;
	const [row] = await db
		.select({
			total: sql<string>`coalesce(sum(${capitalFills.notional} + ${capitalFills.fees}), 0)`,
		})
		.from(capitalFills)
		.where(
			and(
				eq(capitalFills.book, input.book),
				eq(capitalFills.stockId, input.stockId),
				eq(capitalFills.side, "buy"),
				gte(capitalFills.occurredAt, input.openedAt),
			),
		);
	return row?.total ?? null;
}

/**
 * One trade alert for both books.
 *
 * Paper alerts are intentional: they are the only way to see the strategy
 * working without risking capital. The mode field distinguishes the two books;
 * the title carries only the acronym, direction and size. The numeric context
 * is passed to the bot so it can draw the same signal the engine acted on.
 */
function orderDecimal(value: string | null | undefined): number | null {
	return value === null || value === undefined
		? null
		: moneyToNumber(parseMoney(value));
}

function broadcastTradeAlert(input: {
	book: CapitalBook;
	stockId: number;
	stockAcronym: string;
	stockName: string;
	side: "buy" | "sell";
	shares: number;
	price: number;
	score: number;
	stopPrice: number | null;
	targetPrice: number | null;
	/** Buy-side execution band stored on the order; null for market sells. */
	minPrice?: number | null;
	maxPrice?: number | null;
	reason: string | null;
	filled: boolean;
	sizePct?: number | null;
	/** When the engine last revalidated an open order. */
	checkedAt?: Date | null;
	/** True for the repeated "still open" alert, not the initial one. */
	reminder?: boolean;
	/** A target-weight addition to an existing position, not a new entry. */
	topUp?: boolean;
	/** Replace this previously delivered message instead of sending a new one. */
	replace?: { channelId: string | null; messageId: string | null } | null;
	/** Signal values that justify a buy, attached to the generated chart. */
	features?: CapitalStockFeatures | null;
	components?: CapitalScoreComponents | null;
	mode?: CapitalSignalMode | null;
	/** Sell-side result context. */
	position?: {
		entryPrice: number | null;
		openedAt: Date | null;
		shares: number;
		costBasis: string;
		realized: string;
		originalCost: string | null;
	};
	exitReason?: CapitalExitReason | null;
	rMultiple?: number | null;
	heldDays?: number | null;
	saleFeeBps?: number;
	/** Order behind this alert; the bot stores the sent message ref on it. */
	orderId?: string | null;
}): void {
	const isPaper = input.book === "paper";
	const action = input.topUp ? "Top-up" : input.side === "buy" ? "Buy" : "Sell";
	const acronym =
		input.stockAcronym.trim() || input.stockName.trim() || "Stock";
	const title = `[${acronym}] ${action} ${input.shares.toLocaleString()} shares${input.reminder ? " (still valid)" : ""}`;
	const body = input.reminder
		? `Still valid at ${formatMoney(parseMoney(input.price.toFixed(6)))}${input.reason ? ` — ${input.reason}` : ""}. This alert is replaced automatically while the setup holds.`
		: input.reason
			? input.reason
			: input.filled
				? "Filled at market."
				: "Order placed at market.";
	const fields: CapitalAlertPayload["fields"] = [
		{
			name: "Stock",
			value: stockDisplayName(input.stockAcronym, input.stockName),
			inline: true,
		},
		{
			name: "Fill",
			value: formatMoney(parseMoney(input.price.toFixed(6))),
			inline: true,
		},
		{ name: "Score", value: input.score.toFixed(1), inline: true },
		// Plain digits, no thousands separators: the value is copied straight
		// into Torn's buy/sell shares box.
		{ name: "Shares", value: String(input.shares), inline: true },
	];
	if (
		input.minPrice !== null &&
		input.minPrice !== undefined &&
		input.maxPrice !== null &&
		input.maxPrice !== undefined
	) {
		fields.push({
			name: "Limit",
			value: `${input.minPrice.toFixed(2)}–${input.maxPrice.toFixed(2)}`,
			inline: true,
		});
	}
	if (input.sizePct !== undefined && input.sizePct !== null) {
		fields.push({
			name: "Size",
			value: `${input.sizePct.toFixed(1)}% NAV`,
			inline: true,
		});
	}
	if (input.stopPrice !== null) {
		fields.push({
			name: "Stop",
			value: input.stopPrice.toFixed(2),
			inline: true,
		});
	}
	if (!input.filled) {
		const checkedAt = input.checkedAt
			? ` Last checked <t:${Math.floor(input.checkedAt.getTime() / 1000)}:R>.`
			: "";
		fields.push({
			name: "Order",
			value: `Open — auto-validated while the setup holds (no time limit).${checkedAt}`,
			inline: false,
		});
	} else {
		fields.push({
			name: "Order",
			value: isPaper ? "Filled (simulated)" : "Filled",
			inline: true,
		});
	}

	// The buy body already says "buy the dip" in plain English; these fields
	// carry the numbers behind that sentence, which are also drawn on the chart.
	let salePnl: Money | null = null;
	let totalPnl: Money | null = null;
	let totalPnlPct: number | null = null;
	if (input.side === "buy") {
		const features = input.features;
		if (features) {
			const flow = features.sharesChange7Pct;
			fields.push({
				name: "Signal",
				value:
					`z ${features.zscore20 >= 0 ? "+" : ""}${features.zscore20.toFixed(2)}σ vs 20d mean · ` +
					`RSI ${features.rsi14.toFixed(0)}` +
					(flow !== null
						? ` · 7d shares ${flow >= 0 ? "+" : ""}${flow.toFixed(1)}%`
						: ""),
				inline: false,
			});
		}
		if (input.components && input.mode) {
			const [first, second] =
				input.mode === "reversal" ? ["Stretch", "Flow"] : ["Trend", "Timing"];
			fields.push({
				name: "Score parts",
				value:
					`${first} ${input.components.trend.toFixed(0)} · ` +
					`${second} ${input.components.timing.toFixed(0)} · ` +
					`Risk ${input.components.risk.toFixed(0)} · ` +
					`Regime ${input.components.regime.toFixed(0)}`,
				inline: false,
			});
		}
		if (input.stopPrice !== null && input.stopPrice < input.price) {
			const initialRisk = input.price - input.stopPrice;
			fields.push({
				name: "1R",
				value: `${formatMoney(parseMoney(initialRisk.toFixed(6)))} (${((initialRisk / input.price) * 100).toFixed(1)}%)`,
				inline: true,
			});
		}
	} else if (input.position) {
		const {
			entryPrice,
			shares: heldShares,
			costBasis,
			realized,
		} = input.position;
		const remainingBasis = parseMoney(costBasis);
		const costRemoved =
			heldShares > 0
				? (remainingBasis * BigInt(input.shares)) / BigInt(heldShares)
				: 0n;
		const gross = moneyFromPriceShares(input.price.toFixed(6), input.shares);
		const fees = mulBps(gross, input.saleFeeBps ?? 0);
		salePnl = gross - fees - costRemoved;
		totalPnl = parseMoney(realized) + salePnl;
		const originalCost = input.position.originalCost
			? parseMoney(input.position.originalCost)
			: remainingBasis;
		totalPnlPct =
			originalCost > 0n
				? (moneyToNumber(totalPnl) / moneyToNumber(originalCost)) * 100
				: null;

		if (entryPrice !== null && entryPrice > 0) {
			fields.push({
				name: "Entry",
				value: formatMoney(parseMoney(entryPrice.toFixed(6))),
				inline: true,
			});
		}
		fields.push({
			name: "This sale",
			value: `${signedUsd(salePnl)}${input.filled ? "" : " (est.)"}`,
			inline: true,
		});
		fields.push({
			name: "P/L (position)",
			value:
				signedUsd(totalPnl) +
				(totalPnlPct !== null
					? ` · ${totalPnlPct >= 0 ? "+" : ""}${totalPnlPct.toFixed(1)}%`
					: "") +
				(input.filled ? "" : " (est.)"),
			inline: false,
		});
		if (input.rMultiple !== null && input.rMultiple !== undefined) {
			fields.push({
				name: "R",
				value: `${input.rMultiple >= 0 ? "+" : ""}${input.rMultiple.toFixed(2)}R`,
				inline: true,
			});
		}
		if (input.heldDays !== null && input.heldDays !== undefined) {
			fields.push({
				name: "Held",
				value: `${input.heldDays} day${input.heldDays === 1 ? "" : "s"}`,
				inline: true,
			});
		}
		if (input.exitReason) {
			fields.push({
				name: "Exit",
				value: capitalExitReasonLabel(input.exitReason) ?? input.exitReason,
				inline: true,
			});
		}
	}

	const now = new Date();
	const trade: CapitalTradeContext = {
		side: input.side,
		exitPrice: input.price,
		filled: input.filled,
		entryPrice:
			input.side === "buy" ? input.price : (input.position?.entryPrice ?? null),
		stopPrice: input.stopPrice,
		targetPrice: input.targetPrice,
		entryAt:
			input.side === "buy"
				? now.toISOString()
				: (input.position?.openedAt?.toISOString() ?? null),
		exitAt: now.toISOString(),
		score: input.score,
		zscore20: input.features?.zscore20 ?? null,
		sma20: input.features?.sma20 ?? null,
		sd20: input.features?.sd20 ?? null,
		rsi14: input.features?.rsi14 ?? null,
		sharesChange7Pct: input.features?.sharesChange7Pct ?? null,
		drawdown30Pct: input.features?.drawdown30Pct ?? null,
		rMultiple: input.rMultiple ?? null,
		salePnl: salePnl !== null ? formatMoney(salePnl) : null,
		totalPnl: totalPnl !== null ? formatMoney(totalPnl) : null,
		totalPnlPct,
		heldDays: input.heldDays ?? null,
		exitReason: input.exitReason ?? null,
	};
	const alert: CapitalAlertPayload = {
		kind: "recommendation",
		book: input.book,
		stockId: input.stockId,
		title,
		body,
		fields,
		link: isPaper ? PAPER_DESK_URL : DESK_URL,
		trade,
		orderId: input.orderId ?? null,
	};
	if (input.replace?.channelId && input.replace.messageId) {
		broadcastAlertReplace({
			channelId: input.replace.channelId,
			messageId: input.replace.messageId,
			alert,
		});
	} else {
		broadcastAlert(alert);
	}
}

const priceGuardAlertAt = new Map<number, number>();
const PRICE_GUARD_ALERT_COOLDOWN_MS = 30 * 60_000;
/** Last reminder time per open sell order, keyed `book:orderId`. */
const orderAlertReminderAt = new Map<string, number>();
/** Last replaced buy alert per order, keyed `book:orderId`. */
const buyOrderAlertState = new Map<string, { at: number; price: number }>();
/**
 * Highest price at which a stock may be re-entered after its buy ceiling was
 * breached. Prevents a cancel + immediate re-alert at a higher price.
 */
const buyOrderReentryCeiling = new Map<string, number>();

function alertPriceGuard(event: PriceGuardEvent): void {
	const last = priceGuardAlertAt.get(event.stockId) ?? 0;
	if (Date.now() - last < PRICE_GUARD_ALERT_COOLDOWN_MS) return;
	priceGuardAlertAt.set(event.stockId, Date.now());
	const movePct = ((event.next / event.previous - 1) * 100).toFixed(1);
	broadcastAlert({
		kind: "risk",
		book: "live",
		stockId: event.stockId,
		title: event.confirmed
			? "Gap confirmed and accepted"
			: "Suspect market print ignored",
		body: event.confirmed
			? `Stock #${event.stockId} printed ${event.next} twice after ${event.previous} (${movePct}%), so the move is being accepted as a real gap.`
			: `Stock #${event.stockId} moved ${event.previous} → ${event.next} (${movePct}%), above the ${CAPITAL_PRICE_GUARD_PCT}% guard. The last accepted price was used for exits and the name was skipped for entries this cycle.`,
		fields: [{ name: "Move", value: `${movePct}%`, inline: true }],
		link: DESK_URL,
	});
}

function broadcastRiskTransition(input: {
	book: CapitalBook;
	paused: boolean;
	reasons: string[];
}): void {
	const isPaper = input.book === "paper";
	broadcastAlert({
		kind: "risk",
		book: input.book,
		title: `${isPaper ? "TEST " : ""}${input.paused ? "New entries paused" : "Entries resumed"}`,
		body: input.paused
			? input.reasons.join("; ") || "The risk overlay paused new entries."
			: "The risk overlay no longer blocks new entries. Exits were never paused.",
		fields: input.paused
			? [{ name: "Book", value: input.book, inline: true }]
			: [],
		link: isPaper ? PAPER_DESK_URL : DESK_URL,
	});
}

async function createOrder(input: {
	book: CapitalBook;
	stockId: number;
	side: "buy" | "sell";
	shares: number;
	price: number;
	score: number;
	rationale: string;
	factors: Record<string, unknown>;
	riskFlags: string[];
	stopPrice: number | null;
	targetPrice: number | null;
	exitReason: CapitalExitReason | null;
	runId: string;
	expiresAt: Date;
}): Promise<typeof capitalOrders.$inferSelect> {
	const [order] = await db
		.insert(capitalOrders)
		.values({
			book: input.book,
			stockId: input.stockId,
			side: input.side,
			status: "recommended",
			recommendedShares: input.shares,
			priceGuide: String(input.price),
			recommendedPrice: String(input.price),
			minPrice: input.side === "buy" ? String(input.price * 0.995) : null,
			maxPrice: input.side === "buy" ? String(input.price * 1.01) : null,
			score: input.score,
			rationale: input.rationale,
			factorSnapshot: input.factors,
			riskFlags: input.riskFlags,
			stopPrice: input.stopPrice !== null ? String(input.stopPrice) : null,
			targetPrice:
				input.targetPrice !== null ? String(input.targetPrice) : null,
			exitReason: input.exitReason,
			runId: input.runId,
			expiresAt: input.expiresAt,
			generatedAt: new Date(),
		})
		.returning();
	if (!order) throw new Error("Failed to create capital order.");
	return order;
}

async function autoFillPaperOrder(input: {
	book: "paper";
	order: typeof capitalOrders.$inferSelect;
	config: typeof capitalBookConfigs.$inferSelect;
	price: number;
}): Promise<number> {
	const now = new Date();
	const slippage = input.config.paperSlippageBps / 10_000;
	const fillPrice =
		input.order.side === "buy"
			? input.price * (1 + slippage)
			: input.price * (1 - slippage);
	const notional = moneyFromPriceShares(
		fillPrice.toFixed(6),
		input.order.recommendedShares,
	);
	const fees =
		input.order.side === "sell"
			? mulBps(notional, input.config.saleFeeBps)
			: 0n;
	const cashDelta =
		input.order.side === "buy" ? -(notional + fees) : notional - fees;
	const totalCost = notional + fees;

	await withCapitalTransaction("paper", async (tx) => {
		await applyCapitalFill(tx, {
			book: "paper",
			stockId: input.order.stockId,
			side: input.order.side === "sell" ? "sell" : "buy",
			shares: input.order.recommendedShares,
			price: fillPrice.toFixed(6),
			notional: formatMoney(notional),
			fees: formatMoney(fees),
			cashDelta: formatMoney(cashDelta),
			totalCost: formatMoney(totalCost),
			source: "paper",
			entry:
				input.order.side === "buy"
					? {
							price: fillPrice.toFixed(6),
							stopPrice: input.order.stopPrice,
							targetPrice: input.order.targetPrice,
						}
					: undefined,
			exitReason: input.order.exitReason,
			occurredAt: now,
		});

		await tx.insert(capitalFills).values({
			book: "paper",
			orderId: input.order.id,
			stockId: input.order.stockId,
			side: input.order.side,
			shares: input.order.recommendedShares,
			price: fillPrice.toFixed(6),
			notional: formatMoney(notional),
			fees: formatMoney(fees),
			source: "paper",
			exitReason: input.order.exitReason,
			occurredAt: now,
		});

		await tx
			.update(capitalOrders)
			.set({
				status: "filled",
				filledShares: input.order.recommendedShares,
				averageFillPrice: fillPrice.toFixed(6),
				acceptedAt: now,
				updatedAt: now,
			})
			.where(eq(capitalOrders.id, input.order.id));
	});

	return fillPrice;
}

function idleRisk(): BookRiskState {
	return {
		drawdownPct: null,
		dailyReturnPct: null,
		entriesPaused: false,
		sizeScale: 1,
		cooldownStockIds: [],
		pauseReasons: [],
	};
}

interface BookRunResult {
	recommendations: number;
	paperFills: number;
	errors: string[];
	risk: BookRiskState;
	/** Operational detail for the engine run row; never drives status. */
	details: {
		entriesAllowed: boolean;
		entryPauseReasons: string[];
		cooldownSkips: number;
		exposurePolicy: {
			openPositions: number;
			maxEquityPct: number;
			maxStockWeightPct: number;
		} | null;
	};
}

/** Statuses that still block a second order for the same stock. */
const OPEN_ORDER_STATUSES = [
	"recommended",
	"accepted",
	"partially_filled",
] as const;

/**
 * Kept in memory on purpose: a worker restart resets the count, which errs on
 * the side of keeping the alert. The grace threshold lives in
 * `advanceSellSoftInvalidation` in `@sentinel/utils`.
 */
const sellSoftInvalidCount = new Map<string, number>();
const buySoftInvalidCount = new Map<string, number>();

function describeBuyInvalidation(
	reason: CapitalBuyOrderInvalidReason | null,
	context: { price: number; maxPrice: number | null; stopPrice: number | null },
): string {
	switch (reason) {
		case "position_open":
			return "the book already holds this stock";
		case "position_closed":
			return "the position this top-up was for is closed";
		case "top_up_not_needed":
			return "the position is already at its target weight";
		case "signal_ineligible":
			return "the entry signal no longer qualifies";
		case "price_above_limit":
			return context.maxPrice !== null
				? `price ${context.price.toFixed(2)} is above the ${context.maxPrice.toFixed(2)} entry ceiling`
				: "price moved above the entry ceiling";
		case "price_at_or_below_stop":
			return context.stopPrice !== null
				? `price ${context.price.toFixed(2)} reached the ${context.stopPrice.toFixed(2)} stop`
				: "price reached the stop";
		default:
			return "the setup is no longer valid";
	}
}

function describeSellInvalidation(
	reason: CapitalSellOrderInvalidReason | null,
): string {
	switch (reason) {
		case "position_closed":
			return "the position is closed";
		case "exit_no_longer_indicated":
			return "the exit setup no longer holds at the current price";
		case "withdrawal_covered":
			return "the liquidity need it was funding is covered";
		default:
			return "the setup is no longer valid";
	}
}

/**
 * Re-checks one open sell recommendation against the current exit decision.
 *
 * A sell alert is price-valid, not time-valid: while the exit evaluator still
 * says sell (or a liquidity sale still funds a pending redemption), the
 * order's expiry lease is rolled forward so the time-based sweep only acts as
 * a dead-man switch. Once the reason disappears the order is closed and its
 * Discord message is replaced with a cancellation naming the reason.
 */
async function revalidateSellOrder(input: {
	book: CapitalBook;
	order: typeof capitalOrders.$inferSelect;
	positionShares: number;
	decision: Pick<CapitalExitDecision, "action">;
	price: number;
	now: Date;
	orderLeaseMs: number;
	pendingWithdrawals: boolean;
	cashDeficit?: boolean;
	stockMeta: { stockAcronym: string; stockName: string };
	log: Logger;
}): Promise<void> {
	const validity = evaluateSellOrderValidity({
		positionShares: input.positionShares,
		filledShares: input.order.filledShares,
		exitAction: input.decision.action,
		exitReason: input.order.exitReason,
		pendingWithdrawals: input.pendingWithdrawals,
		cashDeficit: input.cashDeficit,
	});
	if (validity.valid) {
		sellSoftInvalidCount.delete(input.order.id);
		await db
			.update(capitalOrders)
			.set({
				expiresAt: new Date(input.now.getTime() + input.orderLeaseMs),
				updatedAt: input.now,
			})
			.where(eq(capitalOrders.id, input.order.id));
		return;
	}

	// Soft invalidation: the exit setup flickered off at this price. It must
	// persist for a few consecutive checks before the alert is withdrawn, so
	// the owner has time to fill it by hand. The dead-man lease keeps rolling
	// meanwhile. Hard invalidations expire immediately.
	const softInvalid = advanceSellSoftInvalidation({
		valid: validity.valid,
		reason: validity.reason,
		priorCount: sellSoftInvalidCount.get(input.order.id) ?? 0,
	});
	if (!softInvalid.expire) {
		sellSoftInvalidCount.set(input.order.id, softInvalid.count);
		await db
			.update(capitalOrders)
			.set({
				expiresAt: new Date(input.now.getTime() + input.orderLeaseMs),
				updatedAt: input.now,
			})
			.where(eq(capitalOrders.id, input.order.id));
		return;
	}
	sellSoftInvalidCount.delete(input.order.id);

	await db
		.update(capitalOrders)
		.set({ status: "expired", expiresAt: input.now, updatedAt: input.now })
		.where(
			and(
				eq(capitalOrders.id, input.order.id),
				inArray(capitalOrders.status, [...OPEN_ORDER_STATUSES]),
			),
		);

	const acronym =
		input.stockMeta.stockAcronym.trim() ||
		input.stockMeta.stockName.trim() ||
		"Stock";
	const priceText = formatMoney(parseMoney(input.price.toFixed(6)));
	const alert: CapitalAlertPayload = {
		kind: "recommendation",
		book: input.book,
		stockId: input.order.stockId,
		title: `[${acronym}] Sell alert cancelled`,
		body: `No longer a valid sell at ${priceText}: ${describeSellInvalidation(validity.reason)}. The order is closed.`,
		fields: [
			{
				name: "Stock",
				value: stockDisplayName(
					input.stockMeta.stockAcronym,
					input.stockMeta.stockName,
				),
				inline: true,
			},
			{ name: "Last price", value: priceText, inline: true },
		],
		link: input.book === "paper" ? PAPER_DESK_URL : DESK_URL,
		orderId: input.order.id,
	};
	if (input.order.discordChannelId && input.order.discordMessageId) {
		broadcastAlertReplace({
			channelId: input.order.discordChannelId,
			messageId: input.order.discordMessageId,
			alert,
		});
	} else {
		broadcastAlert(alert);
	}
	input.log.info("Sell order invalidated", {
		orderId: input.order.id,
		reason: validity.reason,
		price: input.price,
	});
}

/**
 * Re-checks every open buy recommendation against the current market.
 *
 * A buy alert is not a coupon with an expiry date: it is valid while the book
 * would still make the trade. Each cycle the entry screen is re-run at the
 * current price and:
 *
 * - still valid → the order's expiry lease is rolled forward and the Discord
 *   alert is replaced (delete + resend) on a throttle or a material price move,
 *   so the owner always has exactly one current message;
 * - no longer valid → the order is closed and its alert is replaced with a
 *   cancellation that says why. The stock is then free for a fresh setup.
 *
 * The stored expiry remains only as a dead-man switch: if the engine stops
 * running, the order lapses instead of blocking the stock forever.
 */
async function revalidateBuyOrders(input: {
	book: CapitalBook;
	config: typeof capitalBookConfigs.$inferSelect;
	now: Date;
	featuresByStock: Map<number, CapitalStockFeatures>;
	freshStockIds: Set<number>;
	marketFetchOk: boolean;
	openOrders: Array<typeof capitalOrders.$inferSelect>;
	positionStockIds: Set<number>;
	positionsByStock: Map<number, { shares: number }>;
	navTotalValue: bigint;
	stockMeta: (stockId: number) => { stockAcronym: string; stockName: string };
	orderLeaseMs: number;
	log: Logger;
}): Promise<{ invalidated: Set<string>; refreshed: number }> {
	const invalidated = new Set<string>();
	let refreshed = 0;
	// Without a fresh market there is nothing to judge; keep orders untouched.
	if (!input.marketFetchOk) return { invalidated, refreshed };
	const mode = signalModeFor(input.config);
	const openBuyKeys = new Set(
		input.openOrders
			.filter((order) => order.side === "buy")
			.map((order) => `${input.book}:${order.id}`),
	);
	for (const key of buyOrderAlertState.keys()) {
		if (key.startsWith(`${input.book}:`) && !openBuyKeys.has(key)) {
			buyOrderAlertState.delete(key);
		}
	}
	for (const key of buySoftInvalidCount.keys()) {
		if (key.startsWith(`${input.book}:`) && !openBuyKeys.has(key)) {
			buySoftInvalidCount.delete(key);
		}
	}

	for (const order of input.openOrders) {
		if (order.side !== "buy") continue;
		const features = input.featuresByStock.get(order.stockId);
		if (!features || !input.freshStockIds.has(order.stockId)) continue;
		const key = `${input.book}:${order.id}`;
		const score = scoreStock(features, scoringConfigFor(input.config));
		const maxPrice = orderDecimal(order.maxPrice);
		const stopPrice = orderDecimal(order.stopPrice);
		const topUp = order.riskFlags.includes("top_up");
		let topUpGapPct: number | undefined;
		if (topUp) {
			const targetWeightPct = topUpTargetWeightPct(order.factorSnapshot);
			const position = input.positionsByStock.get(order.stockId);
			const navValue = moneyToNumber(input.navTotalValue);
			if (targetWeightPct !== null && position && navValue > 0) {
				const currentWeightPct =
					((position.shares * features.price) / navValue) * 100;
				topUpGapPct = targetWeightPct - currentWeightPct;
			}
		}
		const validity = evaluateBuyOrderValidity({
			price: features.price,
			maxPrice,
			stopPrice,
			signalEligible: score.eligible,
			positionOpen: input.positionStockIds.has(order.stockId),
			topUp,
			topUpGapPct,
		});

		if (!validity.valid) {
			// Soft invalidation: the entry score sits on a price threshold, so a
			// tiny move can flip eligibility off and on. Hold the alert for a
			// few consecutive checks while the lease keeps rolling, giving the
			// owner time to execute and the Torn fill log time to arrive. Price
			// and position invalidations remain immediate.
			const softInvalid = advanceBuySoftInvalidation({
				valid: validity.valid,
				reason: validity.reason,
				priorCount: buySoftInvalidCount.get(key) ?? 0,
			});
			if (!softInvalid.expire) {
				buySoftInvalidCount.set(key, softInvalid.count);
				await db
					.update(capitalOrders)
					.set({
						expiresAt: new Date(input.now.getTime() + input.orderLeaseMs),
						updatedAt: input.now,
					})
					.where(eq(capitalOrders.id, order.id));
				continue;
			}
			buySoftInvalidCount.delete(key);
			await db
				.update(capitalOrders)
				.set({
					status: "expired",
					// Start the fill-matching grace window now: a Torn buy log
					// can still land for a trade made just before this check.
					expiresAt: input.now,
					updatedAt: input.now,
				})
				.where(
					and(
						eq(capitalOrders.id, order.id),
						inArray(capitalOrders.status, [...OPEN_ORDER_STATUSES]),
					),
				);
			invalidated.add(order.id);
			buyOrderAlertState.delete(key);
			if (validity.reason === "price_above_limit" && maxPrice !== null) {
				buyOrderReentryCeiling.set(`${input.book}:${order.stockId}`, maxPrice);
			}
			const meta = input.stockMeta(order.stockId);
			const acronym =
				meta.stockAcronym.trim() || meta.stockName.trim() || "Stock";
			const priceText = formatMoney(parseMoney(features.price.toFixed(6)));
			const alert: CapitalAlertPayload = {
				kind: "recommendation",
				book: input.book,
				stockId: order.stockId,
				title: `[${acronym}] ${topUp ? "Top-up" : "Buy"} alert cancelled`,
				body: `No longer a valid ${topUp ? "top-up" : "buy"} at ${priceText}: ${describeBuyInvalidation(validity.reason, { price: features.price, maxPrice, stopPrice })}. The order is closed.`,
				fields: [
					{
						name: "Stock",
						value: stockDisplayName(meta.stockAcronym, meta.stockName),
						inline: true,
					},
					{ name: "Last price", value: priceText, inline: true },
					...(maxPrice !== null
						? [
								{
									name: "Ceiling",
									value: maxPrice.toFixed(2),
									inline: true,
								},
							]
						: []),
				],
				link: input.book === "paper" ? PAPER_DESK_URL : DESK_URL,
				orderId: order.id,
			};
			if (order.discordChannelId && order.discordMessageId) {
				broadcastAlertReplace({
					channelId: order.discordChannelId,
					messageId: order.discordMessageId,
					alert,
				});
			} else {
				broadcastAlert(alert);
			}
			input.log.info("Buy order invalidated", {
				orderId: order.id,
				reason: validity.reason,
				price: features.price,
			});
			continue;
		}

		// Still a valid entry: roll the lease and refresh the message.
		buySoftInvalidCount.delete(key);
		await db
			.update(capitalOrders)
			.set({
				expiresAt: new Date(input.now.getTime() + input.orderLeaseMs),
				updatedAt: input.now,
			})
			.where(eq(capitalOrders.id, order.id));

		if (!order.discordChannelId || !order.discordMessageId) continue;
		const state = buyOrderAlertState.get(key);
		const lastAlertAt = state?.at ?? order.generatedAt.getTime();
		const lastAlertPrice =
			state?.price ?? orderDecimal(order.priceGuide) ?? features.price;
		if (
			!shouldRefreshBuyAlert({
				nowMs: input.now.getTime(),
				lastAlertAtMs: lastAlertAt,
				lastAlertPrice,
				price: features.price,
			})
		) {
			continue;
		}
		const remainingShares = order.recommendedShares - order.filledShares;
		if (remainingShares <= 0) continue;
		const meta = input.stockMeta(order.stockId);
		broadcastTradeAlert({
			book: input.book,
			stockId: order.stockId,
			orderId: order.id,
			...meta,
			side: "buy",
			shares: remainingShares,
			price: features.price,
			score: score.score,
			stopPrice,
			targetPrice: orderDecimal(order.targetPrice),
			minPrice: orderDecimal(order.minPrice),
			maxPrice,
			reason: topUp
				? "Top-up toward the confidence target; the existing entry, stop and target stay unchanged."
				: describeBuyReason(features, mode),
			topUp,
			filled: false,
			reminder: true,
			checkedAt: input.now,
			features,
			components: score.components,
			mode,
			replace: {
				channelId: order.discordChannelId,
				messageId: order.discordMessageId,
			},
		});
		buyOrderAlertState.set(key, {
			at: input.now.getTime(),
			price: features.price,
		});
		refreshed += 1;
	}
	return { invalidated, refreshed };
}

/**
 * Cancels an open buy when the exit evaluator wants the position gone.
 * A buy and a sell recommendation for the same stock would be contradictory;
 * the exit wins and the stale buy alert is replaced with a cancellation.
 */
async function cancelBuyOrderForExit(input: {
	book: CapitalBook;
	order: typeof capitalOrders.$inferSelect;
	features: CapitalStockFeatures;
	now: Date;
	log: Logger;
	stockMeta: { stockAcronym: string; stockName: string };
}): Promise<void> {
	const topUp = input.order.riskFlags.includes("top_up");
	await db
		.update(capitalOrders)
		.set({
			status: "expired",
			expiresAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(capitalOrders.id, input.order.id),
				inArray(capitalOrders.status, [...OPEN_ORDER_STATUSES]),
			),
		);
	buyOrderAlertState.delete(`${input.book}:${input.order.id}`);
	buySoftInvalidCount.delete(`${input.book}:${input.order.id}`);
	const acronym =
		input.stockMeta.stockAcronym.trim() ||
		input.stockMeta.stockName.trim() ||
		"Stock";
	const priceText = formatMoney(parseMoney(input.features.price.toFixed(6)));
	const alert: CapitalAlertPayload = {
		kind: "recommendation",
		book: input.book,
		stockId: input.order.stockId,
		title: `[${acronym}] ${topUp ? "Top-up" : "Buy"} alert cancelled`,
		body: `No longer a valid ${topUp ? "top-up" : "buy"} at ${priceText}: an exit is indicated for this position. The order is closed.`,
		fields: [
			{
				name: "Stock",
				value: stockDisplayName(
					input.stockMeta.stockAcronym,
					input.stockMeta.stockName,
				),
				inline: true,
			},
			{ name: "Last price", value: priceText, inline: true },
		],
		link: input.book === "paper" ? PAPER_DESK_URL : DESK_URL,
		orderId: input.order.id,
	};
	if (input.order.discordChannelId && input.order.discordMessageId) {
		broadcastAlertReplace({
			channelId: input.order.discordChannelId,
			messageId: input.order.discordMessageId,
			alert,
		});
	} else {
		broadcastAlert(alert);
	}
	input.log.info("Buy order invalidated", {
		orderId: input.order.id,
		reason: "exit_indicated",
		price: input.features.price,
	});
}

async function runBook(
	book: CapitalBook,
	config: typeof capitalBookConfigs.$inferSelect,
	featuresByStock: Map<number, CapitalStockFeatures>,
	marketById: Map<number, MarketStock>,
	regimeOn: boolean,
	freshStockIds: Set<number>,
	dataAgeSeconds: number | null,
	marketFetchOk: boolean,
	runId: string,
	ml: LoadedMlModel | null,
): Promise<BookRunResult> {
	const log = logger.child(`run:${runId.slice(0, 8)}`, `\x1b[36m`).child(book);
	const errors: string[] = [];
	log.debug("Starting book run");
	if (!config.engineEnabled) {
		return {
			recommendations: 0,
			paperFills: 0,
			errors,
			risk: idleRisk(),
			details: {
				entriesAllowed: false,
				entryPauseReasons: [],
				cooldownSkips: 0,
				exposurePolicy: null,
			},
		};
	}
	if (book === "live" && !config.liveEnabled) {
		return {
			recommendations: 0,
			paperFills: 0,
			errors,
			risk: idleRisk(),
			details: {
				entriesAllowed: false,
				entryPauseReasons: [],
				cooldownSkips: 0,
				exposurePolicy: null,
			},
		};
	}

	const now = new Date();

	// Regime is per book (the SMA window is a setting), so scope the shared
	// feature map instead of rebuilding features for each book.
	const scopedFeatures = new Map<number, CapitalStockFeatures>();
	for (const [stockId, features] of featuresByStock) {
		scopedFeatures.set(
			stockId,
			features.regimeOn === regimeOn ? features : { ...features, regimeOn },
		);
	}

	const stockMeta = (
		stockId: number,
	): { stockAcronym: string; stockName: string } => {
		const stock = marketById.get(stockId);
		return {
			stockAcronym: stock?.acronym ?? "",
			stockName: stock?.name ?? "",
		};
	};

	const state = await getCapitalState(book);
	const nav = computeNav({
		cash: state.cash,
		units: state.units,
		positions: state.positions.map((position) => ({
			shares: position.shares,
			price: position.price,
		})),
	});
	log.debug("NAV computed", {
		nav: moneyToNumber(nav.totalValue),
		cash: moneyToNumber(parseMoney(state.cash)),
	});
	const positions = await db
		.select()
		.from(capitalPositions)
		.where(eq(capitalPositions.book, book));
	// Only *open* positions block a new entry. The table keeps a zero-share row
	// after a full exit for its realised P&L history; treating that row as an
	// open position would permanently ban a name the book has traded before.
	const openPositions = positions.filter((position) => position.shares > 0);
	const positionByStock = new Map(
		openPositions.map((position) => [position.stockId, position]),
	);

	const reserve =
		mulPct(nav.totalValue, CAPITAL_SIZING.minCashReservePct) +
		parseMoney(state.unpaidPayouts);
	const cashDeficit = parseMoney(state.cash) < 0n;
	let freeCash = parseMoney(state.cash) - reserve;
	if (freeCash < 0n) freeCash = 0n;
	log.debug("Free cash calculated", {
		freeCash: moneyToNumber(freeCash),
		openPositions: openPositions.length,
	});

	const risk = await assessBookRisk(
		book,
		config,
		formatMoney(nav.navPerUnit),
		now,
	);
	log.debug("Risk assessment complete", {
		drawdownPct: risk.drawdownPct,
		entriesAllowed: !risk.entriesPaused,
		sizeScale: risk.sizeScale,
	});
	// Lease for an order that nobody has executed yet. Both sides roll it
	// forward every cycle while they stay valid (buys by price, sells by the
	// exit decision), so it only acts as a dead-man switch if the engine stops.
	const orderLeaseMs = Math.max(1, config.orderValidityMinutes) * 60_000;
	const expiresAt = new Date(now.getTime() + orderLeaseMs);
	let recommendations = 0;
	let paperFills = 0;
	let cooldownSkips = 0;

	// One query for every open order per book. The previous per-position and
	// per-candidate query made this loop O(n²) over the order table.
	const openOrders = await getCapitalOrders(book, true);
	const buyRevalidation = await revalidateBuyOrders({
		book,
		config,
		now,
		featuresByStock: scopedFeatures,
		freshStockIds,
		marketFetchOk,
		openOrders,
		positionStockIds: new Set(
			openPositions.map((position) => position.stockId),
		),
		positionsByStock: positionByStock,
		navTotalValue: nav.totalValue,
		stockMeta,
		orderLeaseMs,
		log,
	});
	if (buyRevalidation.invalidated.size > 0 || buyRevalidation.refreshed > 0) {
		log.info("Buy alerts revalidated", {
			invalidated: buyRevalidation.invalidated.size,
			refreshed: buyRevalidation.refreshed,
		});
	}
	let openOrderKeys = new Set(
		openOrders
			.filter((order) => !buyRevalidation.invalidated.has(order.id))
			.map((order) => `${order.side}:${order.stockId}`),
	);
	// Unfilled buy orders are executable and tie up the same cash. Reserve
	// their remaining notional before sizing anything new, otherwise a second
	// top-up cycle could promise the same cash again.
	let pendingBuyNotional = 0n;
	for (const order of openOrders) {
		if (order.side !== "buy" || buyRevalidation.invalidated.has(order.id)) {
			continue;
		}
		const remainingShares = Math.max(
			0,
			order.recommendedShares - order.filledShares,
		);
		if (remainingShares <= 0) continue;
		const limitPrice =
			orderDecimal(order.maxPrice) ?? orderDecimal(order.priceGuide);
		if (limitPrice === null || limitPrice <= 0) continue;
		pendingBuyNotional += moneyFromPriceShares(
			limitPrice.toFixed(6),
			remainingShares,
		);
	}
	if (pendingBuyNotional > 0n) {
		freeCash =
			freeCash > pendingBuyNotional ? freeCash - pendingBuyNotional : 0n;
		log.debug("Cash reserved for open buy orders", {
			pendingBuyNotional: moneyToNumber(pendingBuyNotional),
			freeCash: moneyToNumber(freeCash),
		});
	}
	const openSellByStock = new Map(
		openOrders
			.filter((order) => order.side === "sell")
			.map((order) => [order.stockId, order]),
	);
	const openBuyOrdersByStock = new Map<
		number,
		Array<typeof capitalOrders.$inferSelect>
	>();
	for (const order of openOrders) {
		if (order.side !== "buy" || buyRevalidation.invalidated.has(order.id)) {
			continue;
		}
		const list = openBuyOrdersByStock.get(order.stockId) ?? [];
		list.push(order);
		openBuyOrdersByStock.set(order.stockId, list);
	}

	// Approved redemptions still waiting for cash. Read once, before the exit
	// pass, so sell revalidation and the liquidity pass agree on one snapshot.
	const pendingWithdrawals = await db
		.select({
			id: capitalWithdrawalRequests.id,
			grossValue: capitalWithdrawalRequests.grossValue,
		})
		.from(capitalWithdrawalRequests)
		.where(
			and(
				eq(capitalWithdrawalRequests.book, book),
				inArray(capitalWithdrawalRequests.status, [
					"approved",
					"queued_liquidity",
				]),
			),
		);

	// Exits first: free cash and de-risk before adding exposure.
	for (const position of positions) {
		if (position.shares <= 0) continue;
		const features = scopedFeatures.get(position.stockId);
		if (!features) {
			// A held stock with no feature snapshot means the position cannot be
			// marked, and its stop/trail would be silently off. The cycle carries
			// the last known price via the fallback market, so reaching this branch
			// means even that data is missing.
			errors.push(
				`${book}: no price/feature snapshot for held stock #${position.stockId}; exit checks skipped this cycle.`,
			);
			continue;
		}
		const existingSell = openSellByStock.get(position.stockId);
		const positionLog = log.child(`pos:${position.stockId}`);

		const costBasis = parseMoney(position.costBasis);
		const avgCost =
			position.shares > 0 ? moneyToNumber(costBasis) / position.shares : 0;
		if (avgCost <= 0) continue;
		const unplanned = position.isUnplanned;
		const storedEntry = numberOrNull(position.entryPrice);
		const entryPrice =
			storedEntry !== null && storedEntry > 0 ? storedEntry : avgCost;
		let stopPrice = numberOrNull(position.stopPrice) ?? 0;
		let targetPrice = numberOrNull(position.targetPrice) ?? 0;
		let peakPrice = numberOrNull(position.peakPrice) ?? 0;

		// Freeze the stop once. Positions created before the stop columns
		// existed (or outside the recommendation flow) get one derived from the
		// entry price and today's ATR, then never recomputed.
		const needsStop =
			stopPrice === null || stopPrice <= 0 || stopPrice >= entryPrice;
		if (needsStop) {
			const distance =
				entryStopDistance({
					price: entryPrice,
					atr: features.atr,
					atrMultiplier: config.stopAtrMultiplier,
					minPct: config.stopMinPct,
					maxPct: CAPITAL_ENTRY_STOP.maxPct,
				}) * (unplanned ? 0.5 : 1);
			stopPrice = Math.max(0.01, entryPrice - Math.max(0.01, distance));
		}
		const needsTarget = targetPrice <= entryPrice;
		if (needsTarget) {
			targetPrice =
				entryPrice + (entryPrice - stopPrice) * CAPITAL_ENTRY_STOP.targetR;
		}
		const needsPeak = peakPrice <= 0;
		if (needsPeak) {
			peakPrice = Math.max(entryPrice, features.price);
		}
		// High-water mark since entry only. The old code derived a "peak" from
		// the 30-day high, which could be a pre-entry price and trigger a trail
		// on a position that never made a new high.
		const nextPeak = Math.max(peakPrice, features.price);

		const patch: Record<string, unknown> = {};
		if (position.entryPrice === null) patch.entryPrice = entryPrice.toFixed(6);
		if (needsStop) patch.stopPrice = stopPrice.toFixed(6);
		if (needsTarget) patch.targetPrice = targetPrice.toFixed(6);
		if (needsPeak || nextPeak > peakPrice + 1e-9) {
			patch.peakPrice = nextPeak.toFixed(6);
		}
		if (Object.keys(patch).length > 0) {
			await db
				.update(capitalPositions)
				.set(patch)
				.where(
					and(
						eq(capitalPositions.book, book),
						eq(capitalPositions.stockId, position.stockId),
					),
				);
		}

		const score = scoreStock(features, scoringConfigFor(config));
		const daysHeld = position.openedAt
			? daysBetween(position.openedAt, now)
			: 0;
		// `scaled_out_at` is the durable flag. The prior-sell fallback keeps
		// positions opened before that column existed from trimming twice.
		const [priorScaleOut] = position.scaledOutAt
			? [null]
			: await db
					.select({ id: capitalFills.id })
					.from(capitalFills)
					.where(
						and(
							eq(capitalFills.book, book),
							eq(capitalFills.stockId, position.stockId),
							eq(capitalFills.side, "sell"),
							gte(capitalFills.occurredAt, position.openedAt ?? new Date(0)),
						),
					)
					.limit(1);
		const scaledOut = Boolean(position.scaledOutAt) || Boolean(priorScaleOut);
		const forcedErrorExit = unplanned && !score.eligible;
		const decision: CapitalExitDecision = forcedErrorExit
			? {
					action: "sell",
					fraction: 1,
					reason:
						"Error trade review: the setup no longer qualifies; exit to limit the loss.",
					reasonCode: "error_review",
					rMultiple:
						(features.price - entryPrice) /
						Math.max(0.01, entryPrice - stopPrice),
				}
			: evaluateExit({
					entryPrice,
					price: features.price,
					// The trailing stop must see the since-entry high, and the hard
					// stop must be the frozen entry stop.
					peakPrice: nextPeak,
					stopPrice,
					targetPrice,
					atr: features.atr,
					ema20: features.ema20,
					ema50: features.ema50,
					score: score.score,
					daysHeld,
					scaledOut,
					mode: signalModeFor(config),
					meanPrice: features.sma20,
					zscore20: features.zscore20,
					reversalExitSigma: config.reversalExitSigma,
					config: {
						trailingTriggerR: config.trailingTriggerR,
						trailingAtrMultiplier: config.trailingAtrMultiplier,
						trailingPct: config.trailingPct,
						tightenTrailPct: config.tightenTrailPct,
						scaleOutR: config.scaleOutR,
						scaleOutFraction: config.scaleOutFraction,
						timeStopDays: config.timeStopDays,
						zExitMinR: CAPITAL_EXIT.zExitMinR,
					},
				});
		positionLog.debug("Exit decision", {
			action: decision.action,
			reason: decision.reason,
			rMultiple: decision.rMultiple,
		});
		if (decision.action !== "hold") {
			for (const buyOrder of openBuyOrdersByStock.get(position.stockId) ?? []) {
				await cancelBuyOrderForExit({
					book,
					order: buyOrder,
					features,
					now,
					log: positionLog,
					stockMeta: stockMeta(position.stockId),
				});
			}
		}

		// Mark-to-market for open positions. Same definition as the API's
		// CapitalPositionView (market value minus cost basis, fees included), so
		// the persisted figure matches what the dashboard shows.
		const unrealizedPnl =
			moneyFromPriceShares(features.price, position.shares) - costBasis;
		const unrealizedPnlPct =
			costBasis > 0n
				? (moneyToNumber(unrealizedPnl) / moneyToNumber(costBasis)) * 100
				: 0;
		await db
			.update(capitalPositions)
			.set({
				unrealizedPnl: formatMoney(unrealizedPnl),
				unrealizedPnlPct,
				lastMarkedAt: new Date(),
			})
			.where(
				and(
					eq(capitalPositions.book, book),
					eq(capitalPositions.stockId, position.stockId),
				),
			);

		if (existingSell) {
			await revalidateSellOrder({
				book,
				order: existingSell,
				positionShares: position.shares,
				decision,
				price: features.price,
				now,
				orderLeaseMs,
				pendingWithdrawals: pendingWithdrawals.length > 0,
				cashDeficit,
				stockMeta: stockMeta(position.stockId),
				log: positionLog,
			});
			continue;
		}
		if (decision.action === "hold") continue;

		const shares =
			decision.action === "scale_out"
				? Math.max(
						1,
						Math.min(
							position.shares,
							Math.floor(position.shares * decision.fraction),
						),
					)
				: position.shares;
		if (shares <= 0) continue;
		const sizePct = sizePctOfNav(nav.totalValue, features.price, shares);
		const originalCost = await positionOriginalCost({
			book,
			stockId: position.stockId,
			openedAt: position.openedAt,
		});
		const sellContext = {
			features,
			position: {
				entryPrice,
				openedAt: position.openedAt,
				shares: position.shares,
				costBasis: position.costBasis,
				realized: position.realized,
				originalCost,
			},
			exitReason: decision.reasonCode,
			rMultiple: decision.rMultiple,
			heldDays: daysHeld,
			saleFeeBps: config.saleFeeBps,
			stopPrice,
			targetPrice,
		};

		const order = await createOrder({
			book,
			stockId: position.stockId,
			side: "sell",
			shares,
			price: features.price,
			score: score.score,
			rationale: unplanned
				? `${decision.reason} (recorded as an error trade; stop is tightened.)`
				: decision.reason,
			factors: featureSnapshot(features),
			riskFlags: unplanned ? [...score.flags, "error_trade"] : score.flags,
			stopPrice: null,
			targetPrice: null,
			exitReason: decision.reasonCode,
			runId,
			expiresAt,
		});
		recommendations += 1;
		if (book === "paper" && config.paperAutoFill) {
			const fillPrice = await autoFillPaperOrder({
				book: "paper",
				order,
				config,
				price: features.price,
			});
			paperFills += 1;
			broadcastTradeAlert({
				book,
				stockId: order.stockId,
				orderId: order.id,
				...stockMeta(order.stockId),
				side: "sell",
				shares,
				price: fillPrice,
				score: score.score,
				...sellContext,
				reason: decision.reason,
				filled: true,
				sizePct,
			});
		} else {
			broadcastTradeAlert({
				book,
				stockId: order.stockId,
				orderId: order.id,
				...stockMeta(order.stockId),
				side: "sell",
				shares,
				price: features.price,
				score: score.score,
				...sellContext,
				minPrice: orderDecimal(order.minPrice),
				maxPrice: orderDecimal(order.maxPrice),
				reason: decision.reason,
				filled: false,
				sizePct,
			});
		}
	}

	// A sell order can outlive its position when the exit happened through a
	// path that did not update the order. Close it rather than letting a
	// dead-man lease keep it open and blocking that stock.
	for (const order of openSellByStock.values()) {
		const held = positionByStock.get(order.stockId);
		if (held && held.shares > 0) continue;
		await revalidateSellOrder({
			book,
			order,
			positionShares: 0,
			decision: { action: "hold" },
			price:
				scopedFeatures.get(order.stockId)?.price ??
				moneyToNumber(parseMoney(order.priceGuide)),
			now,
			orderLeaseMs,
			pendingWithdrawals: pendingWithdrawals.length > 0,
			cashDeficit,
			stockMeta: stockMeta(order.stockId),
			log,
		});
	}

	// Liquidity: an approved redemption can arrive while the book is fully
	// invested, or a fill can leave cash negative. Strategy exits above freed
	// whatever they could; this pass sells the least-painful remaining names
	// to cover the rest. It runs for both books so the paper simulation
	// exercises the same path. The pending requests were read before the exit
	// pass (sell revalidation needs them).
	if (pendingWithdrawals.length > 0 || cashDeficit) {
		const withdrawalObligation = pendingWithdrawals.reduce(
			(total, row) => total + parseMoney(row.grossValue),
			0n,
		);

		// Re-read open orders: the exit pass may have queued sells this cycle.
		// Their proceeds count towards the obligation, and the stock cannot take
		// a second sell order while one is open.
		const ordersAfterExits = await getCapitalOrders(book, true);
		const openSellShares = new Map<number, number>();
		for (const order of ordersAfterExits) {
			if (order.side !== "sell") continue;
			const remainingShares = Math.max(
				0,
				order.recommendedShares - (order.filledShares ?? 0),
			);
			if (remainingShares <= 0) continue;
			openSellShares.set(
				order.stockId,
				(openSellShares.get(order.stockId) ?? 0) + remainingShares,
			);
		}

		const liquidityCandidates: CapitalLiquidityCandidate[] = [];
		for (const position of openPositions) {
			const features = scopedFeatures.get(position.stockId);
			if (!features) continue;
			const costBasis = parseMoney(position.costBasis);
			const averageCost =
				position.shares > 0 ? moneyToNumber(costBasis) / position.shares : 0;
			liquidityCandidates.push({
				stockId: position.stockId,
				shares: position.shares,
				price: features.price,
				score: scoreStock(features, scoringConfigFor(config)).score,
				averageCost,
				targetPrice: numberOrNull(position.targetPrice),
				daysHeld: position.openedAt ? daysBetween(position.openedAt, now) : 0,
				openOrderShares: openSellShares.get(position.stockId) ?? 0,
			});
		}

		const liquidityPlan = planWithdrawalLiquiditySales({
			requiredCash: withdrawalObligation + reserve,
			availableCash: parseMoney(state.cash),
			saleFeeBps: config.saleFeeBps,
			candidates: liquidityCandidates,
		});

		if (liquidityPlan.sales.length > 0) {
			const cause =
				pendingWithdrawals.length > 0
					? `${pendingWithdrawals.length} withdrawal request(s)`
					: `negative cash (${formatMoney(parseMoney(state.cash))})`;
			logger.info(
				`${book}: ${cause} short ${formatMoney(liquidityPlan.shortfall)}; queueing ${liquidityPlan.sales.length} liquidity sale(s).`,
			);
		}
		if (liquidityPlan.uncovered > 0n) {
			const message = `${book}: liquidity shortfall of ${formatMoney(liquidityPlan.uncovered)} remains after selling every eligible position.`;
			errors.push(message);
			logger.warn(message);
		}

		for (const sale of liquidityPlan.sales) {
			const features = scopedFeatures.get(sale.stockId);
			if (!features) continue;
			const score = scoreStock(features, scoringConfigFor(config));
			const sizePct = sizePctOfNav(nav.totalValue, sale.price, sale.shares);
			const reason =
				pendingWithdrawals.length > 0
					? `Withdrawal liquidity: raise cash for ${pendingWithdrawals.length} approved redemption(s); ${formatMoney(liquidityPlan.shortfall)} short.`
					: `Cash overdraft: raise ${formatMoney(liquidityPlan.shortfall)} to restore positive cash.`;
			const held = positionByStock.get(sale.stockId);
			const liquidityContext = held
				? {
						features,
						position: {
							entryPrice: numberOrNull(held.entryPrice),
							openedAt: held.openedAt,
							shares: held.shares,
							costBasis: held.costBasis,
							realized: held.realized,
							originalCost: await positionOriginalCost({
								book,
								stockId: held.stockId,
								openedAt: held.openedAt,
							}),
						},
						exitReason: "liquidity" as CapitalExitReason,
						heldDays: held.openedAt ? daysBetween(held.openedAt, now) : 0,
						saleFeeBps: config.saleFeeBps,
						stopPrice: numberOrNull(held.stopPrice),
						targetPrice: numberOrNull(held.targetPrice),
					}
				: {
						features,
						stopPrice: null,
						targetPrice: null,
						exitReason: "liquidity" as CapitalExitReason,
					};
			const order = await createOrder({
				book,
				stockId: sale.stockId,
				side: "sell",
				shares: sale.shares,
				price: sale.price,
				score: score.score,
				rationale: reason,
				factors: {
					...featureSnapshot(features),
					liquidity: {
						shortfall: formatMoney(liquidityPlan.shortfall),
						requiredCash: formatMoney(liquidityPlan.requiredCash),
						withdrawalRequestIds: pendingWithdrawals.map((row) => row.id),
						priority: sale.priority,
					},
				},
				riskFlags: [
					...score.flags,
					pendingWithdrawals.length > 0
						? "withdrawal_liquidity"
						: "cash_overdraft",
				],
				stopPrice: null,
				targetPrice: null,
				exitReason: "liquidity",
				runId,
				expiresAt,
			});
			recommendations += 1;
			if (book === "paper" && config.paperAutoFill) {
				const fillPrice = await autoFillPaperOrder({
					book: "paper",
					order,
					config,
					price: sale.price,
				});
				paperFills += 1;
				broadcastTradeAlert({
					book,
					stockId: order.stockId,
					orderId: order.id,
					...stockMeta(order.stockId),
					side: "sell",
					shares: sale.shares,
					price: fillPrice,
					score: score.score,
					...liquidityContext,
					reason,
					filled: true,
					sizePct,
				});
			} else {
				broadcastTradeAlert({
					book,
					stockId: order.stockId,
					orderId: order.id,
					...stockMeta(order.stockId),
					side: "sell",
					shares: sale.shares,
					price: sale.price,
					score: score.score,
					...liquidityContext,
					minPrice: orderDecimal(order.minPrice),
					maxPrice: orderDecimal(order.maxPrice),
					reason,
					filled: false,
					sizePct,
				});
			}
		}
	}

	const equityPct =
		nav.totalValue > 0n
			? (moneyToNumber(nav.positionsValue) / moneyToNumber(nav.totalValue)) *
				100
			: 0;
	const entryPauseReasons = [...risk.pauseReasons];
	if (equityPct >= CAPITAL_SIZING.maxEquityPct) {
		entryPauseReasons.push(
			`invested ${equityPct.toFixed(1)}% reached the ${CAPITAL_SIZING.maxEquityPct}% equity cap`,
		);
	}
	// Stale or missing market data pauses new risk. Exits above still ran, so a
	// stop or trail is never switched off by an outage.
	const entriesAllowed =
		marketFetchOk &&
		dataAgeSeconds !== null &&
		dataAgeSeconds <= config.staleDataSeconds;
	if (!entriesAllowed) {
		entryPauseReasons.push(
			marketFetchOk
				? `market data is ${dataAgeSeconds}s old (limit ${config.staleDataSeconds}s)`
				: "market fetch failed",
		);
	}

	// Entries: rank eligible names, size by risk/cash, and keep adding names
	// until the equity budget, per-name cap, or free cash stops them. There is
	// deliberately no position-count cap, so a deposit can be deployed without
	// being blocked by a slot ceiling. Existing positions still exclude a
	// second entry in the same stock.
	// The ML meta-label re-ranks the rule's candidates when enabled; in shadow
	// mode it is still scored and logged, it just does not change the order.
	const mode = signalModeFor(config);
	const mlAgeDays = ml
		? (now.getTime() - ml.trainedAt.getTime()) / 86_400_000
		: Number.POSITIVE_INFINITY;
	const mlActive = mode === "reversal" && ml !== null;
	const mlEvaluatedCount =
		mlActive && config.mlEnabled
			? (
					await getEvaluatedCapitalMlPredictions(
						book,
						new Date(now.getTime() - WINDOW_DAYS * 86_400_000),
						{ modelId: ml.id, limit: MIN_EVALUATIONS },
					)
				).length
			: null;
	const mlApplied =
		mlActive &&
		config.mlEnabled &&
		canApplyCapitalMlModel({
			ageDays: mlAgeDays,
			maxAgeDays: config.mlMaxModelAgeDays,
			evaluatedCount: mlEvaluatedCount ?? 0,
		});
	if (mlActive && config.mlEnabled && !mlApplied) {
		errors.push(
			mlAgeDays > config.mlMaxModelAgeDays
				? `ML model is older than ${config.mlMaxModelAgeDays} days; ignoring it.`
				: `ML is enabled but the active model has ${mlEvaluatedCount ?? 0}/${MIN_EVALUATIONS} evaluated predictions in the last ${WINDOW_DAYS} days; keeping ML shadow-only until the health guard can arm.`,
		);
	}

	interface Candidate {
		features: CapitalStockFeatures;
		score: CapitalSignalScore;
		probability: number | null;
	}
	const candidates: Candidate[] = [...scopedFeatures.values()].map(
		(features) => {
			const score = scoreStock(features, scoringConfigFor(config));
			const probability = mlActive
				? predictProbability(ml.model, capitalMlFeatureVector(features))
				: null;
			return { features, score, probability };
		},
	);
	const blendScore = (candidate: Candidate): number =>
		mlApplied
			? candidate.score.score * (1 - config.mlWeight) +
				(candidate.probability ?? 0) * 100 * config.mlWeight
			: candidate.score.score;
	const ruleEligible = candidates.filter(
		(candidate) => candidate.score.eligible,
	);
	const eligible = ruleEligible
		.filter(
			(candidate) =>
				!mlApplied || (candidate.probability ?? 0) >= config.mlMinConfidence,
		)
		.sort((a, b) => blendScore(b) - blendScore(a));
	const eligibleStockIds = new Set(
		eligible.map((candidate) => candidate.features.stockId),
	);
	// With "always" top-ups, held names join the loop even when their fresh
	// entry signal no longer qualifies: the only purpose there is restoring
	// the confidence target weight. New names still need the normal signal.
	const entryCandidates =
		CAPITAL_TOP_UP.mode === "always"
			? candidates
					.filter(
						(candidate) =>
							eligibleStockIds.has(candidate.features.stockId) ||
							positionByStock.has(candidate.features.stockId),
					)
					.sort((a, b) => blendScore(b) - blendScore(a))
			: eligible;
	if (mlApplied && ruleEligible.length > 0 && eligible.length === 0) {
		const message =
			`ML floor ${config.mlMinConfidence} rejected all ` +
			`${ruleEligible.length} rule-eligible candidate(s) this cycle, so no ` +
			"entries can be placed. Lower ml_min_confidence or disable ML.";
		errors.push(message);
		logger.warn(message);
	}

	// Shadow logging deliberately covers every rule-eligible candidate, not
	// only the few that become orders: a ranking model needs a wide candidate
	// sample, and logging buys alone accrues far too slowly to judge it. One
	// prediction per stock per UTC day keeps the table bounded.
	if (mlActive) {
		try {
			const dayStart = capitalDayStart(now);
			const logged = await db
				.select({ stockId: capitalMlPredictions.stockId })
				.from(capitalMlPredictions)
				.where(
					and(
						eq(capitalMlPredictions.book, book),
						gte(capitalMlPredictions.createdAt, dayStart),
					),
				);
			const seen = new Set(logged.map((row) => row.stockId));
			let mlLogged = 0;
			for (const candidate of ruleEligible) {
				const { features, probability, score } = candidate;
				if (probability === null) continue;
				if (seen.has(features.stockId)) continue;
				if (!(features.price > 0)) continue;
				const values = capitalMlFeatureVector(features);
				await insertCapitalMlPrediction({
					book,
					stockId: features.stockId,
					modelId: ml.id,
					horizonDays: ml.model.horizonDays,
					entryPrice: features.price,
					probability,
					ruleScore: score.score,
					eligible: score.eligible,
					features: Object.fromEntries(
						CAPITAL_ML_FEATURES.map((name, index) => [
							name,
							values[index] ?? 0,
						]),
					),
				});
				mlLogged++;
			}
			log.debug("ML shadow predictions logged", {
				mlLogged,
				modelId: ml.id.slice(0, 8),
			});
		} catch (error) {
			errors.push(
				`ML shadow log failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// Exits and liquidity sales above may have created sell orders or
	// cancelled stale buys. Re-read the open set so this cycle's entries see
	// them and cannot top up a name that is being exited.
	openOrderKeys = new Set(
		(await getCapitalOrders(book, true)).map(
			(order) => `${order.side}:${order.stockId}`,
		),
	);
	const cooldownStockIds = new Set(risk.cooldownStockIds);

	// A deposit in this book pauses only new entries. Exits, marking and the
	// withdrawal liquidity sales above already ran, so a stop is never delayed
	// by fresh money arriving.
	const depositPause = capitalDepositEntryPause(
		await readCapitalDepositAt(book),
		now,
	);
	if (depositPause) {
		log.debug("Skipping entries due to recent deposit", {
			elapsedMs: Math.ceil(depositPause.elapsedMs),
			remainingMs: Math.ceil(depositPause.remainingMs),
		});
		entryPauseReasons.push(depositPause.reason);
	}

	if (entriesAllowed && entryPauseReasons.length === 0) {
		log.debug("Processing entries", {
			eligible: eligible.length,
			openPositions: openPositions.length,
			maxStockWeightPct: CAPITAL_SIZING.maxStockWeightPct,
		});
		for (const candidate of entryCandidates) {
			const { features, score, probability } = candidate;
			const entryLog = log.child(`entry:${features.stockId}`);
			const existingPosition = positionByStock.get(features.stockId);
			// An unplanned buy or a position already scaling out is managed on
			// its existing path; neither is a candidate for a top-up.
			if (existingPosition?.isUnplanned || existingPosition?.scaledOutAt) {
				continue;
			}
			// A fallback price exists only to evaluate exits; never open a new
			// position on a stale or missing quote.
			if (!freshStockIds.has(features.stockId)) continue;
			if (openOrderKeys.has(`buy:${features.stockId}`)) continue;
			// A cancelled alert was too expensive at the ceiling; do not
			// instantly re-alert at an even higher price.
			const ceilingKey = `${book}:${features.stockId}`;
			const reentryCeiling = buyOrderReentryCeiling.get(ceilingKey);
			if (reentryCeiling !== undefined) {
				if (features.price > reentryCeiling) continue;
				buyOrderReentryCeiling.delete(ceilingKey);
			}
			if (cooldownStockIds.has(features.stockId)) {
				cooldownSkips += 1;
				continue;
			}

			// Size on the blended score so an enabled (non-shadow) ML model
			// affects position size, not just the ordering.
			const sizeMultiplier =
				confidenceMultiplier(blendScore(candidate)) * risk.sizeScale;

			if (existingPosition) {
				// Target-weight top-up: the added shares keep the original
				// entry, stop and target ladder. In "always" mode the name can
				// reach this branch without a fresh entry signal; "eligible"
				// mode only includes names that passed the normal signal.
				if (openOrderKeys.has(`sell:${features.stockId}`)) continue;
				const targetWeightPct = targetStockWeightPct({
					maxStockWeightPct: CAPITAL_SIZING.maxStockWeightPct,
					sizeMultiplier,
					maxSizeMultiplier: CAPITAL_CONFIDENCE.maxMultiplier,
				});
				const navValue = moneyToNumber(nav.totalValue);
				const existingWeightPct =
					navValue > 0
						? ((existingPosition.shares * features.price) / navValue) * 100
						: 0;
				const gapPct = targetWeightPct - existingWeightPct;
				if (gapPct < CAPITAL_TOP_UP.minGapPct) continue;

				// Top-ups share the position's one risk budget. Every share
				// rides the original stop. Existing risk is the cost basis
				// minus the stop value of the shares (average cost − stop);
				// the increment risks the current price to that stop.
				const stopPrice = numberOrNull(existingPosition.stopPrice);
				if (stopPrice === null) continue;
				const stopDistanceNow = features.price - stopPrice;
				if (!(stopDistanceNow > 0)) continue;
				const riskBudget = (navValue * CAPITAL_SIZING.riskPerTradePct) / 100;
				const existingRisk =
					moneyToNumber(parseMoney(existingPosition.costBasis)) -
					stopPrice * existingPosition.shares;
				const remainingRisk = riskBudget - existingRisk;
				if (!(remainingRisk > 0)) continue;
				const stopPct = (stopDistanceNow / features.price) * 100;

				const topUpPlan = planEntry({
					nav: formatMoney(nav.totalValue),
					// Leave room for the 1% order ceiling; a fill at maxPrice must
					// still fit the cash we had when the order was sized.
					freeCash: formatMoney((freeCash * 100n) / 101n),
					price: features.price,
					atr: features.atr,
					existingWeightPct: 0,
					sizeMultiplier: 1,
					maxSizeMultiplier: 1,
					config: {
						riskPerTradePct: (remainingRisk / navValue) * 100,
						// Size only the gap: the confidence target already
						// multiplied the base weight above.
						maxStockWeightPct: gapPct,
						stopAtrMultiplier: 0,
						stopMinPct: stopPct,
						stopMaxPct: stopPct,
						targetR: CAPITAL_ENTRY_STOP.targetR,
						minNotional: CAPITAL_SIZING.minNotional,
					},
				});
				if (topUpPlan.shares <= 0) continue;

				const topUpReason = `Top-up toward the ${targetWeightPct.toFixed(1)}% confidence target (currently ${existingWeightPct.toFixed(1)}% of NAV, gap ${gapPct.toFixed(1)}%). The existing entry, stop and target stay unchanged.`;
				const order = await createOrder({
					book,
					stockId: features.stockId,
					side: "buy",
					shares: topUpPlan.shares,
					price: features.price,
					score: score.score,
					rationale: `${topUpReason} Reversal score ${score.score.toFixed(1)}.`,
					factors: {
						...featureSnapshot(features),
						topUp: { targetWeightPct, existingWeightPct, gapPct },
					},
					riskFlags: [...score.flags, "top_up"],
					stopPrice: numberOrNull(existingPosition.stopPrice),
					targetPrice: numberOrNull(existingPosition.targetPrice),
					exitReason: null,
					runId,
					expiresAt,
				});
				recommendations += 1;
				const topUpCommitment = (topUpPlan.notional * 101n) / 100n;
				freeCash = freeCash > topUpCommitment ? freeCash - topUpCommitment : 0n;
				entryLog.info("Top-up order created", {
					orderId: order.id,
					score: score.score,
					shares: topUpPlan.shares,
					existingWeightPct,
					targetWeightPct,
					gapPct,
				});
				if (book === "paper" && config.paperAutoFill) {
					const fillPrice = await autoFillPaperOrder({
						book: "paper",
						order,
						config,
						price: features.price,
					});
					paperFills += 1;
					broadcastTradeAlert({
						book,
						stockId: features.stockId,
						orderId: order.id,
						...stockMeta(features.stockId),
						side: "buy",
						shares: topUpPlan.shares,
						price: fillPrice,
						score: score.score,
						stopPrice: numberOrNull(existingPosition.stopPrice),
						targetPrice: null,
						reason: topUpReason,
						filled: true,
						topUp: true,
						sizePct: topUpPlan.positionPct,
						features,
						components: score.components,
						mode,
					});
				} else {
					broadcastTradeAlert({
						book,
						stockId: features.stockId,
						orderId: order.id,
						...stockMeta(features.stockId),
						side: "buy",
						shares: topUpPlan.shares,
						price: features.price,
						score: score.score,
						stopPrice: numberOrNull(existingPosition.stopPrice),
						targetPrice: null,
						minPrice: orderDecimal(order.minPrice),
						maxPrice: orderDecimal(order.maxPrice),
						reason: topUpReason,
						filled: false,
						topUp: true,
						sizePct: topUpPlan.positionPct,
						features,
						components: score.components,
						mode,
					});
				}
				continue;
			}

			const plan = planEntry({
				nav: formatMoney(nav.totalValue),
				freeCash: formatMoney((freeCash * 100n) / 101n),
				price: features.price,
				atr: features.atr,
				// New names only: every open position was handled as a top-up
				// or skipped above.
				existingWeightPct: 0,
				sizeMultiplier,
				maxSizeMultiplier: CAPITAL_CONFIDENCE.maxMultiplier,
				config: {
					riskPerTradePct: CAPITAL_SIZING.riskPerTradePct,
					maxStockWeightPct: CAPITAL_SIZING.maxStockWeightPct,
					stopAtrMultiplier: config.stopAtrMultiplier,
					stopMinPct: config.stopMinPct,
					stopMaxPct: CAPITAL_ENTRY_STOP.maxPct,
					targetR: CAPITAL_ENTRY_STOP.targetR,
					minNotional: CAPITAL_SIZING.minNotional,
				},
			});
			if (plan.shares <= 0) continue;

			const mlNote =
				probability !== null
					? ` ML p=${(probability * 100).toFixed(1)}%${mlApplied ? "" : " (shadow)"}.`
					: "";
			const sizingNote =
				` Size ${plan.positionPct.toFixed(1)}% NAV (${sizeMultiplier.toFixed(2)}x confidence), ` +
				`risk ${((plan.riskAmount / moneyToNumber(nav.totalValue)) * 100).toFixed(2)}% NAV.`;
			const rationale =
				mode === "reversal"
					? `Reversal score ${score.score.toFixed(1)} (stretch ${score.components.trend.toFixed(0)}, flow ${score.components.timing.toFixed(0)}, risk ${score.components.risk.toFixed(0)}). z ${features.zscore20.toFixed(2)} vs the 20-period mean ${features.sma20.toFixed(2)}; 7d shares ${(features.sharesChange7Pct ?? 0).toFixed(2)}%.${mlNote} Stop ${plan.stopPrice.toFixed(2)}.${sizingNote}`
					: `Score ${score.score.toFixed(1)} (trend ${score.components.trend.toFixed(0)}, timing ${score.components.timing.toFixed(0)}, risk ${score.components.risk.toFixed(0)}). Stop ${plan.stopPrice.toFixed(2)}.${sizingNote}`;
			const alertReason = describeBuyReason(features, mode);
			const order = await createOrder({
				book,
				stockId: features.stockId,
				side: "buy",
				shares: plan.shares,
				price: features.price,
				score: score.score,
				rationale,
				factors: featureSnapshot(features),
				riskFlags: score.flags,
				stopPrice: plan.stopPrice,
				targetPrice: plan.targetPrice,
				exitReason: null,
				runId,
				expiresAt,
			});
			recommendations += 1;
			const commitment = (plan.notional * 101n) / 100n;
			freeCash = freeCash > commitment ? freeCash - commitment : 0n;
			entryLog.info("Entry order created", {
				orderId: order.id,
				score: score.score,
				zscore: features.zscore20,
				shares: plan.shares,
				stopPrice: plan.stopPrice,
				targetPrice: plan.targetPrice,
			});

			if (book === "paper" && config.paperAutoFill) {
				const fillPrice = await autoFillPaperOrder({
					book: "paper",
					order,
					config,
					price: features.price,
				});
				paperFills += 1;
				entryLog.debug("Paper order auto-filled", {
					fillPrice,
					shares: plan.shares,
				});
				broadcastTradeAlert({
					book,
					stockId: features.stockId,
					orderId: order.id,
					...stockMeta(features.stockId),
					side: "buy",
					shares: plan.shares,
					price: fillPrice,
					score: score.score,
					stopPrice: plan.stopPrice,
					targetPrice: null,
					reason: alertReason,
					filled: true,
					sizePct: plan.positionPct,
					features,
					components: score.components,
					mode,
				});
			} else {
				broadcastTradeAlert({
					book,
					stockId: features.stockId,
					orderId: order.id,
					...stockMeta(features.stockId),
					side: "buy",
					shares: plan.shares,
					price: features.price,
					score: score.score,
					stopPrice: plan.stopPrice,
					targetPrice: null,
					minPrice: orderDecimal(order.minPrice),
					maxPrice: orderDecimal(order.maxPrice),
					reason: alertReason,
					filled: false,
					sizePct: plan.positionPct,
					features,
					components: score.components,
					mode,
				});
			}
		}
	}

	// Repeat still-open sell recommendations while they can still be executed.
	// The order itself is revalidated against the exit decision (or the
	// withdrawal it funds) in the exit pass; this pass only repeats it on a
	// time-based cadence so a long-lived order is not forgotten.
	const reminderMs =
		capitalOrderReminderMinutes(config.orderValidityMinutes) * 60_000;
	const nowMs = Date.now();
	const openNow = await getCapitalOrders(book, true);
	const openNowKeys = new Set(openNow.map((order) => `${book}:${order.id}`));
	for (const key of orderAlertReminderAt.keys()) {
		if (key.startsWith(`${book}:`) && !openNowKeys.has(key)) {
			orderAlertReminderAt.delete(key);
		}
	}
	for (const order of openNow) {
		// Buys have their own price-based refresh; this pass is sells only.
		if (order.side !== "sell") continue;
		if (order.expiresAt.getTime() <= nowMs) continue;
		if (nowMs - order.generatedAt.getTime() < reminderMs) continue;
		const key = `${book}:${order.id}`;
		const lastReminderAt = orderAlertReminderAt.get(key) ?? 0;
		if (nowMs - lastReminderAt < reminderMs) continue;
		const remainingShares = order.recommendedShares - order.filledShares;
		if (remainingShares <= 0) continue;
		broadcastTradeAlert({
			book,
			stockId: order.stockId,
			orderId: order.id,
			...stockMeta(order.stockId),
			side: order.side === "sell" ? "sell" : "buy",
			// Remaining shares, so a partially filled order reminds with what
			// is actually still to execute, not the original recommendation.
			shares: remainingShares,
			price: moneyToNumber(parseMoney(order.priceGuide)),
			score: order.score,
			stopPrice:
				order.stopPrice !== null
					? moneyToNumber(parseMoney(order.stopPrice))
					: null,
			targetPrice:
				order.targetPrice !== null
					? moneyToNumber(parseMoney(order.targetPrice))
					: null,
			minPrice: orderDecimal(order.minPrice),
			maxPrice: orderDecimal(order.maxPrice),
			reason: order.side === "sell" ? "Exit order still open." : null,
			filled: false,
			reminder: true,
			features: scopedFeatures.get(order.stockId) ?? null,
			mode,
		});
		orderAlertReminderAt.set(key, nowMs);
	}

	log.info("Book run complete", {
		recommendations,
		paperFills,
		errors: errors.length,
	});

	return {
		recommendations,
		paperFills,
		errors,
		risk,
		details: {
			entriesAllowed,
			entryPauseReasons,
			cooldownSkips,
			exposurePolicy: {
				openPositions: openPositions.length,
				maxEquityPct: CAPITAL_SIZING.maxEquityPct,
				maxStockWeightPct: CAPITAL_SIZING.maxStockWeightPct,
			},
		},
	};
}

/**
 * One synchronous capital engine cycle. Paper is retired, so the scheduled
 * cycle runs the live book only; tests may pass the internal paper book.
 */
async function runCapitalEngineCycleLocked(options?: {
	books?: CapitalBook[];
	trigger?: "schedule" | "manual";
}): Promise<EngineRunResult> {
	const books = options?.books ?? ["live"];
	const errors: string[] = [];
	await ensureCapitalBooks();

	const guardEvents: PriceGuardEvent[] = [];
	let market: MarketStock[] = [];
	try {
		market = await fetchMarket(guardEvents);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		errors.push(`Market fetch failed: ${message}`);
		logger.error("Capital market fetch failed:", error);
	}
	for (const event of guardEvents) {
		const movePct = ((event.next / event.previous - 1) * 100).toFixed(1);
		errors.push(
			event.confirmed
				? `Confirmed gap for #${event.stockId}: ${event.previous} -> ${event.next} (${movePct}%); accepted.`
				: `Suspect market print for #${event.stockId}: ${event.previous} -> ${event.next} (${movePct}%); ignored this cycle.`,
		);
		alertPriceGuard(event);
	}

	const state = await getWorkerState(WORKER_STATE_IDS.capitalEngine);
	let seededAll = false;
	const firstDeploy = !state?.init;
	if (market.length > 0 && firstDeploy) {
		try {
			await bootstrapDetailHistory(market);
			seededAll = true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			errors.push(`Detail bootstrap failed: ${message}`);
			logger.warn("Capital detail bootstrap failed:", error);
		} finally {
			// Even a partial seed is a one-time best effort: the per-minute market
			// poll keeps candles growing, and a failed detail fetch must not cause
			// all 35 detail calls to be retried every 60s.
			await setWorkerInitFlag(WORKER_STATE_IDS.capitalEngine, true);
		}
	} else if (
		market.length > 0 &&
		Date.now() - lastRecentDetailRepairAt >= RECENT_DETAIL_REPAIR_COOLDOWN_MS
	) {
		// After a restart the persisted init flag is already set, but the
		// previous process may have missed a minute. Re-read Torn's recent
		// detail history for only the stocks with a hole so their 1m/5m/60m
		// bars are restored instead of permanently missing from the series.
		try {
			const missing = await missingRecentDetailStocks(market);
			if (missing.length > 0) {
				lastRecentDetailRepairAt = Date.now();
				await bootstrapDetailHistory(missing);
				seededAll = true;
				logger.info(
					`Repaired recent minute history for ${missing.length} stock(s).`,
				);
			}
		} catch (error) {
			logger.warn(
				`Recent detail-history repair failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	if (market.length > 0 && !seededAll) {
		const rotation = market[Math.floor(Date.now() / 60_000) % market.length];
		if (rotation) await refreshOneDetail(rotation);
	}

	const latest = await db.select().from(capitalMarketLatest);
	const stockReferences = await db
		.select({
			id: tornStocks.id,
			name: tornStocks.name,
			acronym: tornStocks.acronym,
		})
		.from(tornStocks);
	const stockReferenceById = new Map(
		stockReferences.map((row) => [
			Number(row.id),
			{ name: row.name, acronym: row.acronym },
		]),
	);
	const hourly = await loadCandleMap(60, 120);
	const fiveMinute = await loadCandleMap(5, 7);
	const daily = await loadCandleMap(1_440, 400);

	// Last known quotes give exits something to work with when the market fetch
	// fails or a partial response omits a held stock. Entries are gated on the
	// fresh-id set below, so a stale quote can close a position but never open
	// one.
	const marketById = new Map(market.map((stock) => [stock.id, stock]));
	for (const row of latest) {
		if (marketById.has(row.stockId)) continue;
		const price = Number(row.price);
		if (!Number.isFinite(price) || price <= 0) continue;
		const reference = stockReferenceById.get(row.stockId);
		marketById.set(row.stockId, {
			id: row.stockId,
			acronym: reference?.acronym ?? "",
			name: reference?.name ?? "",
			price,
			cap: Number(row.cap),
			shares: row.shares,
			investors: row.investors,
			history: [],
			performance: {},
		});
	}
	const featureMarket = [...marketById.values()];
	const freshStockIds = new Set(market.map((stock) => stock.id));
	const marketFetchOk = market.length > 0;

	const newest = latest.reduce(
		(latestAt, row) =>
			row.updatedAt && row.updatedAt > latestAt ? row.updatedAt : latestAt,
		new Date(0),
	);
	const dataAgeSeconds =
		newest.getTime() > 0
			? Math.max(0, Math.floor((Date.now() - newest.getTime()) / 1000))
			: null;

	/**
	 * Builds a feature map at one candle resolution. Reversal mode uses daily
	 * bars (the horizon the backtest validated); momentum mode keeps the hourly
	 * bars the original score was tuned on. Regime is applied per book in
	 * `runBook` from `regimeSmaDays`, which is why it is not baked in here.
	 */
	const buildFeatures = (
		candlesByStock: Map<number, CapitalCandle[]>,
		fallback: Map<number, CapitalCandle[]>,
	): Map<number, CapitalStockFeatures> => {
		const map = new Map<number, CapitalStockFeatures>();
		for (const stock of featureMarket) {
			const candles =
				(candlesByStock.get(stock.id)?.length ?? 0) >= 2
					? (candlesByStock.get(stock.id) ?? [])
					: (fallback.get(stock.id) ?? []);
			if (candles.length === 0) continue;
			const features = computeFeatures({
				stockId: stock.id,
				price: stock.price,
				candles,
				regimeOn: true,
			});
			if (features) map.set(stock.id, features);
		}
		return map;
	};

	const hourlyFeatures = buildFeatures(hourly, fiveMinute);
	const dailyFeatures = buildFeatures(daily, hourly);
	const stocksScored = Math.max(hourlyFeatures.size, dailyFeatures.size);
	const mlModel = await loadMlModel();

	// Market regime: an equal-weight index of the stored daily closes, compared
	// with its `regimeSmaDays`-day SMA. This is the setting that used to be
	// cosmetic; the engine previously used the median of 30-day returns.
	const marketIndex = buildMarketIndexCandles(daily);
	const regimeCache = new Map<number, boolean>();
	const regimeFor = (smaDays: number): boolean => {
		const cached = regimeCache.get(smaDays);
		if (cached !== undefined) return cached;
		const on = computeMarketRegime(marketIndex, smaDays).on;
		regimeCache.set(smaDays, on);
		return on;
	};

	const runId = crypto.randomUUID();
	const startedAt = new Date();
	let recommendations = 0;
	let paperFills = 0;
	const bookResults: Array<{
		book: CapitalBook;
		runRowId?: string;
		recommendations: number;
		paperFills: number;
		errors: string[];
		risk: BookRiskState;
		details: BookRunResult["details"];
	}> = [];
	// Expire recommendations nobody executed, for every selected book including
	// one whose engine is disabled: `getCapitalOrders(book, true)` filters by
	// status, so an old row would block that stock's entry and exit forever.
	for (const book of books) {
		try {
			const expired = await expireCapitalOrders(book);
			if (expired > 0) {
				logger.info(`${book}: expired ${expired} stale order(s).`);
			}
		} catch (error) {
			logger.warn(
				`${book}: order expiry failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const previousDetails = (state?.details ?? {}) as Record<string, unknown>;
	const previousRiskByBook =
		previousDetails.riskByBook && typeof previousDetails.riskByBook === "object"
			? (previousDetails.riskByBook as Record<string, unknown>)
			: null;
	const wasPaused = (book: CapitalBook): boolean => {
		const risk = previousRiskByBook?.[book];
		return (
			Boolean(risk) &&
			typeof risk === "object" &&
			(risk as { entriesPaused?: unknown }).entriesPaused === true
		);
	};
	for (const book of books) {
		let runRowId: string | undefined;
		try {
			// Create the run row before any orders. The order ledger references
			// (run_id, book), so the cycle's run row must exist first; it is
			// updated with the final outcome after runBook returns.
			const [runRow] = await db
				.insert(capitalEngineRuns)
				.values({
					book,
					trigger: options?.trigger ?? "schedule",
					status: "running",
					startedAt,
					details: { runId },
				})
				.returning({ id: capitalEngineRuns.id });
			runRowId = runRow?.id;
			const config = await getCapitalConfig(book);
			const result = await runBook(
				book,
				config,
				signalModeFor(config) === "reversal" ? dailyFeatures : hourlyFeatures,
				marketById,
				regimeFor(config.regimeSmaDays),
				freshStockIds,
				dataAgeSeconds,
				marketFetchOk,
				runId,
				mlModel,
			);
			recommendations += result.recommendations;
			paperFills += result.paperFills;
			errors.push(...result.errors);
			const pausedBefore = wasPaused(book);
			if (result.risk.entriesPaused && !pausedBefore) {
				broadcastRiskTransition({
					book,
					paused: true,
					reasons: result.risk.pauseReasons,
				});
			} else if (!result.risk.entriesPaused && pausedBefore) {
				broadcastRiskTransition({ book, paused: false, reasons: [] });
			}
			bookResults.push({
				book,
				runRowId,
				recommendations: result.recommendations,
				paperFills: result.paperFills,
				errors: result.errors,
				risk: result.risk,
				details: result.details,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			errors.push(`${book}: ${message}`);
			bookResults.push({
				book,
				runRowId,
				recommendations: 0,
				paperFills: 0,
				errors: [message],
				risk: idleRisk(),
				details: {
					entriesAllowed: false,
					entryPauseReasons: [message],
					cooldownSkips: 0,
					exposurePolicy: null,
				},
			});
			logger.error(`Capital engine failed for ${book}:`, error);
		}
	}

	const finishedAt = new Date();
	for (const result of bookResults) {
		if (!result.runRowId) continue;
		await db
			.update(capitalEngineRuns)
			.set({
				status: result.errors.length > 0 ? "error" : "completed",
				finishedAt,
				durationMs: finishedAt.getTime() - startedAt.getTime(),
				dataAgeSeconds,
				stocksScored,
				recommendations: result.recommendations,
				paperFills: result.paperFills,
				errors: result.errors,
				details: {
					runId,
					risk: result.risk,
					entriesAllowed: result.details.entriesAllowed,
					entryPauseReasons: result.details.entryPauseReasons,
					cooldownSkips: result.details.cooldownSkips,
					exposurePolicy: result.details.exposurePolicy,
				},
			})
			.where(eq(capitalEngineRuns.id, result.runRowId));
	}

	await upsertWorkerState({
		workerId: WORKER_STATE_IDS.capitalEngine,
		status: errors.length > 0 ? "degraded" : "idle",
		lastError: errors[0] ?? null,
		lastRunAt: new Date(),
		details: {
			lastSuccessAt: new Date().toISOString(),
			dataAgeSeconds,
			stocksScored,
			recommendations,
			paperFills,
			trigger: options?.trigger ?? "schedule",
			riskByBook: Object.fromEntries(
				bookResults.map((result) => [result.book, result.risk]),
			),
			entryPausesByBook: Object.fromEntries(
				bookResults.map((result) => [result.book, result.details]),
			),
		},
	});

	return {
		stocksPolled: market.length,
		stocksScored,
		recommendations,
		paperFills,
		dataAgeSeconds,
		errors,
	};
}

/**
 * One synchronous capital engine cycle. Exported for the test suites, which
 * can run one book without waiting for the cron tick.
 *
 * A cross-process advisory lock makes the cron tick, the manual API trigger and
 * a test cycle mutually exclusive; a skipped cycle returns an error instead
 * of racing another one.
 */
export async function runCapitalEngineCycle(options?: {
	books?: CapitalBook[];
	trigger?: "schedule" | "manual";
}): Promise<EngineRunResult> {
	const lock = await tryAcquireCapitalEngineLock();
	if (!lock) {
		logger.warn("Capital engine cycle skipped: another cycle holds the lock.");
		return {
			stocksPolled: 0,
			stocksScored: 0,
			recommendations: 0,
			paperFills: 0,
			dataAgeSeconds: null,
			errors: ["Another capital engine cycle is already running; skipped."],
		};
	}
	try {
		return await runCapitalEngineCycleLocked(options);
	} finally {
		await lock.release();
	}
}

export async function runStockEngineCycle(): Promise<void> {
	await runCapitalEngineCycle({ trigger: "schedule" });
}
