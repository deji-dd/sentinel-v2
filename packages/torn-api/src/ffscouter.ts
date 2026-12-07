import {
	getPlayerStatCacheRaw,
	upsertPlayerStatCacheRaw,
} from "@sentinel/database";

import {
	CooldownMap,
	Logger,
	SlidingWindowLimiter,
	TtlCache,
	withRetry,
} from "../../utils";

const logger = new Logger("FFScouter");

export const FF_SCOUTER_BATCH_SIZE = 200; // API maximum is 205; 200 provides safety margin
export const FF_SCOUTER_RATE_LIMIT_MAX = 20;
export const FF_SCOUTER_RATE_LIMIT_WINDOW_MS = 60_000;
export const FF_SCOUTER_COALESCE_DELAY_MS = 100;
export const FF_SCOUTER_INITIAL_SERVICE_BACKOFF_MS = 30_000; // 30s base backoff on service outage
export const FF_SCOUTER_MAX_SERVICE_BACKOFF_MS = 300_000; // 5 min max backoff
/**
 * Per-attempt fetch timeout for FFScouter HTTP calls. Without a signal a
 * hung upstream parks the caller (and its lane slot / job deadline) for as
 * long as the socket lives; 10s matches the other direct-fetch call sites
 * and stays inside the tightest caller budget (the 15s-cadence FFScouter
 * crawler). A timeout surfaces as a `TimeoutError`, which the retry loop
 * treats like any other network failure.
 */
export const FF_SCOUTER_FETCH_TIMEOUT_MS = 10_000;

/**
 * Service-level Circuit Breaker with Exponential Backoff for FFScouter.
 * Protects downstream callers and prevents hammering FFScouter during service outages (e.g. HTTP 500/503/429).
 */
const CIRCUIT_BREAKER_KEY = "ffscouter";

export class FFScouterCircuitBreaker {
	private consecutiveFailures = 0;
	private backoff = new CooldownMap<string>();
	private initialBackoffMs: number;
	private maxBackoffMs: number;

	constructor(
		initialBackoffMs = FF_SCOUTER_INITIAL_SERVICE_BACKOFF_MS,
		maxBackoffMs = FF_SCOUTER_MAX_SERVICE_BACKOFF_MS,
	) {
		this.initialBackoffMs = initialBackoffMs;
		this.maxBackoffMs = maxBackoffMs;
	}

	isOpen(): boolean {
		// An expired backoff reads as closed — the next request is the trial
		// probe that either restores health or re-trips the breaker.
		return this.backoff.isActive(CIRCUIT_BREAKER_KEY);
	}

	getRemainingBackoffMs(): number {
		return this.backoff.remainingMs(CIRCUIT_BREAKER_KEY);
	}

	getConsecutiveFailures(): number {
		return this.consecutiveFailures;
	}

	recordSuccess(): void {
		if (
			this.consecutiveFailures > 0 ||
			this.backoff.getUntil(CIRCUIT_BREAKER_KEY) !== undefined
		) {
			logger.info(
				"FFScouter service health restored. Consecutive failures reset.",
			);
		}
		this.consecutiveFailures = 0;
		this.backoff.delete(CIRCUIT_BREAKER_KEY);
	}

	recordFailure(error?: unknown): number {
		this.consecutiveFailures++;
		const backoffMs = Math.min(
			this.initialBackoffMs * 2 ** (this.consecutiveFailures - 1),
			this.maxBackoffMs,
		);
		const backoffUntil = this.backoff.set(CIRCUIT_BREAKER_KEY, backoffMs);
		const errMsg = error instanceof Error ? error.message : String(error);
		logger.warn(
			`FFScouter service failure #${this.consecutiveFailures} (${errMsg}). Entering exponential backoff for ${(backoffMs / 1000).toFixed(0)}s (until ${new Date(backoffUntil).toLocaleTimeString()}).`,
		);
		return backoffMs;
	}

	reset(): void {
		this.consecutiveFailures = 0;
		this.backoff.clear();
	}
}

export const ffScouterCircuitBreaker = new FFScouterCircuitBreaker();

/**
 * Known FFScouter API error codes and their human-readable descriptions.
 */
