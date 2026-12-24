/**
 * Backtests the *live* exit ladder against the stored daily candles.
 *
 * The research note in `docs/stocks-ml-research.md` evaluated a weekly
 * bottom-5 rebalance with no stops. The engine does something different: it
 * enters on the reversal score and manages each name with a frozen stop, a
 * +1R trim, a +2R target, a since-entry trail, a z-score exit and a time stop.
 * This script replays that ladder with the same pure functions the scheduler
 * uses (`computeFeatures`, `scoreStock`, `planEntry`, `evaluateExit`), so the
 * numbers describe the code that actually trades.
 *
 * Usage:
 *   POSTGRES_DB=sentinel_db bun run scripts/capital-ladder-backtest.ts
 *
 * It is read-only. Daily bars are used because the reversal signal is built on
 * daily features; intraday stops are approximated with the day's low/high.
 */

import { createSqlClient } from "../packages/database";
import {
	type CandleRow,
	CAPITAL_CONFIDENCE,
	CAPITAL_ENTRY_STOP,
	CAPITAL_EXIT,
	CAPITAL_SIZING,
	type CapitalCandle,
	type CapitalRuleVariant as Variant,
	type CapitalSignalMode,
	computeFeatures,
	confidenceMultiplier,
	entryStopDistance,
	evaluateExit,
	formatMoney,
	parseMoney,
	planEntry,
	price,
	scoreStock,
	simulateRuleVariant as simulate,
} from "../packages/utils";

const DAY = 86_400;
const SALE_FEE_BPS = 10;
const SLIPPAGE_BPS = 5;
const START_NAV = 150_000_000_000;
const MIN_HISTORY = 120;
/** Optional window start (e.g. CAPITAL_BACKTEST_FROM=2024-01-01). */
const FROM_TS = process.env.CAPITAL_BACKTEST_FROM
	? Date.parse(process.env.CAPITAL_BACKTEST_FROM) / 1000
	: 0;

const BASE: Omit<Variant, "name"> = {
	stopAtrMultiplier: CAPITAL_ENTRY_STOP.atrMultiplier,
	stopMinPct: CAPITAL_ENTRY_STOP.minPct,
	stopMaxPct: CAPITAL_ENTRY_STOP.maxPct,
	targetR: CAPITAL_ENTRY_STOP.targetR,
	scaleOutR: CAPITAL_EXIT.scaleOutR,
	scaleOutFraction: CAPITAL_EXIT.scaleOutFraction,
	trailingTriggerR: CAPITAL_EXIT.trailingTriggerR,
	trailingAtrMultiplier: CAPITAL_EXIT.trailingAtrMultiplier,
	trailingPct: CAPITAL_EXIT.trailingPct,
	tightenTrailPct: CAPITAL_EXIT.tightenTrailPct,
	timeStopDays: CAPITAL_EXIT.timeStopDays,
	reversalExitSigma: 1,
	zExitMinR: 0,
	entrySigma: 1,
	strategy: "reversal",
	signalMode: "reversal",
	minEntryScore: 65,
	confidence: true,
	confidenceRescale: false,
	maxPositions: 7,
	// Frozen comparison baseline: the 12%/85%/15% policy that preceded the
	// 2026-12-19 growth change, so every earlier table remains reproducible.
	// The current live policy is the explicit "40% cap + 100% + top-up always"
	// variant below.
	maxStockWeightPct: 12,
	maxEquityPct: 85,
	minCashReservePct: 15,
	topUp: "off",
	topUpMinGapPct: 0.5,
	depositEveryDays: null,
	depositPctOfNav: 0,
	// Frozen with the baseline sizing above; growth variants set their own.
	riskPerTradePct: 0.5,
};

