/**
 * The one retry loop for the repo.
 *
 * Five hand-rolled variants used to differ in attempt counting, backoff shape
 * and whether the rate-limit wait sat inside or outside the retry (the Torn
 * client spent retries against Torn's quota untracked because its limiter
 * wait ran once before the loop). Callers keep their own classification and
 * delay policy through the hooks below; this helper owns the loop itself:
 * attempt counting, exponential backoff with jitter, and the sleep.
 */
import { sleepWithAbort } from "./throttle";

export interface WithRetryInfo {
	/** Error thrown by the attempt that just failed. */
	error: unknown;
	/** 1-based number of the attempt that just failed. */
	attempt: number;
	/** Delay that will be slept before the next attempt. */
	delayMs: number;
}

export interface WithRetryOptions {
	/**
	 * Retries after the first attempt, so `retries: 2` allows 3 attempts in
	 * total. Defaults to 3.
	 */
	retries?: number;
	/** Base delay (ms) for the exponential formula. Defaults to 100. */
	initialDelayMs?: number;
	/**
	 * Cap for the exponential formula *and* for error-carried
	 * `retryAfterMs` delays (server-supplied `Retry-After` is untrusted
	 * input: an uncapped header would park the caller — e.g. a lane
	 * worker — for as long as the header demands). Delay-hook values are
	 * caller code, not remote input, and are not capped. Defaults to
	 * 30_000.
	 */
	maxDelayMs?: number;
	/** Multiplier per failed attempt. Defaults to 2. */
	backoffFactor?: number;
	/**
	 * Random extra delay (ms) in `[0, jitterMs]` added to the formula delay
	 * before the cap, so workers failing together do not retry in lockstep.
	 * Defaults to 0.
	 */
	jitterMs?: number;
	/**
	 * Whether the error thrown by 1-based `attempt` is worth retrying.
	 * Defaults to retrying everything.
	 */
	shouldRetry?: (error: unknown, attempt: number) => boolean;
	/**
	 * Full delay override for a failed attempt (e.g. Torn's rate-limit pause
	 * of `5000 * attempt`). Return `undefined` to fall back to the formula —
	 * or to an error-carried `retryAfterMs` (see below).
	 */
	delayMs?: (attempt: number, error: unknown) => number | undefined;
	/** Called after a failed attempt is classified retryable, before sleeping. */
	onRetry?: (info: WithRetryInfo) => void;
	/** Sleep implementation. Test seam. */
	sleep?: (ms: number) => Promise<void>;
	/**
	 * Deadline/abort signal (e.g. a queued job's `deadlineAt` signal):
	 * when aborted, no further attempt starts and an in-progress backoff
	 * sleep ends immediately, throwing the signal's abort reason. The
	 * default sleep races the signal; a custom `sleep` cannot be
	 * interrupted mid-sleep, so abort is then observed between attempts.
	 */
	signal?: AbortSignal;
}

/**
 * Errors may carry a numeric `retryAfterMs` (e.g. an HTTP `Retry-After`
 * header the attempt already parsed); it wins over the backoff formula when
 * no explicit `delayMs` hook returns a value.
 */
function retryAfterMsOf(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

/** The error an aborted signal surfaces as: its reason, or a fresh AbortError. */
function abortReason(signal: AbortSignal): unknown {
	return (
		signal.reason ??
		new DOMException("The operation was aborted.", "AbortError")
	);
}

/**
 * Runs `fn(attempt)` (1-based) until it succeeds, the retries are exhausted,
 * or `shouldRetry` rejects the error. The last error is rethrown unchanged.
 * Put any per-attempt gating (rate-limit waits, key selection) inside `fn` so
 * every attempt — not just the first — is accounted for.
 */
export async function withRetry<T>(
	fn: (attempt: number) => Promise<T>,
	options: WithRetryOptions = {},
): Promise<T> {
	const retries = Math.max(0, options.retries ?? 3);
	const initialDelayMs = options.initialDelayMs ?? 100;
	const maxDelayMs = options.maxDelayMs ?? 30_000;
	const backoffFactor = options.backoffFactor ?? 2;
	const jitterMs = Math.max(0, options.jitterMs ?? 0);
	const signal = options.signal;
	// Shared abortable sleep (throttle.ts): a backoff sleep must not
	// outlive the caller's deadline.
	const sleep = options.sleep ?? ((ms: number) => sleepWithAbort(ms, signal));

	for (let attempt = 1; ; attempt++) {
		if (signal?.aborted) throw abortReason(signal);
		try {
			return await fn(attempt);
		} catch (error) {
			// Abort wins over the attempt's own error: the caller is gone
			// (deadline), so retrying/reporting the attempt failure is moot.
			if (signal?.aborted) throw abortReason(signal);
			if (attempt > retries) throw error;
			if (options.shouldRetry && !options.shouldRetry(error, attempt)) {
				throw error;
			}

			let delayMs = options.delayMs?.(attempt, error);
			if (delayMs === undefined) {
				// Cap server-directed delays: a pathological Retry-After
				// must not park the caller beyond maxDelayMs.
				const retryAfterMs = retryAfterMsOf(error);
				if (retryAfterMs !== undefined) {
					delayMs = Math.min(retryAfterMs, maxDelayMs);
				}
			}
			if (delayMs === undefined) {
				const jitter = jitterMs ? Math.floor(Math.random() * jitterMs) : 0;
				delayMs = Math.min(
					initialDelayMs * backoffFactor ** (attempt - 1) + jitter,
					maxDelayMs,
				);
			}
			delayMs = Math.max(0, delayMs);

			options.onRetry?.({ error, attempt, delayMs });
			await sleep(delayMs);
		}
	}
}
