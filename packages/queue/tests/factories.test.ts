import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";

import {
	attachQueueErrorHandler,
	attachQueueJobTimingLogger,
	ensureBullmqWorkerTier,
	quantizeTierSeconds,
	type QueueErrorEmitter,
	type SentinelQueue,
	type SentinelWorker,
} from "../index";

describe("attachQueueErrorHandler", () => {
	let errorSpy: ReturnType<typeof spyOn>;

	beforeEach(() => {
		errorSpy = spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		errorSpy.mockRestore();
	});

	test("swallows backend errors instead of emitting an uncaught 'error'", () => {
		const emitter = new EventEmitter();
		attachQueueErrorHandler(
			emitter as unknown as QueueErrorEmitter,
			"Queue",
			"sentinel-fast",
		);

		// An EventEmitter with no 'error' listener throws on emit; the
		// handler attached at construction must make BullMQ's re-emitted
		// Redis errors survivable.
		expect(() => emitter.emit("error", new Error("redis down"))).not.toThrow();
		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(String(errorSpy.mock.calls[0]?.[0])).toContain("sentinel-fast");
	});

	test("labels QueueEvents and Worker errors with kind and queue name", () => {
		for (const kind of ["QueueEvents", "Worker"] as const) {
			const emitter = new EventEmitter();
			attachQueueErrorHandler(
				emitter as unknown as QueueErrorEmitter,
				kind,
				"bot-events",
			);
			expect(() =>
				emitter.emit("error", new Error("connection reset")),
			).not.toThrow();
		}
		expect(errorSpy).toHaveBeenCalledTimes(2);
		expect(String(errorSpy.mock.calls[0]?.[0])).toContain("QueueEvents");
		expect(String(errorSpy.mock.calls[1]?.[0])).toContain("Worker");
	});
});

describe("quantizeTierSeconds", () => {
	const ladder = [60, 30, 15, 10, 5, 1];
	test("quantises up to the smallest tier covering the delay", () => {
		expect(quantizeTierSeconds(ladder, 600)).toBe(1);
		expect(quantizeTierSeconds(ladder, 1_000)).toBe(1);
		expect(quantizeTierSeconds(ladder, 3_160)).toBe(5);
		expect(quantizeTierSeconds(ladder, 7_500)).toBe(10);
		expect(quantizeTierSeconds(ladder, 12_000)).toBe(15);
		expect(quantizeTierSeconds(ladder, 30_000)).toBe(30);
		expect(quantizeTierSeconds(ladder, 65_000)).toBe(60);
		expect(quantizeTierSeconds(ladder, 0)).toBe(1);
	});
});

describe("attachQueueJobTimingLogger", () => {
	test("records queue wait and run time, warning only past the thresholds", () => {
		const emitter = new EventEmitter();
		const debug = spyOn(console, "debug").mockImplementation(() => {});
		const warn = spyOn(console, "warn").mockImplementation(() => {});

		try {
			attachQueueJobTimingLogger(
				emitter as unknown as SentinelWorker,
				{
					debug: (message, ...meta) => console.debug(message, ...meta),
					warn: (message, ...meta) => console.warn(message, ...meta),
				},
				{ queueName: "bot-events", slowWaitMs: 1_000, slowRunMs: 5_000 },
			);

			emitter.emit("completed", {
				id: "fast",
				name: "update_merc_target_alert",
				timestamp: 1_000,
				processedOn: 1_200,
				finishedOn: 1_350,
			});
			expect(debug).toHaveBeenCalledTimes(1);
			expect(String(debug.mock.calls[0]?.[0])).toContain(
				"bot-events job update_merc_target_alert (fast) wait=200ms run=150ms",
			);
			expect(warn).not.toHaveBeenCalled();

			emitter.emit("completed", {
				id: "starved",
				name: "update_merc_target_alert",
				timestamp: 1_000,
				processedOn: 4_000,
				finishedOn: 6_000,
			});
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain(
				"Slow queue job: bot-events job update_merc_target_alert (starved) wait=3000ms run=2000ms",
			);
		} finally {
			debug.mockRestore();
			warn.mockRestore();
		}
	});
});

describe("ensureBullmqWorkerTier", () => {
	function createFakeTierQueue() {
		const schedulers = new Map<string, { key: string; name: string }>();
		const upserts: string[] = [];
		const removals: string[] = [];
		const queue = {
			async getJobSchedulersCount() {
				return schedulers.size;
			},
			async getJobSchedulers(start = 0, end = -1) {
				return [...schedulers.values()].slice(
					start,
					end === -1 ? undefined : end + 1,
				);
			},
			async upsertJobScheduler(id: string) {
				upserts.push(id);
				schedulers.set(id, { key: id, name: id });
				return {};
			},
			async removeJobScheduler(id: string) {
				removals.push(id);
				return schedulers.delete(id);
			},
		} as unknown as SentinelQueue;
		return { queue, schedulers, upserts, removals };
	}

	test("creates the tier for the delay when none exists", async () => {
		const fake = createFakeTierQueue();
		const result = await ensureBullmqWorkerTier("subversive:contract", 500, {
			queueForLane: () => fake.queue,
		});
		expect(result).toEqual({
			workerId: "subversive:contract",
			activeTierSeconds: 1,
			schedulerId: "subversive:contract:tier:1",
			changed: true,
		});
		expect(fake.upserts).toEqual(["subversive:contract:tier:1"]);
	});

	test("no-op when the desired tier is already the only active tier", async () => {
		const fake = createFakeTierQueue();
		fake.schedulers.set("subversive:contract:tier:60", {
			key: "subversive:contract:tier:60",
			name: "subversive:contract",
		});
		const result = await ensureBullmqWorkerTier("subversive:contract", 45_000, {
			queueForLane: () => fake.queue,
		});
		expect(result.changed).toBe(false);
		expect(result.activeTierSeconds).toBe(60);
		expect(fake.upserts).toEqual([]);
	});

	test("switches tiers: upserts the new tier, then removes the old", async () => {
		const fake = createFakeTierQueue();
		fake.schedulers.set("torn:territory_activity:tier:60", {
			key: "torn:territory_activity:tier:60",
			name: "torn:territory_activity",
		});
		const result = await ensureBullmqWorkerTier(
			"torn:territory_activity",
			3_160,
			{ queueForLane: () => fake.queue },
		);
		expect(result.activeTierSeconds).toBe(5);
		expect(result.changed).toBe(true);
		expect(fake.upserts).toEqual(["torn:territory_activity:tier:5"]);
		expect(fake.removals).toEqual(["torn:territory_activity:tier:60"]);
	});

	test("throws for workers without configured tiers", async () => {
		const fake = createFakeTierQueue();
		await expect(
			ensureBullmqWorkerTier("stocks:engine", 1_000, {
				queueForLane: () => fake.queue,
			}),
		).rejects.toThrow("No BullMQ tiers configured");
	});
});
