import {
	type CapitalRuleVariant,
	type RuleBacktestMetrics,
	simulateRuleVariant,
} from "./capital-rule-backtest";
/**
 * Automated re-estimation of the deterministic reversal alpha.
 *
 * The research note asks for a quarterly re-estimate of the reversal edge. The
 * ML trainer already re-runs the rule on fresh data every 30 days, but nothing
 * re-checked or re-tuned the rule's two configurable alpha knobs: the entry
 * z-score threshold and the thesis-exit z-score threshold. This module is the
 * pure decision layer for that job.
 *
 * It evaluates two adjacent, non-overlapping 12-month windows with the same
 * path-consistent simulator the research backtest uses (`simulateRuleVariant`).
 * A candidate is applied only when it beats the incumbent with the same exit
 * ladder, same costs, and same universe in BOTH windows: a narrow, pre-registered
 * grid, a minimum trade sample, a CAGR margin, no Sharpe regression and no
 * material max-drawdown regression. The candidate with the strongest *worse*
 * window wins. That is deliberately conservative: any parameter move is a
 * one-step config change (entry/exit sigma), never a change to the score
 * weights or the risk policy.
 */
import type { CapitalCandle } from "./capital-signals";

const DAY = 86_400;

/** How stale the latest estimate may be before the worker runs again. */
export const RULE_REESTIMATE_INTERVAL_DAYS = 90;
/** Length of each of the two adjacent evaluation windows. */
export const RULE_REESTIMATE_WINDOW_DAYS = 365;
export const RULE_REESTIMATE_MIN_TRADES = 30;
/** A candidate must beat the incumbent's CAGR by this fraction in both windows. */
export const RULE_REESTIMATE_MIN_CAGR_IMPROVEMENT = 0.2;
/** The max-drawdown allowed regression (ratio to the incumbent's). */
export const RULE_REESTIMATE_MAX_DRAWDOWN_RATIO = 1.25;
/** Alert thresholds for the current rule's recent (latest 12m) estimate. */
export const RULE_REESTIMATE_DECAY_CAGR_PCT = 0;
export const RULE_REESTIMATE_DECAY_SHARPE = 0.5;

/**
 * Pre-registered grid. Only the two live signal thresholds are candidates:
 * score weights, entry score and the risk ladder are code-level policy and
 * must not be auto-tuned from a 35-stock sample. The incumbent is added at
 * evaluation time (and de-duplicated).
 */
export const RULE_REESTIMATE_GRID = [
	{ label: "entry -1.0", entrySigma: 1.0, reversalExitSigma: 1.0 },
	{ label: "entry -1.25", entrySigma: 1.25, reversalExitSigma: 1.0 },
	{ label: "entry -1.5", entrySigma: 1.5, reversalExitSigma: 1.0 },
	{ label: "exit +0.75", entrySigma: 1.25, reversalExitSigma: 0.75 },
	{ label: "exit +1.25", entrySigma: 1.25, reversalExitSigma: 1.25 },
	{ label: "exit +1.5", entrySigma: 1.25, reversalExitSigma: 1.5 },
] as const;

export interface RuleReestimateCandidate {
	label: string;
	entrySigma: number;
	reversalExitSigma: number;
	recent: RuleBacktestMetrics;
	prior: RuleBacktestMetrics;
	passes: boolean;
	reasons: string[];
}

export interface RuleReestimateOutcome {
	/** ISO timestamp of the newest daily candle the estimate is based on. */
	asOf: string;
	incumbent: {
		entrySigma: number;
		reversalExitSigma: number;
		recent: RuleBacktestMetrics;
		prior: RuleBacktestMetrics;
	};
	candidates: RuleReestimateCandidate[];
	winner: RuleReestimateCandidate | null;
	/** True when the incumbent's latest window has lost the evidence of an edge. */
	decayed: boolean;
	decayReasons: string[];
}

function windowCandles(
	byStock: Map<number, CapitalCandle[]>,
	toTs: number,
): Map<number, CapitalCandle[]> {
	const result = new Map<number, CapitalCandle[]>();
	for (const [stockId, candles] of byStock) {
		result.set(
			stockId,
			candles.filter((candle) => candle.timestamp < toTs),
		);
	}
	return result;
}

interface WindowPair {
	fromTs: number;
	toTs: number;
}

function evaluationWindows(latestTs: number): {
	recent: WindowPair;
	prior: WindowPair;
} {
	const window = RULE_REESTIMATE_WINDOW_DAYS * DAY;
	return {
		recent: { fromTs: latestTs - window, toTs: latestTs + DAY },
		// The prior window ends where the recent one starts, with no overlap
		// and no gap.
		prior: { fromTs: latestTs - 2 * window, toTs: latestTs - window },
	};
}

function evaluateWindow(
	byStock: Map<number, CapitalCandle[]>,
	variant: CapitalRuleVariant,
	window: WindowPair,
): RuleBacktestMetrics {
	const truncated = windowCandles(byStock, window.toTs);
	return simulateRuleVariant(truncated, variant, {
		fromTs: window.fromTs,
	}).metrics;
}

