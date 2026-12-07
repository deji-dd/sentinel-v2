import { describe, expect, it } from "bun:test";

import { TtlCache, TtlMemo } from "../src/ttl-cache";

describe("TtlCache", () => {
	it("expires entries against the injected clock", () => {
		let now = 0;
		const cache = new TtlCache<string, number>({
			ttlMs: 100,
			now: () => now,
		});
		cache.set("a", 1);
		expect(cache.get("a")).toBe(1);
		now = 99;
		expect(cache.get("a")).toBe(1);
		now = 100;
		expect(cache.get("a")).toBeUndefined();
		expect(cache.size).toBe(0);
	});

	it("supports per-entry TTL overrides", () => {
		let now = 0;
		const cache = new TtlCache<string, number>({
			ttlMs: 10,
			now: () => now,
		});
		cache.set("short", 1);
		cache.set("long", 2, 1000);
		now = 50;
		expect(cache.get("short")).toBeUndefined();
		expect(cache.get("long")).toBe(2);
	});

	it("peek returns stale values without refreshing recency; get does refresh (true LRU)", () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000, max: 2 });
		cache.set("a", 1);
		cache.set("b", 2);
		// Touch "a" so "b" becomes least-recently-used and is evicted next.
		expect(cache.get("a")).toBe(1);
		cache.set("c", 3);
		expect(cache.get("a")).toBe(1);
		expect(cache.get("b")).toBeUndefined();
		expect(cache.get("c")).toBe(3);
	});

	it("peek sees expired entries (stale-on-error fallback)", () => {
		let now = 0;
		const cache = new TtlCache<string, number>({
			ttlMs: 100,
			now: () => now,
		});
		cache.set("a", 1);
		now = 500;
		expect(cache.get("a")).toBeUndefined();
		// get() pruned it, so re-set and check peek before any get().
		cache.set("b", 2);
		now = 900;
		expect(cache.peek("b")).toBe(2);
	});

	it("stores null values distinctly from misses", () => {
		const cache = new TtlCache<string, number | null>({ ttlMs: 60_000 });
		cache.set("neg", null);
		expect(cache.get("neg")).toBeNull();
		expect(cache.has("neg")).toBe(true);
		expect(cache.get("miss")).toBeUndefined();
		expect(cache.has("miss")).toBe(false);
	});

	it("getOrLoad de-duplicates concurrent loads and never caches failures", async () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		let loads = 0;
		const loader = async () => {
			loads += 1;
			await new Promise((r) => setTimeout(r, 5));
			return 42;
		};
		const [a, b] = await Promise.all([
			cache.getOrLoad("k", loader),
			cache.getOrLoad("k", loader),
		]);
		expect(a).toBe(42);
		expect(b).toBe(42);
		expect(loads).toBe(1);
		expect(await cache.getOrLoad("k", loader)).toBe(42);
		expect(loads).toBe(1);

		let failures = 0;
		const failing = async (): Promise<number> => {
			failures += 1;
			throw new Error("nope");
		};
		await expect(cache.getOrLoad("bad", failing)).rejects.toThrow("nope");
		await expect(cache.getOrLoad("bad", failing)).rejects.toThrow("nope");
		expect(failures).toBe(2);
		expect(cache.get("bad")).toBeUndefined();
	});

	// M3 regression: a loader that resolves after clear() invalidated
	// the cache mid-load must not resurrect its (stale) result.
	it("does not store a getOrLoad result that resolves after clear()", async () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		let loads = 0;
		let resolveLoad: ((value: number) => void) | undefined;
		const loader = async (): Promise<number> => {
			loads += 1;
			return await new Promise<number>((resolve) => {
				resolveLoad = resolve;
			});
		};

		const pending = cache.getOrLoad("k", loader);
		// Let the loader start, then invalidate mid-load (as a code-2
		// key disable clearing the pool cache would).
		await new Promise((r) => setTimeout(r, 0));
		cache.clear();
		resolveLoad?.(42);

		// The awaiting caller still receives the loaded value…
		expect(await pending).toBe(42);
		// …but it was not cached: the next call loads again.
		expect(cache.get("k")).toBeUndefined();
		const second = cache.getOrLoad("k", async () => {
			loads += 1;
			return 7;
		});
		expect(await second).toBe(7);
		expect(cache.get("k")).toBe(7);
		expect(loads).toBe(2);
	});

	it("does not store a getOrLoad result that resolves after delete()", async () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		let resolveLoad: ((value: number) => void) | undefined;
		const pending = cache.getOrLoad(
			"k",
			async () =>
				await new Promise<number>((resolve) => {
					resolveLoad = resolve;
				}),
		);
		await new Promise((r) => setTimeout(r, 0));
		cache.delete("k");
		resolveLoad?.(42);
		expect(await pending).toBe(42);
		expect(cache.get("k")).toBeUndefined();
	});

	// A8 regression: generations are per key — deleting (or clearing the
	// pool entry of) one key must not discard another key's in-flight load.
	it("delete of another key does not discard an in-flight load", async () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		let resolveLoad: ((value: number) => void) | undefined;
		const pending = cache.getOrLoad(
			"loads-a",
			async () =>
				await new Promise<number>((resolve) => {
					resolveLoad = resolve;
				}),
		);
		await new Promise((r) => setTimeout(r, 0));
		cache.delete("some-other-guild");
		resolveLoad?.(42);

		expect(await pending).toBe(42);
		expect(cache.get("loads-a")).toBe(42);
	});

	it("setIfGenerationCurrent is per key: delete of another key keeps the stamp current", () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		const generation = cache.captureGeneration("a");
		cache.delete("b");
		expect(cache.setIfGenerationCurrent(generation, "a", 1)).toBe(true);
		expect(cache.get("a")).toBe(1);

		// ...but a delete of the same key still invalidates.
		const stale = cache.captureGeneration("a");
		cache.delete("a");
		expect(cache.setIfGenerationCurrent(stale, "a", 2)).toBe(false);
		expect(cache.get("a")).toBeUndefined();
	});

	it("setIfGenerationCurrent drops manual load-then-store results after invalidation", () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		const generation = cache.captureGeneration();
		expect(cache.setIfGenerationCurrent(generation, "a", 1)).toBe(true);
		expect(cache.get("a")).toBe(1);

		// A load that captured its generation before a clear must not
		// store over the invalidated cache (the manual-pool pattern).
		const staleGeneration = cache.captureGeneration();
		cache.clear();
		expect(cache.setIfGenerationCurrent(staleGeneration, "b", 2)).toBe(false);
		expect(cache.get("b")).toBeUndefined();
	});

	// Legacy no-arg form: it reads the clear stamp only, so a delete of
	// an unrelated key must not invalidate it (previously it read the
	// shared counter every delete advanced).
	it("legacy no-arg capture is insensitive to deletes of other keys", () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		const generation = cache.captureGeneration();
		cache.delete("some-other-key");
		expect(cache.setIfGenerationCurrent(generation, "a", 1)).toBe(true);
		expect(cache.get("a")).toBe(1);

		// ...but a delete of the target key, or a clear, still invalidates.
		const sameKey = new TtlCache<string, number>({ ttlMs: 60_000 });
		const beforeDelete = sameKey.captureGeneration();
		sameKey.delete("a");
		expect(sameKey.setIfGenerationCurrent(beforeDelete, "a", 1)).toBe(false);

		const beforeClear = sameKey.captureGeneration();
		sameKey.clear();
		expect(sameKey.setIfGenerationCurrent(beforeClear, "b", 2)).toBe(false);
	});

	// keyGenerations used to keep one entry per key ever captured/deleted;
	// pruning expired entries must drop those stamps too, without letting
	// a pre-delete capture match again once its stamp is gone.
	it("prunes key generations alongside expired entries", () => {
		let now = 0;
		const cache = new TtlCache<string, number>({
			ttlMs: 100,
			now: () => now,
		});
		const generations = (
			cache as unknown as { keyGenerations: Map<string, number> }
		).keyGenerations;

		const stale = cache.captureGeneration("a");
		cache.delete("a");
		cache.captureGeneration("b");
		cache.set("c", 3);
		expect(generations.size).toBeGreaterThan(0);

		now = 500;
		// `size` prunes expired entries — and their generation stamps.
		expect(cache.size).toBe(0);
		expect(generations.size).toBe(0);

		// The pre-delete capture still cannot store (safe direction)…
		expect(cache.setIfGenerationCurrent(stale, "a", 1)).toBe(false);
		// …while a fresh capture after the prune can.
		const fresh = cache.captureGeneration("a");
		expect(cache.setIfGenerationCurrent(fresh, "a", 1)).toBe(true);
		expect(cache.get("a")).toBe(1);
	});

	it("delete and clear drop entries", () => {
		const cache = new TtlCache<string, number>({ ttlMs: 60_000 });
		cache.set("a", 1);
		expect(cache.delete("a")).toBe(true);
		expect(cache.get("a")).toBeUndefined();
		cache.set("b", 2);
		cache.clear();
		expect(cache.size).toBe(0);
	});
});

