/**
 * Shared scheduler types + timeout-budget resolution.
 *
 * This module used to host the in-process `ScheduledRunner` timer
 * loop. Every active worker now ticks from a Redis BullMQ job
 * scheduler (see `bullmq-schedulers.ts`), so the runner class, its
 * boot stagger and its persistence cycle are deleted. What remains
 * is the vocabulary the registry and the BullMQ boot reconcile share,
 * plus the effective-timeout derivation the shared
 * `WORKER_TIMEOUT_BUDGETS_MS` map is guarded against (WP2).
 */

export type RunnerSchedule =
	| { type: "interval"; seconds: number }
	| { type: "cron"; pattern: string; timezone?: string };

export type RetryPolicy = {
	/** Maximum consecutive retry attempts on failure. Defaults to 5 for cron, 3 for interval. */
	maxRetries?: number;
	/** Initial retry backoff in ms. Defaults to 60,000ms (1m) for cron, 10,000ms (10s) for interval. */
	initialBackoffMs?: number;
	/** Maximum backoff ceiling in ms. Defaults to 3,600,000ms (1h) for cron, 300,000ms (5m) for interval. */
	maxBackoffMs?: number;
};

/**
 * Effective execution timeout (ms) for a worker definition: the explicit
 * `timeoutMs` where set, else 85% of cadence (floor 5s) for interval
 * workers ≤60s, else 5 minutes. Exported so the shared worker timeout map
 * (`WORKER_TIMEOUT_BUDGETS_MS` in `@sentinel/queue`, WP2/gate G2) can be
 * guarded against the registry — the worker derives missing envelope
 * deadlines from that map, so a drifted entry would silently change the
 * abort signal BullMQ-template jobs receive.
 */
export function resolveEffectiveTimeoutMs(definition: {
	timeoutMs?: number;
	schedule: RunnerSchedule;
}): number {
	if (definition.timeoutMs !== undefined) return definition.timeoutMs;
	if (
		definition.schedule.type === "interval" &&
		definition.schedule.seconds <= 60
	) {
		return Math.max(
			5_000,
			Math.floor(definition.schedule.seconds * 1000 * 0.85),
		);
	}
	return 300_000;
}
