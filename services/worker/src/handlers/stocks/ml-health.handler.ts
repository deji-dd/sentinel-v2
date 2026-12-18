/**
 * Capital ML health monitor and auto-disable guard.
 *
 * Hourly, scores the active shadow model on its own evaluated predictions
 * over a trailing window. If ranking IC, calibration, shadow drawdown or
 * live-vs-trained hit-rate drift breach their limits, the worker switches
 * `ml_enabled` off for that book, writes an audit row and alerts the
 * owner. It never trains and never enables ML by itself.
 *
 * Statistical guardrails, because the metrics are noisy and the
 * predictions overlap (each carries a 20-day horizon): the guard only
 * arms after a raised minimum of evaluated predictions, the shadow
 * drawdown compounds non-overlapping horizon blocks rather than every
 * overlapping return as if sequential, a degenerate constant-probability
 * model counts as an IC breach instead of reading a benign IC of 0, and a
 * single metric breaching in a single hourly cycle never disables —
 * disabling requires either two breached metrics at once or the same
 * metric breaching in two consecutive cycles for the same book and model,
 * where the previous cycle's health row must be recent (see
 * {@link MAX_PREVIOUS_HEALTH_AGE_MS}) and postdate the last manual
 * disable, so a stale row from before a re-enable or an outage can never
 * supply the "persisted" half. IC is computed on within-day-demeaned
 * probabilities/returns (fixed-effects correlation), so a market-wide
 * day effect cannot masquerade as ranking signal. When ML is not
 * enabled on a book (or no model is active) the cycle is idle and
 * writes no health row.
 *
 * Known label skew (accepted, small vs the 15pp drift bound): live
 * outcomes enter at the engine's intraday price and exclude the rest
 * of the entry day, while the trainer's labels enter at next-bar open
 * plus a 5bps delay cost — hit-rate/calibration/drift below are
 * therefore measured against a slightly different label than the
 * trained `testBaseRate` they are compared to.
 */
import {
	capitalOperatingBooks,
	disableCapitalMlOnHealthBreach,
	getActiveCapitalMlModel,
	getCapitalConfig,
	getEvaluatedCapitalMlPredictions,
	getLatestCapitalMlHealth,
	insertCapitalMlHealth,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type { CapitalAlertPayload, CapitalBook } from "@sentinel/schemas";
import {
	calibrationBuckets,
	CAPITAL_ML_HORIZON_DAYS,
	Logger,
	pearsonCorrelation,
} from "@sentinel/utils";

const logger = new Logger("Worker", "CapitalMlHealth");

/**
 * Trailing evaluation window. 90 days gives the raised minimum below room
 * to accumulate evaluated 20-day outcomes and several non-overlapping
 * horizon blocks; the previous 30-day window held only ~1–2 blocks.
 */
export const WINDOW_DAYS = 90;
/**
 * Minimum evaluated predictions (for the active model, in-window) before
 * any metric is trusted. At the old minimum of 20 the IC standard error
 * is ~0.22, so a healthy model breached `MIN_IC` about half the time;
 * with overlapping horizons the effective sample is smaller still, hence
 * the raised raw count plus the persistence / 2-metric requirements.
 */
export const MIN_EVALUATIONS = 200;
export const MIN_IC = -0.01;
export const MAX_CALIBRATION_ERROR = 0.08;
export const MAX_SHADOW_DRAWDOWN_PCT = 5;
export const MAX_LIVE_VS_BACKTEST_PCT = 15;
/** Single-metric breaches must persist; two at once may act immediately. */
export const MIN_BREACHED_METRICS_TO_DISABLE = 2;
/**
 * How old the previous cycle's health row may be and still count as
 * "persisted". The guard runs hourly, so two intervals of slack covers a
 * delayed/retried cycle without letting a row from before a manual
 * disable→re-enable or a multi-day outage supply the second breach.
 */
export const MAX_PREVIOUS_HEALTH_AGE_MS = 3 * 3_600_000;

function broadcastAlert(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital ML alert:", err),
	);
}

export function weightedCalibrationError(
	probabilities: number[],
	labels: number[],
): number {
	const buckets = calibrationBuckets(probabilities, labels, 5);
	let weighted = 0;
	let total = 0;
	for (const bucket of buckets) {
		weighted +=
			Math.abs(bucket.meanProbability - bucket.observedRate) * bucket.count;
		total += bucket.count;
	}
	return total ? weighted / total : 0;
}

