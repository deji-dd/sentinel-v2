import { Logger } from "@sentinel/utils";

const logger = new Logger("Worker", "SubscriberHealth");

/**
 * Health accounting for reactive log-stream subscribers.
 *
 * The personal ledger modules (crimes, battlestats, stocks, company)
 * are not queued handlers — they subscribe to `logs_inserted` on the
 * worker-internal event bus and are invoked fire-and-forget by the emitter,
 * which deliberately does not await them so a slow consumer cannot stall
 * ingestion.
 *
 * The consequence is that a subscriber which fails on every single event is
 * invisible: nothing increments a runner's failure counter and `/health`
 * stays green while its derived tables silently fall behind. This registry
 * gives those modules the same visibility, without making them blocking.
 * It lives in the worker (where the subscribers run) and is reported by
 * the worker's `/health`.
 *
 * Concurrency is bounded in {@link runSubscriber}: batches for one module
 * run strictly serially in arrival order, and at most
 * `MAX_CONCURRENT_SUBSCRIBER_TASKS` subscriber tasks run at once across all
 * modules. Without that, a backfill emitting page after page of
 * `logs_inserted` piled unbounded concurrent batch work for every
 * subscriber behind the shared 10-connection pool (and overlapped batches
 * of the *same* subscriber racing its own ledger state).
 */
export interface SubscriberHealth {
	module: string;
	/** Events handled without throwing. */
	processed: number;
	/** Events whose handler threw. */
	failed: number;
	/**
	 * Batches accepted but not yet started (waiting behind this module's
	 * in-flight batch and/or the global concurrency cap). A sustained
	 * nonzero value during a backfill is backlog, not yet failure.
	 */
	queued: number;
	lastError: string | null;
	lastFailedAt: number | null;
	lastSuccessAt: number | null;
}

const healthByModule = new Map<string, SubscriberHealth>();

function ensure(module: string): SubscriberHealth {
	let entry = healthByModule.get(module);
	if (!entry) {
		entry = {
			module,
			processed: 0,
			failed: 0,
			queued: 0,
			lastError: null,
			lastFailedAt: null,
			lastSuccessAt: null,
		};
		healthByModule.set(module, entry);
	}
	return entry;
}

export function recordSubscriberSuccess(module: string): void {
	const entry = ensure(module);
	entry.processed++;
	entry.lastSuccessAt = Date.now();
}

export function recordSubscriberFailure(module: string, error: unknown): void {
	const entry = ensure(module);
	entry.failed++;
	entry.lastError = error instanceof Error ? error.message : String(error);
	entry.lastFailedAt = Date.now();
}

/**
 * Global cap on concurrently executing subscriber tasks, across all
 * modules. The worker's Postgres pool is 10 connections shared with the
 * lane/RPC handlers; subscriber batches are the bursty, backfill-driven
 * load, so they get a small bounded share (3) instead of an unbounded
 * fan-out, leaving headroom for queued handlers.
 */
export const MAX_CONCURRENT_SUBSCRIBER_TASKS = 3;

let activeSubscriberTasks = 0;
const slotWaiters: Array<() => void> = [];

function acquireSubscriberSlot(): Promise<void> {
	if (activeSubscriberTasks < MAX_CONCURRENT_SUBSCRIBER_TASKS) {
		activeSubscriberTasks++;
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		slotWaiters.push(resolve);
	});
}

function releaseSubscriberSlot(): void {
	const next = slotWaiters.shift();
	if (next) {
		// Hand the slot directly to the waiter without decrementing: the
		// woken task inherits this slot's count.
		next();
		return;
	}
	activeSubscriberTasks--;
}

/** Tail promise per module: batches for one module run strictly in order. */
const moduleChains = new Map<string, Promise<void>>();

