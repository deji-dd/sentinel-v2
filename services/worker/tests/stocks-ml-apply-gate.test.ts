import { describe, expect, test } from "bun:test";

import { canApplyCapitalMlModel } from "../src/handlers/stocks/engine.handler";
import { MIN_EVALUATIONS } from "../src/handlers/stocks/ml-health.handler";

describe("capital ML apply gate", () => {
	test("keeps an enabled model shadow-only until the health guard has its sample", () => {
		expect(
			canApplyCapitalMlModel({
				ageDays: 10,
				maxAgeDays: 120,
				evaluatedCount: MIN_EVALUATIONS - 1,
			}),
		).toBe(false);
		expect(
			canApplyCapitalMlModel({
				ageDays: 10,
				maxAgeDays: 120,
				evaluatedCount: MIN_EVALUATIONS,
			}),
		).toBe(true);
	});

	test("still respects the model-age limit at a full sample", () => {
		expect(
			canApplyCapitalMlModel({
				ageDays: 121,
				maxAgeDays: 120,
				evaluatedCount: MIN_EVALUATIONS,
			}),
		).toBe(false);
	});
});
