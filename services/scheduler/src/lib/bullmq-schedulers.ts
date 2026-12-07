import {
	getFastQueue,
	getSlowQueue,
	getStandardQueue,
	type JobEnvelope,
	type JobLane,
	type SentinelQueue,
} from "@sentinel/queue";

/**
 * Structural subset of BullMQ's `JobSchedulerJson` (from
 * `queue.getJobScheduler(s)`) that matching needs. `key` is the
 * scheduler id; `name` is the template job name.
 */
export type JobSchedulerJsonLike = {
	key: string;
	name: string;
	id?: string | null;
	next?: number;
	pattern?: string;
	every?: number;
	tz?: string;
	template?: {
		name?: string;
		data?: unknown;
		opts?: unknown;
	};
};
import { captureException } from "@sentinel/sentry";
import { Logger } from "@sentinel/utils";

import type { RetryPolicy, RunnerSchedule } from "./scheduler";

const logger = new Logger("Scheduler", "BullmqSchedulers");

/**
 * Structural subset of a registry `WorkerDefinition` this module needs.
 * Structural (not imported from the registry) so the registry can import
 * this module's status helpers without an import cycle.
 */
export type BullmqWorkerDefinition = {
	id: string;
	lane?: JobLane;
	schedule: RunnerSchedule;
	timeoutMs?: number;
	retryPolicy?: RetryPolicy;
};

export type BullmqSchedulerTemplate = {
	workerId: string;
	lane: JobLane;
	repeatOpts: { pattern: string; tz: string } | { every: number };
	name: string;
	data: JobEnvelope;
	opts: {
		attempts: number;
		backoff: { type: "exponential"; delay: number };
		removeOnComplete: true;
		removeOnFail: { count: number };
	};
};

/** Runner retry defaults (mirrors `ScheduledRunner`'s constructor). */
function runnerRetryDefaults(isCron: boolean): Required<RetryPolicy> {
	return {
		maxRetries: isCron ? 5 : 3,
		initialBackoffMs: isCron ? 60_000 : 10_000,
		maxBackoffMs: isCron ? 3_600_000 : 300_000,
	};
}

/**
 * The BullMQ job-scheduler template for one worker definition (WP3,
 * docs/scheduler-bullmq-job-schedulers.md §8.1).
 *
 * - `attempts` is BullMQ's *total tries*, so it is the runner's
 *   `maxRetries` (retries after the first failure) + 1.
 * - BullMQ's exponential backoff has no cap parameter, but at the
 *   configured attempt counts the delay sequence never reaches the
 *   runner's `maxBackoffMs` (cron 60s→480s < 1h; interval 10s→40s <
 *   5m; a custom 5s policy → 20s < its 30s cap) — the registry tests
 *   assert this per registered policy so the equivalence is checked.
 * - `removeOnComplete: true` is required: a retained completed job at
 *   the next slot collides on the pattern path (§3.4).
 *   `removeOnFail: {count: 100}` bounds retention while keeping
 *   failures inspectable and visible to the recent-failed health scans.
 * - `data.correlationId` is deliberately empty: a template is frozen
 *   at upsert time, so a real UUID would stamp one identical
 *   correlation on every tick. The worker derives the per-tick
 *   correlation from the BullMQ job id (`repeat:<worker>:<millis>`)
 *   when the envelope's is empty. No `deadlineAt` either — WP2
 *   derivation from the shared timeout map covers it at pickup.
 */