export function shadowDrawdownPct(returnsPct: number[]): number {
	let equity = 1;
	let peak = 1;
	let worst = 0;
	for (const value of returnsPct) {
		equity *= 1 + value / 100;
		peak = Math.max(peak, equity);
		worst = Math.max(worst, 1 - equity / peak);
	}
	return worst * 100;
}

/** Trainer parity: `blockReturns` in capital-ml-train selects top-K per block day. */
export const BLOCK_TOP_K = 5;

/**
 * One return per non-overlapping horizon block: group predictions by
 * calendar day, keep the top-{@link BLOCK_TOP_K} by probability for the
 * day (the same selection the trainer's `blockReturns` compounds — all
 * logged predictions would grade the rule universe, not the model's
 * trades), and average their realized returns. Compounding every
 * overlapping 20-day return sequentially — the old behaviour — counted
 * the same market move ~20 times and breached in any down month.
 *
 * Deliberate divergences from the trainer's `blockReturns`: the trainer
 * strides every horizon-th *present* date from its sample start (and
 * applies a score floor), while health blocks are anchored to epoch
 * day-number (`epochDay % horizonDays == 0`) with no floor. Epoch
 * anchoring is intentional — the health sample is a trailing,
 * newest-first-limited window, so a sample-relative stride re-phases
 * hourly as rows enter/leave and the drawdown jumps for non-economic
 * reasons; epoch anchoring keeps each block's identity stable as the
 * window slides. The two block sets (and counts) therefore differ
 * when days are missing/sparse — health drawdown is a stability
 * guard, not a trainer-metric reproduction.
 */
export function nonOverlappingBlockReturns(
	predictions: ReadonlyArray<{
		createdAt: Date;
		realizedReturnPct: number | null;
		probability?: number;
	}>,
	horizonDays = CAPITAL_ML_HORIZON_DAYS,
): number[] {
	const byDate = new Map<string, (typeof predictions)[number][]>();
	for (const row of predictions) {
		const day = row.createdAt.toISOString().slice(0, 10);
		const values = byDate.get(day) ?? [];
		values.push(row);
		byDate.set(day, values);
	}
	const stride = Math.max(1, horizonDays);
	const blocks: number[] = [];
	for (const day of [...byDate.keys()].sort()) {
		const epochDay = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
		if (!Number.isFinite(epochDay) || epochDay % stride !== 0) continue;
		const selected = [...(byDate.get(day) ?? [])]
			.sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0))
			.slice(0, BLOCK_TOP_K);
		if (selected.length === 0) continue;
		blocks.push(
			selected.reduce((sum, row) => sum + (row.realizedReturnPct ?? 0), 0) /
				selected.length,
		);
	}
	return blocks;
}

function populationStd(values: readonly number[]): number {
	if (values.length < 2) return 0;
	const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
	const variance =
		values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
	return Math.sqrt(variance);
}

/**
 * Rank IC with calendar-day effects removed: demean probabilities and
 * realized returns within each prediction day, then pool the demeaned
 * series into one Pearson correlation. A market-wide day (everything up
 * or down together) otherwise masquerades as cross-sectional ranking
 * signal in the pooled correlation, and sparse days (a handful of
 * stocks) make per-day correlations meaningless on their own — the
 * fixed-effects pooling uses every row while still removing day means.
 * Returns null when either demeaned series is constant (no identifiable
 * ranking signal that day-structure).
 */
