import {
	and,
	applyCapitalFill,
	capitalBookConfigs,
	capitalBooks,
	capitalFills,
	capitalInvestments,
	capitalInvestorContacts,
	capitalInvestors,
	capitalMarketCandles,
	capitalMarketLatest,
	capitalNavSnapshots,
	capitalOrders,
	capitalPaymentIntents,
	capitalPayoutObligations,
	capitalPositions,
	capitalReconciliationIssues,
	capitalTransactions,
	capitalWithdrawalQuotes,
	capitalWithdrawalRequests,
	clearCapitalPaperBook,
	creditCapitalFeeToOperator,
	db,
	desc,
	eq,
	getCapitalConfig,
	getCapitalLotLedgerRows,
	getCapitalState,
	gte,
	inArray,
	isNull,
	lte,
	recordCapitalDeposit,
	sql,
	tornStocks,
	withCapitalTransaction,
} from "@sentinel/database";
import type {
	CapitalAccessRole,
	CapitalAccessRow,
	CapitalAdminFillsPage,
	CapitalAdminOverview,
	CapitalBook,
	CapitalClosedPositionView,
	CapitalContactView,
	CapitalEngineStatus,
	CapitalFillView,
	CapitalInvestorAdminRow,
	CapitalInvestorPortfolio,
	CapitalInvestorView,
	CapitalLotView,
	CapitalOrderView,
	CapitalPagination,
	CapitalPaymentIntentView,
	CapitalPayoutView,
	CapitalPerformanceGranularity,
	CapitalPerformancePoint,
	CapitalPortfolioEntry,
	CapitalPositionPnlHistory,
	CapitalPositionPnlPoint,
	CapitalPositionView,
	CapitalPublicHolding,
	CapitalPublicInvestor,
	CapitalPublicOverview,
	CapitalPublicTrade,
	CapitalReconciliationIssueView,
	CapitalSettings,
	CapitalSummary,
	CapitalWithdrawalQuote,
	CapitalWithdrawalView,
} from "@sentinel/schemas";
import {
	CAPITAL_TRADES_PAGE_SIZE,
	isCapitalSignalMode,
} from "@sentinel/schemas";
import {
	allocateValue,
	cagrFromParPct,
	CAPITAL_SIZING,
	capitalDaysBetween,
	computeDeposit,
	computeFeatures,
	computeInvestorMetrics,
	computeNav,
	computeWithdrawal,
	computeXirr,
	daysBetween,
	depositMinimumError,
	divideRound,
	floorToUtcBucket,
	formatMoney,
	formatNavPerUnit,
	formatUnits,
	type InvestorLedgerRow,
	makeReferenceCode,
	maxDrawdownPct,
	maxMoney,
	moneyFromPriceShares,
	moneyToNumber,
	navReturnFromParPct,
	nextEligiblePayoutAt,
	parseMoney,
	parseUnits,
	sharpeFromValues,
	unitsForRedemption,
	valueOfUnits,
	xirrCashFlows,
} from "@sentinel/utils";

export interface InvestorResolution {
	investorId: string | null;
}

/** A validation failure that should reach the client as a 4xx, not a 500. */
export class CapitalServiceError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.name = "CapitalServiceError";
		this.status = status;
	}
}

function iso(value: Date | null | undefined): string | null {
	return value ? value.toISOString() : null;
}

function asNumber(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : 0;
	}
	return 0;
}

function asString(value: unknown, fallback = "0"): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "bigint") return value.toString();
	return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeDate(value: unknown, fallback = new Date()): Date {
	if (value instanceof Date && Number.isFinite(value.getTime())) return value;
	if (typeof value === "string" || typeof value === "number") {
		const parsed = new Date(value);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	return fallback;
}

async function loadStockNameMap(): Promise<
	Map<number, { name: string; acronym: string }>
> {
	const rows = await db
		.select({
			id: tornStocks.id,
			name: tornStocks.name,
			acronym: tornStocks.acronym,
		})
		.from(tornStocks);
	const map = new Map<number, { name: string; acronym: string }>();
	for (const row of rows) {
		const id = Number.parseInt(row.id, 10);
		if (Number.isFinite(id)) {
			map.set(id, { name: row.name, acronym: row.acronym });
		}
	}
	return map;
}

async function loadNav(book: CapitalBook) {
	const state = await getCapitalState(book);
	const nav = computeNav({
		cash: state.cash,
		units: state.units,
		positions: state.positions.map((position) => ({
			shares: position.shares,
			price: position.price,
		})),
	});
	return { state, nav };
}

async function sumTransactionTypes(
	book: CapitalBook,
	types: string[],
): Promise<string> {
	const [row] = await db
		.select({
			total: sql<string>`COALESCE(SUM(-${capitalTransactions.amount}), 0)`,
		})
		.from(capitalTransactions)
		.where(
			and(
				eq(capitalTransactions.book, book),
				inArray(capitalTransactions.type, types),
			),
		);
	return asString(row?.total);
}

/**
 * Lifetime distributions, net of fees, across every lot.
 *
 * Lots carry `cumulative_payouts` for both cash and reinvested payouts (the
 * cash path also writes a `payout` transaction, the reinvest path does not),
 * so this is the only total that counts compounded distributions. Summing
 * `payout` transactions alone understates it.
 */
async function sumLotPayouts(book: CapitalBook): Promise<string> {
	const [row] = await db
		.select({
			total: sql<string>`COALESCE(SUM(${capitalInvestments.cumulativePayouts}), 0)`,
		})
		.from(capitalInvestments)
		.where(eq(capitalInvestments.book, book));
	return asString(row?.total);
}

async function countInvestors(book: CapitalBook): Promise<number> {
	const [row] = await db
		.select({
			total: sql<number>`COUNT(DISTINCT ${capitalInvestments.investorId})`,
		})
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, book),
				eq(capitalInvestments.status, "active"),
			),
		);
	return Number(row?.total ?? 0);
}

async function sumActivePrincipal(book: CapitalBook): Promise<string> {
	const [row] = await db
		.select({
			total: sql<string>`COALESCE(SUM(${capitalInvestments.principal}), 0)`,
		})
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, book),
				eq(capitalInvestments.status, "active"),
			),
		);
	return asString(row?.total);
}

const PERFORMANCE_BUCKET_MINUTES: Record<
	CapitalPerformanceGranularity,
	number
> = {
	minute: 1,
	hourly: 60,
	daily: 1440,
};

/** The minute chart is a trailing-24-hours view, however long the book ran. */
const MINUTE_PERFORMANCE_WINDOW_MS = 24 * 60 * 60_000;

/** The hourly chart is a trailing-30-days view, however long the book ran. */
const HOURLY_PERFORMANCE_WINDOW_MS = 30 * 24 * 60 * 60_000;
const HOURLY_PERFORMANCE_LIMIT = 30 * 24;

async function loadPerformance(
	book: CapitalBook,
	limit = 365,
	granularity: CapitalPerformanceGranularity = "daily",
): Promise<CapitalPerformancePoint[]> {
	// The plot starts at the first opened position, not at book creation:
	// snapshots are written (flat at par) from the moment the book exists,
	// which would pad the chart with idle days and understate volatility.
	// Anchor on the bucket containing the first buy, since that bucket's row
	// is overwritten all bucket long and already holds post-fill values.
	const [firstEntry] = await db
		.select({ at: capitalFills.occurredAt })
		.from(capitalFills)
		.where(and(eq(capitalFills.book, book), eq(capitalFills.side, "buy")))
		.orderBy(capitalFills.occurredAt)
		.limit(1);
	if (!firstEntry) return [];
	const anchored = floorToUtcBucket(
		firstEntry.at,
		PERFORMANCE_BUCKET_MINUTES[granularity],
	);
	const windowMs =
		granularity === "minute"
			? MINUTE_PERFORMANCE_WINDOW_MS
			: granularity === "hourly"
				? HOURLY_PERFORMANCE_WINDOW_MS
				: null;
	const windowFrom = windowMs ? new Date(Date.now() - windowMs) : null;
	const from = windowFrom && windowFrom > anchored ? windowFrom : anchored;
	const rows = await db
		.select()
		.from(capitalNavSnapshots)
		.where(
			and(
				eq(capitalNavSnapshots.book, book),
				eq(capitalNavSnapshots.granularity, granularity),
				gte(capitalNavSnapshots.capturedAt, from),
			),
		)
		.orderBy(desc(capitalNavSnapshots.capturedAt))
		.limit(limit);
	return rows.reverse().map((row) => ({
		capturedAtIso: row.capturedAt.toISOString(),
		navPerUnit: formatNavPerUnit(parseMoney(row.navPerUnit)),
		returnPct: row.returnPct ?? 0,
		aum: row.totalValue,
		investorCount: row.investorCount,
	}));
}

/**
 * Public disclosure policy. It is deliberately a fixed policy, not a setting:
 * the public book proves skill with rates and percentages while the owner's
 * balance sheet, sizes and exit levels stay private, and positions/trades are
 * held back a full day so the live order flow cannot be copied. Paper is an
 * internal test fixture with no public UI, so it keeps full disclosure for
 * tests and backtests.
 */
const PUBLIC_SHOW_DOLLARS = false;
const PUBLIC_POSITION_DELAY_HOURS = 24;

interface PublicDisclosure {
	/** Cash amounts, position sizes and fill notionals may be shown. */
	showDollars: boolean;
	/** Only positions/fills at or before this instant are disclosed. Null = no lag. */
	cutoff: Date | null;
	delayHours: number;
}

async function getPublicDisclosure(
	book: CapitalBook,
): Promise<PublicDisclosure> {
	if (book !== "live") {
		return { showDollars: true, cutoff: null, delayHours: 0 };
	}
	return {
		showDollars: PUBLIC_SHOW_DOLLARS,
		cutoff: new Date(Date.now() - PUBLIC_POSITION_DELAY_HOURS * 3_600_000),
		delayHours: PUBLIC_POSITION_DELAY_HOURS,
	};
}

/** Latest fill per stock, used to hold back a whole position after an add/trim. */
async function loadLatestFillTimes(
	book: CapitalBook,
): Promise<Map<number, Date>> {
	const rows = await db
		.select({
			stockId: capitalFills.stockId,
			occurredAt: capitalFills.occurredAt,
		})
		.from(capitalFills)
		.where(eq(capitalFills.book, book));
	const latest = new Map<number, Date>();
	for (const row of rows) {
		const current = latest.get(row.stockId);
		if (!current || row.occurredAt > current) {
			latest.set(row.stockId, row.occurredAt);
		}
	}
	return latest;
}

function isDisclosable(
	stockId: number,
	latestFills: Map<number, Date> | null,
	cutoff: Date | null,
): boolean {
	if (!cutoff) return true;
	const last = latestFills?.get(stockId);
	return !last || last.getTime() <= cutoff.getTime();
}

/**
 * A completed trade term, replayed from the fill ledger. `capital_positions`
 * keeps a row after a full close (shares 0, realized P/L accumulated), but it
 * clears entry/stop/target and cannot attribute that P/L to one term when the
 * stock has been traded more than once, so fills are the source of truth.
 */
interface ClosedTerm {
	stockId: number;
	openedAt: Date;
	closedAt: Date;
	realized: bigint;
	totalBuy: bigint;
	exitReason: string | null;
	closingFillId: string;
}

async function loadClosedTerms(book: CapitalBook): Promise<ClosedTerm[]> {
	const fills = await db
		.select({
			id: capitalFills.id,
			stockId: capitalFills.stockId,
			side: capitalFills.side,
			shares: capitalFills.shares,
			notional: capitalFills.notional,
			fees: capitalFills.fees,
			exitReason: capitalFills.exitReason,
			occurredAt: capitalFills.occurredAt,
		})
		.from(capitalFills)
		.where(eq(capitalFills.book, book))
		.orderBy(capitalFills.occurredAt, capitalFills.recordedAt);
	const terms: ClosedTerm[] = [];
	const open = new Map<
		number,
		{
			openedAt: Date;
			shares: number;
			cost: bigint;
			totalBuy: bigint;
			realized: bigint;
		}
	>();
	for (const fill of fills) {
		if (fill.side === "buy") {
			let state = open.get(fill.stockId);
			if (!state || state.shares <= 0) {
				state = {
					openedAt: fill.occurredAt,
					shares: 0,
					cost: 0n,
					totalBuy: 0n,
					realized: 0n,
				};
			}
			const cost = parseMoney(fill.notional) + parseMoney(fill.fees);
			state.shares += fill.shares;
			state.cost += cost;
			state.totalBuy += cost;
			open.set(fill.stockId, state);
			continue;
		}
		const state = open.get(fill.stockId);
		if (!state || state.shares <= 0) continue;
		const sold = Math.min(fill.shares, state.shares);
		const removed =
			sold >= state.shares
				? state.cost
				: (state.cost * BigInt(sold)) / BigInt(state.shares);
		state.realized +=
			parseMoney(fill.notional) - parseMoney(fill.fees) - removed;
		state.shares -= sold;
		state.cost -= removed;
		if (state.shares > 0) {
			open.set(fill.stockId, state);
			continue;
		}
		terms.push({
			stockId: fill.stockId,
			openedAt: state.openedAt,
			closedAt: fill.occurredAt,
			realized: state.realized,
			totalBuy: state.totalBuy,
			exitReason: fill.exitReason,
			closingFillId: fill.id,
		});
		open.delete(fill.stockId);
	}
	return terms;
}

/** Maps one closed term to the shared view; dollars are zeroed when private. */
function toClosedPositionView(
	term: ClosedTerm,
	stockMap: Map<number, { name: string; acronym: string }>,
	showDollars: boolean,
): CapitalClosedPositionView {
	const stock = stockMap.get(term.stockId);
	return {
		stockId: term.stockId,
		name: stock?.name ?? `Stock #${term.stockId}`,
		acronym: stock?.acronym ?? `#${term.stockId}`,
		openedAtIso: term.openedAt.toISOString(),
		closedAtIso: term.closedAt.toISOString(),
		holdingDays: daysBetween(term.openedAt, term.closedAt),
		realizedPnl: showDollars ? formatMoney(term.realized) : "0",
		realizedPct:
			term.totalBuy > 0n
				? (moneyToNumber(term.realized) / moneyToNumber(term.totalBuy)) * 100
				: null,
		exitReason: term.exitReason,
	};
}

/**
 * Completed trades, newest first, as the view both the public page and the
 * desk render. `cutoff` applies the public disclosure delay; the desk passes
 * none and always sees dollars.
 */
