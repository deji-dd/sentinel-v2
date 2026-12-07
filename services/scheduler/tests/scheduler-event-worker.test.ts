import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as databaseModule from "@sentinel/database";

import * as bullmqModule from "../src/lib/bullmq-schedulers";
import { processSchedulerEvent } from "../src/lib/scheduler-event-worker";

describe("processSchedulerEvent (scheduler-events queue)", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	function mockDbInsert() {
		const inserted: Array<Record<string, unknown>> = [];
		spies.push(
			spyOn(databaseModule.db, "insert").mockImplementation(
				() =>
					({
						values: (row: Record<string, unknown>) => {
							inserted.push(row);
							return {
								onConflictDoUpdate: async () => {},
							};
						},
					}) as never,
			),
		);
		return inserted;
	}

	test("force_run_worker for a BullMQ-scheduled worker arms the DB flag and promotes its next tick", async () => {
		const inserted = mockDbInsert();
		spies.push(
			spyOn(bullmqModule, "forceRunBullmqScheduledWorker").mockResolvedValue({
				action: "promoted",
				workerId: "stocks:ml_health",
				waitedForActive: false,
			}),
		);

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: { workerName: "stocks:ml_health" } },
		});

		expect(result.ok).toBe(true);
		expect(result.data).toBe("promoted");
		// The legacy flag is armed first (handler-side gates such as
		// recruitment's paused-scan bypass consume-and-clear it).
		expect(inserted).toEqual([{ id: "stocks:ml_health", forceRun: true }]);
		expect(bullmqModule.forceRunBullmqScheduledWorker).toHaveBeenCalledWith(
			expect.objectContaining({ id: "stocks:ml_health" }),
		);
	});

	test("force_run_worker for a BullMQ-scheduled worker surfaces force-run failures", async () => {
		const inserted = mockDbInsert();
		spies.push(
			spyOn(bullmqModule, "forceRunBullmqScheduledWorker").mockRejectedValue(
				new Error("Timed out waiting for the active cycle"),
			),
		);

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: { workerName: "stocks:ml_health" } },
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("Timed out");
		// Flag was armed before the promotion attempt.
		expect(inserted).toEqual([{ id: "stocks:ml_health", forceRun: true }]);
	});

	test("force_run_worker for a non-BullMQ worker is rejected without touching the DB", async () => {
		const inserted = mockDbInsert();

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: { workerName: "elims:team_tracker" } },
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("not BullMQ-scheduled");
		expect(inserted).toEqual([]);
	});

	test("force_run_worker without a workerName is rejected without touching the DB", async () => {
		const inserted = mockDbInsert();

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: {} },
		});

		expect(result.ok).toBe(false);
		expect(inserted).toEqual([]);
	});

	test("unknown actions are rejected", async () => {
		const result = await processSchedulerEvent({
			name: "something_else",
			data: { payload: {} },
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("Unknown scheduler event action");
	});
});
