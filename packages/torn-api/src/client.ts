import type {
	OperationPathParams,
	OperationQueryParams,
	OperationResponse,
	PathOperation,
	paths,
} from "@sentinel/schemas";

import { withRetry } from "../../utils";
import {
	type RateLimitTracker,
	TORN_ERROR_CODES,
	type TornApiConfig,
	TornError,
} from "./types";

const TORN_API_BASE = "https://api.torn.com/v2";
const TORN_API_V1_BASE = "https://api.torn.com";
const REQUEST_TIMEOUT = 30000;

/** Upstream code-5 (or a message naming a rate limit) — the retryable quota errors. */
function isRateLimitError(error: unknown): boolean {
	const err = error instanceof Error ? error : null;
	return (
		(error instanceof TornError && error.code === 5) ||
		Boolean(err?.message.toLowerCase().includes("rate limit"))
	);
}

/**
 * Transient failures worth another attempt: network/timeout errors, non-2xx
 * gateway answers (kept in the message by the parse failures below), and
 * rate-limit rejections. Everything else (key errors, Torn `error` payloads)
 * fails fast on the key/request that caused it.
 */
function isRetryableRequestError(error: unknown): boolean {
	const err = error instanceof Error ? error : null;
	return (
		error instanceof TypeError ||
		err?.name === "TimeoutError" ||
		err?.name === "AbortError" ||
		Boolean(err?.message.includes("status")) ||
		isRateLimitError(error)
	);
}

/**
 * The signal for one fetch attempt: the per-attempt timeout combined
 * with the caller's deadline signal, when one was supplied. A caller
 * abort therefore cancels the in-flight fetch itself (not just the
 * retry loop around it), while a timeout abort with a live caller
 * signal stays a retryable transient failure. Falls back to manual
 * linkage where `AbortSignal.any` is unavailable.
 */
function attemptFetchSignal(
	timeoutMs: number,
	callerSignal?: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!callerSignal) return { signal: timeoutSignal, dispose: () => {} };
	if (callerSignal.aborted) return { signal: callerSignal, dispose: () => {} };
	const anyFn = (
		AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }
	).any;
	if (typeof anyFn === "function") {
		return { signal: anyFn([timeoutSignal, callerSignal]), dispose: () => {} };
	}
	// Manual fallback: named handlers so `dispose` can detach them once
	// the attempt settles — otherwise every attempt leaks a listener
	// pair onto a long-lived caller signal when neither source aborts.
	const controller = new AbortController();
	const onCallerAbort = () => controller.abort(callerSignal.reason);
	const onTimeoutAbort = () => controller.abort(timeoutSignal.reason);
	callerSignal.addEventListener("abort", onCallerAbort, { once: true });
	timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });
	return {
		signal: controller.signal,
		dispose: () => {
			callerSignal.removeEventListener("abort", onCallerAbort);
			timeoutSignal.removeEventListener("abort", onTimeoutAbort);
		},
	};
}

/** Throws the caller's abort reason when its deadline has already fired. */
function throwIfCallerAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw (
			signal.reason ??
			new DOMException("The operation was aborted.", "AbortError")
		);
	}
}

export class TornApiClient {
	private rateLimitTracker?: RateLimitTracker;
	private onInvalidKey?: (apiKey: string, errorCode: number) => Promise<void>;
	private onRateLimitBreach?: (rateLimitKey: string) => void | Promise<void>;
	private timeout: number;
	private maxAttempts: number;

	constructor(config: TornApiConfig = {}) {
		this.rateLimitTracker = config.rateLimitTracker;
		this.onInvalidKey = config.onInvalidKey;
		this.onRateLimitBreach = config.onRateLimitBreach;
		this.timeout = config.timeout ?? REQUEST_TIMEOUT;
		this.maxAttempts = Math.max(1, config.maxAttempts ?? 3);
	}

	/**
	 * Reports an upstream code-5 rejection to the limiter instrumentation
	 * (tracker hook and/or `onRateLimitBreach`). Best-effort by design: a
	 * failing hook must never mask the `TornError` the caller is about to
	 * receive, so hook errors are swallowed.
	 */
	private async recordRateLimitBreach(rateLimitKey: string): Promise<void> {
		try {
			await this.rateLimitTracker?.recordRateLimitBreach?.(rateLimitKey);
		} catch {}
		try {
			await this.onRateLimitBreach?.(rateLimitKey);
		} catch {}
	}

	private replacePath(
		path: string,
		pathParams?: Record<string, string | number>,
	): string {
		if (!pathParams) return path;
		let result = path;
		for (const [key, value] of Object.entries(pathParams)) {
			result = result.replace(`{${key}}`, String(value));
		}
		return result;
	}