async function loadClosedPositionViews(
	book: CapitalBook,
	stockMap: Map<number, { name: string; acronym: string }>,
	showDollars: boolean,
	cutoff: Date | null = null,
): Promise<{
	terms: ClosedTerm[];
	closedPositions: CapitalClosedPositionView[];
}> {
	const terms = (await loadClosedTerms(book)).filter(
		(term) => !cutoff || term.closedAt.getTime() <= cutoff.getTime(),
	);
	const closedPositions = terms
		.map((term) => toClosedPositionView(term, stockMap, showDollars))
		.sort((a, b) => b.closedAtIso.localeCompare(a.closedAtIso));
	return { terms, closedPositions };
}

/** Only closed trades are public: no entries or live positions are exposed. */
async function loadPublicClosedBook(
	book: CapitalBook,
	stockMap: Map<number, { name: string; acronym: string }>,
	cutoff: Date | null,
	showDollars: boolean,
): Promise<{
	closedPositions: CapitalClosedPositionView[];
	trades: CapitalPublicTrade[];
	tradesTotal: number;
}> {
	const { terms, closedPositions } = await loadClosedPositionViews(
		book,
		stockMap,
		showDollars,
		cutoff,
	);

	const closingIds = terms.map((term) => term.closingFillId);
	const fillRows = closingIds.length
		? await db
				.select()
				.from(capitalFills)
				.where(inArray(capitalFills.id, closingIds))
		: [];
	const fillById = new Map(fillRows.map((fill) => [fill.id, fill]));
	const trades = closingIds
		.map((id) => fillById.get(id))
		.filter((fill): fill is NonNullable<typeof fill> => Boolean(fill))
		.sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
		.map((fill) => toPublicTrade(fill, stockMap, showDollars));
	return { closedPositions, trades, tradesTotal: trades.length };
}

async function loadHoldings(
	book: CapitalBook,
	stockMap: Map<number, { name: string; acronym: string }>,
	cutoff: Date | null = null,
	showDollars = true,
): Promise<CapitalPublicHolding[]> {
	const latestFills = cutoff ? await loadLatestFillTimes(book) : null;
	const positions = await db
		.select({
			stockId: capitalPositions.stockId,
			shares: capitalPositions.shares,
			price: capitalMarketLatest.price,
		})
		.from(capitalPositions)
		.leftJoin(
			capitalMarketLatest,
			eq(capitalMarketLatest.stockId, capitalPositions.stockId),
		)
		.where(eq(capitalPositions.book, book));

	let total = 0;
	const valued = positions
		.filter((position) => isDisclosable(position.stockId, latestFills, cutoff))
		.map((position) => {
			const price = parseMoney(asString(position.price));
			const value = price * BigInt(position.shares);
			total += Number(value);
			return { ...position, price: asString(position.price), value };
		});

	return valued
		.filter((position) => position.shares > 0)
		.map((position) => {
			const stock = stockMap.get(position.stockId);
			return {
				stockId: position.stockId,
				name: stock?.name ?? `Stock #${position.stockId}`,
				acronym: stock?.acronym ?? `#${position.stockId}`,
				shares: showDollars ? position.shares : 0,
				price: position.price,
				value: showDollars ? formatMoney(position.value) : "0",
				// Percentage weights stay accurate even when sizes are hidden.
				weightPct: total > 0 ? (Number(position.value) / total) * 100 : 0,
			};
		})
		.sort((a, b) => b.weightPct - a.weightPct);
}

interface ZExitLevel {
	price: string;
	sigma: number;
}

/**
 * Current adaptive z-score exit price for each open stock, using the same
 * rolling 20-daily-close mean/std and current quote as the engine.
 */
async function loadZExitLevels(
	book: CapitalBook,
	positions: Array<{ stockId: number; price: string }>,
): Promise<Map<number, ZExitLevel>> {
	const levels = new Map<number, ZExitLevel>();
	if (positions.length === 0) return levels;
	const config = await getCapitalConfig(book);
	if (config.signalMode !== "reversal") return levels;
	const stockIds = [...new Set(positions.map((position) => position.stockId))];
	const cutoff = new Date(Date.now() - 120 * 86_400_000);
	const daily = await db
		.select({
			stockId: capitalMarketCandles.stockId,
			bucketStart: capitalMarketCandles.bucketStart,
			open: capitalMarketCandles.open,
			high: capitalMarketCandles.high,
			low: capitalMarketCandles.low,
			close: capitalMarketCandles.close,
			shares: capitalMarketCandles.shares,
		})
		.from(capitalMarketCandles)
		.where(
			and(
				eq(capitalMarketCandles.intervalMinutes, 1_440),
				gte(capitalMarketCandles.bucketStart, cutoff),
				inArray(capitalMarketCandles.stockId, stockIds),
			),
		)
		.orderBy(desc(capitalMarketCandles.bucketStart));
	const byStock = new Map<number, typeof daily>();
	for (const row of daily) {
		const list = byStock.get(row.stockId) ?? [];
		if (list.length < 20) list.push(row);
		byStock.set(row.stockId, list);
	}
	for (const position of positions) {
		const rows = byStock.get(position.stockId);
		if (!rows?.length) continue;
		const features = computeFeatures({
			stockId: position.stockId,
			price: Number(position.price),
			candles: rows.map((row) => ({
				timestamp: row.bucketStart.getTime() / 1000,
				open: Number(row.open),
				high: Number(row.high),
				low: Number(row.low),
				close: Number(row.close),
				shares: row.shares ?? null,
			})),
			regimeOn: true,
		});
		if (!features || features.sd20 <= 0) continue;
		const sigma = config.reversalExitSigma;
		const exit = features.sma20 + sigma * features.sd20;
		if (!Number.isFinite(exit) || exit <= 0) continue;
		levels.set(position.stockId, {
			price: formatMoney(parseMoney(exit.toFixed(6))),
			sigma,
		});
	}
	return levels;
}

async function loadPositions(
	book: CapitalBook,
	stockMap: Map<number, { name: string; acronym: string }>,
	navTotalValue: bigint,
	cutoff: Date | null = null,
	showDollars = true,
): Promise<CapitalPositionView[]> {
	const latestFills = cutoff ? await loadLatestFillTimes(book) : null;
	const now = new Date();
	const rows = await db
		.select({
			stockId: capitalPositions.stockId,
			shares: capitalPositions.shares,
			costBasis: capitalPositions.costBasis,
			realized: capitalPositions.realized,
			stopPrice: capitalPositions.stopPrice,
			targetPrice: capitalPositions.targetPrice,
			peakPrice: capitalPositions.peakPrice,
			openedAt: capitalPositions.openedAt,
			price: capitalMarketLatest.price,
		})
		.from(capitalPositions)
		.leftJoin(
			capitalMarketLatest,
			eq(capitalMarketLatest.stockId, capitalPositions.stockId),
		)
		.where(eq(capitalPositions.book, book));

	const mapped = rows
		.filter(
			(row) =>
				row.shares > 0 && isDisclosable(row.stockId, latestFills, cutoff),
		)
		.map((row) => {
			const stock = stockMap.get(row.stockId);
			const price = parseMoney(asString(row.price));
			const marketValue = price * BigInt(row.shares);
			const costBasis = parseMoney(asString(row.costBasis));
			const realized = parseMoney(asString(row.realized));
			const unrealized = marketValue - costBasis;
			const averageCost =
				BigInt(row.shares) > 0n ? costBasis / BigInt(row.shares) : 0n;
			return {
				book,
				stockId: row.stockId,
				stockName: stock?.name ?? `Stock #${row.stockId}`,
				acronym: stock?.acronym ?? `#${row.stockId}`,
				shares: showDollars ? row.shares : 0,
				averageCost: showDollars ? formatMoney(averageCost) : "0",
				// The live market price is public data and stays visible.
				price: formatMoney(price),
				costBasis: showDollars ? formatMoney(costBasis) : "0",
				marketValue: showDollars ? formatMoney(marketValue) : "0",
				unrealizedPnl: showDollars ? formatMoney(unrealized) : "0",
				unrealizedPnlPct:
					costBasis > 0n
						? (moneyToNumber(unrealized) / moneyToNumber(costBasis)) * 100
						: null,
				realizedPnl: showDollars ? formatMoney(realized) : "0",
				weightPct:
					navTotalValue > 0n
						? (moneyToNumber(marketValue) / moneyToNumber(navTotalValue)) * 100
						: 0,
				// Exit levels are actionable order-flow detail, not a rate.
				stopPrice: showDollars ? row.stopPrice : null,
				targetPrice: showDollars ? row.targetPrice : null,
				peakPrice: showDollars ? row.peakPrice : null,
				zExitPrice: null as string | null,
				zExitSigma: null as number | null,
				openedAtIso: iso(row.openedAt),
				holdingDays: row.openedAt ? daysBetween(row.openedAt, now) : null,
			};
		});
	const zExits = showDollars
		? await loadZExitLevels(
				book,
				mapped.map((position) => ({
					stockId: position.stockId,
					price: position.price,
				})),
			)
		: new Map<number, ZExitLevel>();
	return mapped
		.map((position) => {
			const zExit = zExits.get(position.stockId);
			const price = Number(position.price);
			const zExitPrice = zExit?.price ?? null;
			const zExitDistancePct =
				zExitPrice !== null && price > 0
					? (Number(zExitPrice) / price - 1) * 100
					: null;
			return {
				...position,
				zExitPrice,
				zExitSigma: zExit?.sigma ?? null,
				zExitDistancePct:
					zExitDistancePct !== null && Number.isFinite(zExitDistancePct)
						? zExitDistancePct
						: null,
			};
		})
		.sort((a, b) => {
			// Closest to the adaptive z-exit first. A negative distance means the
			// price has already moved through the exit, so those sit at the top;
			// positions without a z-exit level go last.
			if (a.zExitDistancePct !== null && b.zExitDistancePct !== null) {
				if (a.zExitDistancePct !== b.zExitDistancePct) {
					return a.zExitDistancePct - b.zExitDistancePct;
				}
			} else if (a.zExitDistancePct !== null) {
				return -1;
			} else if (b.zExitDistancePct !== null) {
				return 1;
			}
			const aPct = a.unrealizedPnlPct ?? Number.NEGATIVE_INFINITY;
			const bPct = b.unrealizedPnlPct ?? Number.NEGATIVE_INFINITY;
			if (aPct !== bPct) return bPct - aPct;
			return b.weightPct - a.weightPct;
		});
}

/**
 * Per-lot XIRR cash flows from the append-only ledger.
 *
 * The ledger holds external money movements only (deposits, cash payouts,
 * withdrawals), and the lot's marked value is appended as the terminal flow.
 * Reinvested payouts and fees are internal and deliberately excluded. Lots
 * with no ledger rows get no flows, so their XIRR stays null rather than being
 * invented from principal alone.
 */
async function loadLotXirrFlows(
	lots: ReadonlyArray<{ id: string; units: string }>,
	nav: { navPerUnit: bigint; totalValue: bigint; units: bigint },
	now: Date,
): Promise<Map<string, Array<{ at: Date; amount: number }>>> {
	const ledger = await getCapitalLotLedgerRows(lots.map((lot) => lot.id));
	const rowsByLot = new Map<string, InvestorLedgerRow[]>();
	for (const row of ledger) {
		if (!row.investmentId) continue;
		const bucket = rowsByLot.get(row.investmentId) ?? [];
		bucket.push({
			type: row.type,
			amount: parseMoney(row.amount),
			occurredAt: row.occurredAt,
		});
		rowsByLot.set(row.investmentId, bucket);
	}
	const flows = new Map<string, Array<{ at: Date; amount: number }>>();
	for (const lot of lots) {
		const rows = rowsByLot.get(lot.id);
		if (!rows?.length) continue;
		flows.set(
			lot.id,
			xirrCashFlows({
				rows,
				terminalValue: allocateValue(
					nav.totalValue,
					nav.units,
					parseUnits(lot.units),
				),
				now,
			}),
		);
	}
	return flows;
}

async function loadPublicInvestors(
	book: CapitalBook,
	nav: { navPerUnit: bigint; totalValue: bigint; units: bigint },
	showDollars = true,
): Promise<CapitalPublicInvestor[]> {
	// Public rows carry metrics only (no name), so they are anonymous by
	// construction. Live lists every active funded investor (operator, personal
	// and faction alike) rather than only the operator, so a second investor is
	// visible without exposing who they are. Paper keeps its seeded test set.
	const publicKinds =
		book === "paper" ? ["test"] : ["operator", "user", "faction"];
	const [investors, lots] = await Promise.all([
		db
			.select()
			.from(capitalInvestors)
			.where(
				and(
					eq(capitalInvestors.book, book),
					inArray(capitalInvestors.kind, publicKinds),
					eq(capitalInvestors.status, "active"),
				),
			),
		db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.book, book)),
	]);

	const now = new Date();
	const flowsByLot = await loadLotXirrFlows(
		lots.filter((lot) => lot.status === "active"),
		nav,
		now,
	);

	return investors
		.filter((investor) =>
			lots.some(
				(lot) =>
					lot.investorId === investor.id &&
					lot.status === "active" &&
					parseMoney(lot.principal) > 0n,
			),
		)
		.map((investor) => {
			const investorLots = lots.filter(
				(lot) => lot.investorId === investor.id && lot.status === "active",
			);
			let principal = 0n;
			let currentValue = 0n;
			let payouts = 0n;
			let earliest: Date | null = null;
			const flows: Array<{ at: Date; amount: number }> = [];
			for (const lot of investorLots) {
				principal += parseMoney(lot.principal);
				const metrics = computeInvestorMetrics({
					principal: parseMoney(lot.principal),
					units: parseUnits(lot.units),
					navPerUnit: nav.navPerUnit,
					fundValue: nav.totalValue,
					fundUnits: nav.units,
					cumulativePayouts: parseMoney(lot.cumulativePayouts),
					cumulativeFees: parseMoney(lot.cumulativeFees),
					openedAt: lot.openedAt,
					now,
					cashFlows: flowsByLot.get(lot.id),
				});
				currentValue += metrics.currentValue;
				payouts += parseMoney(lot.cumulativePayouts);
				flows.push(...(flowsByLot.get(lot.id) ?? []));
				if (!earliest || lot.openedAt < earliest) earliest = lot.openedAt;
			}
			const totalProfit = currentValue - principal + payouts;
			const totalReturnPct =
				principal > 0n
					? (moneyToNumber(totalProfit) / moneyToNumber(principal)) * 100
					: null;
			const days = earliest ? daysBetween(earliest, now) : null;
			return {
				principal: showDollars ? formatMoney(principal) : "0",
				currentValue: showDollars ? formatMoney(currentValue) : "0",
				totalProfit: showDollars ? formatMoney(totalProfit) : "0",
				totalReturnPct,
				simpleAnnualizedPct:
					totalReturnPct !== null && days && days >= 1
						? totalReturnPct * (365 / days)
						: null,
				xirrPct: computeXirr(flows),
			};
		})
		.sort((a, b) =>
			showDollars
				? moneyToNumber(parseMoney(b.currentValue)) -
					moneyToNumber(parseMoney(a.currentValue))
				: (b.totalReturnPct ?? -Infinity) - (a.totalReturnPct ?? -Infinity),
		);
}