export const FFSCOUTER_ERROR_MESSAGES: Record<number, string> = {
	1: "API key is required",
	2: "Invalid API key format. Key must be 16 alphanumeric characters",
	3: "The targets parameter is required",
	4: "At least one target ID is required and no more than 205",
	5: "All target IDs must be positive integers",
	6: "Invalid API key. Please sign up at ffscouter.com to use this service",
	4010: "The account is banned from FFScouter. The response directs the user to the FFScouter Discord and does not include the staff ban reason.",
	4011: "The user's faction is banned from FFScouter. The response directs the user to the FFScouter Discord and does not include the staff ban reason.",
};

export class FFScouterApiError extends Error {
	readonly code?: number;
	readonly httpStatus?: number;
	readonly isRetryable: boolean;
	/** Server-directed retry delay (HTTP 429 `Retry-After`), when parsed. */
	readonly retryAfterMs?: number;

	constructor(
		message: string,
		options?: {
			code?: number;
			httpStatus?: number;
			isRetryable?: boolean;
			retryAfterMs?: number;
		},
	) {
		super(message);
		this.name = "FFScouterApiError";
		this.code = options?.code;
		this.httpStatus = options?.httpStatus;
		this.isRetryable = options?.isRetryable ?? false;
		this.retryAfterMs = options?.retryAfterMs;
	}
}

function isFFScouterErrorPayload(
	val: unknown,
): val is { error: string; code?: number } {
	return (
		typeof val === "object" &&
		val !== null &&
		"error" in val &&
		typeof (val as { error: unknown }).error === "string"
	);
}

/**
 * Sliding Window RAM Rate Limiter for outbound requests to FFScouter.
 * Enforces a maximum of 20 requests per 60 seconds per process/IP.
 */
export class FFScouterRateLimiter {
	private maxRequests: number;
	// Shared sliding-window state machine; this wrapper keeps the
	// low-priority reservation policy and logging.
	private limiter: SlidingWindowLimiter;

	constructor(
		maxRequests = FF_SCOUTER_RATE_LIMIT_MAX,
		windowMs = FF_SCOUTER_RATE_LIMIT_WINDOW_MS,
	) {
		this.maxRequests = maxRequests;
		this.limiter = new SlidingWindowLimiter({ maxRequests, windowMs });
	}

	async waitIfNeeded(priority: "high" | "low" = "high"): Promise<void> {
		// Low-priority background tasks reserve at least 6 slots for real-time user requests
		const effectiveMax =
			priority === "low" ? Math.max(1, this.maxRequests - 6) : this.maxRequests;
		await this.limiter.acquire("global", {
			limit: effectiveMax,
			safetyBufferMs: 150,
			onPause: ({ delayMs, windowCount, limit }) => {
				logger.warn(
					`FFScouter ${priority}-priority rate limit reached (${windowCount}/${limit} in 60s). Pausing for ${(delayMs / 1000).toFixed(2)}s...`,
				);
			},
		});
	}

	getRequestCount(): number {
		return this.limiter.getCount("global");
	}

	reset(): void {
		this.limiter.reset();
	}
}

export const ffScouterRateLimiter = new FFScouterRateLimiter();

export interface FFScouterEstimate {
	bss_public?: number | null;
	bs_estimate: number | null;
	bs_estimate_human: string | null;
	last_updated: number | null;
	fair_fight: number | null;
	source?: string | null;
}

export interface FFScouterSpy {
	strength: number;
	speed: number;
	defense: number;
	dexterity: number;
	total: number;
	last_updated: number;
	source: string;
	source_faction_id?: number;
}

export interface FFScouterDistribution {
	last_updated: number;
	distribution_human: string;
	stats_percentage: {
		strength?: number;
		speed?: number;
		defense?: number;
		dexterity?: number;
	};
}

export interface FFScouterTargetResult {
	player_id: number;
	fair_fight: number | null;
	bs_estimate: number | null;
	bs_estimate_human: string | null;
	bss_public: number | null;
	last_updated: number | null;
	source: "bss" | "premium" | "spies" | string;
	premium_insights_available: boolean;
	distribution: FFScouterDistribution | null;
	spies: FFScouterSpy[];
	available_estimates: {
		bss: FFScouterEstimate | null;
		premium: FFScouterEstimate | null;
		spies: FFScouterEstimate | null;
	};
}

export interface FetchRetryOptions {
	maxRetries?: number;
	initialBackoffMs?: number;
	maxBackoffMs?: number;
	/** Per-attempt fetch timeout. Defaults to {@link FF_SCOUTER_FETCH_TIMEOUT_MS}. */
	timeoutMs?: number;
}

