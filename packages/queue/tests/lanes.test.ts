import { describe, expect, test } from "bun:test";

import {
	FAST_QUEUE_NAME,
	JOB_LANE_CONCURRENCY,
	JOB_LANE_QUEUE_NAMES,
	SLOW_QUEUE_NAME,
	STANDARD_QUEUE_NAME,
} from "../index";

describe("job lanes", () => {
	test("each lane has its own queue", () => {
		expect(JOB_LANE_QUEUE_NAMES).toEqual({
			fast: "sentinel-fast",
			standard: "sentinel-standard",
			slow: "sentinel-slow",
		});
		expect(new Set(Object.values(JOB_LANE_QUEUE_NAMES)).size).toBe(3);
		expect(FAST_QUEUE_NAME).toBe(JOB_LANE_QUEUE_NAMES.fast);
		expect(STANDARD_QUEUE_NAME).toBe(JOB_LANE_QUEUE_NAMES.standard);
		expect(SLOW_QUEUE_NAME).toBe(JOB_LANE_QUEUE_NAMES.slow);
	});

	test("lane concurrency bounds are fast 4 / standard 4 / slow 1", () => {
		expect(JOB_LANE_CONCURRENCY).toEqual({ fast: 4, standard: 4, slow: 1 });
	});
});