export function withinDayDemeanedIc(
	predictions: ReadonlyArray<{
		createdAt: Date;
		probability: number;
		realizedReturnPct: number | null;
	}>,
): number | null {
	const byDate = new Map<string, (typeof predictions)[number][]>();
	for (const row of predictions) {
		const day = row.createdAt.toISOString().slice(0, 10);
		const values = byDate.get(day) ?? [];
		values.push(row);
		byDate.set(day, values);
	}
	const demeanedProbabilities: number[] = [];
	const demeanedReturns: number[] = [];
	for (const rows of byDate.values()) {
		if (rows.length < 2) continue;
		const meanProbability =
			rows.reduce((sum, row) => sum + row.probability, 0) / rows.length;
		const meanReturn =
			rows.reduce((sum, row) => sum + (row.realizedReturnPct ?? 0), 0) /
			rows.length;
		for (const row of rows) {
			demeanedProbabilities.push(row.probability - meanProbability);
			demeanedReturns.push((row.realizedReturnPct ?? 0) - meanReturn);
		}
	}
	// pearsonCorrelation reads n<3 as a benign 0 — treat insufficient
	// demeaned sample as unidentifiable instead (the cycle breaches on
	// a null IC when guard data exists).
	if (demeanedProbabilities.length < 3) return null;
	// Same scale-aware degeneracy thresholds as the raw series: a
	// within-day-constant-but-across-days-varying probability series
	// demeans to ~0 variance and must not produce a spurious ±1 IC
	// from floating-point noise.
	if (
		populationStd(demeanedProbabilities) <= 1e-6 ||
		populationStd(demeanedReturns) <= 1e-9
	) {
		return null;
	}
	return pearsonCorrelation(demeanedProbabilities, demeanedReturns);
}

/**
 * A model emitting (near-)constant probabilities carries no ranking
 * signal. `pearsonCorrelation` reads that as IC 0 — benign under the old
 * any-breach rule, a fail-open hole — so degeneracy is detected here and
 * counted as an IC breach by the cycle.
 */
export function isDegenerateProbabilities(probabilities: number[]): boolean {
	// Scale-aware: Pearson is scale-invariant, so probabilities confined
	// to a 1e-7 band are constant for ranking purposes even though they
	// are not bit-identical — their "IC" would be amplified noise.
	return probabilities.length < 2 || populationStd(probabilities) <= 1e-6;
}

/**
 * Constant realized returns carry no ranking information either:
 * Pearson reads dy=0 as a benign IC of 0. Detected separately so the
 * cycle can count it as the same undefined-IC breach.
 */
export function isDegenerateReturns(returns: readonly number[]): boolean {
	return returns.length < 2 || populationStd(returns) <= 1e-9;
}

export type MlBreachMetric =
	"ic" | "calibration" | "drawdown" | "liveVsBacktest";

/**
 * Maps human-readable breach reasons back to the metric that produced
 * them, so persistence can require the *same* metric to breach in
 * consecutive cycles (reason strings are prefixed with the metric name).
 */
export function mlBreachMetricKeys(
	reasons: readonly string[],
): MlBreachMetric[] {
	const keys = new Set<MlBreachMetric>();
	for (const reason of reasons) {
		const lower = reason.toLowerCase();
		if (
			lower.startsWith("ic ") ||
			lower.startsWith("ic:") ||
			lower.startsWith("rolling ic")
		) {
			keys.add("ic");
		} else if (lower.startsWith("calibration")) {
			keys.add("calibration");
		} else if (lower.startsWith("shadow drawdown")) {
			keys.add("drawdown");
		} else if (lower.startsWith("live vs backtest")) {
			keys.add("liveVsBacktest");
		}
	}
	return [...keys];
}

/**
 * A breach is actionable (may disable ML) only with corroboration:
 * at least {@link MIN_BREACHED_METRICS_TO_DISABLE} distinct metrics
 * breached in this cycle, or any metric persisted from the previous
 * consecutive cycle for the same book and model.
 */
export function isActionableMlBreach(
	metricKeys: readonly string[],
	persistedBreach: boolean,
): boolean {
	return (
		metricKeys.length >= MIN_BREACHED_METRICS_TO_DISABLE ||
		(metricKeys.length > 0 && persistedBreach)
	);
}

export interface MlHealthResult {
	book: CapitalBook;
	evaluated: number;
	ic: number | null;
	calibrationError: number | null;
	drawdownPct: number | null;
	hitRate: number | null;
	/** Any metric breached this cycle (the health-row `breached` flag). */
	breached: boolean;
	/** Distinct metrics breached this cycle. */
	breachMetrics: MlBreachMetric[];
	/** A metric breached in the previous consecutive cycle for this model. */
	persistedBreach: boolean;
	reasons: string[];
	disabled: boolean;
}