/**
 * Executes a single batched HTTP request to FFScouter with rate limiting and exponential backoff retries.
 */
export async function fetchFFScouterBatchWithRetry(
	batch: number[],
	apiKey: string,
	options?: FetchRetryOptions,
): Promise<FFScouterTargetResult[]> {
	if (ffScouterCircuitBreaker.isOpen()) {
		const remaining = ffScouterCircuitBreaker.getRemainingBackoffMs();
		throw new FFScouterApiError(
			`FFScouter service is in exponential backoff (${(remaining / 1000).toFixed(0)}s remaining)`,
			{ isRetryable: true, httpStatus: 503 },
		);
	}

	const maxRetries = options?.maxRetries ?? 3;
	const initialBackoffMs = options?.initialBackoffMs ?? 1000;
	const maxBackoffMs = options?.maxBackoffMs ?? 30_000;
	const timeoutMs = options?.timeoutMs ?? FF_SCOUTER_FETCH_TIMEOUT_MS;

	const targets = batch.join(",");
	const url = `https://ffscouter.com/api/v1/get-stats?key=${encodeURIComponent(apiKey)}&targets=${targets}`;

	try {
		return await withRetry(
			async () => {
				await ffScouterRateLimiter.waitIfNeeded();
				const res = await fetch(url, {
					headers: {
						Accept: "application/json",
						"User-Agent": "Sentinel/2.0 (FFScouter Client)",
					},
					// Fresh signal per attempt: a hung upstream must not park
					// this attempt (and its retries) indefinitely.
					signal: AbortSignal.timeout(timeoutMs),
				});

				if (!res.ok) {
					const errorText = await res.text().catch(() => "Unknown HTTP error");
					let parsedCode: number | undefined;
					let parsedMsg = errorText;

					try {
						const json = JSON.parse(errorText) as unknown;
						if (isFFScouterErrorPayload(json)) {
							parsedMsg = json.error;
							if (typeof (json as { code?: unknown }).code === "number") {
								parsedCode = (json as { code: number }).code;
							}
						}
					} catch {
						// Response body was not JSON
					}

					const isRetryable =
						res.status === 429 || (res.status >= 500 && res.status < 600);

					const err = new FFScouterApiError(
						parsedCode !== undefined
							? `FFScouter error (code ${parsedCode}): ${parsedMsg}`
							: `FFScouter request failed with HTTP ${res.status}: ${parsedMsg}`,
						{
							code: parsedCode,
							httpStatus: res.status,
							isRetryable,
							retryAfterMs:
								res.status === 429
									? parseRetryAfterMs(res.headers.get("Retry-After"))
									: undefined,
						},
					);

					if (!isRetryable) {
						logger.error(
							`FFScouter API returned HTTP ${res.status}: ${parsedMsg}`,
						);
					}
					// Retryable or not, withRetry owns the classification, the
					// Retry-After/formula delay and the retry logging below.
					throw err;
				}

				const data = (await res.json()) as unknown;
				if (Array.isArray(data)) {
					ffScouterCircuitBreaker.recordSuccess();
					return data as FFScouterTargetResult[];
				}

				if (isFFScouterErrorPayload(data)) {
					const parsedCode =
						typeof (data as { code?: unknown }).code === "number"
							? (data as { code: number }).code
							: undefined;
					throw new FFScouterApiError(`FFScouter error: ${data.error}`, {
						code: parsedCode,
						httpStatus: 200,
						isRetryable: false,
					});
				}

				logger.warn("Unexpected FFScouter response format:", data);
				return [];
			},
			{
				retries: maxRetries,
				initialDelayMs: initialBackoffMs,
				maxDelayMs: maxBackoffMs,
				jitterMs: 250,
				shouldRetry: (error) =>
					error instanceof FFScouterApiError ? error.isRetryable : true,
				onRetry: ({ error, attempt, delayMs }) => {
					if (error instanceof FFScouterApiError) {
						if (error.httpStatus === 429) {
							logger.warn(
								`FFScouter rate limited (HTTP 429). Retrying in ${(delayMs / 1000).toFixed(2)}s (attempt ${attempt}/${maxRetries})...`,
							);
						} else {
							logger.warn(
								`FFScouter server error (HTTP ${error.httpStatus}). Retrying in ${(delayMs / 1000).toFixed(2)}s (attempt ${attempt}/${maxRetries})...`,
							);
						}
					} else {
						logger.warn(
							`FFScouter request network failure (${error instanceof Error ? error.message : String(error)}). Retrying in ${(delayMs / 1000).toFixed(2)}s (attempt ${attempt}/${maxRetries})...`,
						);
					}
				},
			},
		);
	} catch (err) {
		// Non-retryable API errors already logged at the throw site and fail
		// fast without tripping the breaker (key/account problems are not a
		// service outage). Exhausted retries mean the service is down:
		// log, trip the circuit breaker, and surface the last error.
		if (err instanceof FFScouterApiError && !err.isRetryable) {
			throw err;
		}
		logger.error("Failed to query FFScouter API after retries:", err);
		ffScouterCircuitBreaker.recordFailure(err);
		throw err instanceof Error
			? err
			: new Error(`FFScouter request failed: ${String(err)}`);
	}
}