export function compareRuleReestimateCandidate(
	candidate: RuleReestimateCandidate,
	incumbent: RuleReestimateOutcome["incumbent"],
): string[] {
	const reasons: string[] = [];
	if (
		candidate.recent.trades < RULE_REESTIMATE_MIN_TRADES ||
		candidate.prior.trades < RULE_REESTIMATE_MIN_TRADES
	) {
		reasons.push(
			`insufficient sample (${candidate.recent.trades}/${candidate.prior.trades} trades, need ${RULE_REESTIMATE_MIN_TRADES} each)`,
		);
		return reasons;
	}
	const need = 1 + RULE_REESTIMATE_MIN_CAGR_IMPROVEMENT;
	for (const [name, candidateMetrics, incumbentMetrics] of [
		["recent", candidate.recent, incumbent.recent],
		["prior", candidate.prior, incumbent.prior],
	] as const) {
		if (candidateMetrics.cagrPct < incumbentMetrics.cagrPct * need) {
			reasons.push(`${name} CAGR does not clear +20% vs the incumbent`);
		}
		if (candidateMetrics.sharpe < incumbentMetrics.sharpe) {
			reasons.push(`${name} Sharpe is lower than the incumbent`);
		}
		if (
			candidateMetrics.maxDrawdownPct >
			incumbentMetrics.maxDrawdownPct * RULE_REESTIMATE_MAX_DRAWDOWN_RATIO
		) {
			reasons.push(`${name} max drawdown is materially worse`);
		}
	}
	if (candidate.recent.cagrPct <= 0) {
		reasons.push("recent CAGR is not positive");
	}
	return reasons;
}

/**
 * Run the re-estimation on daily candles and return the full report.
 * Pure: the caller persists the outcome or applies the winner's patch.
 */
export function reestimateCapitalRule(input: {
	byStock: Map<number, CapitalCandle[]>;
	incumbent: CapitalRuleVariant;
}): RuleReestimateOutcome {
	const latestTs = Math.max(
		...[...input.byStock.values()].flatMap((candles) =>
			candles.map((candle) => candle.timestamp),
		),
	);
	const windows = evaluationWindows(latestTs);

	const variantFor = (
		entrySigma: number,
		reversalExitSigma: number,
	): CapitalRuleVariant => ({
		...input.incumbent,
		entrySigma,
		reversalExitSigma,
	});

	const incumbentRecent = evaluateWindow(
		input.byStock,
		input.incumbent,
		windows.recent,
	);
	const incumbentPrior = evaluateWindow(
		input.byStock,
		input.incumbent,
		windows.prior,
	);
	const incumbent = {
		entrySigma: input.incumbent.entrySigma,
		reversalExitSigma: input.incumbent.reversalExitSigma,
		recent: incumbentRecent,
		prior: incumbentPrior,
	};

	// Keep only candidates that actually change a knob; the incumbent's own
	// result is the baseline, not a candidate.
	const seen = new Set<string>();
	const candidates: RuleReestimateCandidate[] = [];
	for (const definition of RULE_REESTIMATE_GRID) {
		const key = `${definition.entrySigma}:${definition.reversalExitSigma}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (
			definition.entrySigma === incumbent.entrySigma &&
			definition.reversalExitSigma === incumbent.reversalExitSigma
		) {
			continue;
		}
		const variant = variantFor(
			definition.entrySigma,
			definition.reversalExitSigma,
		);
		const recent = evaluateWindow(input.byStock, variant, windows.recent);
		const prior = evaluateWindow(input.byStock, variant, windows.prior);
		const candidate: RuleReestimateCandidate = {
			label: definition.label,
			entrySigma: definition.entrySigma,
			reversalExitSigma: definition.reversalExitSigma,
			recent,
			prior,
			passes: false,
			reasons: [],
		};
		candidate.reasons = compareRuleReestimateCandidate(candidate, incumbent);
		candidate.passes = candidate.reasons.length === 0;
		candidates.push(candidate);
	}

	const passing = candidates
		.filter((candidate) => candidate.passes)
		.sort(
			(a, b) =>
				Math.min(b.recent.cagrPct, b.prior.cagrPct) -
				Math.min(a.recent.cagrPct, a.prior.cagrPct),
		);
	const winner = passing[0] ?? null;

	const decayReasons: string[] = [];
	if (incumbentRecent.cagrPct <= RULE_REESTIMATE_DECAY_CAGR_PCT) {
		decayReasons.push(
			`recent CAGR ${incumbentRecent.cagrPct.toFixed(2)}% is not positive`,
		);
	}
	if (incumbentRecent.sharpe < RULE_REESTIMATE_DECAY_SHARPE) {
		decayReasons.push(
			`recent Sharpe ${incumbentRecent.sharpe.toFixed(2)} is below ${RULE_REESTIMATE_DECAY_SHARPE}`,
		);
	}
	if (
		incumbentPrior.cagrPct > 0 &&
		incumbentRecent.cagrPct < incumbentPrior.cagrPct * 0.5
	) {
		decayReasons.push(
			`recent CAGR ${incumbentRecent.cagrPct.toFixed(2)}% is less than half the prior-year ${incumbentPrior.cagrPct.toFixed(2)}%`,
		);
	}

	return {
		asOf: new Date(latestTs * 1000).toISOString(),
		incumbent,
		candidates,
		winner,
		decayed: decayReasons.length > 0,
		decayReasons,
	};
}