function normalizePage(input: { page?: number; pageSize?: number }): {
	page: number;
	pageSize: number;
	offset: number;
} {
	const page = Math.max(1, Math.floor(input.page ?? 1) || 1);
	const pageSize = Math.min(
		100,
		Math.max(
			1,
			Math.floor(input.pageSize ?? CAPITAL_TRADES_PAGE_SIZE) ||
				CAPITAL_TRADES_PAGE_SIZE,
		),
	);
	return { page, pageSize, offset: (page - 1) * pageSize };
}

function buildPagination(input: {
	page: number;
	pageSize: number;
	total: number;
}): CapitalPagination {
	const totalPages = Math.ceil(input.total / input.pageSize);
	return {
		page: input.page,
		pageSize: input.pageSize,
		total: input.total,
		totalPages,
		hasNextPage: input.page < totalPages,
		hasPrevPage: input.page > 1,
	};
}

async function countCapitalFills(
	book: CapitalBook,
	cutoff: Date | null = null,
): Promise<number> {
	const [row] = await db
		.select({ total: sql<number>`COUNT(*)` })
		.from(capitalFills)
		.where(
			cutoff
				? and(eq(capitalFills.book, book), lte(capitalFills.occurredAt, cutoff))
				: eq(capitalFills.book, book),
		);
	return Number(row?.total ?? 0);
}

function toPublicTrade(
	fill: typeof capitalFills.$inferSelect,
	stockMap: Map<number, { name: string; acronym: string }>,
	showDollars = true,
): CapitalPublicTrade {
	const stock = stockMap.get(fill.stockId);
	return {
		id: fill.id,
		stockId: fill.stockId,
		name: stock?.name ?? `Stock #${fill.stockId}`,
		acronym: stock?.acronym ?? `#${fill.stockId}`,
		side: fill.side === "sell" ? "sell" : "buy",
		// Side/price/time remain as proof of execution; size is the signal.
		shares: showDollars ? fill.shares : 0,
		price: fill.price,
		notional: showDollars ? fill.notional : "0",
		exitReason: fill.exitReason,
		fees: showDollars ? fill.fees : "0",
		occurredAtIso: fill.occurredAt.toISOString(),
	};
}

function toCapitalFillView(
	fill: typeof capitalFills.$inferSelect,
	book: CapitalBook,
	stockMap: Map<number, { name: string; acronym: string }>,
): CapitalFillView {
	const stock = stockMap.get(fill.stockId);
	return {
		id: fill.id,
		book,
		orderId: fill.orderId,
		stockId: fill.stockId,
		stockName: stock?.name ?? `Stock #${fill.stockId}`,
		side: fill.side === "sell" ? "sell" : "buy",
		shares: fill.shares,
		price: fill.price,
		notional: fill.notional,
		fees: fill.fees,
		source:
			fill.source === "torn_log" ||
			fill.source === "paper" ||
			fill.source === "decision"
				? fill.source
				: "manual",
		exitReason: fill.exitReason,
		occurredAtIso: fill.occurredAt.toISOString(),
		variance:
			fill.varianceShares !== null ||
			fill.variancePrice !== null ||
			fill.slippageBps !== null
				? {
						sharesDelta: fill.varianceShares ?? 0,
						priceDelta: fill.variancePrice ?? "0",
						slippageBps: fill.slippageBps ?? 0,
						delaySeconds: fill.delaySeconds ?? 0,
						notionalDelta: fill.notionalDelta ?? "0",
					}
				: null,
		note: fill.note,
	};
}

/** Upper bound on points returned for one position chart; longer-held
 * positions are sampled evenly down to this many minute marks. */
const POSITION_PNL_MAX_POINTS = 1440;

const POSITION_PNL_BUCKET_MS: Record<CapitalPerformanceGranularity, number> = {
	minute: 60_000,
	hourly: 3_600_000,
	daily: 86_400_000,
};

/**
 * Collapse a minute mark series to hourly or daily buckets by keeping the last
 * mark in each bucket. Taking the last minute (rather than averaging) keeps the
 * point a real close with the share count and cost basis that applied at that
 * instant, so P/L never reflects a cost basis that did not exist yet.
 */
function bucketPositionPnlPoints(
	points: CapitalPositionPnlPoint[],
	granularity: CapitalPerformanceGranularity,
): CapitalPositionPnlPoint[] {
	if (granularity === "minute") return points;
	const bucketMs = POSITION_PNL_BUCKET_MS[granularity];
	const buckets = new Map<number, CapitalPositionPnlPoint>();
	for (const point of points) {
		const ts = new Date(point.capturedAtIso).getTime();
		if (!Number.isFinite(ts)) continue;
		buckets.set(Math.floor(ts / bucketMs), point);
	}
	return [...buckets.values()];
}

/** One position term for a stock, replayed from its fills. */
interface StockTerm {
	openedAt: Date;
	/** Null for the term that is still open. */
	closedAt: Date | null;
}

/** Splits one stock's fills (oldest first) into flat-to-flat position terms. */
function stockTerms(
	fills: ReadonlyArray<{ side: string; shares: number; occurredAt: Date }>,
): StockTerm[] {
	const terms: StockTerm[] = [];
	let held = 0;
	let openedAt: Date | null = null;
	for (const fill of fills) {
		if (fill.side === "buy") {
			if (held === 0) openedAt = fill.occurredAt;
			held += fill.shares;
		} else if (held > 0 && openedAt) {
			held = Math.max(0, held - fill.shares);
			if (held === 0) {
				terms.push({ openedAt, closedAt: fill.occurredAt });
				openedAt = null;
			}
		}
	}
	if (openedAt && held > 0) terms.push({ openedAt, closedAt: null });
	return terms;
}

/**
 * Minute-by-minute unrealized P/L for one position term.
 *
 * There is no per-position snapshot series to read, so the marks are rebuilt
 * from the stock's 1-minute candle closes: fills since the position opened
 * replay the held shares and average-cost basis exactly as
 * `applyCapitalFill` maintains them (buys add notional + fees, sells remove
 * cost at the average), and each minute's unrealized P/L is
 * `held shares × close − cost basis` at that point in the replay.
 *
 * The public view serves closed terms only, after the disclosure delay and
 * only when dollar figures are public. The desk view serves the open term
 * (falling back to the last closed one) with no filtering.
 */
async function buildPositionPnlHistory(
	book: CapitalBook,
	stockId: number,
	mode: "public" | "admin",
	granularity: CapitalPerformanceGranularity = "minute",
): Promise<CapitalPositionPnlHistory> {
	const stockMap = await loadStockNameMap();
	const stock = stockMap.get(stockId);
	const identity = {
		book,
		stockId,
		stockName: stock?.name ?? `Stock #${stockId}`,
		acronym: stock?.acronym ?? `#${stockId}`,
	};
	const deny = (warning: string): CapitalPositionPnlHistory => ({
		...identity,
		success: false,
		granularity,
		openedAtIso: null,
		entryPrice: null,
		averageCost: null,
		currentPrice: null,
		zExitPrice: null,
		zExitSigma: null,
		sampled: false,
		points: [],
		warnings: [warning],
	});
	const disclosure = mode === "public" ? await getPublicDisclosure(book) : null;
	if (disclosure && !disclosure.showDollars) {
		return deny("Detailed position P/L history is private.");
	}

	const fills = await db
		.select()
		.from(capitalFills)
		.where(and(eq(capitalFills.book, book), eq(capitalFills.stockId, stockId)))
		.orderBy(capitalFills.occurredAt, capitalFills.recordedAt);
	const terms = stockTerms(fills);
	const eligible = disclosure
		? terms.filter(
				(term) =>
					term.closedAt !== null &&
					(!disclosure.cutoff ||
						term.closedAt.getTime() <= disclosure.cutoff.getTime()),
			)
		: terms;
	const term =
		mode === "admin" && eligible[eligible.length - 1]?.closedAt === null
			? eligible[eligible.length - 1]
			: [...eligible]
					.reverse()
					.find((candidate) => candidate.closedAt !== null);
	if (!term) {
		return deny(
			mode === "public"
				? "This position is still open — history is published after it closes."
				: "No position for this stock.",
		);
	}
	const openedAt = term.openedAt;
	const closedAt = term.closedAt ?? new Date();
	const termFills = fills.filter(
		(fill) =>
			fill.occurredAt.getTime() >= openedAt.getTime() &&
			fill.occurredAt.getTime() <= closedAt.getTime(),
	);
	const entryPrice =
		termFills.find((fill) => fill.side === "buy")?.price ?? null;
	let buyCost = 0n;
	let buyShares = 0;
	for (const fill of termFills) {
		if (fill.side !== "buy") continue;
		buyCost += parseMoney(fill.notional) + parseMoney(fill.fees);
		buyShares += fill.shares;
	}
	const averageCost =
		buyShares > 0 ? formatMoney(buyCost / BigInt(buyShares)) : null;

	const candles = await db
		.select({
			bucketStart: capitalMarketCandles.bucketStart,
			close: capitalMarketCandles.close,
		})
		.from(capitalMarketCandles)
		.where(
			and(
				eq(capitalMarketCandles.stockId, stockId),
				eq(capitalMarketCandles.intervalMinutes, 1),
				gte(capitalMarketCandles.bucketStart, floorToUtcBucket(openedAt, 1)),
				lte(capitalMarketCandles.bucketStart, closedAt),
			),
		)
		.orderBy(capitalMarketCandles.bucketStart);

	let sharesHeld = 0;
	let costBasis = 0n;
	let fillIndex = 0;
	const points: CapitalPositionPnlPoint[] = [];
	for (const candle of candles) {
		const bucketEnd = candle.bucketStart.getTime() + 60_000;
		let nextFill = termFills[fillIndex];
		while (nextFill && nextFill.occurredAt.getTime() < bucketEnd) {
			const fill = nextFill;
			fillIndex += 1;
			nextFill = termFills[fillIndex];
			if (fill.side === "buy") {
				sharesHeld += fill.shares;
				costBasis += parseMoney(fill.notional) + parseMoney(fill.fees);
			} else if (sharesHeld > 0) {
				const sold = Math.min(fill.shares, sharesHeld);
				const removed =
					sold >= sharesHeld
						? costBasis
						: (costBasis * BigInt(sold)) / BigInt(sharesHeld);
				costBasis -= removed;
				sharesHeld -= sold;
				if (sharesHeld === 0) costBasis = 0n;
			}
		}
		if (sharesHeld <= 0) continue;
		const price = parseMoney(candle.close);
		const unrealized = price * BigInt(sharesHeld) - costBasis;
		points.push({
			capturedAtIso: candle.bucketStart.toISOString(),
			price: formatMoney(price),
			unrealizedPnl: formatMoney(unrealized),
			unrealizedPnlPct:
				costBasis > 0n
					? (moneyToNumber(unrealized) / moneyToNumber(costBasis)) * 100
					: null,
			shares: sharesHeld,
		});
	}

	// Every granularity covers the whole term — there is no 24-hour/30-day
	// window here because an open position is typically only days old.
	const bucketed = bucketPositionPnlPoints(points, granularity);
	const sampled = bucketed.length > POSITION_PNL_MAX_POINTS;
	let displayPoints = bucketed;
	if (sampled) {
		const stride = Math.ceil(bucketed.length / POSITION_PNL_MAX_POINTS);
		displayPoints = bucketed.filter((_, index) => index % stride === 0);
		const lastPoint = bucketed[bucketed.length - 1];
		if (lastPoint && displayPoints[displayPoints.length - 1] !== lastPoint) {
			displayPoints.push(lastPoint);
		}
	}

	const warnings: string[] = [];
	if (candles.length === 0) {
		warnings.push(
			"No minute prices have been recorded for this stock since the position opened.",
		);
	} else if (points[0]) {
		const firstAt = new Date(points[0].capturedAtIso).getTime();
		if (firstAt - openedAt.getTime() > 2 * 60_000) {
			warnings.push(
				`Minute history starts ${points[0].capturedAtIso} — earlier prices are no longer retained (1-minute candles are kept for 180 days).`,
			);
		}
	}

	// The z-score exit is not frozen on the buy: it moves with the rolling
	// 20-day mean and standard deviation. Recompute the current +exitSigma
	// price so the desk can see how far the position is from that exit.
	let zExitPrice: string | null = null;
	let zExitSigma: number | null = null;
	if (mode === "admin") {
		const config = await getCapitalConfig(book);
		if (config.signalMode === "reversal") {
			const [latest] = await db
				.select({ price: capitalMarketLatest.price })
				.from(capitalMarketLatest)
				.where(eq(capitalMarketLatest.stockId, stockId))
				.limit(1);
			const daily = await db
				.select({
					bucketStart: capitalMarketCandles.bucketStart,
					open: capitalMarketCandles.open,
					high: capitalMarketCandles.high,
					low: capitalMarketCandles.low,
					close: capitalMarketCandles.close,
					shares: capitalMarketCandles.shares,
				})
				.from(capitalMarketCandles)
				.where(
					and(
						eq(capitalMarketCandles.stockId, stockId),
						eq(capitalMarketCandles.intervalMinutes, 1_440),
					),
				)
				.orderBy(desc(capitalMarketCandles.bucketStart))
				.limit(20);
			const price = Number(
				latest?.price ??
					displayPoints[displayPoints.length - 1]?.price ??
					Number.NaN,
			);
			const sigma = config.reversalExitSigma;
			const features = computeFeatures({
				stockId,
				price,
				candles: daily.map((row) => ({
					timestamp: row.bucketStart.getTime() / 1000,
					open: Number(row.open),
					high: Number(row.high),
					low: Number(row.low),
					close: Number(row.close),
					shares: row.shares ?? null,
				})),
				regimeOn: true,
			});
			if (features && features.sd20 > 0) {
				const zExit = features.sma20 + sigma * features.sd20;
				if (Number.isFinite(zExit) && zExit > 0) {
					zExitPrice = formatMoney(parseMoney(zExit.toFixed(6)));
					zExitSigma = sigma;
				}
			}
		}
	}

	return {
		...identity,
		success: true,
		granularity,
		openedAtIso: openedAt.toISOString(),
		entryPrice,
		averageCost,
		currentPrice: displayPoints[displayPoints.length - 1]?.price ?? null,
		zExitPrice,
		zExitSigma,
		sampled,
		points: displayPoints,
		warnings,
	};
}

