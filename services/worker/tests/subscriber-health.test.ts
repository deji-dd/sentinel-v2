import { beforeEach, describe, expect, test } from "bun:test";

import {
	getSubscriberHealth,
	isSubscriberHealthAttentionNeeded,
	isSubscriberHealthDegraded,
	MAX_CONCURRENT_SUBSCRIBER_TASKS,
	resetSubscriberHealth,
	runSubscriber,
	type SubscriberHealth,
} from "../src/lib/subscriber-health";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/** Let queued microtasks/macrotasks run so chains and slots advance. */
async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("runSubscriber bounded concurrency", () => {
	beforeEach(() => {
		resetSubscriberHealth();
	});

	test("serializes batches per module in arrival order", async () => {
		const started: number[] = [];
		const first = deferred();
		const second = deferred();

		const p1 = runSubscriber("test-serial", async () => {
			started.push(1);
			await first.promise;
		});
		const p2 = runSubscriber("test-serial", async () => {
			started.push(2);
			await second.promise;
		});

		await flush();
		expect(started).toEqual([1]);
		expect(
			getSubscriberHealth().find((h) => h.module === "test-serial")?.queued,
		).toBe(1);

		first.resolve();
		await flush();
		expect(started).toEqual([1, 2]);

		second.resolve();
		await Promise.all([p1, p2]);

		const health = getSubscriberHealth().find(
			(h) => h.module === "test-serial",
		);
		expect(health?.processed).toBe(2);
		expect(health?.queued).toBe(0);
	});

	test("caps concurrent tasks across modules at MAX_CONCURRENT_SUBSCRIBER_TASKS", async () => {
		const modules = ["cap-a", "cap-b", "cap-c", "cap-d"];
		const gates = modules.map(() => deferred());
		let active = 0;
		let maxActive = 0;
		const started: string[] = [];

		const runs = modules.map((module, index) =>
			runSubscriber(module, async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				started.push(module);
				await gates[index]?.promise;
				active--;
			}),
		);

		await flush();
		expect(started).toHaveLength(MAX_CONCURRENT_SUBSCRIBER_TASKS);
		expect(maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_SUBSCRIBER_TASKS);
		// The fourth module is queued, not running.
		expect(
			getSubscriberHealth().find((h) => h.module === "cap-d")?.queued,
		).toBe(1);

		gates[0]?.resolve();
		await flush();
		expect(started).toContain("cap-d");

		for (const gate of gates) gate.resolve();
		await Promise.all(runs);
		expect(maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_SUBSCRIBER_TASKS);
	});

	test("a failing batch is counted and does not block the next batch", async () => {
		const order: string[] = [];
		const p1 = runSubscriber("test-fail", async () => {
			order.push("first");
			throw new Error("boom");
		});
		const p2 = runSubscriber("test-fail", async () => {
			order.push("second");
		});

		await Promise.all([p1, p2]);

		expect(order).toEqual(["first", "second"]);
		const health = getSubscriberHealth().find((h) => h.module === "test-fail");
		expect(health?.failed).toBe(1);
		expect(health?.processed).toBe(1);
		expect(health?.lastError).toBe("boom");
	});
});

describe("subscriber health liveness/attention split", () => {
	const NOW = 10_000_000;
	const entry = (overrides: Partial<SubscriberHealth>): SubscriberHealth => ({
		module: "m",
		processed: 0,
		failed: 0,
		queued: 0,
		lastError: null,
		lastFailedAt: null,
		lastSuccessAt: null,
		...overrides,
	});

	test("recent failure with no success since degrades", () => {
		const entries = [
			entry({
				failed: 1,
				lastFailedAt: NOW - 1_000,
				lastSuccessAt: NOW - 5_000,
			}),
		];
		expect(isSubscriberHealthDegraded(entries, NOW)).toBe(true);
		expect(isSubscriberHealthAttentionNeeded(entries, NOW)).toBe(false);
	});

	test("an old still-failing subscriber is attention-needed, not degraded", () => {
		// failed is cumulative: the transient failure long ago must not
		// keep /health at 503 forever.
		const entries = [
			entry({
				failed: 1,
				lastFailedAt: NOW - 60 * 60_000,
				lastSuccessAt: NOW - 120 * 60_000,
			}),
		];
		expect(isSubscriberHealthDegraded(entries, NOW)).toBe(false);
		expect(isSubscriberHealthAttentionNeeded(entries, NOW)).toBe(true);
	});

	test("a subscriber that recovered after failing is neither", () => {
		const entries = [
			entry({
				failed: 1,
				lastFailedAt: NOW - 5_000,
				lastSuccessAt: NOW - 1_000,
			}),
		];
		expect(isSubscriberHealthDegraded(entries, NOW)).toBe(false);
		expect(isSubscriberHealthAttentionNeeded(entries, NOW)).toBe(false);
	});

	test("a subscriber that never failed is neither", () => {
		const entries = [entry({ processed: 3, lastSuccessAt: NOW })];
		expect(isSubscriberHealthDegraded(entries, NOW)).toBe(false);
		expect(isSubscriberHealthAttentionNeeded(entries, NOW)).toBe(false);
	});
});