function idleResult(book: CapitalBook, reason: string): MlHealthResult {
	return {
		book,
		evaluated: 0,
		ic: null,
		calibrationError: null,
		drawdownPct: null,
		hitRate: null,
		breached: false,
		breachMetrics: [],
		persistedBreach: false,
		reasons: [reason],
		disabled: false,
	};
}

export async function runCapitalMlHealthCycle(
	book: CapitalBook,
): Promise<MlHealthResult> {
	const config = await getCapitalConfig(book);

	// Idle books write no hourly health row: with ML never enabled there
	// is nothing for the guard to protect, and the row would accumulate
	// forever (retention now bounds the armed books' rows).
	if (!config.mlEnabled) {
		return idleResult(book, `ML not enabled on ${book}; health guard idle`);
	}

	const model = await getActiveCapitalMlModel();
	if (!model) {
		return idleResult(book, "no active ML model; health guard idle");
	}

	const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
	// Only the active model's own predictions may judge it: a newly
	// promoted model must never be disabled (or cleared) on its
	// predecessor's outcomes.
	const predictions = await getEvaluatedCapitalMlPredictions(book, since, {
		modelId: model.id,
	});
	const modelMetrics = (model.metrics ?? {}) as {
		testBaseRate?: number;
	};

	let ic: number | null = null;
	let calibrationError: number | null = null;
	let drawdownPct: number | null = null;
	let hitRate: number | null = null;
	let liveVsBacktestPct: number | null = null;
	const reasons: string[] = [];

	if (predictions.length < MIN_EVALUATIONS) {
		reasons.push(
			`only ${predictions.length} evaluated predictions (need ${MIN_EVALUATIONS})`,
		);
	} else {
		const probabilities = predictions.map((row) => row.probability);
		const labels = predictions.map((row) => (row.barrierHit === 1 ? 1 : 0));
		const returns = predictions.map((row) => row.realizedReturnPct ?? 0);
		const degenerate =
			isDegenerateProbabilities(probabilities) || isDegenerateReturns(returns);
		ic = degenerate ? null : withinDayDemeanedIc(predictions);
		calibrationError = weightedCalibrationError(probabilities, labels);
		drawdownPct = shadowDrawdownPct(nonOverlappingBlockReturns(predictions));
		hitRate =
			labels.reduce<number>((sum, value) => sum + value, 0) / labels.length;
		const trained = modelMetrics.testBaseRate;
		if (typeof trained === "number") {
			liveVsBacktestPct = (hitRate - trained) * 100;
		}
		if (degenerate) {
			reasons.push(
				"IC undefined: constant probabilities carry no ranking signal",
			);
		} else if (ic === null) {
			// Raw series vary, but no within-day ranking is identifiable
			// (singleton days dropped, or within-day variance ~0). That
			// is the same fail-open hole as constant probabilities —
			// recorded as an IC breach, never silently benign.
			reasons.push(
				"IC undefined: no within-day ranking signal in the evaluated window",
			);
		} else if (ic < MIN_IC) {
			reasons.push(`IC ${ic.toFixed(3)} below ${MIN_IC}`);
		}
		if (calibrationError > MAX_CALIBRATION_ERROR) {
			reasons.push(
				`calibration error ${calibrationError.toFixed(3)} above ${MAX_CALIBRATION_ERROR}`,
			);
		}
		if (drawdownPct > MAX_SHADOW_DRAWDOWN_PCT) {
			reasons.push(
				`shadow drawdown ${drawdownPct.toFixed(1)}% above ${MAX_SHADOW_DRAWDOWN_PCT}%`,
			);
		}
		if (
			liveVsBacktestPct !== null &&
			Math.abs(liveVsBacktestPct) > MAX_LIVE_VS_BACKTEST_PCT
		) {
			reasons.push(
				`live vs backtest hit rate ${liveVsBacktestPct.toFixed(1)}pp outside ±${MAX_LIVE_VS_BACKTEST_PCT}pp`,
			);
		}
	}

	const hasGuardData = predictions.length >= MIN_EVALUATIONS;
	const breached = hasGuardData && reasons.length > 0;
	const breachMetrics = hasGuardData ? mlBreachMetricKeys(reasons) : [];

	// Persistence: the previous consecutive cycle for this book + model
	// breached, on at least one metric that is breaching again now. The
	// previous row must be recent ({@link MAX_PREVIOUS_HEALTH_AGE_MS})
	// and postdate the config's last write (`config.updatedAt`, bumped
	// by every config patch including manual disable/re-enable — the
	// manual path never stamps `mlDisabledAt`, so that column cannot
	// serve as the watermark): idle cycles write no row, so without
	// both bounds a stale breached row from before a disable→re-enable
	// or a multi-day outage would count as the "second consecutive
	// cycle" and disable on first sight after re-enable. Postdating
	// `updatedAt` also excludes the disabling cycle's own row after a
	// quick operator re-enable.
	let persistedBreach = false;
	if (breached) {
		const previousSince = new Date(Date.now() - MAX_PREVIOUS_HEALTH_AGE_MS);
		const previous = await getLatestCapitalMlHealth(book, model.id, {
			since: previousSince,
		});
		if (previous?.breached && previous.createdAt > config.updatedAt) {
			const previousMetrics = mlBreachMetricKeys(previous.reasons ?? []);
			persistedBreach = previousMetrics.some((metric) =>
				breachMetrics.includes(metric),
			);
		}
	}
	const actionable =
		breached && isActionableMlBreach(breachMetrics, persistedBreach);

	const health = {
		book,
		modelId: model.id,
		windowDays: WINDOW_DAYS,
		evaluatedCount: predictions.length,
		ic,
		hitRate,
		calibrationError,
		drawdownPct,
		trainingBaseRate:
			typeof modelMetrics.testBaseRate === "number"
				? modelMetrics.testBaseRate
				: null,
		liveVsBacktestPct,
		breached,
		reasons,
		action: "none",
	};

	let disabled = false;
	if (actionable && config.mlKillSwitchEnabled) {
		const reason = reasons.join("; ");
		// Atomic: conditional config update + audit + health snapshot in
		// one transaction. Zero updated rows means an operator changed
		// the config after this cycle read it — the snapshot records
		// "none" and no audit claims a disable that did not happen.
		disabled = await disableCapitalMlOnHealthBreach({
			book,
			reason,
			health,
			// CAS on the config row as read at cycle start: any operator
			// edit since (even one leaving both flags true) makes the
			// conditional update match zero rows instead of disabling a
			// config this cycle never evaluated.
			expectedUpdatedAt: config.updatedAt,
		});
		if (disabled) {
			broadcastAlert({
				kind: "risk",
				book,
				title: `ML auto-disabled on ${book}`,
				body: `The ML overlay was switched off automatically: ${reason}. It will not re-enable itself.`,
				fields: [
					{ name: "Rolling IC", value: ic?.toFixed(3) ?? "n/a" },
					{
						name: "Calibration error",
						value: calibrationError?.toFixed(3) ?? "n/a",
					},
					{
						name: "Shadow drawdown",
						value: drawdownPct === null ? "n/a" : `${drawdownPct.toFixed(1)}%`,
					},
				],
				link: "/desk",
			});
			logger.warn(`ML auto-disabled on ${book}: ${reason}`);
		} else {
			logger.warn(
				`ML health breach was actionable on ${book} but the config changed concurrently; ML was not disabled by this cycle: ${reason}`,
			);
		}
	} else {
		await insertCapitalMlHealth(health);
		if (breached && !config.mlKillSwitchEnabled) {
			logger.warn(
				`ML health breached on ${book}, but the kill switch is disabled: ${reasons.join("; ")}`,
			);
		} else if (breached) {
			logger.warn(
				`ML health breached on ${book} but is not yet actionable (needs ${MIN_BREACHED_METRICS_TO_DISABLE} metrics or a persisted repeat breach): ${reasons.join("; ")}`,
			);
		}
	}

	return {
		book,
		evaluated: predictions.length,
		ic,
		calibrationError,
		drawdownPct,
		hitRate,
		breached,
		breachMetrics,
		persistedBreach,
		reasons,
		disabled,
	};
}

/** Health-check cycle for the operating books; one failing never skips another. */
export async function runCapitalMlHealthCycles(): Promise<void> {
	for (const book of capitalOperatingBooks()) {
		try {
			await runCapitalMlHealthCycle(book);
		} catch (error) {
			logger.error(
				`ML health check failed for ${book}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}
