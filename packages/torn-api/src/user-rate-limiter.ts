import { hostname } from "node:os";

import { Logger } from "@sentinel/logger";

import { SlidingWindowLimiter } from "../../utils";

const logger = new Logger("UserRateLimiter");

export interface UserRateLimiterOptions {
	/**
	 * Distinguishes this limiter instance in logs/snapshots when a process
	 * holds more than one (e.g. the managed `tornApi` limiter vs a handler's
	 * standalone limiter). `ManagedTornApiClient` defaults this to `"tornApi"`.
	 */
	label?: string;
}

/** Per-user counters maintained by {@link UserRateLimiter}. */
export interface UserRateLimiterUserStats {
	/** Requests admitted through `waitIfNeeded` (i.e. recorded in the window). */
	requests: number;
	/**
	 * Calls that were actually delayed by a rate-limit pause — either they
	 * created the pause or queued behind an already-active one. Calls that
	 * pass straight through (and the negligible scheduling time behind the
	 * per-user serialization chain) do not count.
	 */
	waits: number;
	/** Sum of pause durations waited by this user's calls, in milliseconds. */
	totalWaitMs: number;
	/** Longest single pause wait for this user, in milliseconds. */
	maxWaitMs: number;
	/** Duration of the most recent pause wait, in milliseconds. */
	lastWaitMs: number;
	/** Epoch ms of the most recent pause wait, or `null` if never waited. */
	lastWaitAt: number | null;
	/**
	 * Upstream Torn "Too many requests" (code 5) responses observed for this
	 * user via {@link UserRateLimiter.recordRateLimitBreach}. A breach means
	 * Torn rejected a request this process's limiter allowed — the signal
	 * that consumers outside this process (another service's limiter, or a
	 * tracker-less `TornApiClient`) are spending the same key.
	 */
	breaches: number;
	/** Epoch ms of the most recent breach, or `null` if none. */
	lastBreachAt: number | null;
	/**
	 * This process's in-window request count for the user at the most recent
	 * breach. A breach with this well below `maxRequestsPerWindow` cannot be
	 * explained by this process alone and points at cross-process use.
	 */
	lastBreachLocalCount: number | null;
}

/** JSON-serializable snapshot returned by {@link UserRateLimiter.getStats}. */
export interface UserRateLimiterSnapshot {
	label: string | null;
	/** Owning process id, so snapshots/logs from different services correlate. */
	pid: number;
	hostname: string;
	/** Epoch ms this limiter instance was created. */
	startedAt: number;
	maxRequestsPerWindow: number;
	windowMs: number;
	totals: {
		requests: number;
		waits: number;
		totalWaitMs: number;
		maxWaitMs: number;
		breaches: number;
	};
	users: Record<string, UserRateLimiterUserStats & { windowCount: number }>;
}

function emptyUserStats(): UserRateLimiterUserStats {
	return {
		requests: 0,
		waits: 0,
		totalWaitMs: 0,
		maxWaitMs: 0,
		lastWaitMs: 0,
		lastWaitAt: null,
		breaches: 0,
		lastBreachAt: null,
		lastBreachLocalCount: null,
	};
}

/**
 * Sliding Window RAM rate limiter per user/key.
 * Enforces maxRequestsPerWindow (default: 50) requests per 60 seconds per user.
 * Features per-user request queuing and single-log pause locks to prevent thundering herd log spam.
 *
 * The limiter is in-process: every service that imports `@sentinel/torn-api`
 * gets its own instance and its own window, so N processes admit up to
 * N × maxRequestsPerWindow per key. In practice the managed limiter is
 * exercised almost entirely from the worker (the scheduler makes no Torn
 * calls at all — it only enqueues), which keeps the effective overshoot
 * small.
 *
 * Before centralising this limiter (e.g. `rate-limiter-flexible` over the
 * existing Redis), the waits are instrumented instead: `getStats()` exposes
 * per-user and aggregate wait/breach counters per process (surfaced on each
 * service's `/health` as `tornRateLimit`), and every upstream code-5 is
 * recorded as a breach with the local window count attached. Only if
 * breaches appear — particularly with a low local count, which this process
 * cannot have caused alone — is the Redis-backed central limiter warranted.
 */
