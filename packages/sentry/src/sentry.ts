import { getLogContext } from "@sentinel/logger";
import * as Sentry from "@sentry/node";

/**
 * Opt-in error reporting over the Sentry protocol, which self-hosted
 * GlitchTip implements — point `SENTRY_DSN` at a GlitchTip project
 * (`http://<public-key>@<glitchtip-host>/<project-id>`) and events land
 * there; no sentry.io account is involved.
 *
 * `SENTRY_DSN` unset (or blank) is the default deployments run in, and it
 * is completely inert: `initSentry` is a no-op returning `false`, every
 * capture call returns without touching the network, and callers keep
 * exactly their previous log-and-carry-on behaviour. The only import-time
 * cost is loading the SDK module; nothing is initialised, no process
 * handlers are registered by this package, and no transport is opened.
 */

export type InitSentryOptions = {
	/** Overrides `SENTRY_DSN` (tests). Blank/unset means inert. */
	dsn?: string;
	/** Overrides `SENTRY_ENVIRONMENT` / `NODE_ENV`. */
	environment?: string;
	/** Overrides `SENTRY_RELEASE`. */
	release?: string;
};

export type CaptureSentryOptions = {
	tags?: Record<string, string>;
	/** Service name used if this capture is the first to initialise. */
	service?: string;
};

let initialized = false;
let activeService: string | undefined;

/**
 * Errors that are expected control flow, not faults worth an event:
 *
 * - RPC request timeouts (`Bot RPC "x" timed out after …ms`): the RPC
 *   layer retries and then resolves `null`, treating the peer as
 *   unreachable — a routine outcome, deliberately not a failure.
 * - Scheduler execution timeouts and queue-health fetch timeouts, which
 *   the runner/health paths already retry, back off, and surface.
 * - Worker deadline failures (`Job "x" exceeded its deadline`): these are
 *   reported back to the scheduler as expected `ok: false` timeout
 *   results, never as thrown handler errors.
 * - `AbortError`s (e.g. a fetch aborted by a job deadline).
 *
 * Filtering here is the backstop for the process-level handlers; the
 * individual call sites (worker job processor, scheduler runner) also
 * suppress these paths before they ever reach a capture call.
 */
const EXPECTED_TIMEOUT_MESSAGE =
	/timed out after \d+ms|exceeded its deadline|timed out fetching job counts/i;

export function isExpectedSentryError(error: unknown): boolean {
	if (error instanceof Error && error.name === "AbortError") {
		return true;
	}
	const message =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "";
	return message.length > 0 && EXPECTED_TIMEOUT_MESSAGE.test(message);
}

export function isSentryEnabled(): boolean {
	return initialized;
}

/**
 * `SENTRY_TRACES_SAMPLE_RATE` parsed and clamped to [0, 1]; unset,
 * non-numeric or out-of-range input falls back to 0 (errors only, the
 * historical behaviour — see the comment at the `Sentry.init` call).
 */
export function resolveTracesSampleRate(
	raw: string | undefined = process.env.SENTRY_TRACES_SAMPLE_RATE,
): number {
	if (raw === undefined || raw.trim() === "") return 0;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return 0;
	return parsed;
}

/**
 * Initialises the SDK once from `SENTRY_DSN` (or `options.dsn`). Returns
 * whether reporting is active. Safe to call from every entrypoint before
 * any service startup work; a second call after a successful init is a
 * no-op returning `true`.
 *
 * The SDK's own `OnUncaughtException`/`OnUnhandledRejection` integrations
 * are filtered out: each service entrypoint already registers log-first
 * process handlers, and this package's captures inside those handlers are
 * the single reporting path (the SDK's uncaught-exception integration
 * would otherwise also capture and apply its own fatal-exit handling,
 * changing the behaviour the log-only handlers established).
 */
