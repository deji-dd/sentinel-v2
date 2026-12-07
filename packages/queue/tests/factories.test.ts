import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";

import { attachQueueErrorHandler, type QueueErrorEmitter } from "../index";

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
