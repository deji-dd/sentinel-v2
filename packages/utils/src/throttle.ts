/**
 * Shared throttling primitives behind the torn-api limiters.
 *
 * `UserRateLimiter` (per-user sliding window with instrumentation),
 * `FFScouterRateLimiter` (single global sliding window with a low-priority
 * reservation), `UserCooldownManager` and the temporary-disable half of
 * `KeyHealthManager` (per-key cooldown-until maps) were four copies of the
 * same serialized sliding-window / cooldown state machines. They now delegate
 * to {@link SlidingWindowLimiter} and {@link CooldownMap} here; each wrapper
 * keeps only its own logging, stats and policy.
 */

export interface SlidingWindowLimiterOptions {
	/** Requests admitted per window, per key. */
	maxRequests: number;
	/** Sliding window length in milliseconds. */
	windowMs: number;
	/**
	 * Extra milliseconds added to a pause so the caller wakes just after the
	 * oldest in-window request ages out. Defaults to 0.
	 */
	safetyBufferMs?: number;
}

export interface SlidingWindowPauseInfo {
	key: string;
	/** Planned pause length (until the window opens), in milliseconds. */
	delayMs: number;
	/** In-window count at pause time. */
	windowCount: number;
	/** Effective limit that was hit. */
	limit: number;
}

export interface AcquireOptions {
	/** Effective limit for this acquisition (e.g. a priority reservation). */
	limit?: number;
	/** Per-acquire safety buffer overriding the limiter default. */
	safetyBufferMs?: number;
	/** Called when this acquisition creates a pause (logging hook). */
	onPause?: (info: SlidingWindowPauseInfo) => void;
	/**
	 * Caller's deadline signal: aborting it interrupts pause waits
	 * immediately (instead of only being observed between waits) and
	 * the acquisition rejects with the abort reason without recording
	 * the request. A shared pause another caller created is unaffected.
	 */
	signal?: AbortSignal;
}