export function getCapitalPublicPositionPnlHistory(
	book: CapitalBook,
	stockId: number,
	granularity: CapitalPerformanceGranularity = "minute",
): Promise<CapitalPositionPnlHistory> {
	return buildPositionPnlHistory(book, stockId, "public", granularity);
}

export function getCapitalAdminPositionPnlHistory(
	book: CapitalBook,
	stockId: number,
	granularity: CapitalPerformanceGranularity = "minute",
): Promise<CapitalPositionPnlHistory> {
	return buildPositionPnlHistory(book, stockId, "admin", granularity);
}

/** NAV-per-unit series for the desk chart, at one granularity. */
export function getCapitalAdminPerformance(
	book: CapitalBook,
	granularity: CapitalPerformanceGranularity = "hourly",
): Promise<CapitalPerformancePoint[]> {
	return loadPerformance(
		book,
		granularity === "minute"
			? 1440
			: granularity === "hourly"
				? HOURLY_PERFORMANCE_LIMIT
				: 365,
		granularity,
	);
}

/**
 * Unit-price series for public surfaces (the stats card and embeds).
 *
 * Same rows and anchoring as the public page chart, with the AUM column
 * stripped defensively (like the public overview) so callers only ever see
 * rates and unit prices.
 */
export async function getCapitalPublicPerformance(
	book: CapitalBook,
	granularity: CapitalPerformanceGranularity = "daily",
): Promise<CapitalPerformancePoint[]> {
	const points = await loadPerformance(
		book,
		granularity === "minute"
			? 1440
			: granularity === "hourly"
				? HOURLY_PERFORMANCE_LIMIT
				: 365,
		granularity,
	);
	return points.map((point) => ({ ...point, aum: null }));
}

export async function getCapitalSummary(book: CapitalBook): Promise<{
	summary: CapitalSummary;
	stockMap: Map<number, { name: string; acronym: string }>;
}> {
	const bookRow = await db
		.select()
		.from(capitalBooks)
		.where(eq(capitalBooks.book, book))
		.limit(1);
	const { nav } = await loadNav(book);
	const [payouts, fees, investors, invested, firstEntry] = await Promise.all([
		sumLotPayouts(book),
		sumTransactionTypes(book, ["fee", "exit_fee"]),
		countInvestors(book),
		sumActivePrincipal(book),
		db
			.select({ at: capitalFills.occurredAt })
			.from(capitalFills)
			.where(and(eq(capitalFills.book, book), eq(capitalFills.side, "buy")))
			.orderBy(capitalFills.occurredAt)
			.limit(1),
	]);
	const stockMap = await loadStockNameMap();
	const start = bookRow[0]?.startedAt ?? new Date();
	// Track record starts with the first position actually opened, not when the
	// book row was created: a book can sit enabled for days before its first
	// entry, and those idle days are not days running.
	const firstEntryAt = firstEntry[0]?.at ?? null;
	const days = firstEntryAt
		? capitalDaysBetween(firstEntryAt, new Date())
		: null;
	// Inception is par ($1.00), not the first stored snapshot: the accounting
	// worker writes the daily row at 00:00 and overwrites it all day, so a new
	// book's first daily row is the first day's close.
	const totalReturnPct = navReturnFromParPct(nav.navPerUnit);
	// CAGR compounds the unit-price factor; the old card just multiplied the
	// return by 365/days, which overstates a multi-year track record.
	const cagrSinceInceptionPct =
		days !== null ? cagrFromParPct(nav.navPerUnit, days) : null;
	// Unit price is flow-insensitive, so its worst peak-to-trough decline is a
	// real drawdown of the strategy rather than an artefact of deposits.
	const dailyPerformance = await loadPerformance(book, 100_000, "daily");
	const unitPrices = dailyPerformance.map((point) =>
		moneyToNumber(parseMoney(point.navPerUnit)),
	);
	const maxDrawdown = maxDrawdownPct(unitPrices) ?? null;
	const sharpeSinceInception = sharpeFromValues(unitPrices);
	const calmarSinceInception =
		cagrSinceInceptionPct !== null && maxDrawdown !== null && maxDrawdown > 0
			? cagrSinceInceptionPct / maxDrawdown
			: null;
	const [openIssues] = await db
		.select({ total: sql<number>`COUNT(*)` })
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, book),
				eq(capitalReconciliationIssues.status, "open"),
			),
		);

	return {
		summary: {
			book,
			displayName: bookRow[0]?.displayName ?? "Blasted Stocks",
			asOfIso: new Date().toISOString(),
			inceptionIso: iso(start),
			daysRunning: days,
			aum: formatMoney(nav.totalValue),
			positionsValue: formatMoney(nav.positionsValue),
			navPerUnit: formatNavPerUnit(nav.navPerUnit),
			unitsOutstanding: formatUnits(nav.units),
			investedCapital: invested,
			cash: formatMoney(nav.cash),
			totalReturnPct,
			sinceInceptionReturnPct: totalReturnPct,
			cagrSinceInceptionPct,
			maxDrawdownPct: maxDrawdown,
			sharpeSinceInception,
			calmarSinceInception,
			cumulativePayouts: payouts,
			cumulativeFees: fees,
			investorCount: investors,
			openIssueCount: Number(openIssues?.total ?? 0),
		},
		stockMap,
	};
}

export async function getCapitalPublicOverview(
	book: CapitalBook = "live",
	granularity: CapitalPerformanceGranularity = "daily",
): Promise<CapitalPublicOverview> {
	const config = await getCapitalConfig(book);
	const disclosure = await getPublicDisclosure(book);
	const showDollars = disclosure.showDollars;
	const { summary, stockMap } = await getCapitalSummary(book);
	const { nav } = await loadNav(book);
	const [performance, closedBook, investors] = await Promise.all([
		loadPerformance(
			book,
			granularity === "minute"
				? 1440
				: granularity === "hourly"
					? HOURLY_PERFORMANCE_LIMIT
					: 365,
			granularity,
		),
		loadPublicClosedBook(book, stockMap, disclosure.cutoff, showDollars),
		loadPublicInvestors(book, nav, showDollars),
	]);

	return {
		success: true,
		summary: {
			...summary,
			aum: showDollars ? summary.aum : "0",
			// Cash and deployed capital are components of AUM; hide them with it.
			positionsValue: showDollars ? summary.positionsValue : "0",
			cash: showDollars ? summary.cash : "0",
			investedCapital: showDollars ? summary.investedCapital : "0",
			// Units × unit price would reconstruct AUM, so hide the unit count too.
			unitsOutstanding: showDollars ? summary.unitsOutstanding : "0",
			cumulativePayouts: showDollars ? summary.cumulativePayouts : "0",
			cumulativeFees: showDollars ? summary.cumulativeFees : "0",
		},
		flags: {
			showAum: showDollars,
			showTrades: true,
			// Open positions are never public: only completed trades are listed.
			showHoldings: false,
			showFees: showDollars,
			showDollarFigures: showDollars,
			positionDelayHours: disclosure.delayHours,
		},
		// NAV history is a rate series; its AUM column is not.
		performance: showDollars
			? performance
			: performance.map((point) => ({ ...point, aum: null })),
		// Open positions are never public: only completed trades are listed.
		holdings: [] as CapitalPublicHolding[],
		closedPositions: closedBook.closedPositions,
		investors,
		trades: closedBook.trades.slice(0, CAPITAL_TRADES_PAGE_SIZE),
		tradesTotal: closedBook.tradesTotal,
		feeSchedule: [
			{ frequency: "daily", label: "Daily", feeBps: config.feeRateDailyBps },
			{ frequency: "weekly", label: "Weekly", feeBps: config.feeRateWeeklyBps },
			{
				frequency: "monthly",
				label: "Monthly",
				feeBps: config.feeRateMonthlyBps,
			},
		],
		withdrawalPerformanceFeeBps: config.withdrawalPerformanceFeeBps,
		warnings:
			book === "paper"
				? ["Simulated paper results — no real funds are managed in this book."]
				: config.liveEnabled
					? []
					: ["The live book is not enabled yet."],
	};
}

function toContactView(
	contact: typeof capitalInvestorContacts.$inferSelect,
): CapitalContactView {
	return {
		id: contact.id,
		tornId: contact.tornId,
		discordId: contact.discordId,
		name: contact.name,
	};
}

function toInvestorView(
	investor: typeof capitalInvestors.$inferSelect,
	contacts: Array<typeof capitalInvestorContacts.$inferSelect>,
): CapitalInvestorView {
	return {
		id: investor.id,
		book: investor.book as CapitalBook,
		kind:
			investor.kind === "faction" ||
			investor.kind === "operator" ||
			investor.kind === "test"
				? investor.kind
				: "user",
		displayName: investor.displayName,
		frequency:
			investor.frequency === "daily" ||
			investor.frequency === "weekly" ||
			investor.frequency === "monthly"
				? investor.frequency
				: "weekly",
		payoutMode: investor.payoutMode === "reinvest" ? "reinvest" : "cash",
		tornId: investor.tornId,
		factionId: investor.factionId,
		status: investor.status,
		contacts: contacts.map(toContactView),
	};
}

export async function getInvestorPortfolio(
	book: CapitalBook,
	investorId: string,
	shared?: {
		navPerUnit: bigint;
		totalValue: bigint;
		units: bigint;
		performance: CapitalPerformancePoint[];
	},
): Promise<CapitalInvestorPortfolio> {
	const [investor] = await db
		.select()
		.from(capitalInvestors)
		.where(
			and(eq(capitalInvestors.book, book), eq(capitalInvestors.id, investorId)),
		)
		.limit(1);
	if (!investor) {
		return {
			success: false,
			investor: null,
			totals: null,
			lots: [],
			payouts: [],
			withdrawals: [],
			performance: [],
			warnings: ["Investor not found."],
			portfolios: [],
		};
	}

	const contacts = await db
		.select()
		.from(capitalInvestorContacts)
		.where(eq(capitalInvestorContacts.investorId, investorId));
	const lots = await db
		.select()
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, book),
				eq(capitalInvestments.investorId, investorId),
			),
		)
		.orderBy(desc(capitalInvestments.openedAt));
	const payoutRows = await db
		.select()
		.from(capitalPayoutObligations)
		.where(
			and(
				eq(capitalPayoutObligations.book, book),
				eq(capitalPayoutObligations.investorId, investorId),
			),
		)
		.orderBy(desc(capitalPayoutObligations.dueAt));
	const withdrawalRows = await db
		.select()
		.from(capitalWithdrawalRequests)
		.where(
			and(
				eq(capitalWithdrawalRequests.book, book),
				eq(capitalWithdrawalRequests.investorId, investorId),
			),
		)
		.orderBy(desc(capitalWithdrawalRequests.requestedAt));

	const nav = shared ?? (await loadNav(book)).nav;
	const now = new Date();
	const flowsByLot = await loadLotXirrFlows(lots, nav, now);
	const investorView = toInvestorView(investor, contacts);
	const lotViews: CapitalLotView[] = lots.map((lot) => {
		const principal = parseMoney(lot.principal);
		const units = parseUnits(lot.units);
		const metrics = computeInvestorMetrics({
			principal,
			units,
			navPerUnit: nav.navPerUnit,
			fundValue: nav.totalValue,
			fundUnits: nav.units,
			cumulativePayouts: parseMoney(lot.cumulativePayouts),
			cumulativeFees: parseMoney(lot.cumulativeFees),
			openedAt: lot.openedAt,
			now,
			cashFlows: flowsByLot.get(lot.id),
		});
		return {
			id: lot.id,
			book,
			status: lot.status === "closed" ? "closed" : "active",
			frequency:
				lot.frequency === "daily" ||
				lot.frequency === "weekly" ||
				lot.frequency === "monthly"
					? lot.frequency
					: "monthly",
			payoutMode: lot.payoutMode === "reinvest" ? "reinvest" : "cash",
			principal: lot.principal,
			units: lot.units,
			navAtDeposit: formatNavPerUnit(parseMoney(lot.navAtDeposit)),
			highWaterNav: formatNavPerUnit(parseMoney(lot.highWaterNav)),
			currentValue: formatMoney(metrics.currentValue),
			profit: formatMoney(metrics.currentValue - principal),
			totalProfit: formatMoney(metrics.totalProfit),
			returnPct: metrics.totalReturnPct,
			simpleAnnualizedPct: metrics.simpleAnnualizedPct,
			xirrPct: metrics.xirrPct,
			daysInvested: metrics.daysInvested,
			cumulativePayouts: lot.cumulativePayouts,
			cumulativeFees: lot.cumulativeFees,
			openedAtIso: lot.openedAt.toISOString(),
			lastPayoutAtIso: iso(lot.lastPayoutAt),
			nextPayoutAtIso: iso(lot.nextPayoutAt),
		};
	});

	const active = lotViews.filter((lot) => lot.status === "active");
	const principal = active.reduce(
		(total, lot) => total + parseMoney(lot.principal),
		0n,
	);
	const currentValue = active.reduce(
		(total, lot) => total + parseMoney(lot.currentValue),
		0n,
	);
	const payoutsTotal = active.reduce(
		(total, lot) => total + parseMoney(lot.cumulativePayouts),
		0n,
	);
	const feesTotal = active.reduce(
		(total, lot) => total + parseMoney(lot.cumulativeFees),
		0n,
	);
	const totalProfit = currentValue - principal + payoutsTotal;
	const firstOpened = active
		.map((lot) => new Date(lot.openedAtIso).getTime())
		.sort((a, b) => a - b)[0];
	const days = firstOpened
		? daysBetween(new Date(firstOpened), new Date())
		: null;
	const totalReturnPct =
		principal > 0n
			? (moneyToNumber(totalProfit) / moneyToNumber(principal)) * 100
			: null;
	const activeIds = new Set(active.map((lot) => lot.id));
	const totalsFlows = lots
		.filter((lot) => activeIds.has(lot.id))
		.flatMap((lot) => flowsByLot.get(lot.id) ?? []);

	const payoutViews: CapitalPayoutView[] = payoutRows.map((payout) => ({
		id: payout.id,
		book,
		investmentId: payout.investmentId,
		investorId: payout.investorId,
		investorName: investor.displayName,
		frequency:
			payout.frequency === "daily" ||
			payout.frequency === "weekly" ||
			payout.frequency === "monthly"
				? payout.frequency
				: "monthly",
		periodStartIso: payout.periodStart.toISOString(),
		periodEndIso: payout.periodEnd.toISOString(),
		dueAtIso: payout.dueAt.toISOString(),
		grossAmount: payout.grossAmount,
		feeAmount: payout.feeAmount,
		roundingAmount: payout.roundingAmount,
		netAmount: payout.netAmount,
		paidAmount: payout.paidAmount,
		remainingAmount: payout.remainingAmount,
		status:
			payout.status === "paid" ||
			payout.status === "partially_paid" ||
			payout.status === "unfunded" ||
			payout.status === "skipped_no_profit" ||
			payout.status === "cancelled" ||
			payout.status === "scheduled"
				? payout.status
				: "due",
		paidAtIso: iso(payout.paidAt),
		paymentReference: payout.paymentReference,
	}));

	const withdrawalViews: CapitalWithdrawalView[] = withdrawalRows.map(
		(request) => ({
			id: request.id,
			book,
			investmentId: request.investmentId,
			investorId: request.investorId,
			investorName: investor.displayName,
			requestedAmount: request.requestedAmount,
			unitsToRedeem: request.unitsToRedeem,
			grossValue: request.grossValue,
			principalBasis: request.principalBasis,
			profitAmount: request.profitAmount,
			lossAmount: request.lossAmount,
			performanceFee: request.performanceFee,
			exitFee: request.exitFee,
			roundingAmount: request.roundingAmount,
			netAmount: request.netAmount,
			// Investor-facing: the liquidity queue is an internal operator detail.
			liquidityWarning: null,
			status:
				request.status === "requested" ||
				request.status === "quoted" ||
				request.status === "approved" ||
				request.status === "queued_liquidity" ||
				request.status === "paid" ||
				request.status === "rejected" ||
				request.status === "cancelled"
					? request.status
					: "requested",
			requestedAtIso: request.requestedAt.toISOString(),
			quotedAtIso: iso(request.quotedAt),
			approvedAtIso: iso(request.approvedAt),
			paidAtIso: iso(request.paidAt),
			referenceCode: request.referenceCode,
			note: request.note,
		}),
	);

	return {
		success: true,
		investor: investorView,
		totals: {
			principal: formatMoney(principal),
			currentValue: formatMoney(currentValue),
			totalProfit: formatMoney(totalProfit),
			totalReturnPct,
			simpleAnnualizedPct:
				totalReturnPct !== null && days && days >= 1
					? totalReturnPct * (365 / days)
					: null,
			xirrPct: computeXirr(totalsFlows),
			daysInvested: days && days > 0 ? days : null,
			cumulativePayouts: formatMoney(payoutsTotal),
			cumulativeFees: formatMoney(feesTotal),
			activeLots: active.length,
		},
		lots: lotViews,
		payouts: payoutViews,
		withdrawals: withdrawalViews,
		performance: shared?.performance ?? (await loadPerformance(book, 90)),
		warnings: [],
		portfolios: [],
	};
}

