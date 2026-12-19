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
	CAPITAL_CONFIDENCE,
	CAPITAL_ENTRY_STOP,
	CAPITAL_EXIT,
	CAPITAL_SIZING,
	type CapitalCandle,
	type CapitalSignalMode,
	computeFeatures,
	confidenceMultiplier,
	entryStopDistance,
	evaluateExit,
	formatMoney,
	parseMoney,
	planEntry,
	scoreStock,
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

interface Variant {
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
function sizeMultiplier(score: number, variant: Variant): number {
	if (!variant.confidence) return 1;
	if (!variant.confidenceRescale) return confidenceMultiplier(score);
	const span = Math.max(1, 100 - variant.minEntryScore);
	const t = Math.min(1, Math.max(0, (score - variant.minEntryScore) / span));
	return 0.5 + t;
}

interface CandleRow {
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

interface Metrics {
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

function price(row: CandleRow, field: "open" | "high" | "low" | "close") {
	return Number(row[field]);
}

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

/** Equal-weight index of every stock's daily close, plus its regime flag. */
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
	variant: Variant,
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

function simulate(
	byStock: Map<number, CapitalCandle[]>,
	variant: Variant,
): {
	metrics: Metrics;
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

	const found = allDays.findIndex((day) => day >= FROM_TS);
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

async function main() {
	const byStock = await loadDailyCandles();
	console.log(
		`Loaded ${byStock.size} stocks, ${[...byStock.values()].reduce((sum, candles) => sum + candles.length, 0).toLocaleString()} daily candles.`,
	);
	const filter = process.env.CAPITAL_BACKTEST_FILTER;
	const selectedVariants = filter
		? VARIANTS.filter((variant) => variant.name.includes(filter))
		: VARIANTS;
	const results = selectedVariants.map((variant) => simulate(byStock, variant));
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
