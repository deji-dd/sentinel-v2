import { describe, expect, it } from "bun:test";

import { CooldownMap, SlidingWindowLimiter } from "../src/throttle";

describe("SlidingWindowLimiter", () => {
	it("admits under-limit acquisitions without waiting", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 3,
			windowMs: 60_000,
		});

		expect(await limiter.acquire("a")).toEqual({ waitMs: 0, delayed: false });
		await limiter.acquire("a");
		expect(limiter.getCount("a")).toBe(2);
		expect(limiter.getCount("b")).toBe(0);
	});

	it("pauses at the limit and reports the wait via onPause", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 2,
			windowMs: 250,
			safetyBufferMs: 10,
		});
		const pauses: Array<{ delayMs: number; limit: number }> = [];
		const onPause = (info: { delayMs: number; limit: number }) => {
			pauses.push(info);
		};

		await limiter.acquire("a", { onPause });
		await limiter.acquire("a", { onPause });
		const waited = await limiter.acquire("a", { onPause });

		expect(waited.delayed).toBe(true);
		expect(waited.waitMs).toBeGreaterThan(0);
		expect(pauses).toHaveLength(1);
		expect(pauses[0]?.limit).toBe(2);
		expect(pauses[0]?.delayMs).toBeGreaterThan(0);
	});

	it("honours a per-acquire effective limit (priority reservation)", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 20,
			windowMs: 60_000,
		});
		for (let i = 0; i < 14; i++) await limiter.acquire("g");

		// Limit 14 (20 - 6 reserved): the next low-priority acquire pauses
		// even though the global limit is 20. Use a tiny window so the
		// pause resolves quickly.
		const small = new SlidingWindowLimiter({
			maxRequests: 3,
			windowMs: 200,
		});
		await small.acquire("g");
		await small.acquire("g");
		const low = await small.acquire("g", { limit: 2 });
		expect(low.delayed).toBe(true);
	});

	it("serializes concurrent acquisitions per key and counts each pause", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 2,
			windowMs: 200,
		});

		const results = await Promise.all([
			limiter.acquire("u"),
			limiter.acquire("u"),
			limiter.acquire("u"),
			limiter.acquire("u"),
			limiter.acquire("u"),
		]);

		// Same shape as the UserRateLimiter burst: 2 pass, pause, 1 passes
		// into the freed window, pause again, last passes.
		expect(results.filter((r) => r.delayed)).toHaveLength(2);
		expect(results.every((r) => r.waitMs >= 0)).toBe(true);
	});

	it("pruneExpired drops idle keys (periodic sweep for tryAcquire-only callers)", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 5,
			windowMs: 30,
		});
		// tryAcquire stamps without ever pruning idle keys again.
		limiter.tryAcquire("chatty", { limit: 5, windowMs: 30 });
		limiter.tryAcquire("quiet", { limit: 5, windowMs: 30 });
		expect(limiter.keys()).toEqual(["chatty", "quiet"]);

		expect(limiter.pruneExpired()).toBe(0);
		expect(limiter.keys()).toEqual(["chatty", "quiet"]);

		await new Promise((r) => setTimeout(r, 45));
		expect(limiter.pruneExpired()).toBe(2);
		expect(limiter.keys()).toEqual([]);

		// A wider sweep window (chat's hourly invite limit) retains keys
		// stamped within that window even though the instance window is
		// shorter — sweeping must never reset a long-window budget early.
		limiter.tryAcquire("invite:1", { limit: 5, windowMs: 3_600_000 });
		const now = Date.now();
		expect(limiter.pruneExpired(now, 3_600_000)).toBe(0);
		expect(limiter.keys()).toEqual(["invite:1"]);
		expect(limiter.pruneExpired(now + 3_600_000, 3_600_000)).toBe(1);
	});

	it("keeps keys independent and resets per key or in full", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 5,
			windowMs: 60_000,
		});
		await limiter.acquire("a");
		await limiter.acquire("b");

		limiter.reset("a");
		expect(limiter.getCount("a")).toBe(0);
		expect(limiter.getCount("b")).toBe(1);

		limiter.reset();
		expect(limiter.getCount("b")).toBe(0);
	});
});

describe("CooldownMap", () => {
	it("reports active, remaining and expiry with lazy pruning", () => {
		let now = 1000;
		const cooldowns = new CooldownMap<string>({ now: () => now });

		expect(cooldowns.isActive("k")).toBe(false);
		const until = cooldowns.set("k", 500);
		expect(until).toBe(1500);
		expect(cooldowns.isActive("k")).toBe(true);
		expect(cooldowns.remainingMs("k")).toBe(500);

		now = 1499;
		expect(cooldowns.isActive("k")).toBe(true);
		now = 1500;
		expect(cooldowns.isActive("k")).toBe(false);
		expect(cooldowns.getUntil("k")).toBeUndefined();
		expect(cooldowns.size).toBe(0);
	});

	it("wait sleeps the remainder, fires onWait, and clears the entry", async () => {
		const cooldowns = new CooldownMap<string>();
		cooldowns.set("k", 30);

		const seen: number[] = [];
		const waited = await cooldowns.wait("k", (ms) => seen.push(ms));

		expect(seen).toHaveLength(1);
		expect(seen[0]).toBeGreaterThan(0);
		expect(waited).toBeGreaterThanOrEqual(20);
		expect(cooldowns.isActive("k")).toBe(false);
		expect(await cooldowns.wait("missing")).toBe(0);
	});

	it("wait rejects promptly when the caller's signal aborts, keeping the entry", async () => {
		const cooldowns = new CooldownMap<string>();
		cooldowns.set("k", 60_000);

		const controller = new AbortController();
		const waiting = cooldowns.wait("k", undefined, controller.signal);
		controller.abort(new Error("deadline exceeded"));

		await expect(waiting).rejects.toThrow("deadline exceeded");
		// The cooldown itself is untouched by one caller's abort.
		expect(cooldowns.isActive("k")).toBe(true);
	});

	it("acquire rejects on abort during a pause without recording the request", async () => {
		const limiter = new SlidingWindowLimiter({
			maxRequests: 1,
			windowMs: 60_000,
		});
		await limiter.acquire("a");

		const controller = new AbortController();
		const acquiring = limiter.acquire("a", { signal: controller.signal });
		controller.abort(new Error("deadline exceeded"));

		await expect(acquiring).rejects.toThrow("deadline exceeded");
		// Only the first (admitted) acquisition was recorded.
		expect(limiter.getCount("a")).toBe(1);
	});

	it("delete and clear drop entries", () => {
		const cooldowns = new CooldownMap<string>();
		cooldowns.set("a", 60_000);
		cooldowns.set("b", 60_000);
		expect(cooldowns.delete("a")).toBe(true);
		expect(cooldowns.isActive("a")).toBe(false);
		cooldowns.clear();
		expect(cooldowns.isActive("b")).toBe(false);
	});
});