/**
 * Builds the multi-portfolio view: every investor linked to the signed-in
 * account, personal first. NAV and the fund performance line are fund-wide,
 * so they are loaded once and shared across the entries.
 */
export async function getInvestorPortfolios(
	book: CapitalBook,
	linked: Array<{ investorId: string; role: CapitalAccessRole }>,
): Promise<CapitalInvestorPortfolio> {
	if (linked.length === 0) {
		return {
			success: true,
			investor: null,
			totals: null,
			lots: [],
			payouts: [],
			withdrawals: [],
			performance: await loadPerformance(book, 90),
			warnings: ["No active investment is linked to this account."],
			portfolios: [],
		};
	}

	const { nav } = await loadNav(book);
	const performance = await loadPerformance(book, 90);
	const shared = {
		navPerUnit: nav.navPerUnit,
		totalValue: nav.totalValue,
		units: nav.units,
		performance,
	};
	const results = await Promise.all(
		linked.map(async (entry) => ({
			role: entry.role,
			portfolio: await getInvestorPortfolio(book, entry.investorId, shared),
		})),
	);
	const entries: CapitalPortfolioEntry[] = [];
	for (const result of results) {
		if (!result.portfolio.investor) continue;
		entries.push({
			investor: result.portfolio.investor,
			role: result.role,
			totals: result.portfolio.totals,
			lots: result.portfolio.lots,
			payouts: result.portfolio.payouts,
			withdrawals: result.portfolio.withdrawals,
			warnings: result.portfolio.warnings,
		});
	}
	const primary = results[0]?.portfolio;
	const warnings = entries.length
		? (primary?.warnings ?? [])
		: ["No active investment is linked to this account."];
	return {
		success: true,
		investor: primary?.investor ?? null,
		totals: primary?.totals ?? null,
		lots: primary?.lots ?? [],
		payouts: primary?.payouts ?? [],
		withdrawals: primary?.withdrawals ?? [],
		performance,
		warnings,
		portfolios: entries,
	};
}

export async function findInvestorByTornId(
	book: CapitalBook,
	tornId: number,
): Promise<string | null> {
	const [row] = await db
		.select({ id: capitalInvestors.id })
		.from(capitalInvestors)
		.where(
			and(eq(capitalInvestors.book, book), eq(capitalInvestors.tornId, tornId)),
		)
		.limit(1);
	return row?.id ?? null;
}

export async function createInvestor(input: {
	book: CapitalBook;
	kind: string;
	/** Required for live investors; optional for paper test investors. */
	tornId?: number | null;
	factionId?: number | null;
	displayName: string;
	frequency: "daily" | "weekly" | "monthly";
	payoutMode: "cash" | "reinvest";
	actor: string | null;
}): Promise<CapitalInvestorView> {
	const [investor] = await db
		.insert(capitalInvestors)
		.values({
			book: input.book,
			kind: input.kind,
			tornId: input.tornId ?? null,
			factionId: input.factionId ?? null,
			displayName: input.displayName,
			frequency: input.frequency,
			payoutMode: input.payoutMode,
			createdBy: input.actor,
		})
		.returning();
	if (!investor) throw new Error("Failed to create investor.");
	return toInvestorView(investor, []);
}

export async function updateInvestor(input: {
	book: CapitalBook;
	investorId: string;
	displayName?: string;
	frequency?: "daily" | "weekly" | "monthly";
	payoutMode?: "cash" | "reinvest";
	status?: string;
}): Promise<CapitalInvestorView> {
	return db.transaction(async (tx) => {
		const [investor] = await tx
			.update(capitalInvestors)
			.set({
				...(input.displayName === undefined
					? {}
					: { displayName: input.displayName }),
				...(input.frequency === undefined
					? {}
					: { frequency: input.frequency }),
				...(input.payoutMode === undefined
					? {}
					: { payoutMode: input.payoutMode }),
				...(input.status === undefined ? {} : { status: input.status }),
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(capitalInvestors.book, input.book),
					eq(capitalInvestors.id, input.investorId),
				),
			)
			.returning();
		if (!investor) throw new Error("Investor not found.");

		// Payout mode applies immediately to the investor's active lots. Cadence
		// is different: the cadence in force when a period began governs that
		// period's payout, both its schedule and its fee rate. Changing the
		// investor's cadence therefore only sets the cadence for future periods;
		// the accounting worker moves each lot to the investor's current cadence
		// when its current period settles. That stops profit accrued under one
		// cadence from being settled at another cadence's rate.
		if (input.payoutMode !== undefined) {
			await tx
				.update(capitalInvestments)
				.set({ payoutMode: input.payoutMode, updatedAt: new Date() })
				.where(
					and(
						eq(capitalInvestments.book, input.book),
						eq(capitalInvestments.investorId, input.investorId),
						eq(capitalInvestments.status, "active"),
					),
				);
		}

		const contacts = await tx
			.select()
			.from(capitalInvestorContacts)
			.where(eq(capitalInvestorContacts.investorId, investor.id));
		return toInvestorView(investor, contacts);
	});
}

export async function addInvestorContact(input: {
	book: CapitalBook;
	investorId: string;
	tornId?: number | null;
	discordId?: string | null;
	name?: string | null;
}): Promise<CapitalContactView> {
	const [contact] = await db
		.insert(capitalInvestorContacts)
		.values({
			book: input.book,
			investorId: input.investorId,
			tornId: input.tornId ?? null,
			discordId: input.discordId ?? null,
			name: input.name ?? null,
		})
		.returning();
	if (!contact) throw new Error("Failed to add contact.");
	return toContactView(contact);
}

export async function createDepositLot(input: {
	book: CapitalBook;
	investorId: string;
	amount: string;
	occurredAt: Date;
	actor: string | null;
	note?: string | null;
}): Promise<{ investmentId: string; navPerUnit: string }> {
	const amount = parseMoney(input.amount);
	if (amount <= 0n) throw new Error("Deposit amount must be positive.");

	return withCapitalTransaction(input.book, async (tx, state) => {
		const [investor] = await tx
			.select()
			.from(capitalInvestors)
			.where(
				and(
					eq(capitalInvestors.book, input.book),
					eq(capitalInvestors.id, input.investorId),
				),
			)
			.limit(1);
		if (!investor) throw new Error("Investor not found.");
		if (input.book === "live") {
			const [priorLot] = await tx
				.select({ id: capitalInvestments.id })
				.from(capitalInvestments)
				.where(
					and(
						eq(capitalInvestments.book, input.book),
						eq(capitalInvestments.investorId, input.investorId),
					),
				)
				.limit(1);
			const isOperator = investor.kind === "operator";
			// There is no dated entry gate: the desk records deposits at any
			// time, including a new investor's first.
			const minimumError = depositMinimumError({
				amount,
				hasPriorLot: Boolean(priorLot),
				isOperator,
			});
			if (minimumError) throw new CapitalServiceError(minimumError, 400);
		}
		const frequency =
			investor.frequency === "daily" ||
			investor.frequency === "weekly" ||
			investor.frequency === "monthly"
				? investor.frequency
				: "weekly";
		const payoutMode = investor.payoutMode === "reinvest" ? "reinvest" : "cash";

		const nav = computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		const deposit = computeDeposit(amount, nav.navPerUnit);
		const nextPayout = nextEligiblePayoutAt(
			input.occurredAt,
			frequency,
			new Date(),
		);
		const [investment] = await tx
			.insert(capitalInvestments)
			.values({
				book: input.book,
				investorId: input.investorId,
				frequency,
				payoutMode,
				principal: formatMoney(deposit.principal),
				units: formatUnits(deposit.unitsIssued),
				navAtDeposit: formatMoney(deposit.navPerUnit),
				highWaterNav: formatMoney(deposit.highWaterNav),
				openedAt: input.occurredAt,
				nextPayoutAt: nextPayout,
				createdBy: input.actor,
				note: input.note ?? null,
			})
			.returning();
		if (!investment) throw new Error("Failed to create investment lot.");

		await tx.insert(capitalTransactions).values({
			book: input.book,
			type: "deposit",
			investorId: input.investorId,
			investmentId: investment.id,
			amount: formatMoney(deposit.principal),
			units: formatUnits(deposit.unitsIssued),
			navPerUnit: formatMoney(deposit.navPerUnit),
			source: "manual",
			occurredAt: input.occurredAt,
			recordedBy: input.actor,
			note: input.note ?? null,
		});

		// Record the deposit time in worker state to delay entry recommendations.
		// Same transaction, so a rolled-back deposit never pauses the engine.
		await recordCapitalDeposit(tx, input.book, input.occurredAt);

		return {
			investmentId: investment.id,
			navPerUnit: formatNavPerUnit(deposit.navPerUnit),
		};
	});
}