export function buildTemplate(
	definition: BullmqWorkerDefinition,
): BullmqSchedulerTemplate {
	const isCron = definition.schedule.type === "cron";
	const defaults = runnerRetryDefaults(isCron);
	const maxRetries = definition.retryPolicy?.maxRetries ?? defaults.maxRetries;
	const initialBackoffMs =
		definition.retryPolicy?.initialBackoffMs ?? defaults.initialBackoffMs;
	return {
		workerId: definition.id,
		lane: definition.lane ?? "standard",
		repeatOpts:
			definition.schedule.type === "cron"
				? {
						pattern: definition.schedule.pattern,
						tz: definition.schedule.timezone ?? "Etc/UTC",
					}
				: { every: definition.schedule.seconds * 1000 },
		name: definition.id,
		data: {
			name: definition.id,
			correlationId: "",
			payload: {},
			enqueuedAt: 0,
		},
		opts: {
			attempts: maxRetries + 1,
			backoff: { type: "exponential", delay: initialBackoffMs },
			removeOnComplete: true,
			removeOnFail: { count: 100 },
		},
	};
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "undefined";
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries
		.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
		.join(",")}}`;
}

function removeOnCompleteMatches(value: unknown): boolean {
	// Desired `true`. BullMQ may round-trip it as `true` or `1` through
	// its opts JSON packing; a `{count}` object would *retain* completed
	// jobs and reintroduce the §3.4 slot collision, so it never matches.
	return value === true || value === 1;
}

function removeOnFailMatches(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === "object" &&
		(value as { count?: unknown }).count === 100
	);
}

/**
 * Whether an existing Redis job scheduler already matches the desired
 * template on every field that matters. Data is compared on name +
 * payload only: correlation/enqueuedAt are frozen-template artefacts
 * that must not trigger an upsert on every boot (a blind re-upsert
 * resets the next slot and, for pattern schedulers, drops an overdue
 * pending tick — gate G4).
 */
export function matchesExisting(
	existing: JobSchedulerJsonLike,
	template: BullmqSchedulerTemplate,
): boolean {
	if ("pattern" in template.repeatOpts) {
		if (existing.pattern !== template.repeatOpts.pattern) return false;
		if (existing.every !== undefined) return false;
		const existingTz = existing.tz ?? "Etc/UTC";
		if (existingTz !== template.repeatOpts.tz) return false;
	} else {
		if (existing.every !== template.repeatOpts.every) return false;
		if (existing.pattern !== undefined) return false;
	}

	const existingName = existing.template?.name ?? existing.name;
	if (existingName !== template.name) return false;

	const existingData = existing.template?.data as
		{ name?: unknown; payload?: unknown } | undefined;
	if (!existingData || existingData.name !== template.data.name) {
		return false;
	}
	if (
		stableStringify(existingData.payload ?? {}) !==
		stableStringify(template.data.payload ?? {})
	) {
		return false;
	}

	const opts = existing.template?.opts as
		| {
				attempts?: unknown;
				backoff?: { type?: unknown; delay?: unknown } | unknown;
				removeOnComplete?: unknown;
				removeOnFail?: unknown;
		  }
		| undefined;
	if (!opts) return false;
	if (opts.attempts !== template.opts.attempts) return false;
	const backoff = opts.backoff as
		{ type?: unknown; delay?: unknown } | undefined;
	if (
		!backoff ||
		typeof backoff !== "object" ||
		backoff.type !== template.opts.backoff.type ||
		backoff.delay !== template.opts.backoff.delay
	) {
		return false;
	}
	if (!removeOnCompleteMatches(opts.removeOnComplete)) return false;
	if (!removeOnFailMatches(opts.removeOnFail)) return false;
	return true;
}

export type BullmqReconcileSummary = {
	created: string[];
	updated: string[];
	recreated: string[];
	preservedOverdue: string[];
	unchanged: string[];
	removed: string[];
	missing: string[];
	errors: { worker: string; error: string }[];
};

export type BullmqSchedulerStatus = {
	desired: number;
	present: number;
	missing: string[];
	reconciledAt: number | null;
};

let lastStatus: BullmqSchedulerStatus = {
	desired: 0,
	present: 0,
	missing: [],
	reconciledAt: null,
};

/** Last reconcile outcome, for scheduler `/health` accounting (WP3 §8.1). */
export function getBullmqSchedulerStatus(): BullmqSchedulerStatus {
	return { ...lastStatus, missing: [...lastStatus.missing] };
}

/** Test seam: clears the remembered reconcile status. */
export function resetBullmqSchedulerStatusForTests(): void {
	lastStatus = { desired: 0, present: 0, missing: [], reconciledAt: null };
}

function defaultQueueForLane(lane: JobLane): SentinelQueue {
	switch (lane) {
		case "fast":
			return getFastQueue();
		case "standard":
			return getStandardQueue();
		case "slow":
			return getSlowQueue();
	}
}

const PRESERVED_JOB_STATES = new Set([
	"delayed",
	"waiting",
	"prioritized",
	"waiting-children",
	"active",
]);

export type ReconcileBullmqSchedulersOptions = {
	/** Injected clock (tests). */
	now?: number;
	/** Lane queue resolver (tests inject a fake). */
	queueForLane?: (lane: JobLane) => SentinelQueue;
	/**
	 * Every registered worker id. Removal is scoped to this set: a
	 * scheduler whose id is a registered worker but no longer desired
	 * (disabled, or flag flipped back to the runner) is removed; any
	 * foreign scheduler id is never touched. When omitted, removals
	 * are skipped entirely (fail-safe default).
	 */
	registeredWorkerIds?: readonly string[];
};

/**
 * Guarded boot reconcile (WP3, gate G4/G9 — see the module header of
 * docs/scheduler-bullmq-job-schedulers.md §8.2 for the decision table).
 * Safe to run concurrently from two scheduler replicas: match-skip
 * dominates, and racing upserts of one id land on the same next job id.
 * Never throws: per-worker failures are collected in the summary and
 * reported, so a Redis outage degrades the affected workers (visible
 * in the summary/health) without blocking other lanes or boot.
 */
export async function reconcileBullmqSchedulers(
	desired: readonly BullmqWorkerDefinition[],
	options: ReconcileBullmqSchedulersOptions = {},
): Promise<BullmqReconcileSummary> {
	const now = options.now ?? Date.now();
	const queueForLane = options.queueForLane ?? defaultQueueForLane;
	const registeredIds = options.registeredWorkerIds
		? new Set(options.registeredWorkerIds)
		: null;
	const summary: BullmqReconcileSummary = {
		created: [],
		updated: [],
		recreated: [],
		preservedOverdue: [],
		unchanged: [],
		removed: [],
		missing: [],
		errors: [],
	};
	const recordError = (worker: string, err: unknown): void => {
		const message = err instanceof Error ? err.message : String(err);
		summary.errors.push({ worker, error: message });
		if (!summary.missing.includes(worker)) summary.missing.push(worker);
		logger.error(`BullMQ scheduler reconcile failed for '${worker}':`, err);
		captureException(err, {
			service: "scheduler",
			tags: { job: worker, job_name: worker, worker },
		});
	};

	const desiredByLane = new Map<JobLane, BullmqWorkerDefinition[]>();
	for (const def of desired) {
		const lane = def.lane ?? "standard";
		const group = desiredByLane.get(lane) ?? [];
		group.push(def);
		desiredByLane.set(lane, group);
	}
	// Lanes that only have removals to do (no desired workers left).
	const removalLanes = new Set<JobLane>(desiredByLane.keys());

	const lanesToProcess = new Set<JobLane>([
		...desiredByLane.keys(),
		...(registeredIds
			? (["fast", "standard", "slow"] as JobLane[]).filter(
					(lane) => !desiredByLane.has(lane),
				)
			: []),
	]);
	void removalLanes;

	for (const lane of lanesToProcess) {
		const laneDesired = desiredByLane.get(lane) ?? [];
		const queue = queueForLane(lane);
		let existing: JobSchedulerJsonLike[];
		try {
			const count = await queue.getJobSchedulersCount();
			existing = count > 0 ? await queue.getJobSchedulers(0, count - 1) : [];
		} catch (err) {
			for (const def of laneDesired) recordError(def.id, err);
			continue;
		}
		const byId = new Map<string, JobSchedulerJsonLike>();
		for (const entry of existing) {
			const id = entry.id ?? entry.key;
			if (id) byId.set(id, entry);
		}

		for (const def of laneDesired) {
			const template = buildTemplate(def);
			try {
				const current = byId.get(def.id);
				if (!current) {
					await queue.upsertJobScheduler(def.id, template.repeatOpts, {
						name: template.name,
						data: template.data,
						opts: template.opts,
					});
					summary.created.push(def.id);
					continue;
				}
				if (!matchesExisting(current, template)) {
					logger.warn(
						`BullMQ scheduler definition changed for '${def.id}' (next was ${current.next ?? "unknown"}); re-upserting.`,
					);
					await queue.upsertJobScheduler(def.id, template.repeatOpts, {
						name: template.name,
						data: template.data,
						opts: template.opts,
					});
					summary.updated.push(def.id);
					continue;
				}
				if (
					current.next !== undefined &&
					current.next !== null &&
					current.next <= now
				) {
					// Overdue pending tick: a blind pattern re-upsert would
					// drop it (§3.2). Preserve it while its job still exists;
					// recreate only when the tick is already gone.
					const pendingId = `repeat:${def.id}:${current.next}`;
					let state: string | undefined;
					try {
						const job = await queue.getJob(pendingId);
						state = job ? await job.getState() : undefined;
					} catch {
						state = undefined;
					}
					if (state && PRESERVED_JOB_STATES.has(state)) {
						summary.preservedOverdue.push(def.id);
						continue;
					}
					logger.warn(
						`BullMQ scheduler for '${def.id}' is overdue (next=${current.next}) but its pending job is gone (state=${state ?? "missing"}); recreating.`,
					);
					await queue.upsertJobScheduler(def.id, template.repeatOpts, {
						name: template.name,
						data: template.data,
						opts: template.opts,
					});
					summary.recreated.push(def.id);
					continue;
				}
				summary.unchanged.push(def.id);
			} catch (err) {
				recordError(def.id, err);
			}
		}

		if (registeredIds) {
			const desiredIds = new Set(desired.map((d) => d.id));
			for (const id of byId.keys()) {
				if (registeredIds.has(id) && !desiredIds.has(id)) {
					try {
						await queue.removeJobScheduler(id);
						summary.removed.push(id);
						logger.info(
							`Removed BullMQ job scheduler for '${id}' (no longer desired).`,
						);
					} catch (err) {
						recordError(id, err);
					}
				}
			}
		}
	}

	const present =
		desired.length -
		desired.filter((d) => summary.missing.includes(d.id)).length;
	lastStatus = {
		desired: desired.length,
		present,
		missing: [...summary.missing],
		reconciledAt: now,
	};
	logger.info(
		`BullMQ scheduler reconcile: ${summary.created.length} created, ${summary.updated.length} updated, ${summary.recreated.length} recreated, ${summary.preservedOverdue.length} preserved-overdue, ${summary.unchanged.length} unchanged, ${summary.removed.length} removed, ${summary.errors.length} error(s).`,
	);
	return summary;
}
