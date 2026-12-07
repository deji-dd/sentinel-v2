import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
	capitalAuditLog,
	capitalMlHealth,
	capitalMlModels,
	capitalMlPredictions,
	db,
	eq,
	getActiveCapitalMlModel,
	getCapitalConfig,
	inArray,
	insertCapitalMlModel,
	updateCapitalConfig,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";

import {
	isActionableMlBreach,
	isDegenerateProbabilities,
	isDegenerateReturns,
	MIN_EVALUATIONS,
	mlBreachMetricKeys,
	nonOverlappingBlockReturns,
	runCapitalMlHealthCycle,
	shadowDrawdownPct,
	weightedCalibrationError,
	withinDayDemeanedIc,
} from "../src/handlers/stocks/ml-health.handler";

describe("capital ML health guard", () => {
	test("calibration error is small when bucket probabilities match outcomes", () => {
		// 0.25 entries all lose and 0.75 entries all win; bucket midpoints are
		// 0.3 and 0.7, so the residual is the bucket granularity, not drift.
		const probabilities = [0.25, 0.25, 0.75, 0.75];
		const labels = [0, 0, 1, 1];
		expect(weightedCalibrationError(probabilities, labels)).toBeCloseTo(
			0.25,
			10,
		);
	});

	test("calibration error rises when observed rates diverge", () => {
		const error = weightedCalibrationError([0.2, 0.2, 0.2, 0.2], [1, 1, 0, 0]);
		expect(error).toBeCloseTo(0.3, 10);
	});

	test("shadow drawdown compounds the return path", () => {
		expect(shadowDrawdownPct([0.1, -0.05, 0.02])).toBeGreaterThan(0);
		expect(shadowDrawdownPct([0.01, 0.02, 0.03])).toBe(0);
		expect(shadowDrawdownPct([-0.1, -0.1])).toBeGreaterThan(0.1);
	});

	test("overlapping daily returns do not compound in the block drawdown", () => {
		// 40 consecutive days of -1% overlapping 20-day outcomes: compounding
		// every return sequentially reads ~33% drawdown, while the
		// non-overlapping blocks (days 0 and 20) read only ~2%.
		const start = Date.UTC(2026, 0, 1, 12);
		const predictions = Array.from({ length: 40 }, (_, i) => ({
			createdAt: new Date(start + i * 86_400_000),
			realizedReturnPct: -1,
		}));
		const blocks = nonOverlappingBlockReturns(predictions);
		expect(blocks).toEqual([-1, -1]);
		expect(shadowDrawdownPct(blocks)).toBeLessThan(5);
		expect(
			shadowDrawdownPct(predictions.map((p) => p.realizedReturnPct)),
		).toBeGreaterThan(30);
	});

	test("constant probabilities are degenerate (IC would read a benign 0)", () => {
		expect(isDegenerateProbabilities([0.5, 0.5, 0.5])).toBe(true);
		expect(isDegenerateProbabilities([0.1, 0.9, 0.1])).toBe(false);
		expect(isDegenerateProbabilities([])).toBe(true);
		// Near-constant (1e-7 band) is scale-amplified noise, not signal.
		expect(isDegenerateProbabilities([0.5, 0.50000005, 0.49999995])).toBe(true);
	});

	test("constant realized returns are degenerate too", () => {
		expect(isDegenerateReturns([1.5, 1.5, 1.5])).toBe(true);
		expect(isDegenerateReturns([1, 2, 3])).toBe(false);
		expect(isDegenerateReturns([])).toBe(true);
	});

	test("within-day demeaned IC removes the market-day effect", () => {
		// Within each day, higher probability -> higher return (+1), but
		// day 2 sits 10 points lower overall with higher probabilities,
		// so the pooled correlation is perfectly negative. The guard
		// must measure the within-day ranking, not the day shift.
		const day1 = Date.UTC(2026, 0, 26, 12);
		const day2 = Date.UTC(2026, 0, 27, 12);
		const ic = withinDayDemeanedIc([
			{ createdAt: new Date(day1), probability: 0.1, realizedReturnPct: -1 },
			{ createdAt: new Date(day1), probability: 0.3, realizedReturnPct: 1 },
			{ createdAt: new Date(day2), probability: 0.7, realizedReturnPct: -11 },
			{ createdAt: new Date(day2), probability: 0.9, realizedReturnPct: -9 },
		]);
		expect(ic).toBeCloseTo(1, 10);
	});

	test("within-day demeaned IC is null when no day has enough rows", () => {
		const day1 = Date.UTC(2026, 0, 26, 12);
		const day2 = Date.UTC(2026, 0, 27, 12);
		// Singleton days are dropped entirely.
		expect(
			withinDayDemeanedIc([
				{ createdAt: new Date(day1), probability: 0.2, realizedReturnPct: 1 },
				{ createdAt: new Date(day2), probability: 0.8, realizedReturnPct: 2 },
			]),
		).toBeNull();
		// A single 2-row day demeans to n=2, below pearsonCorrelation's
		// small-sample guard — must read as undefined, not a benign 0.
		expect(
			withinDayDemeanedIc([
				{ createdAt: new Date(day1), probability: 0.2, realizedReturnPct: 1 },
				{ createdAt: new Date(day1), probability: 0.8, realizedReturnPct: 2 },
			]),
		).toBeNull();
		// Within-day-constant probabilities (varying across days) demean
		// to zero variance — unidentifiable, not a spurious ±1.
		expect(
			withinDayDemeanedIc([
				{ createdAt: new Date(day1), probability: 0.3, realizedReturnPct: 1 },
				{ createdAt: new Date(day1), probability: 0.3, realizedReturnPct: 2 },
				{ createdAt: new Date(day1), probability: 0.3, realizedReturnPct: 3 },
				{ createdAt: new Date(day2), probability: 0.7, realizedReturnPct: 4 },
				{ createdAt: new Date(day2), probability: 0.7, realizedReturnPct: 5 },
				{ createdAt: new Date(day2), probability: 0.7, realizedReturnPct: 6 },
			]),
		).toBeNull();
	});

	test("block returns select the top-K probabilities of epoch-aligned days only", () => {
		// 2026-01-27 is epoch-aligned for a 20-day horizon (epochDay % 20
		// == 0); 2026-01-26 is not. On the aligned day, the sixth-ranked
		// prediction (return +100) must be excluded by the top-5 cut.
		const aligned = Date.UTC(2026, 0, 27, 12);
		const unaligned = Date.UTC(2026, 0, 26, 12);
		const rows = [
			{
				createdAt: new Date(unaligned),
				probability: 0.99,
				realizedReturnPct: -50,
			},
			{ createdAt: new Date(aligned), probability: 0.9, realizedReturnPct: 10 },
			{ createdAt: new Date(aligned), probability: 0.8, realizedReturnPct: 0 },
			{ createdAt: new Date(aligned), probability: 0.7, realizedReturnPct: 0 },
			{ createdAt: new Date(aligned), probability: 0.6, realizedReturnPct: 0 },
			{ createdAt: new Date(aligned), probability: 0.5, realizedReturnPct: 0 },
			{
				createdAt: new Date(aligned),
				probability: 0.4,
				realizedReturnPct: 100,
			},
		];
		expect(nonOverlappingBlockReturns(rows)).toEqual([2]);
	});

	test("disable requires two metrics or a persisted repeat breach", () => {
		expect(isActionableMlBreach(["ic"], false)).toBe(false);
		expect(isActionableMlBreach(["ic"], true)).toBe(true);
		expect(isActionableMlBreach(["ic", "drawdown"], false)).toBe(true);
		expect(isActionableMlBreach([], true)).toBe(false);
	});

	test("breach reasons map back to their metrics", () => {
		expect(
			mlBreachMetricKeys([
				"IC -0.500 below -0.01",
				"shadow drawdown 9.0% above 5%",
				"only 3 evaluated predictions (need 200)",
			]),
		).toEqual(["ic", "drawdown"]);
		// Legacy reason wording from before the metric prefixes.
		expect(mlBreachMetricKeys(["rolling IC -0.2 below -0.01"])).toEqual(["ic"]);
	});
});