describe("TtlMemo", () => {
	it("memoises a single value with expiry and load de-duplication", async () => {
		let now = 0;
		const memo = new TtlMemo<number[]>({ ttlMs: 100, now: () => now });
		expect(memo.get()).toBeUndefined();

		let loads = 0;
		const loader = async () => {
			loads += 1;
			return [1];
		};
		expect(await memo.getOrLoad(loader)).toEqual([1]);
		expect(await memo.getOrLoad(loader)).toEqual([1]);
		expect(loads).toBe(1);

		now = 200;
		// peek sees the stale value; get() then reports the miss and prunes it.
		expect(memo.peek()).toEqual([1]);
		expect(memo.get()).toBeUndefined();
		expect(memo.peek()).toBeUndefined();

		memo.set([2]);
		expect(memo.get()).toEqual([2]);
		memo.clear();
		expect(memo.get()).toBeUndefined();
	});

	it("does not resurrect a load that resolves after clear()", async () => {
		const memo = new TtlMemo<number>({ ttlMs: 60_000 });
		let resolveLoad: ((value: number) => void) | undefined;
		const pending = memo.getOrLoad(
			async () =>
				await new Promise<number>((resolve) => {
					resolveLoad = resolve;
				}),
		);
		await new Promise((r) => setTimeout(r, 0));
		memo.clear();
		resolveLoad?.(9);
		expect(await pending).toBe(9);
		expect(memo.get()).toBeUndefined();
	});
});
