import { LRUCache } from "lru-cache";

/**
 * Bounded TTL cache on top of `lru-cache`.
 *
 * This replaces the `{ value, expiresAt }` / `{ value, cachedAt }` maps that
 * were hand-rolled in a dozen places (key pools, Discord member lookups, bot
 * guild lists, per-guild config, ...). One wrapper owns the expiry check, the
 * eviction policy (true LRU: a `get` refreshes recency, unlike the FIFO
 * eviction the FFScouter memo used to claim was LRU), and the bound.
 *
 * Expiry is judged against the injectable `now` clock so tests can drive it
 * without real timers. Expired entries are pruned lazily on access; `peek`
 * deliberately returns a stale value so callers that fall back to stale data
 * on a failed refresh (the Discord bot-guild lists) keep working.
 */
export interface TtlCacheOptions {
	/** Milliseconds an entry stays fresh. */
	ttlMs: number;
	/** Maximum entries before LRU eviction. Defaults to 1000. */
	max?: number;
	/** Clock, defaulting to `Date.now`. Test seam. */
	now?: () => number;
}

interface TtlEntry<V> {
	value: V;
	expiresAt: number;
}

export class TtlCache<K extends string | number | symbol, V> {
	private readonly cache: LRUCache<K, TtlEntry<V>>;
	private readonly inflight = new Map<K, Promise<V>>();
	private readonly ttlMs: number;
	private readonly now: () => number;
	/**
	 * Monotonic stamp source for the per-key generations below. Every
	 * invalidation takes a fresh stamp: {@link delete} stamps only the
	 * deleted key, {@link clear} stamps a new base that every key's next
	 * capture will exceed. A load that captured its key's stamp before an
	 * invalidation of THAT key must not store its (now potentially stale)
	 * result when it resolves — otherwise a key disabled mid-load (the
	 * clear that followed it) is resurrected into the cache and re-served
	 * until the TTL runs out. Invalidating one key must not discard
	 * in-flight loads for other keys, so generations are per key, not
	 * global (a global stamp made one guild's pool clear force reloads
	 * for every other guild).
	 *
	 * Two kinds of stamp share the one counter:
	 * - `clearGeneration`: the stamp of the last {@link clear} (initially
	 *   0). Only `clear` changes it, so it is the default current
	 *   generation for a key with no entry in `keyGenerations`, and the
	 *   value the legacy no-arg {@link captureGeneration} returns — a
	 *   delete of any *other* key therefore no longer invalidates a
	 *   legacy capture (it only ever reads the shared counter before).
	 * - Per-key stamps: the first keyed capture of a key allocates a
	 *   fresh stamp; {@link delete} of that key allocates another. Every
	 *   per-key stamp is greater than the clear stamp in force when it
	 *   was allocated, and clear stamps are allocated from the same
	 *   counter, so no per-key stamp can ever equal a later clear stamp.
	 *   That is what makes pruning `keyGenerations` entries safe: once
	 *   an entry is dropped the key falls back to `clearGeneration`,
	 *   which no earlier keyed capture can equal, so a stale in-flight
	 *   load is still (safely) refused instead of matching again.
	 */
	private generationCounter = 0;
	private clearGeneration = 0;
	private readonly keyGenerations = new Map<K, number>();
	private readonly maxGenerations: number;

	constructor(options: TtlCacheOptions) {
		this.ttlMs = options.ttlMs;
		this.now = options.now ?? Date.now;
		this.maxGenerations = options.max ?? 1000;
		this.cache = new LRUCache<K, TtlEntry<V>>({
			max: this.maxGenerations,
		});
	}

	/** Fresh value for `key`, refreshing its LRU recency, or `undefined`. */
	get(key: K): V | undefined {
		const entry = this.cache.get(key);
		if (!entry) return undefined;
		if (this.now() >= entry.expiresAt) {
			this.cache.delete(key);
			return undefined;
		}
		return entry.value;
	}

	/**
	 * Value for `key` including a stale (expired) one, without refreshing
	 * recency. For stale-on-error fallbacks only; prefer {@link get}.
	 */
	peek(key: K): V | undefined {
		return this.cache.peek(key)?.value;
	}

	set(key: K, value: V, ttlMs: number = this.ttlMs): this {
		this.cache.set(key, { value, expiresAt: this.now() + ttlMs });
		return this;
	}

	has(key: K): boolean {
		return this.get(key) !== undefined;
	}

	delete(key: K): boolean {
		// Per-key stamp: only this key's in-flight loads are invalidated.
		if (!this.keyGenerations.has(key)) this.pruneKeyGenerationsIfFull();
		this.keyGenerations.set(key, ++this.generationCounter);
		this.inflight.delete(key);
		return this.cache.delete(key);
	}

	clear(): void {
		// New base stamp: every capture taken before the clear is now
		// stale for every key; captures after it register against the
		// new base.
		this.generationCounter += 1;
		this.clearGeneration = this.generationCounter;
		this.keyGenerations.clear();
		this.cache.clear();
		this.inflight.clear();
	}