/** Parses an HTTP `Retry-After` value (delta-seconds or HTTP-date) to ms. */
function parseRetryAfterMs(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number.parseInt(value, 10);
	if (!Number.isNaN(seconds) && seconds > 0) return seconds * 1000 + 200;
	const parsedDate = Date.parse(value);
	if (!Number.isNaN(parsedDate)) {
		return Math.max(0, parsedDate - Date.now()) + 200;
	}
	return undefined;
}

/**
 * Low-level FFScouter API fetch.
 * Batches player IDs up to 200 items per request (API maximum is 205).
 * Errors are caught and re-thrown without swallowing.
 *
 * @internal — prefer `getPlayerStats` which adds smart coalescing and a 30-day DB cache layer.
 */
export async function fetchFFScouterStats(
	playerIds: number[],
	apiKey?: string,
): Promise<FFScouterTargetResult[]> {
	const key = (apiKey ?? process.env.FF_SCOUTER_KEY ?? "").trim();
	if (!key) {
		throw new Error(
			"FF_SCOUTER_KEY is not configured in the environment. Please set FF_SCOUTER_KEY in your environment variables.",
		);
	}

	const uniqueIds = Array.from(
		new Set(playerIds.filter((id) => Number.isInteger(id) && id > 0)),
	);
	if (uniqueIds.length === 0) {
		return [];
	}

	const results: FFScouterTargetResult[] = [];

	for (let i = 0; i < uniqueIds.length; i += FF_SCOUTER_BATCH_SIZE) {
		const batch = uniqueIds.slice(i, i + FF_SCOUTER_BATCH_SIZE);
		const batchResults = await fetchFFScouterBatchWithRetry(batch, key);
		results.push(...batchResults);
	}

	return results;
}

interface QueuedRequest {
	playerIds: Set<number>;
	resolve: (results: FFScouterTargetResult[]) => void;
	reject: (reason: unknown) => void;
}

interface BatchState {
	queue: QueuedRequest[];
	timer: ReturnType<typeof setTimeout> | null;
}

/**
 * DataLoader-style Request Coalescer for FFScouter.
 * Automatically bundles multiple one-off or concurrent getPlayerStats() calls within
 * a short window (default: 100ms) into unified batched upstream requests, deduplicates player IDs,
 * chunks them to 200 items, and routes the specific matching results back to each requester.
 */
export class FFScouterBatcher {
	private states = new Map<string, BatchState>();
	private coalesceMs: number;
	private retryOptions?: FetchRetryOptions;

	constructor(
		coalesceMs = FF_SCOUTER_COALESCE_DELAY_MS,
		retryOptions?: FetchRetryOptions,
	) {
		this.coalesceMs = coalesceMs;
		this.retryOptions = retryOptions;
	}

	setRetryOptions(options?: FetchRetryOptions): void {
		this.retryOptions = options;
	}

	getRetryOptions(): FetchRetryOptions | undefined {
		return this.retryOptions;
	}