export async function payPayout(input: {
	book: CapitalBook;
	obligationId: string;
	amount?: string | null;
	idempotencyKey: string;
	actor: string | null;
	note?: string | null;
}): Promise<CapitalPayoutView> {
	const result = await withCapitalTransaction(input.book, async (tx, state) => {
		const [obligation] = await tx
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.id, input.obligationId),
					eq(capitalPayoutObligations.book, input.book),
				),
			)
			.limit(1);
		if (!obligation) throw new Error("Payout obligation not found.");
		if (obligation.status === "paid" || obligation.status === "cancelled") {
			return obligation;
		}
		if (
			input.idempotencyKey &&
			obligation.idempotencyKey === input.idempotencyKey
		) {
			return obligation;
		}

		const [investment] = await tx
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, obligation.investmentId))
			.limit(1);
		if (!investment) throw new Error("Investment lot not found.");
		const [payoutInvestor] = await tx
			.select({
				kind: capitalInvestors.kind,
				frequency: capitalInvestors.frequency,
			})
			.from(capitalInvestors)
			.where(eq(capitalInvestors.id, obligation.investorId))
			.limit(1);
		// Operator payouts are fee-free: the operator owns the fund, so a fee
		// would only be reinvested back into the same investor.
		const feeWaived = payoutInvestor?.kind === "operator";

		const gross = parseMoney(obligation.grossAmount);
		const fee = parseMoney(obligation.feeAmount);
		const rounding = parseMoney(obligation.roundingAmount);
		const remaining = parseMoney(obligation.remainingAmount);
		const requested = input.amount ? parseMoney(input.amount) : remaining;
		const payGross = maxMoney(
			0n,
			requested < remaining ? requested : remaining,
		);
		if (payGross <= 0n) throw new Error("Payout amount must be positive.");

		const feePaid = feeWaived ? 0n : divideRound(fee * payGross, gross);
		const roundingPaid = divideRound(rounding * payGross, gross);
		const netPaid = payGross - feePaid - roundingPaid;

		const nav = computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		// Leave the sub-dollar remainder invested in this lot: redeem units for
		// the cash+fee actually leaving and carry the rest to the next payout.
		const unitsRedeemed = unitsForRedemption(
			payGross - roundingPaid,
			nav.navPerUnit,
		);
		const units = parseUnits(investment.units);
		const redeemed = unitsRedeemed > units ? units : unitsRedeemed;
		const newUnits = units - redeemed;
		const fullyPaid = payGross >= remaining;
		const now = new Date();
		const nextFrequency =
			payoutInvestor?.frequency === "daily" ||
			payoutInvestor?.frequency === "weekly" ||
			payoutInvestor?.frequency === "monthly"
				? payoutInvestor.frequency
				: investment.frequency === "daily" ||
					  investment.frequency === "weekly" ||
					  investment.frequency === "monthly"
					? investment.frequency
					: "monthly";

		await tx
			.update(capitalInvestments)
			.set({
				units: formatUnits(newUnits),
				roundingCarry: fullyPaid
					? formatMoney(rounding)
					: investment.roundingCarry,
				cumulativePayouts: formatMoney(
					parseMoney(investment.cumulativePayouts) + netPaid,
				),
				cumulativeFees: formatMoney(
					parseMoney(investment.cumulativeFees) + feePaid,
				),
				highWaterNav: fullyPaid
					? obligation.navAtCreation
					: investment.highWaterNav,
				lastPayoutAt: fullyPaid ? now : investment.lastPayoutAt,
				frequency: fullyPaid ? nextFrequency : investment.frequency,
				nextPayoutAt: fullyPaid
					? nextEligiblePayoutAt(now, nextFrequency)
					: investment.nextPayoutAt,
				updatedAt: now,
			})
			.where(eq(capitalInvestments.id, investment.id));

		await tx.insert(capitalTransactions).values({
			book: input.book,
			type: "payout",
			investorId: obligation.investorId,
			investmentId: investment.id,
			payoutId: obligation.id,
			amount: formatMoney(-netPaid),
			units: formatUnits(-redeemed),
			source: "manual",
			occurredAt: now,
			recordedBy: input.actor,
			note: input.note ?? null,
		});
		if (feePaid > 0n) {
			await tx.insert(capitalTransactions).values({
				book: input.book,
				type: "fee",
				investorId: obligation.investorId,
				investmentId: investment.id,
				payoutId: obligation.id,
				amount: formatMoney(-feePaid),
				source: "manual",
				occurredAt: now,
				recordedBy: input.actor,
				note: "Performance fee.",
			});
		}
		if (feePaid > 0n) {
			const feeDeposit = computeDeposit(feePaid, nav.navPerUnit);
			await creditCapitalFeeToOperator(tx, {
				book: input.book,
				amount: formatMoney(feePaid),
				units: formatUnits(feeDeposit.unitsIssued),
				navPerUnit: formatMoney(feeDeposit.navPerUnit),
				occurredAt: now,
				source: "manual",
				recordedBy: input.actor,
				metadata: { payoutId: obligation.id, kind: "performance_fee" },
			});
		}

		const newPaid = parseMoney(obligation.paidAmount) + payGross;
		const newRemaining = remaining - payGross;
		const [updated] = await tx
			.update(capitalPayoutObligations)
			.set({
				paidAmount: formatMoney(newPaid),
				remainingAmount: formatMoney(newRemaining),
				status: newRemaining <= 0n ? "paid" : "partially_paid",
				paidAt: newRemaining <= 0n ? now : obligation.paidAt,
				paidBy: input.actor,
				idempotencyKey: input.idempotencyKey,
				updatedAt: now,
			})
			.where(eq(capitalPayoutObligations.id, obligation.id))
			.returning();
		if (!updated) throw new Error("Failed to update payout obligation.");
		return updated;
	});

	const investor = await db
		.select()
		.from(capitalInvestors)
		.where(eq(capitalInvestors.id, result.investorId))
		.limit(1);
	return {
		id: result.id,
		book: input.book,
		investmentId: result.investmentId,
		investorId: result.investorId,
		investorName: investor[0]?.displayName ?? "Investor",
		frequency:
			result.frequency === "daily" ||
			result.frequency === "weekly" ||
			result.frequency === "monthly"
				? result.frequency
				: "monthly",
		periodStartIso: result.periodStart.toISOString(),
		periodEndIso: result.periodEnd.toISOString(),
		dueAtIso: result.dueAt.toISOString(),
		grossAmount: result.grossAmount,
		feeAmount: result.feeAmount,
		roundingAmount: result.roundingAmount,
		netAmount: result.netAmount,
		paidAmount: result.paidAmount,
		remainingAmount: result.remainingAmount,
		status:
			result.status === "paid" ||
			result.status === "partially_paid" ||
			result.status === "unfunded" ||
			result.status === "skipped_no_profit" ||
			result.status === "cancelled" ||
			result.status === "scheduled"
				? result.status
				: "due",
		paidAtIso: iso(result.paidAt),
		paymentReference: result.paymentReference,
	};
}

/** A withdrawal quote is locked for this long; the request consumes it. */
export const CAPITAL_WITHDRAWAL_QUOTE_TTL_MINUTES = 15;
const WITHDRAWAL_QUOTE_TTL_MS = CAPITAL_WITHDRAWAL_QUOTE_TTL_MINUTES * 60_000;

export async function createWithdrawalQuote(input: {
	book: CapitalBook;
	investmentId: string;
	requestedAmount?: string | null;
	now?: Date;
}): Promise<CapitalWithdrawalQuote> {
	const now = input.now ?? new Date();
	const [investment] = await db
		.select()
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, input.book),
				eq(capitalInvestments.id, input.investmentId),
			),
		)
		.limit(1);
	if (!investment) {
		throw new CapitalServiceError("Investment lot not found.", 404);
	}
	if (investment.status !== "active") {
		throw new CapitalServiceError("Lot is not active.", 400);
	}

	const [investor] = await db
		.select({ kind: capitalInvestors.kind })
		.from(capitalInvestors)
		.where(eq(capitalInvestors.id, investment.investorId))
		.limit(1);
	const isOperator = investor?.kind === "operator";

	const config = await getCapitalConfig(input.book);
	const { nav } = await loadNav(input.book);
	const units = parseUnits(investment.units);
	const fullValue = valueOfUnits(nav.navPerUnit, units);
	if (input.requestedAmount !== null && input.requestedAmount !== undefined) {
		const requested = parseMoney(input.requestedAmount);
		if (requested <= 0n) {
			throw new CapitalServiceError(
				"Withdrawal amount must be greater than zero.",
			);
		}
		if (requested > fullValue) {
			throw new CapitalServiceError(
				`Withdrawal amount exceeds this lot's available value of $${moneyToNumber(
					fullValue,
				).toLocaleString("en-US", {
					minimumFractionDigits: 2,
					maximumFractionDigits: 2,
				})}.`,
			);
		}
	}

	const quote = computeWithdrawal({
		navPerUnit: nav.navPerUnit,
		units,
		principal: parseMoney(investment.principal),
		requestedAmount: input.requestedAmount ?? null,
		// The operator owns the fund: its own withdrawal never pays itself a
		// performance or exit fee.
		performanceFeeEnabled:
			!isOperator && config.withdrawalPerformanceFeeEnabled,
		// Withdrawals use one flat performance fee on the profit portion,
		// independent of the lot's scheduled-payout cadence.
		feeBps: config.withdrawalPerformanceFeeBps,
		exitFeeBps: isOperator ? 0 : config.withdrawalExitFeeBps,
	});

	const liquidityWarning =
		quote.grossValue > parseMoney((await getCapitalState(input.book)).cash)
			? "Cash is currently short of this withdrawal; the capital engine will queue the least-painful position sales to fund it."
			: null;
	const validUntil = new Date(now.getTime() + WITHDRAWAL_QUOTE_TTL_MS);
	const [stored] = await db
		.insert(capitalWithdrawalQuotes)
		.values({
			book: input.book,
			investmentId: investment.id,
			investorId: investment.investorId,
			requestedAmount: formatMoney(
				input.requestedAmount
					? parseMoney(input.requestedAmount)
					: quote.grossValue,
			),
			unitsToRedeem: formatUnits(quote.unitsToRedeem),
			grossValue: formatMoney(quote.grossValue),
			principalBasis: formatMoney(quote.principalBasis),
			profitAmount: formatMoney(quote.profit),
			lossAmount: formatMoney(quote.loss),
			performanceFee: formatMoney(quote.performanceFee),
			exitFee: formatMoney(quote.exitFee),
			roundingAmount: formatMoney(quote.rounding),
			netAmount: formatMoney(quote.net),
			liquidityWarning,
			validUntil,
			createdAt: now,
		})
		.returning();
	if (!stored) throw new Error("Failed to store withdrawal quote.");

	return {
		success: true,
		quoteId: stored.id,
		investmentId: investment.id,
		requestedAmount: formatMoney(
			input.requestedAmount
				? parseMoney(input.requestedAmount)
				: quote.grossValue,
		),
		unitsToRedeem: formatUnits(quote.unitsToRedeem),
		grossValue: formatMoney(quote.grossValue),
		principalBasis: formatMoney(quote.principalBasis),
		profitAmount: formatMoney(quote.profit),
		lossAmount: formatMoney(quote.loss),
		performanceFee: formatMoney(quote.performanceFee),
		exitFee: formatMoney(quote.exitFee),
		roundingAmount: formatMoney(quote.rounding),
		netAmount: formatMoney(quote.net),
		liquidityWarning,
		validUntilIso: stored.validUntil.toISOString(),
	};
}

export async function createWithdrawalRequest(input: {
	book: CapitalBook;
	quoteId: string;
	investmentId?: string | null;
	actor: string | null;
	now?: Date;
}): Promise<CapitalWithdrawalView> {
	const now = input.now ?? new Date();
	const [quote] = await db
		.select()
		.from(capitalWithdrawalQuotes)
		.where(
			and(
				eq(capitalWithdrawalQuotes.book, input.book),
				eq(capitalWithdrawalQuotes.id, input.quoteId),
			),
		)
		.limit(1);
	if (!quote) {
		throw new CapitalServiceError(
			"Withdrawal quote not found. Get a fresh quote.",
			404,
		);
	}
	if (input.investmentId && input.investmentId !== quote.investmentId) {
		throw new CapitalServiceError(
			"That quote is for a different lot. Get a fresh quote.",
			400,
		);
	}
	if (quote.consumedAt) {
		throw new CapitalServiceError(
			"This withdrawal quote has already been used. Get a fresh quote.",
			409,
		);
	}
	if (quote.validUntil.getTime() <= now.getTime()) {
		throw new CapitalServiceError(
			"This withdrawal quote has expired. Get a fresh quote.",
			409,
		);
	}

	const [investment] = await db
		.select({
			status: capitalInvestments.status,
			units: capitalInvestments.units,
		})
		.from(capitalInvestments)
		.where(eq(capitalInvestments.id, quote.investmentId))
		.limit(1);
	if (!investment || investment.status !== "active") {
		throw new CapitalServiceError(
			"This lot changed since the quote was issued. Get a fresh quote.",
			409,
		);
	}
	if (parseUnits(investment.units) < parseUnits(quote.unitsToRedeem)) {
		throw new CapitalServiceError(
			"This lot changed since the quote was issued. Get a fresh quote.",
			409,
		);
	}

	const request = await db.transaction(async (tx) => {
		const [claimed] = await tx
			.update(capitalWithdrawalQuotes)
			.set({ consumedAt: now })
			.where(
				and(
					eq(capitalWithdrawalQuotes.id, quote.id),
					isNull(capitalWithdrawalQuotes.consumedAt),
				),
			)
			.returning({ id: capitalWithdrawalQuotes.id });
		if (!claimed) {
			throw new CapitalServiceError(
				"This withdrawal quote has already been used. Get a fresh quote.",
				409,
			);
		}
		const [created] = await tx
			.insert(capitalWithdrawalRequests)
			.values({
				book: input.book,
				investmentId: quote.investmentId,
				investorId: quote.investorId,
				requestedAmount: quote.requestedAmount,
				unitsToRedeem: quote.unitsToRedeem,
				grossValue: quote.grossValue,
				principalBasis: quote.principalBasis,
				profitAmount: quote.profitAmount,
				lossAmount: quote.lossAmount,
				performanceFee: quote.performanceFee,
				exitFee: quote.exitFee,
				roundingAmount: quote.roundingAmount,
				netAmount: quote.netAmount,
				liquidityWarning: quote.liquidityWarning,
				status: quote.liquidityWarning ? "queued_liquidity" : "quoted",
				referenceCode: makeReferenceCode("WDR"),
				requestedBy: input.actor,
				quotedAt: quote.createdAt,
			})
			.returning();
		if (!created) throw new Error("Failed to create withdrawal request.");
		return created;
	});
	return {
		id: request.id,
		book: input.book,
		investmentId: request.investmentId,
		investorId: request.investorId,
		investorName: "Investor",
		requestedAmount: request.requestedAmount,
		unitsToRedeem: request.unitsToRedeem,
		grossValue: request.grossValue,
		principalBasis: request.principalBasis,
		profitAmount: request.profitAmount,
		lossAmount: request.lossAmount,
		performanceFee: request.performanceFee,
		exitFee: request.exitFee,
		roundingAmount: request.roundingAmount,
		netAmount: request.netAmount,
		liquidityWarning: request.liquidityWarning,
		status: request.status as CapitalWithdrawalView["status"],
		requestedAtIso: request.requestedAt.toISOString(),
		quotedAtIso: iso(request.quotedAt),
		approvedAtIso: iso(request.approvedAt),
		paidAtIso: iso(request.paidAt),
		referenceCode: request.referenceCode,
		note: request.note,
	};
}

/** Resolve the lot an admin quote/withdrawal targets. */
async function resolveAdminWithdrawalLot(input: {
	book: CapitalBook;
	investorId: string;
	investmentId?: string | null;
}): Promise<string> {
	let investmentId = input.investmentId ?? null;
	if (investmentId) {
		const [lot] = await db
			.select({ id: capitalInvestments.id })
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, input.book),
					eq(capitalInvestments.id, investmentId),
					eq(capitalInvestments.investorId, input.investorId),
				),
			)
			.limit(1);
		if (!lot) {
			throw new CapitalServiceError(
				"That lot does not belong to this investor.",
				403,
			);
		}
		return lot.id;
	}
	const [lot] = await db
		.select({ id: capitalInvestments.id })
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, input.book),
				eq(capitalInvestments.investorId, input.investorId),
				eq(capitalInvestments.status, "active"),
			),
		)
		.orderBy(desc(capitalInvestments.units))
		.limit(1);
	if (!lot) {
		throw new CapitalServiceError("This investor has no active lot.");
	}
	investmentId = lot.id;
	return investmentId;
}

/**
 * Desk-side withdrawal quote. The owner can exercise the simulation book or
 * quote a lot without the investor-facing portfolio selector.
 */
export async function createAdminWithdrawalQuote(input: {
	book: CapitalBook;
	investorId: string;
	investmentId?: string | null;
	requestedAmount: string;
	now?: Date;
}): Promise<CapitalWithdrawalQuote> {
	const investmentId = await resolveAdminWithdrawalLot(input);
	return createWithdrawalQuote({
		book: input.book,
		investmentId,
		requestedAmount: input.requestedAmount,
		now: input.now,
	});
}

/**
 * Desk-side withdrawal request. It consumes a previously issued quote so the
 * desk exercises the same locked snapshot as the investor-facing flow.
 */
export async function createAdminWithdrawalRequest(input: {
	book: CapitalBook;
	quoteId: string;
	actor: string | null;
	now?: Date;
}): Promise<CapitalWithdrawalView> {
	return createWithdrawalRequest({
		book: input.book,
		quoteId: input.quoteId,
		actor: input.actor,
		now: input.now,
	});
}