	/**
	 * Captures the current invalidation generation for `key` (or the
	 * cache-wide base stamp when called without one) for a manual
	 * load-then-store sequence (load outside {@link getOrLoad}, typically
	 * because the cached shape differs from the returned one). Pair with
	 * {@link setIfGenerationCurrent}: if {@link clear} / {@link delete}
	 * of that key ran while the load was in flight, the stale result is
	 * dropped instead of resurrecting cleared state. Capturing without a
	 * key is the legacy single-slot form ({@link TtlMemo} captures its
	 * one key internally); keyed caches should always pass their key so a
	 * delete of another key does not discard their in-flight load.
	 */
	captureGeneration(key?: K): number {
		// Legacy no-arg form: the clear stamp, which only `clear()` moves.
		// A delete of another key allocates that key's own stamp and
		// leaves this value untouched — previously this returned the
		// shared counter, so *any* delete invalidated every legacy
		// capture. (For a key that carries its own per-key stamp, use
		// the keyed form; the legacy value only matches keys with no
		// per-key stamp since the last clear.)
		if (key === undefined) return this.clearGeneration;
		const existing = this.keyGenerations.get(key);
		if (existing !== undefined) return existing;
		this.pruneKeyGenerationsIfFull();
		const stamp = ++this.generationCounter;
		this.keyGenerations.set(key, stamp);
		return stamp;
	}

	/**
	 * Stores `value` only when `generation` still matches `key`'s current
	 * generation (no invalidation of that key landed mid-load). Returns
	 * whether the value was stored.
	 */
	setIfGenerationCurrent(
		generation: number,
		key: K,
		value: V,
		ttlMs: number = this.ttlMs,
	): boolean {
		const current = this.keyGenerations.get(key) ?? this.clearGeneration;
		if (generation !== current) return false;
		this.set(key, value, ttlMs);
		return true;
	}

	/** Number of fresh entries (expired ones are pruned first). */
	get size(): number {
		this.pruneExpired();
		return this.cache.size;
	}

	/**
	 * Fresh hit, or one shared `loader` run for concurrent callers (in-flight
	 * de-duplication). Loader failures are not cached and do not poison later
	 * calls. A result that resolves after {@link clear} / {@link delete}
	 * invalidated the cache mid-load is returned to its awaiting callers
	 * but NOT stored — storing it would resurrect the just-invalidated
	 * state (e.g. a code-2 key disabled while its pool was reloading).
	 */
	async getOrLoad(key: K, loader: () => Promise<V>): Promise<V> {
		const hit = this.get(key);
		if (hit !== undefined) return hit;

		const existing = this.inflight.get(key);
		if (existing) return existing;

		const generation = this.captureGeneration(key);
		const pending = (async () => {
			const value = await loader();
			this.setIfGenerationCurrent(generation, key, value);
			return value;
		})();
		this.inflight.set(key, pending);
		try {
			return await pending;
		} finally {
			if (this.inflight.get(key) === pending) {
				this.inflight.delete(key);
			}
		}
	}

	private pruneExpired(): void {
		const now = this.now();
		for (const [key, entry] of this.cache.entries()) {
			if (now >= entry.expiresAt) this.cache.delete(key);
		}
		this.pruneKeyGenerations();
	}

	/**
	 * Drops generation stamps for keys that no longer hold a cache entry
	 * (and have no load in flight). Without this the map kept one entry
	 * per key ever captured/deleted for the life of the process. Pruning
	 * is safe for stale loads: a dropped key falls back to
	 * `clearGeneration`, which no earlier keyed capture can equal (see
	 * the stamp notes above), and in-flight `getOrLoad` keys are skipped
	 * so a load already running keeps its stamp.
	 */
	private pruneKeyGenerations(): void {
		for (const key of [...this.keyGenerations.keys()]) {
			if (this.inflight.has(key)) continue;
			if (this.cache.peek(key) !== undefined) continue;
			this.keyGenerations.delete(key);
		}
	}

	/** Opportunistic bound on `keyGenerations` (same cap as the cache). */
	private pruneKeyGenerationsIfFull(): void {
		if (this.keyGenerations.size >= this.maxGenerations) {
			this.pruneKeyGenerations();
		}
	}
}

/** Single-value sibling of {@link TtlCache} for memoised one-slot results. */
export class TtlMemo<V> {
	private static readonly KEY = "value";
	private readonly cache: TtlCache<string, V>;

	constructor(options: TtlCacheOptions) {
		this.cache = new TtlCache(options);
	}

	get(): V | undefined {
		return this.cache.get(TtlMemo.KEY);
	}

	peek(): V | undefined {
		return this.cache.peek(TtlMemo.KEY);
	}

	set(value: V, ttlMs?: number): this {
		this.cache.set(TtlMemo.KEY, value, ttlMs);
		return this;
	}

	has(): boolean {
		return this.cache.has(TtlMemo.KEY);
	}

	clear(): void {
		this.cache.clear();
	}

	/** See {@link TtlCache.captureGeneration}. */
	captureGeneration(): number {
		return this.cache.captureGeneration(TtlMemo.KEY);
	}

	/** See {@link TtlCache.setIfGenerationCurrent}. */
	setIfGenerationCurrent(
		generation: number,
		value: V,
		ttlMs?: number,
	): boolean {
		return this.cache.setIfGenerationCurrent(
			generation,
			TtlMemo.KEY,
			value,
			ttlMs,
		);
	}

	async getOrLoad(loader: () => Promise<V>): Promise<V> {
		return this.cache.getOrLoad(TtlMemo.KEY, loader);
	}
}
