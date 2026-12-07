import { describe, expect, test } from "bun:test";

import {
	closeAllQueuedExecutors,
	closeAllQueues,
	createLazyQueue,
	getQueuedExecutor,
	type SentinelQueue,
} from "../index";

describe("closeAllQueues", () => {
	test("is safe to call when nothing was opened, including twice", async () => {
		await expect(closeAllQueues()).resolves.toBeUndefined();
		await expect(closeAllQueues()).resolves.toBeUndefined();
	});

	test("lazy queue close is idempotent and the queue reopens on next use", async () => {
		const addCalls: Array<Record<string, unknown>> = [];
		const fakeQueue = {
			async add(name: string, envelope: unknown, options: unknown) {
				addCalls.push({ name, envelope, options });
				return { id: "job-1" };
			},
		} as unknown as SentinelQueue;
		const lazy = createLazyQueue("test-shutdown-lazy");

		await lazy.enqueue("act", { v: 1 }, "corr-1", {
			createQueue: () => fakeQueue,
		});
		await lazy.close();
		await lazy.close();
		await lazy.enqueue("act", { v: 2 }, "corr-2", {
			createQueue: () => fakeQueue,
		});

		expect(addCalls).toHaveLength(2);
	});

	test("closeAllQueuedExecutors clears the per-lane executor cache", async () => {
		const before = getQueuedExecutor("fast");
		await closeAllQueuedExecutors();
		const after = getQueuedExecutor("fast");

		expect(after).not.toBe(before);
		expect(after.lane).toBe("fast");
		// Leave the cache clean for other suites in this process.
		await closeAllQueuedExecutors();
		await closeAllQueues();
	});
});