/**
 * Cycle-level integration test (the pure helpers above cannot prove the
 * wiring): predictions are filtered to the active model, a single-metric
 * breach disables only on the second consecutive cycle, the disable +
 * audit + health snapshot land atomically, and an idle book (ML never
 * enabled) writes no health row.
 */
describe("runCapitalMlHealthCycle (integration)", () => {
	const BOOK = "paper" as const;
	let queueSpy: ReturnType<typeof spyOn> | undefined;
	let priorActiveModelId: string | null = null;
	let priorConfig: Awaited<ReturnType<typeof getCapitalConfig>> | null = null;
	let oldModelId = "";
	let activeModelId = "";
	let auditIds: string[] = [];

	function predictionRows(modelId: string) {
		// 200 evaluated predictions that breach IC alone: probabilities are
		// strongly anti-correlated with returns, while per-bucket label rates
		// match the probabilities (calibration ~0), the overall hit rate is
		// exactly the model's trained base rate (drift 0), and every
		// prediction date mixes all probability groups (block returns ~0).
		const probabilities = [0.1, 0.3, 0.5, 0.7, 0.9];
		const onesPerGroup = [4, 12, 20, 28, 36];
		const today = Date.now();
		const rows: Array<typeof capitalMlPredictions.$inferInsert> = [];
		probabilities.forEach((probability, group) => {
			for (let k = 0; k < 40; k++) {
				const label = k < (onesPerGroup[group] ?? 0) ? 1 : 0;
				const createdAt = new Date(
					today - ((k * 37) % 80) * 86_400_000 - 3_600_000,
				);
				rows.push({
					book: BOOK,
					stockId: 9_500_000 + group * 100 + k,
					modelId,
					horizonDays: 20,
					probability,
					barrierHit: label ? 1 : 0,
					realizedReturnPct:
						-8 * probability + 4 + (((k * 7 + group * 3) % 5) - 2) * 0.2,
					createdAt,
					evaluatedAt: new Date(createdAt.getTime() + 20 * 86_400_000),
				});
			}
		});
		return rows;
	}

	async function healthRowsForActiveModel() {
		return db
			.select()
			.from(capitalMlHealth)
			.where(eq(capitalMlHealth.modelId, activeModelId));
	}

	beforeAll(async () => {
		queueSpy = spyOn(queueModule, "enqueueBotEvent").mockResolvedValue(
			undefined as never,
		);
		priorActiveModelId = (await getActiveCapitalMlModel())?.id ?? null;
		priorConfig = await getCapitalConfig(BOOK);
		await updateCapitalConfig(
			BOOK,
			{ mlEnabled: true, mlKillSwitchEnabled: true },
			null,
		);

		const oldModel = await insertCapitalMlModel(
			{
				version: "ml-health-test-old",
				kind: "meta_label_logistic",
				featureSpec: ["zscore20"],
				artifact: {},
				metrics: { testBaseRate: 0.5 },
			},
			{ activate: false },
		);
		oldModelId = oldModel.id;
		await db.insert(capitalMlPredictions).values(predictionRows(oldModelId));

		const activeModel = await insertCapitalMlModel(
			{
				version: "ml-health-test-active",
				kind: "meta_label_logistic",
				featureSpec: ["zscore20"],
				artifact: {},
				metrics: { testBaseRate: 0.5 },
			},
			{ activate: true },
		);
		activeModelId = activeModel.id;
	});

	afterAll(async () => {
		queueSpy?.mockRestore();
		const modelIds = [oldModelId, activeModelId].filter(Boolean);
		await db
			.delete(capitalMlPredictions)
			.where(inArray(capitalMlPredictions.modelId, modelIds));
		await db
			.delete(capitalMlHealth)
			.where(inArray(capitalMlHealth.modelId, modelIds));
		if (auditIds.length > 0) {
			await db
				.delete(capitalAuditLog)
				.where(inArray(capitalAuditLog.id, auditIds));
		}
		await db
			.delete(capitalMlModels)
			.where(inArray(capitalMlModels.id, modelIds));
		if (priorActiveModelId && !modelIds.includes(priorActiveModelId)) {
			await db
				.update(capitalMlModels)
				.set({ active: true, updatedAt: new Date() })
				.where(eq(capitalMlModels.id, priorActiveModelId));
		}
		if (priorConfig) {
			await updateCapitalConfig(
				BOOK,
				{
					mlEnabled: priorConfig.mlEnabled,
					mlKillSwitchEnabled: priorConfig.mlKillSwitchEnabled,
					mlDisabledAt: priorConfig.mlDisabledAt,
					mlDisabledReason: priorConfig.mlDisabledReason,
				},
				null,
			);
		}
	});

	test("a new model is not judged on its predecessor's predictions", async () => {
		// Only the predecessor's (breaching) predictions exist so far; the
		// active model has none of its own. The cycle must see zero
		// evaluations, not the predecessor's 200.
		const result = await runCapitalMlHealthCycle(BOOK);
		expect(result.evaluated).toBe(0);
		expect(result.breached).toBe(false);
		expect(result.disabled).toBe(false);
		expect((await getCapitalConfig(BOOK)).mlEnabled).toBe(true);
	});

	test("a single-metric breach disables only after persisting to a second cycle", async () => {
		await db.insert(capitalMlPredictions).values(predictionRows(activeModelId));

		const first = await runCapitalMlHealthCycle(BOOK);
		// Predecessor rows are still present but filtered out.
		expect(first.evaluated).toBe(MIN_EVALUATIONS);
		expect(first.breached).toBe(true);
		expect(first.breachMetrics).toEqual(["ic"]);
		expect(first.persistedBreach).toBe(false);
		expect(first.disabled).toBe(false);
		expect((await getCapitalConfig(BOOK)).mlEnabled).toBe(true);

		const second = await runCapitalMlHealthCycle(BOOK);
		expect(second.persistedBreach).toBe(true);
		expect(second.disabled).toBe(true);

		const config = await getCapitalConfig(BOOK);
		expect(config.mlEnabled).toBe(false);
		expect(config.mlDisabledReason).toContain("IC");

		// The disabling cycle's health snapshot and audit row landed with
		// the config change — never ahead of it.
		const healthRows = await healthRowsForActiveModel();
		const disabledRow = healthRows.find((row) => row.action === "disabled");
		expect(disabledRow?.breached).toBe(true);
		const auditRows = await db
			.select()
			.from(capitalAuditLog)
			.where(eq(capitalAuditLog.action, "capital.ml.kill_switch"));
		expect(
			auditRows.some((row) => row.book === BOOK && row.entityId === BOOK),
		).toBe(true);
		auditIds = auditRows
			.filter((row) => row.book === BOOK && row.entityId === BOOK)
			.map((row) => row.id);
	});

	test("no health row is written while ML is not enabled", async () => {
		// The previous test left ML disabled on this book.
		expect((await getCapitalConfig(BOOK)).mlEnabled).toBe(false);
		const before = (await healthRowsForActiveModel()).length;

		const result = await runCapitalMlHealthCycle(BOOK);
		expect(result.disabled).toBe(false);
		expect(result.breached).toBe(false);
		expect((await healthRowsForActiveModel()).length).toBe(before);
	});
});