export function initSentry(
	service: string,
	options: InitSentryOptions = {},
): boolean {
	if (initialized) {
		return true;
	}
	const dsn = (options.dsn ?? process.env.SENTRY_DSN)?.trim();
	if (!dsn) {
		return false;
	}
	try {
		Sentry.init({
			dsn,
			environment:
				options.environment ??
				process.env.SENTRY_ENVIRONMENT ??
				process.env.NODE_ENV ??
				"production",
			release: options.release ?? process.env.SENTRY_RELEASE,
			serverName: service,
			// Errors only by default: no transactions are started anywhere
			// in this codebase, so a non-zero rate alone would sample
			// nothing but SDK auto-instrumentation noise. The knob is
			// env-configurable (`SENTRY_TRACES_SAMPLE_RATE`, clamped to
			// [0, 1]) for the day spans exist; unset/invalid means 0.
			tracesSampleRate: resolveTracesSampleRate(),
			initialScope: {
				tags: { service },
			},
			integrations: (defaults) =>
				defaults.filter(
					(integration) =>
						integration.name !== "OnUncaughtException" &&
						integration.name !== "OnUnhandledRejection",
				),
		});
	} catch {
		return false;
	}
	if (!Sentry.getClient()) {
		return false;
	}
	initialized = true;
	activeService = service;
	return true;
}

function ensureInitialized(service?: string): boolean {
	if (initialized) {
		return true;
	}
	// Call sites that run without an entrypoint init (direct tests of the
	// worker job processor / scheduler runner) still report when a DSN is
	// present in the environment; with no DSN this stays inert.
	return initSentry(service ?? activeService ?? "sentinel");
}

/**
 * Tags derived from the active ALS log context (`runWithLogContext`): a
 * capture made inside a wrapped job run carries that run's `job` /
 * `correlationId` without every call site having to thread them through
 * explicitly. Keys map onto the tag spellings the explicit paths already
 * use (`correlation_id`, `job`).
 */
function logContextTags(): Record<string, string> {
	const ctx = getLogContext();
	if (!ctx) return {};
	const tags: Record<string, string> = {};
	if (ctx.correlationId) tags.correlation_id = ctx.correlationId;
	if (ctx.job) tags.job = ctx.job;
	return tags;
}

/**
 * Reports an error, unless reporting is inert or the error is an expected
 * timeout (see `isExpectedSentryError`). Never throws: error-reporting
 * paths must not alter the failure handling they observe.
 *
 * Tags from the active log context (see {@link logContextTags}) are merged
 * underneath any explicit `options.tags`, so an explicit tag always wins
 * over the ambient one.
 */
export function captureException(
	error: unknown,
	options: CaptureSentryOptions = {},
): void {
	if (isExpectedSentryError(error)) {
		return;
	}
	if (!ensureInitialized(options.service)) {
		return;
	}
	try {
		const tags = { ...logContextTags(), ...options.tags };
		Sentry.captureException(
			error,
			Object.keys(tags).length > 0 ? { tags } : undefined,
		);
	} catch {
		// Reporting must never mask or replace the original failure.
	}
}

/**
 * Reports a failed job/handler cycle with the job name as tags, so events
 * for one failing job group/filter independently of every other job.
 * Both `job` and the explicit `job_name` spelling carry the name. When the
 * caller knows the envelope's correlation id it is attached as
 * `correlation_id` too, tying the event to the exact cycle (and to the
 * `job`/`correlationId` log context the worker processor runs under).
 */
export function captureJobError(
	error: unknown,
	jobName: string,
	correlationId?: string,
): void {
	captureException(error, {
		tags: {
			job: jobName,
			job_name: jobName,
			...(correlationId ? { correlation_id: correlationId } : {}),
		},
	});
}

/** Flushes queued events (shutdown paths); resolves immediately when inert. */
export async function flushSentry(timeoutMs = 2_000): Promise<boolean> {
	if (!initialized) {
		return true;
	}
	try {
		return await Sentry.flush(timeoutMs);
	} catch {
		return false;
	}
}

/**
 * Flushes and closes the client, returning the package to its inert
 * uninitialised state (also used by tests between fake-DSN scenarios).
 */
export async function closeSentry(timeoutMs = 2_000): Promise<boolean> {
	if (!initialized) {
		return true;
	}
	try {
		return await Sentry.close(timeoutMs);
	} catch {
		return false;
	} finally {
		initialized = false;
		activeService = undefined;
	}
}

/**
 * Synchronous test reset that also drops the SDK client, so a later
 * `initSentry` in the same process starts from a clean slate instead of
 * tripping the SDK's already-initialised warning.
 */
export function resetSentryForTests(): void {
	initialized = false;
	activeService = undefined;
	try {
		Sentry.getCurrentScope().setClient(undefined);
		Sentry.getGlobalScope().setClient(undefined);
	} catch {
		// Best-effort: the `initialized` gate above already makes every
		// capture through this package a no-op.
	}
}
