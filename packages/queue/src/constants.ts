/**
 * BullMQ namespaces every Redis key as `<prefix>:<queue>:...`. Keeping the
 * default prefix means the key layout stays familiar to anything that
 * inspects the queue outside of this package.
 */
export const QUEUE_PREFIX = "bull";

/**
 * Execution lanes for scheduled worker cycles.
 *
 * One queue with one global concurrency let a 30-minute maintenance sweep
 * or a 20-minute ML retrain occupy every slot while a 1-second contract
 * cycle waited behind them (priority only reorders *waiting* jobs; it
 * cannot preempt running ones). Cycles now publish to a lane by expected
 * duration/latency class, and the worker consumes each lane with its own
 * concurrency bound, so long jobs can never starve the fast loops:
 *
 * - `fast`: sub-minute latency-sensitive loops (contract, retal, feeds).
 * - `standard`: the default — minute-scale cycles and quick hourly checks.
 * - `slow`: long sweeps/retrains/daily syncs, serialized one at a time.
 */
export type JobLane = "fast" | "standard" | "slow";

export const FAST_QUEUE_NAME = "sentinel-fast";
export const STANDARD_QUEUE_NAME = "sentinel-standard";
export const SLOW_QUEUE_NAME = "sentinel-slow";

/** BullMQ queue name per lane. */
export const JOB_LANE_QUEUE_NAMES: Record<JobLane, string> = {
	fast: FAST_QUEUE_NAME,
	standard: STANDARD_QUEUE_NAME,
	slow: SLOW_QUEUE_NAME,
};

/** Worker concurrency bound per lane (total handler parallelism: 9). */
export const JOB_LANE_CONCURRENCY: Record<JobLane, number> = {
	fast: 4,
	standard: 4,
	slow: 1,
};

/**
 * `obliterate({ force: true })` can leave this key behind, so the cleanup
 * helper deletes it explicitly afterwards.
 */
export const queueMetaKey = (name: string = STANDARD_QUEUE_NAME): string =>
	`${QUEUE_PREFIX}:${name}:meta`;