const VARIANTS: Variant[] = [
	{
		...BASE,
		name: "legacy (4% stop, z>=0)",
		stopAtrMultiplier: 2,
		stopMinPct: 4,
		stopMaxPct: 100,
		targetR: 2,
		scaleOutR: 2,
		trailingAtrMultiplier: 1.5,
		trailingPct: 6,
		tightenTrailPct: 4,
		reversalExitSigma: 0,
		confidence: false,
		maxPositions: 12,
		maxStockWeightPct: 20,
	},
	{
		...BASE,
		// Matches prod `capital_book_configs.reversal_entry_sigma` (1.25).
		name: "live: no position cap (entry -1.25)",
		maxPositions: null,
		entrySigma: 1.25,
	},
	{ ...BASE, name: "current (entry -1.0, z-exit +1.0)" },
	{
		...BASE,
		name: "current + 10 slots (8.5% weight)",
		maxPositions: 10,
		maxStockWeightPct: CAPITAL_SIZING.maxEquityPct / 10,
	},
	{
		...BASE,
		name: "current + 12 slots (7.08% weight)",
		maxPositions: 12,
		maxStockWeightPct: CAPITAL_SIZING.maxEquityPct / 12,
	},
	{ ...BASE, name: "current + z-exit only at +1R", zExitMinR: 1 },
	{ ...BASE, name: "entry -1.25", entrySigma: 1.25 },
	{
		...BASE,
		name: "entry -1.25 + score 72",
		entrySigma: 1.25,
		minEntryScore: 72,
	},
	{
		...BASE,
		name: "entry -1.25 + z-exit +1.5σ",
		entrySigma: 1.25,
		reversalExitSigma: 1.5,
	},
	{
		...BASE,
		name: "entry -1.25 + z-exit at +1R",
		entrySigma: 1.25,
		zExitMinR: 1,
	},
	{
		...BASE,
		name: "entry -1.25 + z-exit +1R + score 72",
		entrySigma: 1.25,
		zExitMinR: 1,
		minEntryScore: 72,
	},
	{
		...BASE,
		name: "entry -1.25 + z-exit +1R + rescale",
		entrySigma: 1.25,
		zExitMinR: 1,
		confidenceRescale: true,
	},
	{ ...BASE, name: "entry -1.5", entrySigma: 1.5 },
	{
		...BASE,
		name: "entry -1.5 + z-exit at +1R",
		entrySigma: 1.5,
		zExitMinR: 1,
	},
	{
		...BASE,
		name: "entry -1.5 + z-exit +1.5σ",
		entrySigma: 1.5,
		reversalExitSigma: 1.5,
	},
	{
		...BASE,
		name: "entry -1.5 + z-exit +1R + rescale",
		entrySigma: 1.5,
		zExitMinR: 1,
		confidenceRescale: true,
	},
	{
		...BASE,
		name: "entry -1.5 + z-exit +1R + 2.5% stop",
		entrySigma: 1.5,
		zExitMinR: 1,
		stopAtrMultiplier: 0,
		stopMinPct: 2.5,
		stopMaxPct: 2.5,
	},
	// Genuinely different entry alphas, all replayed through the same ladder.
	{
		...BASE,
		name: "FLOW only (7d shares >= +1%)",
		entrySigma: 1.25,
		strategy: "flow",
		minEntryScore: 1,
	},
	{
		...BASE,
		name: "FLOW only (7d shares >= +2%)",
		entrySigma: 1.25,
		strategy: "flow",
		minEntryScore: 2,
	},
	{
		...BASE,
		name: "DUAL z20 -1.25 + z5 -1",
		entrySigma: 1.25,
		strategy: "dual",
	},
	{
		...BASE,
		name: "FLOW-TILT reversal (flow 50%)",
		entrySigma: 1.25,
		strategy: "flow_tilt",
	},
	// Full tactic comparison under the live no-cap / fixed 12% rule.
	{
		...BASE,
		name: "no-cap: reversal -1.0",
		entrySigma: 1,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: reversal -1.5",
		entrySigma: 1.5,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: reversal score 72",
		entrySigma: 1.25,
		minEntryScore: 72,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: reversal z-exit 1.5σ",
		entrySigma: 1.25,
		reversalExitSigma: 1.5,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: reversal z-exit +1R",
		entrySigma: 1.25,
		zExitMinR: 1,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: reversal -1.5 + z-exit +1R",
		entrySigma: 1.5,
		zExitMinR: 1,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: FLOW >= +1%",
		entrySigma: 1.25,
		strategy: "flow",
		minEntryScore: 1,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: FLOW >= +2%",
		entrySigma: 1.25,
		strategy: "flow",
		minEntryScore: 2,
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: DUAL z20 -1.25 + z5 -1",
		entrySigma: 1.25,
		strategy: "dual",
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: FLOW-TILT reversal",
		entrySigma: 1.25,
		strategy: "flow_tilt",
		maxPositions: null,
	},
	{
		...BASE,
		name: "no-cap: momentum (daily proxy)",
		entrySigma: 1.25,
		signalMode: "momentum",
		maxPositions: null,
	},
	// Target-weight top-ups: add to an existing name when it is below the
	// confidence target weight (12% cap / 1.5 × score multiplier). Each
	// position keeps its original entry, stop and target; added shares join
	// the same exit ladder.
	{
		...BASE,
		name: "no-cap: reversal + top-up (signal)",
		maxPositions: null,
		entrySigma: 1.25,
		topUp: "eligible",
	},
	{
		...BASE,
		name: "no-cap: reversal + top-up (always)",
		maxPositions: null,
		entrySigma: 1.25,
		topUp: "always",
	},
	{
		...BASE,
		name: "no-cap: reversal + top-up (signal, 1% gap)",
		maxPositions: null,
		entrySigma: 1.25,
		topUp: "eligible",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: reversal + top-up (always, 1% gap)",
		maxPositions: null,
		entrySigma: 1.25,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	// Deposit-dilution test: 25% of NAV arrives every 90 trading days. Returns
	// are unitised (time-weighted) so the inflows themselves do not move CAGR.
	{
		...BASE,
		name: "no-cap + 25% deposit/90d (no top-up)",
		maxPositions: null,
		entrySigma: 1.25,
		depositEveryDays: 90,
		depositPctOfNav: 25,
	},
	{
		...BASE,
		name: "no-cap + 25% deposit/90d + top-up (signal)",
		maxPositions: null,
		entrySigma: 1.25,
		topUp: "eligible",
		depositEveryDays: 90,
		depositPctOfNav: 25,
	},
	{
		...BASE,
		name: "no-cap + 25% deposit/90d + top-up (always)",
		maxPositions: null,
		entrySigma: 1.25,
		topUp: "always",
		depositEveryDays: 90,
		depositPctOfNav: 25,
	},
	// Growth experiments. These move code-level policy limits, so they are
	// research variants rather than recommended live settings.
	{
		...BASE,
		name: "no-cap: 100% equity, 0% reserve",
		maxPositions: null,
		entrySigma: 1.25,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 15% name cap",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 15,
	},
	{
		...BASE,
		name: "no-cap: 20% name cap",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 20,
	},
	{
		...BASE,
		name: "no-cap: 25% name cap",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
	},
	{
		...BASE,
		name: "no-cap: 15% cap + 100% equity",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 15,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 20% cap + 100% equity",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 20,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 25% cap + 100% equity",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 15% cap + 100% + top-up (1%)",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 15,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "eligible",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 20% cap + 100% + top-up (1%)",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 20,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "eligible",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 25% cap + 100% + top-up (1%)",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "eligible",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 30% cap + 100% equity",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 30,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 30% cap + 100% + top-up (1%)",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 30,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "eligible",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 30% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 30,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 25% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 20% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 20,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 15% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 15,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 35% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 35,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 40% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 40,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 35% cap + 100% equity",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 35,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 40% cap + 100% equity",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 40,
		maxEquityPct: 100,
		minCashReservePct: 0,
	},
	{
		...BASE,
		name: "no-cap: 40% cap + 100% + top-up (1%)",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 40,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "eligible",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 50% cap + 100% + top-up always",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 50,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
	},
	{
		...BASE,
		name: "no-cap: 25% cap + 100% + top-up always, risk 0.75%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: 0.75,
	},
	{
		...BASE,
		name: "no-cap: 30% cap + 100% + top-up always, risk 0.75%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 30,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: 0.75,
	},
	{
		...BASE,
		name: "no-cap: 40% cap + 100% + top-up always, risk 0.75%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 40,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: 0.75,
	},
	{
		...BASE,
		name: "no-cap: 25% cap + 100% + top-up always, risk 1%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: 1,
	},
	{
		...BASE,
		name: "no-cap: 30% cap + 100% + top-up always, risk 1%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 30,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: 1,
	},
	{
		...BASE,
		name: "no-cap: 40% cap + 100% + top-up always, risk 1%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 40,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: 1,
	},
	...([20, 22, 24, 26, 28] as const).flatMap((cap) =>
		[0.75, 1].map((risk): Variant => ({
			...BASE,
			name: `no-cap: ${cap}% cap + 100% + top-up always, risk ${risk}%`,
			maxPositions: null,
			entrySigma: 1.25,
			maxStockWeightPct: cap,
			maxEquityPct: 100,
			minCashReservePct: 0,
			topUp: "always",
			topUpMinGapPct: 1,
			riskPerTradePct: risk,
		})),
	),
	...([0.6, 0.65, 0.7] as const).map((risk): Variant => ({
		...BASE,
		name: `no-cap: 25% cap + 100% + top-up always, risk ${risk}%`,
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 1,
		riskPerTradePct: risk,
	})),
	{
		...BASE,
		name: "no-cap: 25% cap + 100% + top-up always, risk 0.75%, gap 0.5%",
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 25,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always",
		topUpMinGapPct: 0.5,
		riskPerTradePct: 0.75,
	},
	...(
		[
			{ label: "entry -1.5", overrides: { entrySigma: 1.5 } },
			{ label: "entry -1.0", overrides: { entrySigma: 1.0 } },
			{ label: "score 72", overrides: { minEntryScore: 72 } },
			{ label: "z-exit +1.5σ", overrides: { reversalExitSigma: 1.5 } },
			{ label: "z-exit at +1R", overrides: { zExitMinR: 1 } },
			{ label: "time stop 30d", overrides: { timeStopDays: 30 } },
			{ label: "no scale-out", overrides: { scaleOutFraction: 0 } },
			{ label: "target 3R, trim 2R", overrides: { targetR: 3, scaleOutR: 2 } },
		] as const
	).map(({ label, overrides }) => ({
		...BASE,
		maxPositions: null,
		entrySigma: 1.25,
		maxStockWeightPct: 26,
		maxEquityPct: 100,
		minCashReservePct: 0,
		topUp: "always" as const,
		topUpMinGapPct: 1,
		riskPerTradePct: 0.75,
		...overrides,
		name: `26% growth: ${label}`,
	})),
];

/**
 * Confidence multiplier, optionally rescaled over the *eligible* score range.
 *
 * `confidenceMultiplier` maps 0..100 to 0.5..1.5, but the entry floor is 65, so
 * the live book can never size below 1.15x (9.2% of NAV). The rescaled version
 * maps the floor to 0.5x so a marginal name gets half the weight of a strong
 * one, which is what the 4-12% range in the docs actually implies.
 */
function pct(value: number): string {
	return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

async function loadDailyCandles(): Promise<Map<number, CapitalCandle[]>> {
	const snapshot = process.env.CAPITAL_CANDLES_FILE;
	const rows: CandleRow[] = snapshot
		? JSON.parse(await Bun.file(snapshot).text()).map(
				(row: {
					stock_id: number;
					ts: number;
					open: string;
					high: string;
					low: string;
					close: string;
					shares: number | null;
				}) => ({
					stock_id: row.stock_id,
					bucket_start: new Date(row.ts * 1000),
					open: row.open,
					high: row.high,
					low: row.low,
					close: row.close,
					shares: row.shares,
				}),
			)
		: await (async () => {
				const sql = createSqlClient();
				const dbRows = await sql<CandleRow[]>`
					SELECT stock_id, bucket_start, open, high, low, close, shares
					FROM capital_market_candles
					WHERE interval_minutes = 1440
					ORDER BY stock_id, bucket_start
				`;
				await sql.end();
				return dbRows;
			})();
	const byStock = new Map<number, CapitalCandle[]>();
	for (const row of rows) {
		const list = byStock.get(row.stock_id) ?? [];
		list.push({
			timestamp: row.bucket_start.getTime() / 1000,
			open: price(row, "open"),
			high: price(row, "high"),
			low: price(row, "low"),
			close: price(row, "close"),
			shares:
				row.shares === null || row.shares === undefined
					? null
					: Number(row.shares),
		});
		byStock.set(row.stock_id, list);
	}
	return byStock;
}

async function main() {
	const byStock = await loadDailyCandles();
	console.log(
		`Loaded ${byStock.size} stocks, ${[...byStock.values()].reduce((sum, candles) => sum + candles.length, 0).toLocaleString()} daily candles.`,
	);
	const filter = process.env.CAPITAL_BACKTEST_FILTER;
	const selectedVariants = filter
		? VARIANTS.filter((variant) => variant.name.includes(filter))
		: VARIANTS;
	const results = selectedVariants.map((variant) =>
		simulate(byStock, variant, { fromTs: FROM_TS }),
	);
	console.log("");
	console.log(
		"variant".padEnd(44),
		"CAGR".padStart(8),
		"Sharpe".padStart(8),
		"MaxDD".padStart(8),
		"Trades".padStart(7),
		"Win%".padStart(7),
		"AvgR".padStart(7),
		"Hold".padStart(6),
		"Deploy".padStart(7),
	);
	for (const result of results) {
		const metrics = result.metrics;
		console.log(
			metrics.label.padEnd(44),
			pct(metrics.cagrPct).padStart(8),
			metrics.sharpe.toFixed(2).padStart(8),
			pct(-metrics.maxDrawdownPct).padStart(8),
			String(metrics.trades).padStart(7),
			pct(metrics.winRatePct).padStart(7),
			metrics.avgRPct.toFixed(2).padStart(7),
			`${metrics.avgHoldDays.toFixed(0)}d`.padStart(6),
			pct(metrics.avgDeployedPct).padStart(7),
		);
	}
	console.log("");
	for (const result of results) {
		const m = result.metrics;
		console.log(
			`${m.label}: stops ${m.stops}, targets ${m.targets}, reversals ${m.reversals}, trail ${m.trails}, time ${m.timeStops}, top-ups ${m.topUps}, max deploy ${m.maxDeployedPct.toFixed(1)}%`,
		);
	}

	// 50/50 capital split of two named variants (daily-rebalanced mixture).
	const a = results.find(
		(r) => r.metrics.label === (process.env.CAPITAL_MIX_A ?? "entry -1.25"),
	);
	const b = results.find(
		(r) =>
			r.metrics.label ===
			(process.env.CAPITAL_MIX_B ?? "FLOW only (7d shares >= +1%)"),
	);
	if (a && b) {
		const equity = [START_NAV];
		for (let i = 1; i < a.equity.length; i++) {
			const ra = (a.equity[i] ?? 1) / (a.equity[i - 1] ?? 1) - 1;
			const rb = (b.equity[i] ?? 1) / (b.equity[i - 1] ?? 1) - 1;
			equity.push((equity[i - 1] ?? START_NAV) * (1 + (ra + rb) / 2));
		}
		const days = equity.length - 1;
		const cagr =
			(Math.pow(
				(equity.at(-1) ?? START_NAV) / START_NAV,
				365 / Math.max(1, days),
			) -
				1) *
			100;
		const returns = equity.slice(1).map((v, i) => v / (equity[i] ?? v) - 1);
		const mean =
			returns.reduce((x, y) => x + y, 0) / Math.max(1, returns.length);
		const variance =
			returns.reduce((x, y) => x + (y - mean) ** 2, 0) /
			Math.max(1, returns.length - 1);
		const sharpe =
			variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(365) : 0;
		let peak = START_NAV;
		let dd = 0;
		for (const value of equity) {
			peak = Math.max(peak, value);
			dd = Math.max(dd, ((peak - value) / peak) * 100);
		}
		console.log("");
		console.log(`MIXTURE 50/50: ${a.metrics.label} + ${b.metrics.label}`);
		console.log(
			`CAGR ${pct(cagr)} | Sharpe ${sharpe.toFixed(2)} | MaxDD ${pct(-dd)}`,
		);
	}
}

await main();
