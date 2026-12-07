import {
	getActiveSystemKeyPool,
	getSubversiveUserKeys,
	isKeyUnavailable,
	type ManagedApiKey,
	markSubversiveKeyDisabled,
	recordSubversiveKeySuccess,
	registerKeyInvalidationListener,
	RoundRobinPicker,
	subversiveKeyHealthManager,
	TornError,
} from "@sentinel/torn-api";
import { Logger, TtlMemo, withRetry } from "@sentinel/utils";

const logger = new Logger("Worker", "PoolKeyRequest");

/** Key-level errors: the key is bad, not the request. */
const KEY_ERROR_CODES = new Set([2, 10, 13, 18]);

/** Bounded at 32 so a large pool cannot open an unbounded number of sockets. */
const MAX_TOTAL_CONCURRENCY = 32;
const CONCURRENCY_PER_KEY = 4;

const poolCache = new TtlMemo<ManagedApiKey[]>({ ttlMs: 15_000 });

// Key availability uses the shared `isKeyUnavailable` from
// @sentinel/torn-api: both health managers now share one cooldown state,
// so a key disabled via the managed client is also unavailable here.
// (This pool previously hand-checked both managers because they were
// separate instances with separate maps.)

export interface PoolCallRecord {
	endpoint: string;
	keySuffix: string;
	keyOwner: number | null;
	status: number | null;
	latencyMs: number;
	errorCode: number | null;
	error: string | null;
}

let callRecorder: PoolCallRecord[] | null = null;

/** Starts collecting one smoke-test/support run's Torn calls. */
export function beginPoolCallRecording(): void {
	callRecorder = [];
}

/** Stops recording and returns the captured calls. */
export function endPoolCallRecording(): PoolCallRecord[] {
	const records = callRecorder ?? [];
	callRecorder = null;
	return records;
}

function recordCall(
	label: string,
	key: ManagedApiKey,
	startedAt: number,
	error: unknown,
): void {
	if (!callRecorder) return;
	const tornError = error instanceof TornError ? error : null;
	callRecorder.push({
		endpoint: label,
		keySuffix: key.apiKey.slice(-4),
		keyOwner: key.userId || null,
		status: error ? null : 200,
		latencyMs: Date.now() - startedAt,
		errorCode: tornError?.code ?? null,
		error: error
			? error instanceof Error
				? error.message
				: String(error)
			: null,
	});
}

/**
 * Returns every active Subversive key, falling back to system keys only when
 * there are not enough user keys to spread work.
 *
 * This is the parallel counterpart to `getNextSubversiveUserKey`: sequential
 * code should keep using the round-robin helper, while batch work (the stock
 * detail bootstrap/refresh) should see the whole pool at once.
 */