	async fetch(
		playerIds: number[],
		apiKey: string,
	): Promise<FFScouterTargetResult[]> {
		const positiveIds = playerIds.filter(
			(id) => Number.isInteger(id) && id > 0,
		);
		if (positiveIds.length === 0) {
			return [];
		}

		return new Promise<FFScouterTargetResult[]>((resolve, reject) => {
			let state = this.states.get(apiKey);
			if (!state) {
				state = { queue: [], timer: null };
				this.states.set(apiKey, state);
			}

			state.queue.push({
				playerIds: new Set(positiveIds),
				resolve,
				reject,
			});

			if (!state.timer) {
				state.timer = setTimeout(() => {
					void this.flush(apiKey);
				}, this.coalesceMs);
			}
		});
	}

	async flush(apiKey: string): Promise<void> {
		const state = this.states.get(apiKey);
		if (!state || state.queue.length === 0) {
			return;
		}

		if (state.timer) {
			clearTimeout(state.timer);
			state.timer = null;
		}

		const callers = state.queue;
		state.queue = [];

		const allIds = new Set<number>();
		for (const caller of callers) {
			for (const id of caller.playerIds) {
				allIds.add(id);
			}
		}

		const uniqueIds = Array.from(allIds);
		if (uniqueIds.length === 0) {
			for (const caller of callers) {
				caller.resolve([]);
			}
			return;
		}

		const resultMap = new Map<number, FFScouterTargetResult>();
		const failedIds = new Set<number>();
		let lastBatchError: unknown = null;

		for (let i = 0; i < uniqueIds.length; i += FF_SCOUTER_BATCH_SIZE) {
			const chunk = uniqueIds.slice(i, i + FF_SCOUTER_BATCH_SIZE);
			try {
				const freshResults = await fetchFFScouterBatchWithRetry(
					chunk,
					apiKey,
					this.retryOptions,
				);

				// Persist into database cache incrementally per batch
				if (freshResults.length > 0) {
					try {
						await upsertPlayerStatCacheRaw(
							freshResults as unknown as Array<{
								player_id: number;
								source?: string | null;
								[key: string]: unknown;
							}>,
						);
					} catch (cacheErr) {
						logger.warn(
							"Failed to persist FFScouter results to database cache:",
							cacheErr,
						);
					}
				}

				for (const item of freshResults) {
					resultMap.set(item.player_id, item);
				}
			} catch (err) {
				lastBatchError = err;
				for (const id of chunk) {
					failedIds.add(id);
				}
			}
		}

		// Distribute results back to each specific caller
		for (const caller of callers) {
			const hasFailedId = Array.from(caller.playerIds).some((id) =>
				failedIds.has(id),
			);
			if (hasFailedId && lastBatchError) {
				caller.reject(lastBatchError);
			} else {
				const callerResults: FFScouterTargetResult[] = [];
				for (const id of caller.playerIds) {
					const found = resultMap.get(id);
					if (found) {
						callerResults.push(found);
					}
				}
				caller.resolve(callerResults);
			}
		}
	}

	async flushAll(): Promise<void> {
		const keys = Array.from(this.states.keys());
		for (const key of keys) {
			await this.flush(key);
		}
	}

	reset(): void {
		for (const state of this.states.values()) {
			if (state.timer) {
				clearTimeout(state.timer);
			}
		}
		this.states.clear();
		this.retryOptions = undefined;
	}
}

export const defaultFFScouterBatcher = new FFScouterBatcher();

export async function flushFFScouterBatcher(): Promise<void> {
	await defaultFFScouterBatcher.flushAll();
}

/**
 * Process-wide memo of *positive* `player_stat_cache` hits.
 *
 * Six workers independently look up player stats (merc contract pre-warm,
 * ranked-war opponent resolution, bounty finder, recruitment, target finder and
 * elims member stats). Each keeps its own in-memory cache, so the same player id
 * could previously cost a `player_stat_cache` round trip from several workers
 * within the same minute.
 *
 * Only positive hits are memoised, and only for a minute: a row present in the
 * 30-day DB cache stays present, so this can never serve anything the DB query
 * would not also have returned. Negative results are deliberately NOT memoised,
 * because a newly fetched stat is written back by whichever caller fetched it and
 * must remain visible to the others.
 */
// Bounded TTL cache on the shared lru-cache wrapper: reads refresh recency,
// so hot players survive eviction (the hand-rolled map evicted the oldest
// *inserted* entry regardless of hits — FIFO, not the LRU it claimed).
const playerStatMemo = new TtlCache<number, Record<string, unknown>>({
	ttlMs: 60_000,
	max: 20_000,
});

/** Test seam: drops the process-wide positive stat memo. */
export function clearPlayerStatMemo(): void {
	playerStatMemo.clear();
}