export async function payWithdrawal(input: {
	book: CapitalBook;
	requestId: string;
	actor: string | null;
}): Promise<CapitalWithdrawalView> {
	const request = await withCapitalTransaction(
		input.book,
		async (tx, state) => {
			const [row] = await tx
				.select()
				.from(capitalWithdrawalRequests)
				.where(
					and(
						eq(capitalWithdrawalRequests.id, input.requestId),
						eq(capitalWithdrawalRequests.book, input.book),
					),
				)
				.limit(1);
			if (!row) throw new Error("Withdrawal request not found.");
			if (row.status === "paid") return row;
			if (row.status !== "approved" && row.status !== "queued_liquidity") {
				throw new Error("Withdrawal is not approved.");
			}
			const gross = parseMoney(row.grossValue);
			if (parseMoney(state.cash) < gross) {
				throw new Error("Insufficient cash to pay this withdrawal.");
			}
			const [investment] = await tx
				.select()
				.from(capitalInvestments)
				.where(eq(capitalInvestments.id, row.investmentId))
				.limit(1);
			if (!investment) throw new Error("Investment lot not found.");
			const nav = computeNav({
				cash: state.cash,
				units: state.units,
				positions: state.positions.map((position) => ({
					shares: position.shares,
					price: position.price,
				})),
			});
			const units = parseUnits(investment.units);
			const redeemed = parseUnits(row.unitsToRedeem);
			const rounding = parseMoney(row.roundingAmount);
			// The sub-dollar remainder stays invested in this lot as extra
			// units instead of being credited to the operator.
			const retainedUnits =
				rounding > 0n ? unitsForRedemption(rounding, nav.navPerUnit) : 0n;
			const newUnits =
				(units > redeemed ? units - redeemed : 0n) + retainedUnits;
			const newPrincipal =
				parseMoney(investment.principal) - parseMoney(row.principalBasis);
			// Carry is embedded in the lot's units; a withdrawal that redeems
			// units therefore consumes the same fraction of the carry.
			const carry = parseMoney(investment.roundingCarry);
			const remainingCarry =
				redeemed >= units ? 0n : divideRound(carry * (units - redeemed), units);
			const now = new Date();
			await tx
				.update(capitalInvestments)
				.set({
					units: formatUnits(newUnits > 0n ? newUnits : 0n),
					principal: formatMoney(newPrincipal > 0n ? newPrincipal : 0n),
					roundingCarry: formatMoney(remainingCarry),
					status: newUnits > 0n ? "active" : "closed",
					closedAt: newUnits > 0n ? null : now,
					updatedAt: now,
				})
				.where(eq(capitalInvestments.id, investment.id));

			await tx.insert(capitalTransactions).values({
				book: input.book,
				type: "withdrawal",
				investorId: row.investorId,
				investmentId: row.investmentId,
				withdrawalId: row.id,
				amount: formatMoney(-parseMoney(row.netAmount)),
				units: formatUnits(-(redeemed - retainedUnits)),
				source: "manual",
				occurredAt: now,
				recordedBy: input.actor,
			});
			const performanceFee = parseMoney(row.performanceFee);
			if (performanceFee > 0n) {
				await tx.insert(capitalTransactions).values({
					book: input.book,
					type: "fee",
					investorId: row.investorId,
					investmentId: row.investmentId,
					withdrawalId: row.id,
					amount: formatMoney(-performanceFee),
					source: "manual",
					occurredAt: now,
					recordedBy: input.actor,
					note: "Withdrawal performance fee.",
				});
			}
			const exitFee = parseMoney(row.exitFee);
			if (exitFee > 0n) {
				await tx.insert(capitalTransactions).values({
					book: input.book,
					type: "exit_fee",
					investorId: row.investorId,
					investmentId: row.investmentId,
					withdrawalId: row.id,
					amount: formatMoney(-exitFee),
					source: "manual",
					occurredAt: now,
					recordedBy: input.actor,
					note: "Withdrawal exit fee.",
				});
			}
			const totalFees = performanceFee + exitFee;
			if (totalFees > 0n) {
				const feeDeposit = computeDeposit(totalFees, nav.navPerUnit);
				await creditCapitalFeeToOperator(tx, {
					book: input.book,
					amount: formatMoney(totalFees),
					units: formatUnits(feeDeposit.unitsIssued),
					navPerUnit: formatMoney(feeDeposit.navPerUnit),
					occurredAt: now,
					source: "manual",
					recordedBy: input.actor,
					metadata: {
						withdrawalId: row.id,
						performanceFee: formatMoney(performanceFee),
						exitFee: formatMoney(exitFee),
					},
				});
			}
			const [updated] = await tx
				.update(capitalWithdrawalRequests)
				.set({
					status: "paid",
					paidAt: now,
					updatedAt: now,
				})
				.where(eq(capitalWithdrawalRequests.id, row.id))
				.returning();
			if (!updated) throw new Error("Failed to update withdrawal.");
			return updated;
		},
	);

	const investor = await db
		.select()
		.from(capitalInvestors)
		.where(eq(capitalInvestors.id, request.investorId))
		.limit(1);
	return {
		id: request.id,
		book: input.book,
		investmentId: request.investmentId,
		investorId: request.investorId,
		investorName: investor[0]?.displayName ?? "Investor",
		requestedAmount: request.requestedAmount,
		unitsToRedeem: request.unitsToRedeem,
		grossValue: request.grossValue,
		principalBasis: request.principalBasis,
		profitAmount: request.profitAmount,
		lossAmount: request.lossAmount,
		performanceFee: request.performanceFee,
		exitFee: request.exitFee,
		roundingAmount: request.roundingAmount,
		netAmount: request.netAmount,
		liquidityWarning: request.liquidityWarning,
		status: "paid",
		requestedAtIso: request.requestedAt.toISOString(),
		quotedAtIso: iso(request.quotedAt),
		approvedAtIso: iso(request.approvedAt),
		paidAtIso: iso(request.paidAt),
		referenceCode: request.referenceCode,
		note: request.note,
	};
}

export function toCapitalSettings(
	config: typeof capitalBookConfigs.$inferSelect,
): CapitalSettings {
	return {
		book: config.book as CapitalBook,
		feeRateDailyBps: config.feeRateDailyBps,
		feeRateWeeklyBps: config.feeRateWeeklyBps,
		feeRateMonthlyBps: config.feeRateMonthlyBps,
		// Sizing is code-level policy now (see `capital-policy.ts`); report the
		// effective values rather than a stale database column.
		minCashReservePct: CAPITAL_SIZING.minCashReservePct,
		maxEquityPct: CAPITAL_SIZING.maxEquityPct,
		// Hard per-name cap. Position count is not capped separately; the
		// equity budget below is the aggregate limit.
		maxStockWeightPct: CAPITAL_SIZING.maxStockWeightPct,
		riskPerTradePct: CAPITAL_SIZING.riskPerTradePct,
		stopAtrMultiplier: config.stopAtrMultiplier,
		stopMinPct: config.stopMinPct,
		trailingTriggerR: config.trailingTriggerR,
		trailingAtrMultiplier: config.trailingAtrMultiplier,
		trailingPct: config.trailingPct,
		tightenTrailPct: config.tightenTrailPct,
		scaleOutR: config.scaleOutR,
		scaleOutFraction: config.scaleOutFraction,
		timeStopDays: config.timeStopDays,
		minEntryScore: config.minEntryScore,
		maxRsi: config.maxRsi,
		overboughtSigma: config.overboughtSigma,
		signalMode: isCapitalSignalMode(config.signalMode)
			? config.signalMode
			: "reversal",
		reversalEntrySigma: config.reversalEntrySigma,
		reversalExitSigma: config.reversalExitSigma,
		maxVolatilityPct: config.maxVolatilityPct,
		mlEnabled: config.mlEnabled,
		mlWeight: config.mlWeight,
		mlMinConfidence: config.mlMinConfidence,
		mlMaxModelAgeDays: config.mlMaxModelAgeDays,
		mlKillSwitchEnabled: config.mlKillSwitchEnabled,
		mlDisabledAtIso: config.mlDisabledAt?.toISOString() ?? null,
		mlDisabledReason: config.mlDisabledReason,
		regimeSmaDays: config.regimeSmaDays,
		drawdownHaltPct: config.drawdownHaltPct,
		drawdownDeriskPct: config.drawdownDeriskPct,
		dailyLossHaltPct: config.dailyLossHaltPct,
		stopCooldownDays: config.stopCooldownDays,
		orderValidityMinutes: config.orderValidityMinutes,
		staleDataSeconds: config.staleDataSeconds,
		saleFeeBps: config.saleFeeBps,
		withdrawalPerformanceFeeEnabled: config.withdrawalPerformanceFeeEnabled,
		withdrawalPerformanceFeeBps: config.withdrawalPerformanceFeeBps,
		withdrawalExitFeeBps: config.withdrawalExitFeeBps,
		withdrawalMinAmount: config.withdrawalMinAmount,
		withdrawalNoticeDays: config.withdrawalNoticeDays,
		paymentMatchTolerancePct: config.paymentMatchTolerancePct,
		notifyUnmatchedBuys: config.notifyUnmatchedBuys,
		alertsEnabled: config.alertsEnabled,
		paperStartingCash: config.paperStartingCash,
		paperSlippageBps: config.paperSlippageBps,
		paperAutoFill: config.paperAutoFill,
		engineEnabled: config.engineEnabled,
		liveEnabled: config.liveEnabled,
		updatedAtIso: config.updatedAt.toISOString(),
		updatedBy: config.updatedBy,
	};
}

