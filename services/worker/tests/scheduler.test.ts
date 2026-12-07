import { describe, expect, test } from "bun:test";

import { resolveEffectiveTimeoutMs } from "../src/lib/scheduler-types";

// The ScheduledRunner itself was deleted once every active worker
// migrated to BullMQ job schedulers (adaptive wave). What remains in
// lib/scheduler is the timeout-budget derivation the shared
// WORKER_TIMEOUT_BUDGETS_MS map is guarded against (registry tests).
describe("resolveEffectiveTimeoutMs", () => {
	test("explicit timeoutMs wins", () => {
		expect(
			resolveEffectiveTimeoutMs({
				timeoutMs: 1234,
				schedule: { type: "interval", seconds: 60 },
			}),
		).toBe(1234);
	});

	test("interval <= 60s uses 85% of cadence, floored at 5s", () => {
		expect(
			resolveEffectiveTimeoutMs({
				schedule: { type: "interval", seconds: 15 },
			}),
		).toBe(12_750);
		expect(
			resolveEffectiveTimeoutMs({
				schedule: { type: "interval", seconds: 60 },
			}),
		).toBe(51_000);
		expect(
			resolveEffectiveTimeoutMs({
				schedule: { type: "interval", seconds: 1 },
			}),
		).toBe(5_000);
	});

	test("interval > 60s and cron default to 5 minutes", () => {
		expect(
			resolveEffectiveTimeoutMs({
				schedule: { type: "interval", seconds: 900 },
			}),
		).toBe(300_000);
		expect(
			resolveEffectiveTimeoutMs({
				schedule: { type: "cron", pattern: "0 * * * *" },
			}),
		).toBe(300_000);
	});
});