/**
 * Runs a subscriber handler with failure accounting and bounded
 * concurrency: serial per module (FIFO by arrival), at most
 * `MAX_CONCURRENT_SUBSCRIBER_TASKS` across all modules.
 *
 * Replaces the bare `.catch(err => logger.error(...))` pattern used by the
 * personal ledger subscribers: identical error containment, but the failure
 * is also counted so `/health` can surface a subscriber that is failing
 * every event. Never rejects, so it stays safe to call from an emitter
 * listener. The promise resolves once this batch has actually run (after
 * any queue wait), for callers that genuinely need ordering.
 */
export function runSubscriber(
	module: string,
	work: () => Promise<unknown>,
): Promise<void> {
	const entry = ensure(module);
	entry.queued++;
	const previous = moduleChains.get(module) ?? Promise.resolve();
	const run = previous.then(async () => {
		await acquireSubscriberSlot();
		entry.queued--;
		try {
			await work();
			recordSubscriberSuccess(module);
		} catch (error) {
			recordSubscriberFailure(module, error);
			logger.error(`Subscriber '${module}' failed:`, error);
		} finally {
			releaseSubscriberSlot();
		}
	});
	moduleChains.set(module, run);
	// Drop the chain tail once drained so the map doesn't retain settled
	// promises per module forever. The identity check keeps a newer tail.
	void run.then(() => {
		if (moduleChains.get(module) === run) {
			moduleChains.delete(module);
		}
	});
	return run;
}

export function getSubscriberHealth(): SubscriberHealth[] {
	return Array.from(healthByModule.values());
}

/**
 * Failures finished within this window count as *recent* for health
 * purposes, mirroring {@link QUEUE_HEALTH_RECENT_FAILURE_WINDOW_MS} in
 * `@sentinel/queue`. `failed` is a cumulative counter, so keying liveness
 * off `failed > 0` would poison `/health` forever after a single transient
 * failure; keying off recency plus "no success since" keeps liveness about
 * whether the subscriber is failing *now*.
 */
export const SUBSCRIBER_HEALTH_RECENT_FAILURE_WINDOW_MS = 15 * 60_000;

function isStillFailing(entry: SubscriberHealth): boolean {
	return (
		entry.failed > 0 &&
		entry.lastFailedAt != null &&
		entry.lastFailedAt >= (entry.lastSuccessAt ?? 0)
	);
}

function isSubscriberEntryDegraded(
	entry: SubscriberHealth,
	now: number,
	recentWindowMs: number,
): boolean {
	return (
		isStillFailing(entry) && now - (entry.lastFailedAt ?? 0) <= recentWindowMs
	);
}

/**
 * Whether any subscriber is currently failing: a failure within the
 * recent window with no success since. A subscriber that failed once and
 * has since recovered — or has not run since it last failed long ago —
 * does not degrade liveness (see
 * {@link isSubscriberHealthAttentionNeeded}).
 */
export function isSubscriberHealthDegraded(
	entries: SubscriberHealth[] = getSubscriberHealth(),
	now: number = Date.now(),
	recentWindowMs: number = SUBSCRIBER_HEALTH_RECENT_FAILURE_WINDOW_MS,
): boolean {
	return entries.some((entry) =>
		isSubscriberEntryDegraded(entry, now, recentWindowMs),
	);
}

/**
 * Whether a subscriber is still in a failed state (last outcome a failure)
 * but its last failure is no longer recent: live, but worth an operator's
 * attention. Recovered subscribers (a success after their last failure)
 * are neither degraded nor attention-needed.
 */
export function isSubscriberHealthAttentionNeeded(
	entries: SubscriberHealth[] = getSubscriberHealth(),
	now: number = Date.now(),
	recentWindowMs: number = SUBSCRIBER_HEALTH_RECENT_FAILURE_WINDOW_MS,
): boolean {
	return entries.some(
		(entry) =>
			isStillFailing(entry) &&
			!isSubscriberEntryDegraded(entry, now, recentWindowMs),
	);
}

/** Test seam: clears recorded subscriber health. */
export function resetSubscriberHealth(): void {
	healthByModule.clear();
}