export class UserRateLimiter {
	private maxRequestsPerWindow: number;
	private windowMs: number;
	private label: string | null;
	private startedAt: number;
	// The sliding-window state machine itself is the shared helper; this
	// class keeps only the instrumentation (waits/breaches) around it.
	private limiter: SlidingWindowLimiter;
	private userStats = new Map<string, UserRateLimiterUserStats>();

	constructor(
		maxRequestsPerWindow = 50,
		windowMs = 60000,
		options: UserRateLimiterOptions = {},
	) {
		this.maxRequestsPerWindow = maxRequestsPerWindow;
		this.windowMs = windowMs;
		this.label = options.label ?? null;
		this.startedAt = Date.now();
		this.limiter = new SlidingWindowLimiter({
			maxRequests: maxRequestsPerWindow,
			windowMs,
			safetyBufferMs: 100,
		});
	}

	private statsFor(key: string): UserRateLimiterUserStats {
		let stats = this.userStats.get(key);
		if (!stats) {
			stats = emptyUserStats();
			this.userStats.set(key, stats);
		}
		return stats;
	}

	/**
	 * Pauses execution if the user has reached maxRequestsPerWindow within the sliding window.
	 * Serializes checks per user to prevent duplicate log spam and thundering herd bursts.
	 */
	async waitIfNeeded(
		userId: string | number,
		signal?: AbortSignal,
	): Promise<void> {
		const key = String(userId);
		const { waitMs, delayed } = await this.limiter.acquire(key, {
			signal,
			onPause: ({ delayMs, windowCount, limit }) => {
				logger.warn(
					`Rate limit reached for ${describeUser(userId)} (${windowCount}/${limit}). Pausing for ${(delayMs / 1000).toFixed(2)}s... [torn-limiter label=${this.label ?? "-"} pid=${process.pid} host=${hostname()}]`,
				);
			},
		});

		const stats = this.statsFor(key);
		stats.requests += 1;
		if (delayed) {
			stats.waits += 1;
			stats.totalWaitMs += waitMs;
			stats.maxWaitMs = Math.max(stats.maxWaitMs, waitMs);
			stats.lastWaitMs = waitMs;
			stats.lastWaitAt = Date.now();
		}
	}

	/**
	 * Satisfies RateLimitTracker interface. Requests are recorded inside waitIfNeeded.
	 */
	async recordRequest(_userId?: string | number): Promise<void> {}

	/**
	 * Records an upstream Torn code-5 ("Too many requests") rejection for a
	 * user/key. This is the cross-process breach signal: the local limiter
	 * allowed the request through, yet Torn rejected it, so spend outside
	 * this process's window (another service's limiter instance, a
	 * tracker-less client, or the key owner's own usage) consumed the quota.
	 * The local in-window count is captured so a breach this process cannot
	 * have caused is distinguishable from a burst this limiter missed.
	 *
	 * Satisfies the optional `RateLimitTracker.recordRateLimitBreach` hook;
	 * `ManagedTornApiClient` also forwards client breaches here.
	 */
	recordRateLimitBreach(userId: string | number): void {
		const key = String(userId);
		const localCount = this.getRequestCount(key);
		const stats = this.statsFor(key);
		stats.breaches += 1;
		stats.lastBreachAt = Date.now();
		stats.lastBreachLocalCount = localCount;
		logger.warn(
			`Torn rate limit breach for ${describeUser(userId)}: upstream code 5 with localCount=${localCount}/${this.maxRequestsPerWindow} breaches=${stats.breaches} [torn-limiter label=${this.label ?? "-"} pid=${process.pid} host=${hostname()}]. Requests outside this process's limiter may be consuming this key.`,
		);
	}

	/**
	 * Returns current number of active requests within the window for the user.
	 */
	getRequestCount(userId: string | number): number {
		return this.limiter.getCount(String(userId));
	}

	/**
	 * Returns a copy of one user's stats (including the current in-window
	 * count), or `null` if this limiter has never seen the user.
	 */
	getUserStats(
		userId: string | number,
	): (UserRateLimiterUserStats & { windowCount: number }) | null {
		const key = String(userId);
		const stats = this.userStats.get(key);
		if (!stats) return null;
		return { ...stats, windowCount: this.getRequestCount(key) };
	}