/**
 * Centralised entry point for FFScouter player stats with smart coalescing and 30-day DB cache.
 *
 * 1. Checks a process-wide memo, then the `player_stat_cache` table, for non-expired entries.
 * 2. Returns cached results immediately for fresh IDs.
 * 3. Transparently coalesces stale/missing IDs across callers within 50ms into batched queries (<=200 IDs).
 * 4. Enforces IP rate limiting (20 req/min) and exponential backoff retries.
 * 5. Persists newly fetched results back into the cache (TTL = 30 days).
 * 6. Returns the merged set of cached + freshly fetched results matching each caller's requested IDs.
 *
 * @param playerIds - Torn player IDs to look up.
 * @param apiKey    - Optional API key override (falls back to FF_SCOUTER_KEY env var).
 * @param options   - Optional retry and backoff configuration overrides.
 */
export async function getPlayerStats(
	playerIds: number[],
	apiKey?: string,
	options?: FetchRetryOptions,
): Promise<FFScouterTargetResult[]> {
	const key = (apiKey ?? process.env.FF_SCOUTER_KEY ?? "").trim();
	if (!key) {
		throw new Error(
			"FF_SCOUTER_KEY is not configured in the environment. Please set FF_SCOUTER_KEY in your environment variables.",
		);
	}

	const uniqueIds = Array.from(
		new Set(playerIds.filter((id) => Number.isInteger(id) && id > 0)),
	);
	if (uniqueIds.length === 0) {
		return [];
	}

	// 1. Serve any ids this process looked up recently without touching the DB.
	const cachedResults: FFScouterTargetResult[] = [];
	const idsNeedingDbCheck: number[] = [];

	for (const id of uniqueIds) {
		const memoised = playerStatMemo.get(id);
		if (memoised !== undefined) {
			cachedResults.push(memoised as unknown as FFScouterTargetResult);
		} else {
			idsNeedingDbCheck.push(id);
		}
	}

	// 2. Batch-check the DB cache for the remaining IDs
	let cacheHits = new Map<number, Record<string, unknown>>();
	if (idsNeedingDbCheck.length > 0) {
		try {
			cacheHits = await getPlayerStatCacheRaw(idsNeedingDbCheck);
		} catch (cacheErr) {
			logger.warn("Failed to check database cache for player stats:", cacheErr);
		}
	}

	const staleIds: number[] = [];

	for (const id of idsNeedingDbCheck) {
		const hit = cacheHits.get(id);
		if (hit) {
			playerStatMemo.set(id, hit);
			cachedResults.push(hit as unknown as FFScouterTargetResult);
		} else {
			staleIds.push(id);
		}
	}

	// Per-call diagnostics are `debug`: as `info` this emitted several lines a
	// minute from the polling workers for a routine cache statistic.
	logger.debug(
		`Player stats cache: ${cachedResults.length} hit(s), ${staleIds.length} miss(es) out of ${uniqueIds.length} requested.`,
	);

	if (staleIds.length === 0) {
		return cachedResults;
	}

	// 2. If FFScouter service is in exponential backoff, serve cached stats immediately
	if (ffScouterCircuitBreaker.isOpen()) {
		const remainingSec = Math.ceil(
			ffScouterCircuitBreaker.getRemainingBackoffMs() / 1000,
		);
		logger.warn(
			`FFScouter service is in exponential backoff (${remainingSec}s remaining). Serving ${cachedResults.length} cached stats and skipping remote fetch for ${staleIds.length} missing targets.`,
		);
		return cachedResults;
	}

	// 3. Fetch missing/stale IDs via the smart coalescing batcher
	let freshResults: FFScouterTargetResult[] = [];
	try {
		if (options) {
			defaultFFScouterBatcher.setRetryOptions(options);
		}
		freshResults = await defaultFFScouterBatcher.fetch(staleIds, key);
	} catch (err) {
		logger.warn(
			`FFScouter remote fetch failed for ${staleIds.length} target(s), proceeding with ${cachedResults.length} cached results:`,
			err,
		);
	}

	// 4. Drop memo entries for ids this call just refreshed: the batcher persists
	//    the new values, so a later caller must re-read the DB rather than be
	//    served whatever this process had memoised before the refresh.
	for (const id of staleIds) {
		playerStatMemo.delete(id);
	}

	// 5. Return merged results (cached + fresh)
	return [...cachedResults, ...freshResults];
}

