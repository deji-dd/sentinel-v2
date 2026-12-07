/**
 * Post-hoc outcome tracking for capital recommendations.
 *
 * The engine records why it traded; this worker records what happened next.
 * One row per filled buy order and horizon (1d/5d/20d) gives the desk an
 * honest measure of recommendation quality instead of only realised P&L.
 *
 * It is deliberately read-only with respect to the book: no orders, fills or
 * cash are touched.
 */
import {
	and,
	capitalMarketCandles,
	capitalOrderOutcomes,
	capitalOrders,
	db,
	eq,
	gt,
	gte,
	inArray,
	lte,
	sql,
} from "@sentinel/database";
import type { CapitalBook } from "@sentinel/schemas";
const HORIZONS = [1, 5, 20] as const;
const LOOKBACK_DAYS = 60;
const DAY_MS = 86_400_000;
/**
 * Extra days beyond the longest horizon fetched per order, so a window
 * with a few missing daily candles can still reach horizon length
 * (the coverage gate below then decides consecutive-now vs
 * permanent-gap-accepted). Without the extension the gate's grace
 * path is unreachable: the 20th candle would fall outside the query.
 */
const GAP_GRACE_DAYS = 7;

export async function evaluateCapitalOrderOutcomes(
	book: CapitalBook,
): Promise<number> {
	const since = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS);
	// Column projection: the whole 5-minute accounting cycle rescans
	// filled orders in the lookback; only these columns are consumed.
	const orders = await db
		.select({
			id: capitalOrders.id,
			stockId: capitalOrders.stockId,
			averageFillPrice: capitalOrders.averageFillPrice,
			priceGuide: capitalOrders.priceGuide,
			acceptedAt: capitalOrders.acceptedAt,
			generatedAt: capitalOrders.generatedAt,
		})
		.from(capitalOrders)
		.where(
			and(
				eq(capitalOrders.book, book),
				eq(capitalOrders.side, "buy"),
				eq(capitalOrders.status, "filled"),
				gt(capitalOrders.filledShares, 0),
				gte(capitalOrders.generatedAt, since),
			),
		);
	if (orders.length === 0) return 0;

	// One query for every outcome row already written for these orders.
	// A horizon that already has a row is never recomputed or rewritten —
	// the old per-order loop re-ran a candle query and up to three
	// upserts for every filled order in the 60-day lookback, on every
	// cycle. Skipping is per (order, horizon), not per order: a 1d row
	// written last cycle must not suppress the 5d/20d row once enough
	// candles exist for those horizons.
	const existingRows = await db
		.select({
			orderId: capitalOrderOutcomes.orderId,
			horizon: capitalOrderOutcomes.horizon,
		})
		.from(capitalOrderOutcomes)
		.where(
			and(
				eq(capitalOrderOutcomes.book, book),
				inArray(
					capitalOrderOutcomes.orderId,
					orders.map((order) => order.id),
				),
			),
		);
	const writtenHorizonsByOrder = new Map<string, Set<string>>();
	for (const row of existingRows) {
		let horizons = writtenHorizonsByOrder.get(row.orderId);
		if (!horizons) {
			horizons = new Set<string>();
			writtenHorizonsByOrder.set(row.orderId, horizons);
		}
		horizons.add(row.horizon);
	}

	type PendingOrder = {
		order: (typeof orders)[number];
		entryPrice: number;
		entryAt: Date;
		missingHorizons: readonly number[];
	};
	// Group the orders that still need work by stock, so each stock
	// costs one candle query for the whole group instead of one query
	// per order.
	const pendingByStock = new Map<number, PendingOrder[]>();
	for (const order of orders) {
		const entryPrice = Number(
			order.averageFillPrice ?? order.priceGuide ?? "0",
		);
		if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;
		const written = writtenHorizonsByOrder.get(order.id);
		const missingHorizons = HORIZONS.filter(
			(horizon) => !written?.has(`${horizon}d`),
		);
		if (missingHorizons.length === 0) continue;
		const pending: PendingOrder = {
			order,
			entryPrice,
			entryAt: order.acceptedAt ?? order.generatedAt,
			missingHorizons,
		};
		const group = pendingByStock.get(order.stockId);
		if (group) {
			group.push(pending);
		} else {
			pendingByStock.set(order.stockId, [pending]);
		}
	}

	let written = 0;
	const maxHorizonDays = Math.max(...HORIZONS);
	for (const [stockId, group] of pendingByStock) {
		// One candle query covering every order in the group: from a
		// day before the earliest entry to just past the latest
		// entry's longest horizon. Each order then slices its own
		// window out of this shared, ordered list (below).
		let earliestEntryAt = Number.POSITIVE_INFINITY;
		let latestEntryAt = Number.NEGATIVE_INFINITY;
		for (const pending of group) {
			const entryMs = pending.entryAt.getTime();
			if (entryMs < earliestEntryAt) earliestEntryAt = entryMs;
			if (entryMs > latestEntryAt) latestEntryAt = entryMs;
		}
		const candles = await db
			.select()
			.from(capitalMarketCandles)
			.where(
				and(
					eq(capitalMarketCandles.stockId, stockId),
					eq(capitalMarketCandles.intervalMinutes, 1_440),
					gte(
						capitalMarketCandles.bucketStart,
						new Date(earliestEntryAt - DAY_MS),
					),
					lte(
						capitalMarketCandles.bucketStart,
						new Date(
							latestEntryAt + (maxHorizonDays + 1 + GAP_GRACE_DAYS) * DAY_MS,
						),
					),
				),
			)
			.orderBy(capitalMarketCandles.bucketStart);

		const evaluatedAt = new Date();
		const rows: Array<typeof capitalOrderOutcomes.$inferInsert> = [];
		for (const pending of group) {
			const { order, entryPrice, entryAt } = pending;
			// This order's window within the shared candle list: the
			// same range the old per-order query used, so the slice
			// semantics (first N candles from just before entry) are
			// unchanged.
			const windowStartMs = entryAt.getTime() - DAY_MS;
			const windowEndMs =
				entryAt.getTime() + (maxHorizonDays + 1 + GAP_GRACE_DAYS) * DAY_MS;
			const orderCandles = candles.filter((candle) => {
				const bucketMs = candle.bucketStart.getTime();
				return bucketMs >= windowStartMs && bucketMs <= windowEndMs;
			});

			for (const horizon of pending.missingHorizons) {
				const window = orderCandles.slice(0, horizon);
				if (window.length < horizon) continue;
				const last = window[window.length - 1];
				if (!last) continue;
				// Coverage gate: written horizons are never recomputed
				// (see the existing-rows skip above), so a horizon is
				// only written once its window is *consecutive* daily
				// candles. A first-N slice spanning a mid-window gap
				// would freeze an outcome measured over the wrong
				// calendar span. Daily candles are never backfilled, so
				// a permanent gap would otherwise block the horizon
				// forever: once the entry is older than horizon+2 days
				// the gap is permanent and the trading-candle outcome
				// (N candles from entry) is accepted as-is.
				const isConsecutive = window.every(
					(row, index) =>
						index === 0 ||
						row.bucketStart.getTime() -
							(window[index - 1]?.bucketStart.getTime() ?? 0) ===
							DAY_MS,
				);
				// Head alignment: the first candle must be the entry-day
				// bucket (or the day before, per the window start) — a
				// head gap (first candle days late) shifts the whole
				// span even when the slice is internally consecutive.
				const first = window[0];
				const isAligned =
					first !== undefined &&
					first.bucketStart.getTime() <= entryAt.getTime();
				const gapIsPermanent =
					Date.now() > entryAt.getTime() + (horizon + 2) * DAY_MS;
				if ((!isConsecutive || !isAligned) && !gapIsPermanent) {
					continue;
				}
				const close = Number(last.close);
				if (!Number.isFinite(close) || close <= 0) continue;
				const highs = window.map((row) => Number(row.high));
				const lows = window.map((row) => Number(row.low));
				const maxFavorablePct =
					((Math.max(...highs) - entryPrice) / entryPrice) * 100;
				const maxAdversePct =
					((Math.min(...lows) - entryPrice) / entryPrice) * 100;
				const returnPct = ((close - entryPrice) / entryPrice) * 100;
				rows.push({
					orderId: order.id,
					book,
					horizon: `${horizon}d`,
					price: last.close,
					returnPct,
					maxAdversePct,
					maxFavorablePct,
					evaluatedAt,
				});
			}
		}

		if (rows.length === 0) continue;
		// One upsert for the whole stock group instead of one per
		// (order, horizon) row. The conflict target is unchanged, and
		// rows built above are already deduped by the existing-rows
		// skip, so this only fires on a row written concurrently.
		await db
			.insert(capitalOrderOutcomes)
			.values(rows)
			.onConflictDoUpdate({
				target: [capitalOrderOutcomes.orderId, capitalOrderOutcomes.horizon],
				set: {
					// Per-row values must come from `excluded`: a literal
					// here would stamp the first row's numbers onto every
					// conflicting row in the batch.
					price: sql`excluded.price`,
					returnPct: sql`excluded.return_pct`,
					maxAdversePct: sql`excluded.max_adverse_pct`,
					maxFavorablePct: sql`excluded.max_favorable_pct`,
					evaluatedAt,
				},
			});
		written += rows.length;
	}
	return written;
}
