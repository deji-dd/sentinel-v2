import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as databaseModule from "@sentinel/database";

import * as schedulerModule from "../src/lib/scheduler";
import { processSchedulerEvent } from "../src/lib/scheduler-event-worker";

describe("processSchedulerEvent (scheduler-events queue)", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	function mockForceRun(triggered: boolean) {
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
			spyOn(schedulerModule, "triggerWorkerByName").mockImplementation(
				() => triggered,
			),
		);
		return inserted;
	}

	test("force_run_worker persists forceRun and triggers the live runner", async () => {
		const inserted = mockForceRun(true);

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: { workerName: "stocks:engine" } },
		});

		expect(result.ok).toBe(true);
		expect(inserted).toEqual([{ id: "stocks:engine", forceRun: true }]);
		expect(schedulerModule.triggerWorkerByName).toHaveBeenCalledWith(
			"stocks:engine",
		);
	});

	test("force_run_worker still succeeds when no live runner is registered", async () => {
		const inserted = mockForceRun(false);

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: { workerName: "stocks:engine" } },
		});

		expect(result.ok).toBe(true);
		expect(inserted).toEqual([{ id: "stocks:engine", forceRun: true }]);
	});

	test("force_run_worker for a BullMQ-scheduled worker is rejected without arming the DB flag", async () => {
		const inserted = mockForceRun(true);

		const result = await processSchedulerEvent({
			name: "force_run_worker",
			data: { payload: { workerName: "stocks:ml_health" } },
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("BullMQ");
		expect(inserted).toEqual([]);
		expect(schedulerModule.triggerWorkerByName).not.toHaveBeenCalled();
	});

	test("force_run_worker without a workerName is rejected without touching the DB", async () => {
		const inserted = mockForceRun(true);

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