/** Rejects with the abort reason when `signal` fires; races `promise`. */
export function raceWithAbort<T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Sleeps `ms`, rejecting early with the abort reason if `signal` fires. */
export function sleepWithAbort(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	const sig = signal;
	return new Promise<void>((resolve, reject) => {
		if (sig?.aborted) {
			reject(sig.reason ?? new Error("Aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(sig?.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(
			() => {
				sig?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);
		sig?.addEventListener("abort", onAbort, { once: true });
	});
}

export interface AcquireResult {
	/** Milliseconds actually waited (active pause queued behind + own pause). */
	waitMs: number;
	/** True when the caller was delayed by a pause. */
	delayed: boolean;
}

/**
 * Serialized sliding-window limiter, keyed.
 *
 * Acquisitions for one key run one at a time through a per-key chain, so
 * concurrent callers cannot race a stale count. When the window is full the
 * first waiter creates a shared pause promise; later waiters queue behind it
 * instead of each scheduling their own wake-up (the thundering herd the
 * original per-user limiter modelled). The request timestamp is recorded
 * after any wait, inside the chain, so admission order matches record order.
 */
export class SlidingWindowLimiter {
	private readonly maxRequests: number;
	private readonly windowMs: number;
	private readonly safetyBufferMs: number;
	private readonly windows = new Map<string, number[]>();
	private readonly chains = new Map<string, Promise<void>>();
	private readonly pauses = new Map<string, Promise<void>>();

	constructor(options: SlidingWindowLimiterOptions) {
		this.maxRequests = options.maxRequests;
		this.windowMs = options.windowMs;
		this.safetyBufferMs = options.safetyBufferMs ?? 0;
	}

	async acquire(
		key = "default",
		options: AcquireOptions = {},
	): Promise<AcquireResult> {
		const chain = this.chains.get(key) ?? Promise.resolve();
		const next = chain.then(async (): Promise<AcquireResult> => {
			// Aborted while queued (e.g. behind a predecessor's pause):
			// reject before recording anything — otherwise this caller
			// phantom-consumes window quota it will never use.
			options.signal?.throwIfAborted();
			let waitMs = 0;
			let delayed = false;

			const activePause = this.pauses.get(key);
			if (activePause) {
				const startedAt = Date.now();
				await raceWithAbort(activePause, options.signal);
				waitMs += Date.now() - startedAt;
				delayed = true;
			}

			const limit = options.limit ?? this.maxRequests;
			const now = Date.now();
			const timestamps = this.prune(key, now);

			if (timestamps.length >= limit) {
				const oldest = timestamps[0];
				if (oldest !== undefined) {
					const buffer = options.safetyBufferMs ?? this.safetyBufferMs;
					const delayNeeded = oldest + this.windowMs - now + buffer;
					if (delayNeeded > 0) {
						options.onPause?.({
							key,
							delayMs: delayNeeded,
							windowCount: timestamps.length,
							limit,
						});
						const pausePromise = new Promise<void>((resolve) => {
							setTimeout(() => {
								if (this.pauses.get(key) === pausePromise) {
									this.pauses.delete(key);
								}
								resolve();
							}, delayNeeded);
						});
						this.pauses.set(key, pausePromise);
						const startedAt = Date.now();
						// Aborting this caller stops its wait; the shared
						// pause itself keeps running for queued waiters.
						await raceWithAbort(pausePromise, options.signal);
						waitMs += Date.now() - startedAt;
						delayed = true;
					}
				}
			}

			const postWaitNow = Date.now();
			const fresh = this.prune(key, postWaitNow);
			fresh.push(postWaitNow);
			this.windows.set(key, fresh);

			return { waitMs, delayed };
		});

		// Keep the chain alive past a failed acquisition, and drop finished
		// chains so idle keys do not accumulate forever.
		const tracked: Promise<void> = next.then(
			() => {},
			() => {},
		);
		this.chains.set(key, tracked);
		void tracked.then(() => {
			if (this.chains.get(key) === tracked) this.chains.delete(key);
		});

		return next;
	}

	/**
	 * Non-blocking admission for reject-fast callers (HTTP handlers that
	 * must answer 429 rather than pause): records the attempt and returns
	 * `false` when `key` is already at its limit, `true` otherwise. Never
	 * waits and never queues behind {@link acquire}'s chain — do not mix
	 * both entry points for the same key. `limit`/`windowMs` may override
	 * the instance defaults per call (per-action limits on one instance).
	 */
	tryAcquire(
		key = "default",
		options: { limit?: number; windowMs?: number } = {},
	): boolean {
		const limit = options.limit ?? this.maxRequests;
		const windowMs = options.windowMs ?? this.windowMs;
		const now = Date.now();
		const cutoff = now - windowMs;
		const timestamps = (this.windows.get(key) ?? []).filter(
			(ts) => ts > cutoff,
		);
		if (timestamps.length >= limit) {
			this.windows.set(key, timestamps);
			return false;
		}
		timestamps.push(now);
		this.windows.set(key, timestamps);
		return true;
	}

	/** Current in-window request count for `key` (prunes expired stamps). */
	getCount(key = "default"): number {
		return this.prune(key, Date.now()).length;
	}

	/**
	 * Drops every key whose timestamps have all expired, and trims expired
	 * stamps from the rest. Returns how many keys were removed.
	 *
	 * `acquire`/`getCount` prune only the key they touch, and `tryAcquire`
	 * never prunes a key it is not called for — a reject-fast caller keyed
	 * by distinct callers (chat) would otherwise retain one entry per
	 * caller forever. Such callers sweep periodically with this. `windowMs`
	 * may exceed the instance window for mixed-window users: passing the
	 * largest per-call window used is conservative (minute-window keys are
	 * retained longer than their window, which is harmless — `tryAcquire`
	 * still filters by its own window on the next call for that key — while
	 * hour-window keys are never swept early).
	 */
	pruneExpired(
		now: number = Date.now(),
		windowMs: number = this.windowMs,
	): number {
		const cutoff = now - windowMs;
		let removed = 0;
		for (const [key, timestamps] of this.windows) {
			const fresh = timestamps.filter((ts) => ts > cutoff);
			if (fresh.length === 0) {
				this.windows.delete(key);
				removed += 1;
			} else if (fresh.length !== timestamps.length) {
				this.windows.set(key, fresh);
			}
		}
		return removed;
	}

	/** Keys with any in-window stamps or recorded state. */
	keys(): string[] {
		return [...this.windows.keys()];
	}

	reset(key?: string): void {
		if (key !== undefined) {
			this.windows.delete(key);
			this.chains.delete(key);
			this.pauses.delete(key);
			return;
		}
		this.windows.clear();
		this.chains.clear();
		this.pauses.clear();
	}

	private prune(key: string, now: number): number[] {
		const cutoff = now - this.windowMs;
		const timestamps = (this.windows.get(key) ?? []).filter(
			(ts) => ts > cutoff,
		);
		if (timestamps.length > 0) this.windows.set(key, timestamps);
		else this.windows.delete(key);
		return timestamps;
	}
}

/**
 * Per-key "cooldown until" map with lazy expiry.
 *
 * Replaces the duplicated `Map<key, expiresAt>` + `Date.now() >= until`
 * dance in `UserCooldownManager` and `KeyHealthManager` (and the FFScouter
 * circuit breaker's single `backoffUntil`). Expired entries are removed on
 * read; {@link wait} sleeps out the remainder and returns how long it waited.
 */
export class CooldownMap<K = string> {
	private readonly untils = new Map<K, number>();
	private readonly now: () => number;

	constructor(options: { now?: () => number } = {}) {
		this.now = options.now ?? Date.now;
	}

	/** Cools `key` down for `durationMs`; returns the expiry epoch ms. */
	set(key: K, durationMs: number): number {
		const until = this.now() + Math.max(0, durationMs);
		this.untils.set(key, until);
		return until;
	}

	/** Expiry epoch ms for `key`, or `undefined` when not cooling down. */
	getUntil(key: K): number | undefined {
		const until = this.untils.get(key);
		if (until === undefined) return undefined;
		if (this.now() >= until) {
			this.untils.delete(key);
			return undefined;
		}
		return until;
	}

	isActive(key: K): boolean {
		return this.getUntil(key) !== undefined;
	}

	remainingMs(key: K): number {
		const until = this.getUntil(key);
		return until === undefined ? 0 : until - this.now();
	}

	/**
	 * Sleeps until `key`'s cooldown expires (no-op when none). `onWait` runs
	 * with the remaining ms just before sleeping. Returns ms waited. The
	 * entry is dropped after the wait only if it is still the same
	 * cooldown that was waited out — a fresh cooldown set meanwhile is
	 * preserved. An abort rejects mid-sleep and leaves the entry in place.
	 */
	async wait(
		key: K,
		onWait?: (remainingMs: number) => void,
		signal?: AbortSignal,
	): Promise<number> {
		const until = this.untils.get(key);
		if (until === undefined) return 0;

		const remaining = until - this.now();
		if (remaining <= 0) {
			this.untils.delete(key);
			return 0;
		}

		onWait?.(remaining);
		const startedAt = this.now();
		// Abort rejects mid-sleep and leaves the cooldown entry in place
		// (the key is still cooling down for everyone else).
		await sleepWithAbort(remaining, signal);
		// Delete only if the entry is still the cooldown we waited out —
		// a fresh cooldown set during the wait must not be dropped early.
		if (this.untils.get(key) === until) {
			this.untils.delete(key);
		}
		return this.now() - startedAt;
	}

	delete(key: K): boolean {
		return this.untils.delete(key);
	}

	clear(): void {
		this.untils.clear();
	}

	/** Number of keys still cooling down (expired ones pruned first). */
	get size(): number {
		const now = this.now();
		for (const [key, until] of this.untils) {
			if (now >= until) this.untils.delete(key);
		}
		return this.untils.size;
	}
}