	async get<P extends keyof paths>(
		path: P,
		options: {
			apiKey: string;
			pathParams?: OperationPathParams<PathOperation<P>>;
			queryParams?: OperationQueryParams<PathOperation<P>>;
			maxAttempts?: number;
			rateLimitKey?: string | number;
			signal?: AbortSignal;
		},
	): Promise<OperationResponse<PathOperation<P>>>;

	async get<T extends Record<string, unknown> = Record<string, unknown>>(
		path: Exclude<string, keyof paths>,
		options: {
			apiKey: string;
			pathParams?: Record<string, string | number>;
			queryParams?: Record<string, unknown>;
			maxAttempts?: number;
			rateLimitKey?: string | number;
			signal?: AbortSignal;
		},
	): Promise<T>;

	async get<
		P extends keyof paths = keyof paths,
		T extends Record<string, unknown> = Record<string, unknown>,
	>(
		path: P | string,
		options: {
			apiKey: string;
			pathParams?: Record<string, unknown>;
			queryParams?: Record<string, unknown>;
			/**
			 * Per-call retry override. Use 1 for opportunistic requests inside a
			 * sequential loop: a rate-limited retry sleeps `5000 * attempt` ms, so
			 * a couple of them can consume an entire cycle budget and get the
			 * cycle killed. Skipping and retrying on a later cycle is cheaper.
			 */
			maxAttempts?: number;
			/**
			 * Identifier this request is accounted against in the configured
			 * `rateLimitTracker`. Defaults to the API key itself.
			 *
			 * Callers should pass the owning Torn user id instead: it is stable
			 * across key rotation and, unlike the raw key, is safe to appear in the
			 * limiter's rate-limit warnings.
			 */
			rateLimitKey?: string | number;
			/**
			 * Caller's deadline signal (e.g. a queued job's per-handler
			 * signal): aborting it cancels the in-flight fetch and stops
			 * further retries/backoff sleeps immediately, instead of the
			 * request running to its own per-attempt timeout past the
			 * caller's deadline. The abort reason is thrown unchanged.
			 */
			signal?: AbortSignal;
		},
	): Promise<OperationResponse<PathOperation<P>> | T> {
		const { apiKey, pathParams, queryParams } = options;
		const maxAttempts = Math.max(1, options.maxAttempts ?? this.maxAttempts);
		const rateLimitKey = options.rateLimitKey ?? apiKey;

		return withRetry(
			async () => {
				// The limiter wait sits inside each attempt: a retry spends
				// Torn quota just like the first try, so it must be admitted
				// (and recorded) by the tracker too, not ride untracked on
				// the first attempt's admission.
				if (this.rateLimitTracker) {
					await this.rateLimitTracker.waitIfNeeded(
						String(rateLimitKey),
						options.signal,
					);
				}
				throwIfCallerAborted(options.signal);

				const targetPath = this.replacePath(
					String(path),
					pathParams as Record<string, string | number>,
				);
				const url = new URL(
					`${TORN_API_BASE}${targetPath.startsWith("/") ? "" : "/"}${targetPath}`,
				);

				url.searchParams.append("key", apiKey);
				url.searchParams.append("comment", "Sentinel");
				url.searchParams.append(
					"timestamp",
					String(Math.floor(Date.now() / 1000)),
				);

				if (queryParams) {
					for (const [key, value] of Object.entries(queryParams)) {
						if (value !== undefined && value !== null && value !== "") {
							url.searchParams.set(
								key,
								Array.isArray(value) ? value.join(",") : String(value),
							);
						}
					}
				}

				const attemptSignal = attemptFetchSignal(this.timeout, options.signal);
				const response = await fetch(url.toString(), {
					signal: attemptSignal.signal,
					headers: {
						Accept: "application/json",
						// Torn v2 only sends real HTTP status codes when this header is
						// present. It becomes the default on 2027-06-01; opting in now
						// means one parsing path for both modes.
						"X-Http-Status-Codes": "true",
					},
				}).finally(() => attemptSignal.dispose());

				let data: unknown;
				try {
					data = await response.json();
				} catch {
					if (!response.ok) {
						// A proxy/gateway error page is rarely JSON. Keep the status in
						// the message so the retry classifier below treats it as transient.
						throw new Error(
							`Torn API returned status ${response.status} with a non-JSON body`,
						);
					}
					throw new Error("Torn API returned a non-JSON body");
				}

				if (data && typeof data === "object" && "error" in data) {
					const error = (data as { error: { code: number; error: string } })
						.error;
					const errorMessage =
						TORN_ERROR_CODES[error.code] ||
						error.error ||
						`Error code ${error.code}`;

					if (this.onInvalidKey) {
						await this.onInvalidKey(apiKey, error.code);
					}

					// Code 5 means Torn refused a request our limiter let
					// through — the breach signal that spend outside this
					// process's window may be consuming the same key.
					if (error.code === 5) {
						await this.recordRateLimitBreach(String(rateLimitKey));
					}

					throw new TornError(error.code, errorMessage);
				}

				if (!response.ok) {
					throw new Error(`Torn API returned status ${response.status}`);
				}

				if (this.rateLimitTracker) {
					await this.rateLimitTracker.recordRequest(String(rateLimitKey));
				}

				return data as OperationResponse<PathOperation<P>> | T;
			},
			{
				retries: maxAttempts - 1,
				signal: options.signal,
				shouldRetry: (error) => isRetryableRequestError(error),
				// Jittered so concurrent workers failing on the same key/rate-limit
				// window do not retry in lockstep and re-collide.
				delayMs: (attempt, error) => {
					const baseDelay = isRateLimitError(error)
						? 5000 * attempt
						: 200 * attempt;
					return baseDelay + Math.floor(Math.random() * 250);
				},
			},
		);
	}

