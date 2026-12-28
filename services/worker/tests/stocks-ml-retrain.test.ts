import { describe, expect, test } from "bun:test";

import { MIN_EVALUATIONS } from "../src/handlers/stocks/ml-health.handler";
import {
	canRotateActiveMlModel,
	RETRAIN_AFTER_DAYS,
} from "../src/handlers/stocks/ml-train.handler";

const day = 86_400_000;
const oldEnough = (RETRAIN_AFTER_DAYS + 1) * day;

describe("capital ML retrain sample gate", () => {
	test("holds an old model until it reaches the guard's evaluated sample", () => {
		expect(
			canRotateActiveMlModel({
				ageMs: oldEnough,
				evaluatedCount: MIN_EVALUATIONS - 1,
			}),
		).toBe(false);
		expect(
			canRotateActiveMlModel({
				ageMs: oldEnough,
				evaluatedCount: MIN_EVALUATIONS,
			}),
		).toBe(true);
	});

	test("never rotates a young model, however large its sample", () => {
		expect(
			canRotateActiveMlModel({
				ageMs: (RETRAIN_AFTER_DAYS - 1) * day,
				evaluatedCount: MIN_EVALUATIONS * 10,
			}),
		).toBe(false);
	});

	test("trains when there is no active model yet", () => {
		expect(canRotateActiveMlModel({ ageMs: null, evaluatedCount: 0 })).toBe(
			true,
		);
	});

	test("never rotates while ML is enabled, even with a full sample", () => {
		expect(
			canRotateActiveMlModel({
				ageMs: oldEnough,
				evaluatedCount: MIN_EVALUATIONS,
				mlEnabled: true,
			}),
		).toBe(false);
	});
});