export interface FFScouterGetTargetsOptions {
	preset?: "respect" | "level";
	minlevel?: number;
	maxlevel?: number;
	inactiveonly?: 0 | 1 | boolean;
	minff?: number;
	maxff?: number;
	limit?: number;
	factionless?: 0 | 1 | boolean;
	priority?: "high" | "low";
}

export interface FFScouterTargetItem {
	player_id: number;
	name?: string;
	level?: number;
	fair_fight?: number | null;
	bs_estimate?: number | null;
	bs_estimate_human?: string | null;
	last_action?: number | string | null;
	faction_id?: number | null;
	faction_name?: string | null;
	distribution?: FFScouterDistribution | null;
}

/**
 * Queries the FFScouter /api/v1/get-targets endpoint to retrieve targeted candidates.
 */
export async function getFFScouterTargets(
	options?: FFScouterGetTargetsOptions,
	apiKey?: string,
): Promise<FFScouterTargetItem[]> {
	const key = (apiKey ?? process.env.FF_SCOUTER_KEY ?? "").trim();
	if (!key) {
		throw new Error(
			"FF_SCOUTER_KEY is not configured in the environment. Please set FF_SCOUTER_KEY in your environment variables.",
		);
	}

	if (ffScouterCircuitBreaker.isOpen()) {
		const remaining = ffScouterCircuitBreaker.getRemainingBackoffMs();
		throw new FFScouterApiError(
			`FFScouter service is in exponential backoff (${(remaining / 1000).toFixed(0)}s remaining)`,
			{ isRetryable: true, httpStatus: 503 },
		);
	}

	const params = new URLSearchParams();
	params.set("key", key);

	if (options?.preset) {
		params.set("preset", options.preset);
	}
	if (options?.minlevel !== undefined) {
		params.set("minlevel", String(options.minlevel));
	}
	if (options?.maxlevel !== undefined) {
		params.set("maxlevel", String(options.maxlevel));
	}
	if (options?.inactiveonly !== undefined) {
		params.set("inactiveonly", options.inactiveonly ? "1" : "0");
	}
	if (options?.minff !== undefined) {
		params.set("minff", options.minff.toFixed(2));
	}
	if (options?.maxff !== undefined) {
		params.set("maxff", options.maxff.toFixed(2));
	}
	if (options?.limit !== undefined) {
		params.set("limit", String(Math.min(50, Math.max(1, options.limit))));
	}
	if (options?.factionless !== undefined) {
		params.set("factionless", options.factionless ? "1" : "0");
	}

	const url = `https://ffscouter.com/api/v1/get-targets?${params.toString()}`;

	await ffScouterRateLimiter.waitIfNeeded(options?.priority ?? "high");

	const res = await fetch(url, {
		headers: {
			Accept: "application/json",
			"User-Agent": "Sentinel/2.0 (FFScouter Client)",
		},
		signal: AbortSignal.timeout(FF_SCOUTER_FETCH_TIMEOUT_MS),
	});

	if (!res.ok) {
		const errorText = await res.text().catch(() => "Unknown HTTP error");
		logger.error(
			`FFScouter get-targets failed with HTTP ${res.status}: ${errorText}`,
		);
		const isRetryable =
			res.status === 429 || (res.status >= 500 && res.status < 600);
		const err = new FFScouterApiError(
			`FFScouter get-targets returned HTTP ${res.status}: ${errorText}`,
			{ httpStatus: res.status, isRetryable },
		);
		if (isRetryable) {
			ffScouterCircuitBreaker.recordFailure(err);
		}
		throw err;
	}

	ffScouterCircuitBreaker.recordSuccess();

	const data = (await res.json()) as unknown;

	if (Array.isArray(data)) {
		return data as FFScouterTargetItem[];
	}

	if (
		typeof data === "object" &&
		data !== null &&
		"targets" in data &&
		Array.isArray((data as { targets: unknown }).targets)
	) {
		return (data as { targets: FFScouterTargetItem[] }).targets;
	}

	if (
		typeof data === "object" &&
		data !== null &&
		"data" in data &&
		Array.isArray((data as { data: unknown }).data)
	) {
		return (data as { data: FFScouterTargetItem[] }).data;
	}

	return [];
}