	/**
	 * Returns a JSON-serializable snapshot of this process's limiter
	 * activity: aggregate wait/breach totals plus per-user counters and
	 * current window counts. Compare snapshots across services (each
	 * `/health` surfaces one as `tornRateLimit`) to judge whether the
	 * per-process windows jointly overshoot a key's quota.
	 */
	getStats(): UserRateLimiterSnapshot {
		const users: UserRateLimiterSnapshot["users"] = {};
		const totals = {
			requests: 0,
			waits: 0,
			totalWaitMs: 0,
			maxWaitMs: 0,
			breaches: 0,
		};
		for (const [key, stats] of this.userStats) {
			// Aggregate by masked snapshot key: last-4 masking collides
			// (every user sharing a suffix, and every ≤4-digit id), and
			// plain assignment silently dropped all but one colliding
			// user's counters while `totals` still summed them all.
			const snapKey = snapshotKey(key);
			const windowCount = this.getRequestCount(key);
			const existing = users[snapKey];
			if (!existing) {
				users[snapKey] = { ...stats, windowCount };
			} else {
				existing.requests += stats.requests;
				existing.waits += stats.waits;
				existing.totalWaitMs += stats.totalWaitMs;
				existing.maxWaitMs = Math.max(existing.maxWaitMs, stats.maxWaitMs);
				existing.lastWaitMs = Math.max(existing.lastWaitMs, stats.lastWaitMs);
				existing.lastWaitAt =
					Math.max(existing.lastWaitAt ?? 0, stats.lastWaitAt ?? 0) || null;
				existing.breaches += stats.breaches;
				existing.lastBreachAt =
					Math.max(existing.lastBreachAt ?? 0, stats.lastBreachAt ?? 0) || null;
				existing.lastBreachLocalCount = Math.max(
					existing.lastBreachLocalCount ?? 0,
					stats.lastBreachLocalCount ?? 0,
				);
				existing.windowCount += windowCount;
			}
			totals.requests += stats.requests;
			totals.waits += stats.waits;
			totals.totalWaitMs += stats.totalWaitMs;
			totals.maxWaitMs = Math.max(totals.maxWaitMs, stats.maxWaitMs);
			totals.breaches += stats.breaches;
		}
		return {
			label: this.label,
			pid: process.pid,
			hostname: hostname(),
			startedAt: this.startedAt,
			maxRequestsPerWindow: this.maxRequestsPerWindow,
			windowMs: this.windowMs,
			totals,
			users,
		};
	}

	/**
	 * Resets rate limit counters, queues, and instrumentation stats for a
	 * specific user or all users.
	 */
	reset(userId?: string | number): void {
		if (userId !== undefined) {
			const key = String(userId);
			this.limiter.reset(key);
			this.userStats.delete(key);
		} else {
			this.limiter.reset();
			this.userStats.clear();
		}
	}
}

/**
 * Labels a limiter key for logs without ever printing a raw API key or a
 * full user id: the rate-limit key is a Torn user id at instrumented call
 * sites, but `TornApiClient` falls back to the API key itself when no
 * explicit `rateLimitKey` is given. Both shapes are shown as a suffix
 * only, so log lines never enumerate full ids/keys.
 */
function describeUser(userId: string | number): string {
	const key = String(userId);
	if (/^\d+$/.test(key)) {
		return key.length > 4 ? `User ...${key.slice(-4)}` : "User ...";
	}
	return `key ...${key.slice(-4)}`;
}

/**
 * Key under which a user appears in {@link UserRateLimiter.getStats}
 * snapshots (surfaced on the unauthenticated `/health` endpoints).
 * Numeric Torn user ids are masked to their last four digits (ids of
 * four digits or fewer collapse into a single `user ...` bucket) so the
 * health surface never enumerates full user ids; a 16-character
 * alphanumeric string — the shape of a Torn API key, which reaches the
 * limiter only if a caller omits `rateLimitKey` — is likewise reduced to
 * a suffix. Non-secret labels (constants, key fingerprints) print in
 * full. In-process `getUserStats(originalKey)` is unaffected.
 */
function snapshotKey(key: string): string {
	if (/^\d+$/.test(key)) {
		return key.length > 4 ? `user ...${key.slice(-4)}` : "user ...";
	}
	if (/^[A-Za-z0-9]{16}$/.test(key)) return `key ...${key.slice(-4)}`;
	return key;
}
