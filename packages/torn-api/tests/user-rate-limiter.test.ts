import { describe, expect, it } from "bun:test";

import { UserRateLimiter } from "../src/user-rate-limiter";

describe("UserRateLimiter instrumentation", () => {
	it("admits under-limit requests without recording a wait", async () => {
		const limiter = new UserRateLimiter(3, 60_000, { label: "test" });

		await limiter.waitIfNeeded(101);
		await limiter.waitIfNeeded(101);

		const stats = limiter.getStats();
		expect(stats.label).toBe("test");
		expect(stats.pid).toBe(process.pid);
		expect(typeof stats.hostname).toBe("string");
		expect(stats.maxRequestsPerWindow).toBe(3);
		expect(stats.windowMs).toBe(60_000);
		expect(stats.totals).toEqual({
			requests: 2,
			waits: 0,
			totalWaitMs: 0,
			maxWaitMs: 0,
			breaches: 0,
		});

		// Snapshot keys mask numeric ids (health surface); 101 collapses
		// into the short-id bucket.
		const user = stats.users["user ..."];
		expect(user?.requests).toBe(2);
		expect(user?.waits).toBe(0);
		expect(user?.windowCount).toBe(2);
		expect(user?.lastWaitAt).toBeNull();
		expect(limiter.getRequestCount(101)).toBe(2);
	});

	it("records a wait with its duration once the window is full", async () => {
		const limiter = new UserRateLimiter(2, 250);

		await limiter.waitIfNeeded(202);
		await limiter.waitIfNeeded(202);
		await limiter.waitIfNeeded(202); // exceeds 2/250ms — must pause

		const user = limiter.getUserStats(202);
		expect(user?.requests).toBe(3);
		expect(user?.waits).toBe(1);
		expect(user?.totalWaitMs).toBeGreaterThan(0);
		expect(user?.maxWaitMs).toBe(user?.totalWaitMs);
		expect(user?.lastWaitMs).toBe(user?.totalWaitMs);
		expect(user?.lastWaitAt).not.toBeNull();

		const totals = limiter.getStats().totals;
		expect(totals.waits).toBe(1);
		expect(totals.totalWaitMs).toBeGreaterThan(0);
	});

	it("counts each pause a serialized burst creates under concurrency", async () => {
		const limiter = new UserRateLimiter(2, 200);

		// Calls serialize per user: 2 pass immediately, the 3rd creates a
		// pause (and by admission the first two have aged out), the 4th
		// passes into the freed window, and the 5th finds it full again
		// and pauses. Both pauses must be counted.
		await Promise.all([
			limiter.waitIfNeeded(303),
			limiter.waitIfNeeded(303),
			limiter.waitIfNeeded(303),
			limiter.waitIfNeeded(303),
			limiter.waitIfNeeded(303),
		]);

		const user = limiter.getUserStats(303);
		expect(user?.requests).toBe(5);
		expect(user?.waits).toBe(2);
		expect(user?.totalWaitMs).toBeGreaterThan(0);
	});

	it("keeps users independent", async () => {
		const limiter = new UserRateLimiter(1, 200);

		await limiter.waitIfNeeded(401);
		await limiter.waitIfNeeded(402); // different user: no wait

		expect(limiter.getUserStats(401)?.waits).toBe(0);
		expect(limiter.getUserStats(402)?.requests).toBe(1);
		expect(limiter.getStats().totals.requests).toBe(2);
	});

	it("records upstream code-5 breaches with the local window count", async () => {
		const limiter = new UserRateLimiter(50, 60_000);

		await limiter.waitIfNeeded(505);
		await limiter.waitIfNeeded(505);
		limiter.recordRateLimitBreach(505);
		limiter.recordRateLimitBreach(505);

		const user = limiter.getUserStats(505);
		expect(user?.breaches).toBe(2);
		expect(user?.lastBreachLocalCount).toBe(2);
		expect(user?.lastBreachAt).not.toBeNull();
		expect(limiter.getStats().totals.breaches).toBe(2);
	});

	it("records a breach for a user this process never admitted", async () => {
		// The signature cross-process case: Torn rejected a key this
		// process's limiter has no record of spending.
		const limiter = new UserRateLimiter(50, 60_000);

		limiter.recordRateLimitBreach("some-raw-api-key-value");

		const stats = limiter.getStats();
		expect(stats.totals.breaches).toBe(1);
		expect(stats.totals.requests).toBe(0);
		const user = stats.users["some-raw-api-key-value"];
		expect(user?.breaches).toBe(1);
		expect(user?.lastBreachLocalCount).toBe(0);
		expect(user?.windowCount).toBe(0);
	});

	it("redacts API-key-shaped keys in snapshots (health surface)", async () => {
		// A caller that omits `rateLimitKey` keys the limiter by raw API
		// key; snapshots must never expose it.
		const limiter = new UserRateLimiter(50, 60_000);
		const rawKey = "AbCdEfGhIjKlMnOp";
		await limiter.waitIfNeeded(rawKey);

		const stats = limiter.getStats();
		expect(stats.users[rawKey]).toBeUndefined();
		expect(stats.users["key ...MnOp"]?.requests).toBe(1);
		// Programmatic lookup by the original key still works in-process.
		expect(limiter.getUserStats(rawKey)?.requests).toBe(1);
	});

	it("masks full numeric user ids in snapshots (health surface)", async () => {
		const limiter = new UserRateLimiter(50, 60_000);
		await limiter.waitIfNeeded(1234567);

		const stats = limiter.getStats();
		expect(stats.users["1234567"]).toBeUndefined();
		expect(stats.users["user ...4567"]?.requests).toBe(1);
		// Programmatic lookup by the original id still works in-process.
		expect(limiter.getUserStats(1234567)?.requests).toBe(1);
	});

	it("returns snapshot copies that cannot mutate internal state", async () => {
		const limiter = new UserRateLimiter(50, 60_000);
		await limiter.waitIfNeeded(606);

		const snapshot = limiter.getStats();
		const user = snapshot.users["user ..."];
		if (user) user.requests = 999;
		snapshot.totals.requests = 999;

		expect(limiter.getStats().users["user ..."]?.requests).toBe(1);
		expect(limiter.getStats().totals.requests).toBe(1);
		expect(limiter.getUserStats(606)?.requests).toBe(1);
	});

	it("getUserStats returns null for an unseen user", () => {
		const limiter = new UserRateLimiter(50, 60_000);
		expect(limiter.getUserStats(707)).toBeNull();
	});

	it("reset clears counters and instrumentation, per user or in full", async () => {
		const limiter = new UserRateLimiter(50, 60_000);
		await limiter.waitIfNeeded(808);
		limiter.recordRateLimitBreach(808);
		await limiter.waitIfNeeded(909);

		limiter.reset(808);
		expect(limiter.getUserStats(808)).toBeNull();
		expect(limiter.getRequestCount(808)).toBe(0);
		expect(limiter.getUserStats(909)?.requests).toBe(1);
		expect(limiter.getStats().totals).toEqual({
			requests: 1,
			waits: 0,
			totalWaitMs: 0,
			maxWaitMs: 0,
			breaches: 0,
		});

		limiter.reset();
		expect(limiter.getStats().totals.requests).toBe(0);
		expect(limiter.getStats().users).toEqual({});
	});
});