export async function getPoolKeys(): Promise<ManagedApiKey[]> {
	const cached = poolCache.get();
	// The health filter runs on the cached read too, so a key disabled
	// since the pool was memoised is dropped immediately rather than
	// served for the rest of the TTL.
	if (cached) return cached.filter((key) => !isKeyUnavailable(key.apiKey));

	// Generation guard: if a key invalidation clears the cache while
	// the DB reads below are in flight, this load must not resurrect
	// the dead key into the cache when it resolves.
	const generation = poolCache.captureGeneration();
	const userKeys = await getSubversiveUserKeys();
	let pool = userKeys.filter((key) => !isKeyUnavailable(key.apiKey));

	if (pool.length <= 1) {
		try {
			const systemKeys = await getActiveSystemKeyPool();
			const active = systemKeys.filter((key) => !isKeyUnavailable(key.apiKey));
			if (active.length > 0) {
				const seen = new Set(pool.map((key) => key.apiKey));
				pool = [...pool, ...active.filter((key) => !seen.has(key.apiKey))];
			}
		} catch (error) {
			logger.warn(
				`Could not load system keys for parallel batch: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// Local/dev and first-boot fallback: the environment key is a real key the
	// owner has authorised for this deployment. It is used only when no user or
	// system key is available, never instead of the pool.
	if (pool.length === 0) {
		const envKey = process.env.TORN_API_KEY?.trim();
		if (envKey && envKey.length === 16) {
			pool = [{ apiKey: envKey, userId: 0, keyType: "personal" }];
		}
	}

	poolCache.setIfGenerationCurrent(generation, pool);
	return pool;
}

/** Test seam and key-mutation invalidation. */
export function clearPoolKeyCache(): void {
	poolCache.clear();
}

// The managed client's `onInvalidKey` (and persistent `disableKey`)
// live in @sentinel/torn-api and cannot reach this worker-local cache
// directly; subscribe to the invalidation bus so a key they disable
// stops being served from `poolCache` on the next call.
registerKeyInvalidationListener(clearPoolKeyCache);

export function isPoolKeyError(error: unknown): boolean {
	if (error instanceof TornError) return KEY_ERROR_CODES.has(error.code);
	return String(error).includes("Key temporarily disabled");
}

/**
 * Records one pool key failure against the shared key-health state.
 *
 * Temporary-disable codes (10/13/18) go through
 * {@link markSubversiveKeyDisabled} with the error's code, whose
 * marking is deduped inside a short window — so when `run` went
 * through the managed client (whose `onInvalidKey` already marked this
 * same failure on the shared counter) the pool's mark is a no-op
 * rather than a second strike that would double the backoff, while a
 * distinct later failure still escalates.
 *
 * Code 2 ("incorrect key") is different: it must never temp-disable.
 * Cooling the key down would delay the managed client's 3-strike
 * persistent disable, because selectors skip cooling keys. Attribution
 * is by *time*: if the shared state's last code-2 strike for this key
 * *moved* during this run (timestamp changed vs the pre-run snapshot
 * and landed at/after `startedAt`), the managed client already
 * counted it; only when `run` bypassed the managed client does the
 * pool record the strike itself. (The previous count-equality snapshot
 * flipped under concurrency — another strike, a threshold reset, or a
 * concurrent success between capture and catch changed the counter
 * without this run being counted; timestamp-only attribution could
 * false-skip when a concurrent managed strike landed during a bypassed
 * run — still possible here, but strictly narrower.) Returns the
 * temp-disable cooldown in force (0 for code 2).
 */
async function markPoolKeyFailure(
	key: ManagedApiKey,
	error: unknown,
	startedAt: number,
	lastInvalidAtBefore: number | null,
): Promise<number> {
	if (error instanceof TornError && error.code === 2) {
		const lastInvalidAt = subversiveKeyHealthManager.getLastInvalidAt(
			key.apiKey,
		);
		// Counted-by-managed-client only when a *new* strike landed
		// during this run (timestamp moved and is >= startedAt): a
		// concurrent unrelated strike still false-attributes, but a
		// pre-run strike or a success-cleared stamp no longer does.
		const countedDuringRun =
			lastInvalidAt !== null &&
			lastInvalidAt >= startedAt &&
			lastInvalidAt !== lastInvalidAtBefore;
		if (!countedDuringRun) {
			await subversiveKeyHealthManager.handleInvalidKey(key.apiKey, 2);
		}
		return 0;
	}
	const cooldownMs = markSubversiveKeyDisabled(
		key.apiKey,
		error instanceof TornError ? error.code : 13,
	);
	poolCache.clear();
	return cooldownMs;
}

/**
 * Runs one request against a fresh key, rotating once when the key itself is
 * rejected. Non-key failures are surfaced immediately: retrying a malformed
 * request on another key would just burn a second key.
 */
export async function requestWithPool<T>(
	label: string,
	run: (key: ManagedApiKey) => Promise<T>,
	options?: { signal?: AbortSignal },
): Promise<T> {
	const pool = await getPoolKeys();
	if (pool.length === 0) {
		throw new Error("No active Subversive or system API keys are available.");
	}

	const keyPicker = new RoundRobinPicker();
	// Two attempts total, rotating to a fresh key only when the key itself
	// was rejected; the disable side effect travels with the failed attempt.
	return withRetry(
		async () => {
			const key = keyPicker.next(pool);
			if (!key) {
				throw new Error(`${label} failed without an available API key.`);
			}
			const startedAt = Date.now();
			const lastInvalidAtBefore = subversiveKeyHealthManager.getLastInvalidAt(
				key.apiKey,
			);
			try {
				const result = await run(key);
				recordCall(label, key, startedAt, null);
				recordSubversiveKeySuccess(key.apiKey);
				return result;
			} catch (error) {
				recordCall(label, key, startedAt, error);
				if (isPoolKeyError(error)) {
					const cooldownMs = await markPoolKeyFailure(
						key,
						error,
						startedAt,
						lastInvalidAtBefore,
					);
					if (cooldownMs > 0) {
						logger.warn(
							`${label} rejected key ending '...${key.apiKey.slice(-4)}' (disabled for ${Math.round(cooldownMs / 1000)}s).`,
						);
					} else {
						logger.warn(
							`${label} rejected key ending '...${key.apiKey.slice(-4)}' (incorrect-key strike recorded).`,
						);
					}
				}
				throw error;
			}
		},
		{
			retries: 1,
			signal: options?.signal,
			initialDelayMs: 0,
			maxDelayMs: 0,
			shouldRetry: (error) => isPoolKeyError(error),
		},
	);
}

export interface MapWithPoolOptions {
	concurrencyPerKey?: number;
	onError?: (item: unknown, error: unknown) => void;
	/**
	 * Caller's deadline signal: forwarded to the retry loop, so an
	 * abort stops further attempts (and the run callback's own Torn
	 * fetches, when it forwards the same signal) instead of the map
	 * grinding through the remaining items past the deadline.
	 */
	signal?: AbortSignal;
}

/**
 * Maps independent requests across the whole pool.
 *
 * Work is pulled from a shared cursor by a bounded number of workers; keys are
 * assigned round-robin, so a 35-request detail sweep is spread over every
 * available key instead of pinning one. A failed item is retried once on the
 * next key; a non-key error is reported through `onError` and yields `null`
 * for that item, so one bad stock cannot fail the whole cycle.
 */
export async function mapWithPool<T, R>(
	items: readonly T[],
	label: string,
	run: (item: T, key: ManagedApiKey) => Promise<R>,
	options: MapWithPoolOptions = {},
): Promise<Array<R | null>> {
	if (items.length === 0) return [];
	const pool = await getPoolKeys();
	if (pool.length === 0) {
		throw new Error("No active Subversive or system API keys are available.");
	}

	const perKey = Math.max(1, options.concurrencyPerKey ?? CONCURRENCY_PER_KEY);
	const total = Math.min(
		MAX_TOTAL_CONCURRENCY,
		Math.max(1, pool.length * perKey),
	);
	const results: Array<R | null> = new Array(items.length).fill(null);
	let cursor = 0;
	const keyPicker = new RoundRobinPicker();

	// Next available key in rotation: disabled keys are skipped while
	// the rotation still advances past them (picker.nextWhere).
	const nextKey = (): ManagedApiKey | null =>
		keyPicker.nextWhere(pool, (key) => !isKeyUnavailable(key.apiKey));

	const worker = async (): Promise<void> => {
		while (true) {
			const index = cursor;
			cursor += 1;
			if (index >= items.length) return;
			const item = items[index];
			if (item === undefined) continue;

			let lastError: unknown = null;
			let completed = false;
			try {
				// One retry on the next key, only for key-level rejections
				// (same shape as requestWithPool above).
				results[index] = await withRetry(
					async () => {
						const key = nextKey();
						if (!key) {
							throw new Error("All API keys are temporarily disabled.");
						}
						const startedAt = Date.now();
						const lastInvalidAtBefore =
							subversiveKeyHealthManager.getLastInvalidAt(key.apiKey);
						try {
							const result = await run(item, key);
							recordCall(label, key, startedAt, null);
							recordSubversiveKeySuccess(key.apiKey);
							return result;
						} catch (error) {
							recordCall(label, key, startedAt, error);
							if (isPoolKeyError(error)) {
								await markPoolKeyFailure(
									key,
									error,
									startedAt,
									lastInvalidAtBefore,
								);
							}
							throw error;
						}
					},
					{
						retries: 1,
						signal: options.signal,
						initialDelayMs: 0,
						maxDelayMs: 0,
						shouldRetry: (error) => isPoolKeyError(error),
					},
				);
				completed = true;
			} catch (error) {
				lastError = error;
			}

			if (!completed) {
				options.onError?.(item, lastError);
				logger.warn(
					`${label} failed for item ${index}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
				);
			}

			// Deadline fired: stop pulling new items rather than failing
			// each remaining one through the (already aborted) retry loop.
			if (options.signal?.aborted) return;
		}
	};

	await Promise.all(Array.from({ length: total }, () => worker()));
	return results;
}