	async getRaw<T = unknown>(
		path: string,
		options: {
			apiKey: string;
			queryParams?: Record<string, unknown>;
			/**
			 * Per-call retry override, as on `get`. This path previously had
			 * no retries at all: a transient network/gateway failure failed
			 * the caller outright, unlike every other Torn read.
			 */
			maxAttempts?: number;
			/** See `TornApiClient.get` — defaults to the API key itself. */
			rateLimitKey?: string | number;
			/** See `TornApiClient.get` — caller's deadline signal. */
			signal?: AbortSignal;
		},
	): Promise<T> {
		const { apiKey, queryParams } = options;
		const maxAttempts = Math.max(1, options.maxAttempts ?? this.maxAttempts);
		const rateLimitKey = options.rateLimitKey ?? apiKey;

		return withRetry(
			async () => {
				// Limiter wait inside the attempt, as on `get`: every retry
				// spends Torn quota and must be admitted/recorded.
				if (this.rateLimitTracker) {
					await this.rateLimitTracker.waitIfNeeded(
						String(rateLimitKey),
						options.signal,
					);
				}
				throwIfCallerAborted(options.signal);

				const cleanPath = path.startsWith("/") ? path : `/${path}`;
				const url = new URL(`${TORN_API_V1_BASE}${cleanPath}`);
				url.searchParams.append("key", apiKey);
				url.searchParams.append("comment", "Sentinel");

				if (queryParams) {
					for (const [key, value] of Object.entries(queryParams)) {
						if (value !== undefined && value !== null && value !== "") {
							url.searchParams.set(
								key,
								Array.isArray(value) ? value.join(",") : String(value),
							);
						}
					}
				}

				const attemptSignal = attemptFetchSignal(this.timeout, options.signal);
				const response = await fetch(url.toString(), {
					signal: attemptSignal.signal,
					headers: { Accept: "application/json" },
				}).finally(() => attemptSignal.dispose());

				let data: unknown;
				try {
					data = await response.json();
				} catch {
					if (!response.ok) {
						// Keep the status in the message so the retry
						// classifier treats it as transient (as on `get`).
						throw new Error(
							`Torn API v1 returned status ${response.status} with a non-JSON body`,
						);
					}
					throw new Error("Torn API v1 returned a non-JSON body");
				}

				if (data && typeof data === "object" && "error" in data) {
					const error = (data as { error: { code: number; error: string } })
						.error;
					const errorMessage =
						TORN_ERROR_CODES[error.code] ||
						error.error ||
						`Error code ${error.code}`;

					if (this.onInvalidKey) {
						await this.onInvalidKey(apiKey, error.code);
					}

					if (error.code === 5) {
						await this.recordRateLimitBreach(String(rateLimitKey));
					}

					throw new TornError(error.code, errorMessage);
				}

				if (!response.ok) {
					throw new Error(`Torn API v1 returned status ${response.status}`);
				}

				if (this.rateLimitTracker) {
					await this.rateLimitTracker.recordRequest(String(rateLimitKey));
				}

				return data as T;
			},
			{
				retries: maxAttempts - 1,
				signal: options.signal,
				shouldRetry: (error) => isRetryableRequestError(error),
				delayMs: (attempt, error) => {
					const baseDelay = isRateLimitError(error)
						? 5000 * attempt
						: 200 * attempt;
					return baseDelay + Math.floor(Math.random() * 250);
				},
			},
		);
	}
}