export async function getCapitalAdminOverview(
	book: CapitalBook,
): Promise<CapitalAdminOverview> {
	const { summary, stockMap } = await getCapitalSummary(book);
	const config = await getCapitalConfig(book);
	const state = await getCapitalState(book);
	const investors = await db
		.select()
		.from(capitalInvestors)
		.where(eq(capitalInvestors.book, book));
	const contacts = await db
		.select()
		.from(capitalInvestorContacts)
		.where(eq(capitalInvestorContacts.book, book));
	const lots = await db
		.select()
		.from(capitalInvestments)
		.where(eq(capitalInvestments.book, book));
	const payouts = await db
		.select()
		.from(capitalPayoutObligations)
		.where(eq(capitalPayoutObligations.book, book))
		.orderBy(desc(capitalPayoutObligations.dueAt));
	const withdrawals = await db
		.select()
		.from(capitalWithdrawalRequests)
		.where(eq(capitalWithdrawalRequests.book, book))
		.orderBy(desc(capitalWithdrawalRequests.requestedAt));
	const issues = await db
		.select()
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, book),
				eq(capitalReconciliationIssues.status, "open"),
			),
		);
	const intents = await db
		.select()
		.from(capitalPaymentIntents)
		.where(
			and(
				eq(capitalPaymentIntents.book, book),
				eq(capitalPaymentIntents.status, "pending"),
			),
		);
	const orders = await db
		.select()
		.from(capitalOrders)
		.where(eq(capitalOrders.book, book))
		.orderBy(desc(capitalOrders.generatedAt))
		.limit(50);
	const fills = await db
		.select()
		.from(capitalFills)
		.where(eq(capitalFills.book, book))
		.orderBy(desc(capitalFills.occurredAt))
		.limit(CAPITAL_TRADES_PAGE_SIZE);
	const recentFillsTotal = await countCapitalFills(book);
	const workerState = await db.query.workerState.findFirst({
		where: (table, { eq: eqFn }) => eqFn(table.workerId, "capital:engine"),
	});
	const engineDetails =
		(workerState?.details as Record<string, unknown> | undefined) ?? {};

	const { nav } = await loadNav(book);
	const now = new Date();
	const flowsByLot = await loadLotXirrFlows(lots, nav, now);
	const investorRows: CapitalInvestorAdminRow[] = investors.map((investor) => {
		const investorLots = lots.filter((lot) => lot.investorId === investor.id);
		const investorContacts = contacts.filter(
			(contact) => contact.investorId === investor.id,
		);
		let principal = 0n;
		let currentValue = 0n;
		let payouts = 0n;
		let fees = 0n;
		let activeLots = 0;
		let earliest: Date | null = null;
		const flows: Array<{ at: Date; amount: number }> = [];
		for (const lot of investorLots) {
			if (lot.status !== "active") continue;
			activeLots += 1;
			principal += parseMoney(lot.principal);
			const metrics = computeInvestorMetrics({
				principal: parseMoney(lot.principal),
				units: parseUnits(lot.units),
				navPerUnit: nav.navPerUnit,
				fundValue: nav.totalValue,
				fundUnits: nav.units,
				cumulativePayouts: parseMoney(lot.cumulativePayouts),
				cumulativeFees: parseMoney(lot.cumulativeFees),
				openedAt: lot.openedAt,
				now,
				cashFlows: flowsByLot.get(lot.id),
			});
			currentValue += metrics.currentValue;
			payouts += parseMoney(lot.cumulativePayouts);
			fees += parseMoney(lot.cumulativeFees);
			flows.push(...(flowsByLot.get(lot.id) ?? []));
			if (!earliest || lot.openedAt < earliest) earliest = lot.openedAt;
		}
		const totalProfit = currentValue - principal + payouts;
		const totalReturnPct =
			principal > 0n
				? (moneyToNumber(totalProfit) / moneyToNumber(principal)) * 100
				: null;
		const days = earliest ? daysBetween(earliest, now) : null;
		return {
			investor: toInvestorView(investor, investorContacts),
			principal: formatMoney(principal),
			currentValue: formatMoney(currentValue),
			totalProfit: formatMoney(totalProfit),
			totalReturnPct,
			simpleAnnualizedPct:
				totalReturnPct !== null && days && days >= 1
					? totalReturnPct * (365 / days)
					: null,
			xirrPct: computeXirr(flows),
			daysInvested: days,
			cumulativePayouts: formatMoney(payouts),
			cumulativeFees: formatMoney(fees),
			activeLots,
			nextPayoutAtIso:
				investorLots
					.map((lot) => lot.nextPayoutAt)
					.filter((value): value is Date => value !== null)
					.sort((a, b) => a.getTime() - b.getTime())[0]
					?.toISOString() ?? null,
		};
	});

	const payoutViews: CapitalPayoutView[] = payouts.map((payout) => ({
		id: payout.id,
		book,
		investmentId: payout.investmentId,
		investorId: payout.investorId,
		investorName:
			investors.find((investor) => investor.id === payout.investorId)
				?.displayName ?? "Investor",
		frequency:
			payout.frequency === "daily" ||
			payout.frequency === "weekly" ||
			payout.frequency === "monthly"
				? payout.frequency
				: "monthly",
		periodStartIso: payout.periodStart.toISOString(),
		periodEndIso: payout.periodEnd.toISOString(),
		dueAtIso: payout.dueAt.toISOString(),
		grossAmount: payout.grossAmount,
		feeAmount: payout.feeAmount,
		roundingAmount: payout.roundingAmount,
		netAmount: payout.netAmount,
		paidAmount: payout.paidAmount,
		remainingAmount: payout.remainingAmount,
		status:
			payout.status === "paid" ||
			payout.status === "partially_paid" ||
			payout.status === "unfunded" ||
			payout.status === "skipped_no_profit" ||
			payout.status === "cancelled" ||
			payout.status === "scheduled"
				? payout.status
				: "due",
		paidAtIso: iso(payout.paidAt),
		paymentReference: payout.paymentReference,
	}));

	const withdrawalViews: CapitalWithdrawalView[] = withdrawals.map(
		(request) => ({
			id: request.id,
			book,
			investmentId: request.investmentId,
			investorId: request.investorId,
			investorName:
				investors.find((investor) => investor.id === request.investorId)
					?.displayName ?? "Investor",
			requestedAmount: request.requestedAmount,
			unitsToRedeem: request.unitsToRedeem,
			grossValue: request.grossValue,
			principalBasis: request.principalBasis,
			profitAmount: request.profitAmount,
			lossAmount: request.lossAmount,
			performanceFee: request.performanceFee,
			exitFee: request.exitFee,
			roundingAmount: request.roundingAmount,
			netAmount: request.netAmount,
			liquidityWarning: request.liquidityWarning,
			status:
				request.status === "requested" ||
				request.status === "quoted" ||
				request.status === "approved" ||
				request.status === "queued_liquidity" ||
				request.status === "paid" ||
				request.status === "rejected" ||
				request.status === "cancelled"
					? request.status
					: "requested",
			requestedAtIso: request.requestedAt.toISOString(),
			quotedAtIso: iso(request.quotedAt),
			approvedAtIso: iso(request.approvedAt),
			paidAtIso: iso(request.paidAt),
			referenceCode: request.referenceCode,
			note: request.note,
		}),
	);

	const issueViews: CapitalReconciliationIssueView[] = issues.map((issue) => ({
		id: issue.id,
		book,
		kind: issue.kind as CapitalReconciliationIssueView["kind"],
		status:
			issue.status === "resolved" || issue.status === "ignored"
				? issue.status
				: "open",
		stockId: issue.stockId,
		investorId: issue.investorId,
		title: issue.title,
		detail: issue.detail,
		amount: issue.amount,
		details: issue.details,
		discordMessageId: issue.discordMessageId,
		discordChannelId: issue.discordChannelId,
		detectedAtIso: issue.detectedAt.toISOString(),
		resolvedAtIso: iso(issue.resolvedAt),
		resolvedBy: issue.resolvedBy,
		resolutionNote: issue.resolutionNote,
	}));

	const intentViews: CapitalPaymentIntentView[] = intents.map((intent) => ({
		id: intent.id,
		book,
		kind:
			intent.kind === "payout" || intent.kind === "withdrawal"
				? intent.kind
				: "deposit",
		status:
			intent.status === "matched" ||
			intent.status === "paid" ||
			intent.status === "ignored" ||
			intent.status === "expired" ||
			intent.status === "variance"
				? intent.status
				: "pending",
		investorId: intent.investorId,
		investorName:
			investors.find((investor) => investor.id === intent.investorId)
				?.displayName ?? null,
		investmentId: intent.investmentId,
		payoutIds: intent.payoutIds,
		counterpartyTornId: intent.counterpartyTornId,
		expectedAmount: intent.expectedAmount,
		matchedAmount: intent.matchedAmount,
		tolerancePct: intent.tolerancePct,
		referenceCode: intent.referenceCode,
		expiresAtIso: intent.expiresAt.toISOString(),
		matchedLogId: intent.matchedLogId,
		createdAtIso: intent.createdAt.toISOString(),
		note: intent.note,
	}));

	const orderViews: CapitalOrderView[] = orders.map((order) => {
		const stock = stockMap.get(order.stockId);
		return {
			id: order.id,
			book,
			stockId: order.stockId,
			stockName: stock?.name ?? `Stock #${order.stockId}`,
			acronym: stock?.acronym ?? `#${order.stockId}`,
			side: order.side === "sell" ? "sell" : "buy",
			status:
				order.status === "accepted" ||
				order.status === "partially_filled" ||
				order.status === "filled" ||
				order.status === "expired" ||
				order.status === "cancelled"
					? order.status
					: "recommended",
			recommendedShares: order.recommendedShares,
			filledShares: order.filledShares,
			averageFillPrice: order.averageFillPrice,
			priceGuide: order.priceGuide,
			minPrice: order.minPrice,
			maxPrice: order.maxPrice,
			score: order.score,
			rationale: order.rationale,
			stopPrice: order.stopPrice,
			targetPrice: order.targetPrice,
			exitReason: order.exitReason,
			expectedAnnualIncome: order.expectedAnnualIncome,
			riskFlags: order.riskFlags,
			generatedAtIso: order.generatedAt.toISOString(),
			expiresAtIso: order.expiresAt.toISOString(),
			fill: null,
		};
	});

	const fillViews: CapitalFillView[] = fills.map((fill) =>
		toCapitalFillView(fill, book, stockMap),
	);

	const riskByBook = isRecord(engineDetails.riskByBook)
		? engineDetails.riskByBook
		: null;
	const rawRisk =
		riskByBook && isRecord(riskByBook[book]) ? riskByBook[book] : null;
	const risk: CapitalEngineStatus["risk"] = {
		drawdownPct:
			rawRisk && typeof rawRisk.drawdownPct === "number"
				? rawRisk.drawdownPct
				: null,
		dailyReturnPct:
			rawRisk && typeof rawRisk.dailyReturnPct === "number"
				? rawRisk.dailyReturnPct
				: null,
		entriesPaused: rawRisk ? rawRisk.entriesPaused === true : false,
		sizeScale:
			rawRisk && typeof rawRisk.sizeScale === "number" ? rawRisk.sizeScale : 1,
		cooldownStockCount:
			rawRisk && Array.isArray(rawRisk.cooldownStockIds)
				? rawRisk.cooldownStockIds.length
				: 0,
		pauseReasons:
			rawRisk && Array.isArray(rawRisk.pauseReasons)
				? rawRisk.pauseReasons.filter(
						(reason): reason is string => typeof reason === "string",
					)
				: [],
	};

	// The desk sees the same completed-trade view as the public page, without
	// the disclosure cutoff and with real dollar figures.
	const { closedPositions } = await loadClosedPositionViews(
		book,
		stockMap,
		true,
	);

	const engine: CapitalEngineStatus = {
		book,
		enabled: config.engineEnabled,
		liveEnabled: config.liveEnabled,
		status: workerState?.status ?? null,
		lastRunAtIso: iso(workerState?.lastRunAt),
		lastSuccessAtIso:
			typeof engineDetails.lastSuccessAt === "string"
				? engineDetails.lastSuccessAt
				: null,
		dataAgeSeconds:
			typeof engineDetails.dataAgeSeconds === "number"
				? engineDetails.dataAgeSeconds
				: null,
		stocksScored:
			typeof engineDetails.stocksScored === "number"
				? engineDetails.stocksScored
				: 0,
		recommendations:
			typeof engineDetails.recommendations === "number"
				? engineDetails.recommendations
				: 0,
		paperFills:
			typeof engineDetails.paperFills === "number"
				? engineDetails.paperFills
				: 0,
		lastError: workerState?.lastError ?? null,
		risk,
	};

	return {
		success: true,
		summary: {
			...summary,
			aum: formatMoney(nav.totalValue),
			positionsValue: formatMoney(nav.positionsValue),
			cash: formatMoney(parseMoney(state.cash)),
		},
		settings: toCapitalSettings(config),
		engine,
		investors: investorRows,
		payoutsDue: payoutViews.filter(
			(payout) =>
				payout.status === "due" ||
				payout.status === "unfunded" ||
				payout.status === "partially_paid",
		),
		withdrawalsPending: withdrawalViews.filter(
			(request) =>
				request.status === "requested" ||
				request.status === "quoted" ||
				request.status === "approved" ||
				request.status === "queued_liquidity",
		),
		openIssues: issueViews,
		paymentIntentsPending: intentViews,
		orders: orderViews,
		recentFills: fillViews,
		recentFillsTotal,
		performance: await loadPerformance(book),
		holdings: await loadHoldings(book, stockMap),
		positions: await loadPositions(book, stockMap, nav.totalValue),
		closedPositions,
		notifications: {
			unfundedPayouts: payoutViews.filter(
				(payout) => payout.status === "unfunded",
			).length,
			openIssues: issueViews.length,
			pendingWithdrawals: withdrawalViews.filter(
				(request) =>
					request.status === "requested" ||
					request.status === "quoted" ||
					request.status === "queued_liquidity",
			).length,
			pendingPayments: intentViews.filter(
				(intent) => intent.status === "pending",
			).length,
		},
	};
}

/**
 * One page of a book's admin fill history, newest first.
 *
 * The admin overview only carries the first page so the live WebSocket stays
 * cheap; older pages come from here with the same row shape.
 */
export async function getCapitalAdminFills(
	book: CapitalBook,
	input: { page?: number; pageSize?: number } = {},
): Promise<CapitalAdminFillsPage> {
	const { page, pageSize, offset } = normalizePage(input);
	const stockMap = await loadStockNameMap();
	const [fills, total] = await Promise.all([
		db
			.select()
			.from(capitalFills)
			.where(eq(capitalFills.book, book))
			.orderBy(desc(capitalFills.occurredAt))
			.limit(pageSize)
			.offset(offset),
		countCapitalFills(book),
	]);
	return {
		success: true,
		fills: fills.map((fill) => toCapitalFillView(fill, book, stockMap)),
		pagination: buildPagination({ page, pageSize, total }),
	};
}

/**
 * Clears the paper book for the dashboard reset.
 *
 * The paper operator investor is recreated automatically with no lot or cash;
 * the owner adds simulation investors and records deposits. The seeded reset
 * remains available to the test fixtures.
 */
export async function resetPaperBook(actor: string | null): Promise<void> {
	await clearCapitalPaperBook(actor);
}

/** Records a fill the owner executed but whose Torn log has not arrived yet. */
export async function recordManualFill(input: {
	book: CapitalBook;
	stockId: number;
	side: "buy" | "sell";
	shares: number;
	price: string;
	fees: string;
	orderId?: string | null;
	actor: string | null;
	note?: string | null;
}): Promise<CapitalFillView> {
	const price = Number(input.price);
	if (!Number.isFinite(price) || price <= 0) {
		throw new CapitalServiceError("Price must be a positive number.");
	}
	const fees = parseMoney(input.fees);
	if (fees < 0n) {
		throw new CapitalServiceError("Fees cannot be negative.");
	}
	const now = new Date();
	let filledShares = input.shares;
	const fill = await withCapitalTransaction(input.book, async (tx) => {
		const [order] = input.orderId
			? await tx
					.select()
					.from(capitalOrders)
					.where(eq(capitalOrders.id, input.orderId))
					.limit(1)
			: [undefined];
		if (input.orderId) {
			if (!order) {
				throw new CapitalServiceError("Order not found.");
			}
			if (order.book !== input.book) {
				throw new CapitalServiceError("Order belongs to a different book.");
			}
			if (order.stockId !== input.stockId) {
				throw new CapitalServiceError("Order is for a different stock.");
			}
			if (order.side !== input.side) {
				throw new CapitalServiceError("Order side does not match the fill.");
			}
			if (
				order.status !== "recommended" &&
				order.status !== "accepted" &&
				order.status !== "partially_filled"
			) {
				throw new CapitalServiceError(
					`Order is ${order.status}; it cannot be filled again.`,
				);
			}
		}
		if (input.side === "sell") {
			const [position] = await tx
				.select({ shares: capitalPositions.shares })
				.from(capitalPositions)
				.where(
					and(
						eq(capitalPositions.book, input.book),
						eq(capitalPositions.stockId, input.stockId),
					),
				)
				.limit(1);
			const held = position?.shares ?? 0;
			if (held <= 0) {
				throw new CapitalServiceError(
					"No open position to sell for this stock.",
				);
			}
			filledShares = Math.min(input.shares, held);
		}
		const notional = moneyFromPriceShares(input.price, filledShares);
		const cashDelta =
			input.side === "buy" ? -(notional + fees) : notional - fees;
		await applyCapitalFill(tx, {
			book: input.book,
			stockId: input.stockId,
			side: input.side,
			shares: filledShares,
			price: input.price,
			notional: formatMoney(notional),
			fees: formatMoney(fees),
			cashDelta: formatMoney(cashDelta),
			totalCost: formatMoney(notional + fees),
			source: "manual",
			entry:
				input.side === "buy" && order
					? {
							price: input.price,
							stopPrice: order.stopPrice,
							targetPrice: order.targetPrice,
						}
					: undefined,
			exitReason: input.side === "sell" ? (order?.exitReason ?? null) : null,
			occurredAt: now,
		});
		const [row] = await tx
			.insert(capitalFills)
			.values({
				book: input.book,
				orderId: input.orderId ?? null,
				stockId: input.stockId,
				side: input.side,
				shares: filledShares,
				price: input.price,
				notional: formatMoney(notional),
				fees: formatMoney(fees),
				source: "manual",
				exitReason: input.side === "sell" ? (order?.exitReason ?? null) : null,
				occurredAt: now,
				note: input.note ?? null,
			})
			.returning();
		if (!row) throw new Error("Failed to record manual fill.");
		if (order) {
			const filled = order.filledShares + filledShares;
			await tx
				.update(capitalOrders)
				.set({
					filledShares: filled,
					status:
						filled >= order.recommendedShares ? "filled" : "partially_filled",
					averageFillPrice: input.price,
					acceptedAt: order.acceptedAt ?? now,
					updatedAt: now,
				})
				.where(eq(capitalOrders.id, order.id));
		}
		return row;
	});
	return {
		id: fill.id,
		book: input.book,
		orderId: fill.orderId,
		stockId: fill.stockId,
		stockName: `Stock #${fill.stockId}`,
		side: input.side,
		shares: Number(fill.shares),
		price: fill.price,
		notional: fill.notional,
		fees: fill.fees,
		source: "manual",
		exitReason: fill.exitReason,
		occurredAtIso: fill.occurredAt.toISOString(),
		variance: null,
		note: fill.note,
	};
}
