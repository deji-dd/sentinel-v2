import {
	buildBullmqTierTemplate,
	bullmqTierSchedulerId,
	enqueueOneOffJob,
	getFastQueue,
	getSlowQueue,
	getStandardQueue,
	getWorkerTimeoutBudgetMs,
	type JobEnvelope,
	type JobLane,
	type SentinelQueue,
	WORKER_BULLMQ_TIERS,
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
	iterationCount?: number;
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
import { Cron } from "croner";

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
	/** Mirror of the runner's boot flags (WP3.1 bootstrap, see reconcile). */
	bootRun?: boolean;
	minInitialDelayMs?: number;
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
	/** bootRun workers whose one-off bootstrap run was enqueued (WP3.1). */
	bootstrapped: string[];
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
	/** Bootstrap one-off enqueue for bootRun workers (tests inject a fake). */
	enqueueBootOneOff?: (definition: BullmqWorkerDefinition) => Promise<unknown>;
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
		bootstrapped: [],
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
				const tierConfig = WORKER_BULLMQ_TIERS[def.id];
				if (tierConfig) {
					// Tiered worker: exactly one tier scheduler should
					// exist. Seed the idle (largest) tier when none does;
					// otherwise keep the soonest-next tier (the handler
					// re-evaluates and switches within one cycle) and
					// remove crash-window duplicates.
					const tierEntries = tierConfig.tiers
						.map((tier) => byId.get(bullmqTierSchedulerId(def.id, tier)))
						.filter((entry): entry is JobSchedulerJsonLike => Boolean(entry));
					if (tierEntries.length === 0) {
						const defaultTier = Math.max(...tierConfig.tiers);
						const tpl = buildBullmqTierTemplate(def.id, defaultTier);
						await queue.upsertJobScheduler(
							bullmqTierSchedulerId(def.id, defaultTier),
							tpl.repeatOpts,
							{ name: tpl.name, data: tpl.data, opts: tpl.opts },
						);
						summary.created.push(def.id);
					} else {
						tierEntries.sort(
							(a, b) => (a.next ?? Infinity) - (b.next ?? Infinity),
						);
						const kept = tierEntries[0];
						if (kept) {
							for (const extra of tierEntries.slice(1)) {
								const extraId = extra.id ?? extra.key;
								await queue.removeJobScheduler(extraId);
								logger.warn(
									`Removed duplicate BullMQ tier scheduler '${extraId}' for '${def.id}' (kept '${kept.id ?? kept.key}').`,
								);
							}
							const keptId = kept.id ?? kept.key;
							const tpl = buildBullmqTierTemplate(
								def.id,
								(kept.every ?? 1000) / 1000,
							);
							const synthetic: BullmqSchedulerTemplate = {
								workerId: def.id,
								lane: def.lane ?? tierConfig.lane,
								repeatOpts: tpl.repeatOpts,
								name: tpl.name,
								data: tpl.data,
								opts: tpl.opts,
							};
							if (!matchesExisting(kept, synthetic)) {
								await queue.upsertJobScheduler(keptId, tpl.repeatOpts, {
									name: tpl.name,
									data: tpl.data,
									opts: tpl.opts,
								});
								summary.updated.push(def.id);
							} else if (
								kept.next !== undefined &&
								kept.next !== null &&
								kept.next <= now
							) {
								const pendingId = `repeat:${keptId}:${kept.next}`;
								let state: string | undefined;
								try {
									const job = await queue.getJob(pendingId);
									state = job ? await job.getState() : undefined;
								} catch {
									state = undefined;
								}
								if (state && PRESERVED_JOB_STATES.has(state)) {
									summary.preservedOverdue.push(def.id);
								} else {
									await queue.upsertJobScheduler(keptId, tpl.repeatOpts, {
										name: tpl.name,
										data: tpl.data,
										opts: tpl.opts,
									});
									summary.recreated.push(def.id);
								}
							} else {
								summary.unchanged.push(def.id);
							}
						}
					}
					continue;
				}
				const current = byId.get(def.id);
				if (!current) {
					await queue.upsertJobScheduler(def.id, template.repeatOpts, {
						name: template.name,
						data: template.data,
						opts: template.opts,
					});
					summary.created.push(def.id);
					// WP3.1 bootRun bootstrap (§5 Phase E): BullMQ has no
					// "run at boot" for pattern schedulers (the first tick
					// is the next future slot), so a bootRun worker whose
					// definition was just created gets one deduped delayed
					// one-off mirroring the runner's bootRun +
					// minInitialDelayMs. Keyed on Redis absence: only the
					// created branch bootstraps, never on later boots.
					// (After a Redis flush this re-fires once; the two
					// bootRun handlers self-guard — history seeds only
					// what is missing, ml:train checks model age.)
					if (def.bootRun) {
						try {
							if (options.enqueueBootOneOff) {
								await options.enqueueBootOneOff(def);
							} else {
								await enqueueOneOffJob(
									def.lane ?? "standard",
									def.id,
									{},
									{
										createQueue: () => queue,
										dedupeId: `scheduled-${def.id.replaceAll(":", "-")}`,
										correlationId: crypto.randomUUID(),
										delayMs: def.minInitialDelayMs ?? 0,
									},
								);
							}
							summary.bootstrapped.push(def.id);
						} catch (err) {
							// The scheduler definition exists and ticks; only
							// the bootstrap run failed. Record it without
							// marking the worker missing.
							const message = err instanceof Error ? err.message : String(err);
							summary.errors.push({
								worker: def.id,
								error: `bootstrap enqueue failed: ${message}`,
							});
							logger.error(
								`BullMQ bootRun bootstrap enqueue failed for '${def.id}':`,
								err,
							);
							captureException(err, {
								service: "scheduler",
								tags: { job: def.id, job_name: def.id, worker: def.id },
							});
						}
					}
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
				// Owned scheduler ids are the plain worker id and, for
				// tiered workers, any `<worker>:tier:<secs>` id.
				const ownerId = [...registeredIds].find(
					(rid) => id === rid || id.startsWith(`${rid}:tier:`),
				);
				if (ownerId && !desiredIds.has(ownerId)) {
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
		`BullMQ scheduler reconcile: ${summary.created.length} created (${summary.bootstrapped.length} bootstrapped), ${summary.updated.length} updated, ${summary.recreated.length} recreated, ${summary.preservedOverdue.length} preserved-overdue, ${summary.unchanged.length} unchanged, ${summary.removed.length} removed, ${summary.errors.length} error(s).`,
	);
	return summary;
}

export type BullmqForceRunResult = {
	workerId: string;
	/**
	 * `promoted` — the next scheduled tick was delayed and is now
	 * promoted to run immediately (its slot identity is preserved, so
	 * this is exactly one run). `already-queued` — the next tick is
	 * already waiting to run. `one-off-enqueued` — no scheduler
	 * definition exists (e.g. Redis was flushed); a deduped one-off
	 * job was enqueued instead so the force-run still executes once.
	 */
	action: "promoted" | "already-queued" | "one-off-enqueued";
	/** True when an active cycle had to finish before promoting. */
	waitedForActive: boolean;
};

export type ForceRunBullmqScheduledWorkerOptions = {
	queueForLane?: (lane: JobLane) => SentinelQueue;
	/** One-off fallback enqueue (tests inject a fake). */
	enqueueForceOneOff?: (definition: BullmqWorkerDefinition) => Promise<unknown>;
	/** Poll interval while waiting for an active cycle (tests). */
	pollIntervalMs?: number;
	/** Overall wait budget; defaults to the worker's timeout budget. */
	timeoutMs?: number;
	/** Injected clock (tests). */
	now?: () => number;
};

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * "Run this worker now" for a BullMQ-scheduled worker (WP4, gate G5) —
 * the Redis counterpart of the runner's `triggerNow`.
 *
 * Semantics mirror the runner: a force-run arriving while a cycle is
 * active re-runs *after* it finishes (we poll for the active cycle of
 * this worker to finish, bounded by the worker's timeout budget, then
 * promote the next scheduled tick early — exactly one run, no
 * concurrent duplicate). A delayed next tick is promoted in place. A
 * missing scheduler definition (Redis flushed before the next boot
 * reconcile) falls back to a deduped one-off job.
 */
export async function forceRunBullmqScheduledWorker(
	definition: BullmqWorkerDefinition,
	options: ForceRunBullmqScheduledWorkerOptions = {},
): Promise<BullmqForceRunResult> {
	const queue = (options.queueForLane ?? defaultQueueForLane)(
		definition.lane ?? "standard",
	);
	const pollIntervalMs = options.pollIntervalMs ?? 500;
	const now = options.now ?? Date.now;
	const budgetMs =
		options.timeoutMs ?? getWorkerTimeoutBudgetMs(definition.id) ?? 300_000;
	const deadline = now() + budgetMs;
	let waitedForActive = false;

	const timeoutError = (): Error =>
		new Error(
			`Timed out after ${budgetMs}ms waiting for the active cycle of '${definition.id}' to finish before force-run`,
		);

	for (;;) {
		const active = (await queue.getJobs(["active"], 0, 49)).filter(
			(job) => job.name === definition.id,
		);
		if (active.length > 0) {
			waitedForActive = true;
			if (now() >= deadline) throw timeoutError();
			await sleep(pollIntervalMs);
			continue;
		}

		// Resolve the live scheduler: plain workers use their own id;
		// tiered workers use whichever tier scheduler currently exists
		// (soonest next if a crashed switch left two).
		let scheduler: Awaited<ReturnType<SentinelQueue["getJobScheduler"]>>;
		let schedulerId = definition.id;
		const tierConfig = WORKER_BULLMQ_TIERS[definition.id];
		if (tierConfig) {
			const count = await queue.getJobSchedulersCount();
			const list = count > 0 ? await queue.getJobSchedulers(0, count - 1) : [];
			const byId = new Map(list.map((e) => [e.id ?? e.key, e]));
			const candidates = tierConfig.tiers
				.map((tier) => byId.get(bullmqTierSchedulerId(definition.id, tier)))
				.filter((entry) => Boolean(entry))
				.sort((a, b) => (a?.next ?? Infinity) - (b?.next ?? Infinity));
			scheduler = candidates[0];
			if (scheduler) schedulerId = scheduler.id ?? scheduler.key;
		} else {
			scheduler = await queue.getJobScheduler(definition.id);
		}
		if (!scheduler?.next) {
			const enqueue =
				options.enqueueForceOneOff ??
				(async (def: BullmqWorkerDefinition) =>
					enqueueOneOffJob(
						def.lane ?? "standard",
						def.id,
						{},
						{
							dedupeId: `force-${def.id}`,
							correlationId: crypto.randomUUID(),
						},
					));
			await enqueue(definition);
			logger.warn(
				`Force-run for '${definition.id}': no BullMQ scheduler definition found; enqueued a one-off run instead.`,
			);
			return {
				action: "one-off-enqueued",
				workerId: definition.id,
				waitedForActive,
			};
		}

		const job = await queue.getJob(`repeat:${schedulerId}:${scheduler.next}`);
		const state = job ? await job.getState() : undefined;
		if (state === "delayed" && job) {
			await job.promote();
			return {
				action: "promoted",
				workerId: definition.id,
				waitedForActive,
			};
		}
		if (
			state === "waiting" ||
			state === "prioritized" ||
			state === "waiting-children"
		) {
			return {
				action: "already-queued",
				workerId: definition.id,
				waitedForActive,
			};
		}
		// Race window: the next job was just picked up (now active — the
		// loop's active check catches it) or momentarily missing between
		// slots. Re-evaluate until the budget expires.
		if (now() >= deadline) throw timeoutError();
		await sleep(pollIntervalMs);
	}
}

/**
 * The scheduled slot immediately before `entry.next`, or null when no
 * tick has been scheduled yet (`iterationCount <= 1`: the first job
 * BullMQ created at upsert is still the upcoming one). This is the
 * *scheduled* previous slot, not a completion record — completed jobs
 * are removed by template design, so no true last-run timestamp exists
 * in Redis for successful ticks (see synthesizeBullmqWorkerStatuses).
 */
export function previousSlotMs(
	definition: BullmqWorkerDefinition,
	entry:
		| {
				next?: number | null;
				iterationCount?: number | null;
				every?: number;
				pattern?: string;
				tz?: string;
		  }
		| undefined
		| null,
): number | null {
	if (!entry?.next || !entry.iterationCount || entry.iterationCount <= 1) {
		return null;
	}
	const next = entry.next;
	if (definition.schedule.type === "interval") {
		const every = entry.every ?? definition.schedule.seconds * 1000;
		return next - every;
	}
	try {
		const pattern = entry.pattern ?? definition.schedule.pattern;
		const tz = entry.tz ?? definition.schedule.timezone ?? "Etc/UTC";
		const cron = new Cron(pattern, { timezone: tz });
		const previous = cron.previousRuns(1, new Date(next - 1));
		const first = previous[0];
		return first ? new Date(first).getTime() : null;
	} catch {
		return null;
	}
}

export type BullmqWorkerStatus = {
	worker: string;
	schedule: RunnerSchedule;
	/** Active cadence tier for tiered workers; null for plain workers. */
	activeTierSeconds: number | null;
	nextRunAt: string | null;
	/** Previous *scheduled* slot (see previousSlotMs), not a completion time. */
	lastScheduledAt: string | null;
	iterationCount: number | null;
	retainedFailedCount: number;
	lastError: string | null;
	lastFailureAt: string | null;
};

type FailedJobSummary = {
	count: number;
	lastError: string | null;
	lastFailureAt: number | null;
};

async function fetchSchedulersByLane(
	definitions: readonly BullmqWorkerDefinition[],
	queueForLane: (lane: JobLane) => SentinelQueue,
	includeFailedJobs: boolean,
): Promise<{
	byWorker: Map<string, JobSchedulerJsonLike>;
	failedByWorker: Map<string, FailedJobSummary>;
	failedLanes: Set<JobLane>;
}> {
	const byWorker = new Map<string, JobSchedulerJsonLike>();
	const failedByWorker = new Map<string, FailedJobSummary>();
	const failedLanes = new Set<JobLane>();
	const lanes = new Set(definitions.map((d) => d.lane ?? "standard"));
	for (const lane of lanes) {
		try {
			const queue = queueForLane(lane);
			const count = await queue.getJobSchedulersCount();
			if (count > 0) {
				for (const entry of await queue.getJobSchedulers(0, count - 1)) {
					const id = entry.id ?? entry.key;
					if (id) byWorker.set(id, entry);
				}
			}
			if (includeFailedJobs) {
				const failedJobs = await queue.getJobs(["failed"], 0, 99);
				for (const job of failedJobs) {
					const summary = failedByWorker.get(job.name) ?? {
						count: 0,
						lastError: null,
						lastFailureAt: null,
					};
					summary.count += 1;
					const finishedOn = job.finishedOn ?? job.timestamp ?? null;
					if (
						summary.lastFailureAt === null ||
						(finishedOn !== null && finishedOn >= summary.lastFailureAt)
					) {
						summary.lastFailureAt = finishedOn;
						summary.lastError = job.failedReason ?? null;
					}
					failedByWorker.set(job.name, summary);
				}
			}
		} catch (err) {
			failedLanes.add(lane);
			logger.warn(
				`Could not read BullMQ scheduler status for lane '${lane}':`,
				err,
			);
		}
	}
	return { byWorker, failedByWorker, failedLanes };
}

/**
 * The live scheduler entry for a worker: the plain scheduler for
 * fixed workers, or the soonest-next tier scheduler for tiered
 * workers (normally exactly one tier exists; soonest wins if a
 * crashed switch left two).
 */
function pickSchedulerEntry(
	definition: BullmqWorkerDefinition,
	byWorker: Map<string, JobSchedulerJsonLike>,
): JobSchedulerJsonLike | undefined {
	const tierConfig = WORKER_BULLMQ_TIERS[definition.id];
	if (!tierConfig) return byWorker.get(definition.id);
	const candidates = tierConfig.tiers
		.map((tier) => byWorker.get(bullmqTierSchedulerId(definition.id, tier)))
		.filter((entry): entry is JobSchedulerJsonLike => Boolean(entry));
	candidates.sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity));
	return candidates[0];
}

/**
 * Live status for BullMQ-scheduled workers (WP4/G6): next tick from
 * Redis, previous scheduled slot derived from it, and failure state
 * from retained failed jobs. Successful-tick completion times do not
 * exist in Redis (templates remove completed jobs), so `lastScheduledAt`
 * is a scheduled slot, clearly named as such — failure *recency* for
 * health purposes continues to come from the lane queues'
 * recent-failed counts in the shared health payload.
 */
export async function synthesizeBullmqWorkerStatuses(
	definitions: readonly BullmqWorkerDefinition[],
	options: { queueForLane?: (lane: JobLane) => SentinelQueue } = {},
): Promise<BullmqWorkerStatus[]> {
	const queueForLane = options.queueForLane ?? defaultQueueForLane;
	const { byWorker, failedByWorker } = await fetchSchedulersByLane(
		definitions,
		queueForLane,
		true,
	);
	return definitions.map((definition) => {
		const entry = pickSchedulerEntry(definition, byWorker);
		const failed = failedByWorker.get(definition.id);
		const previous = previousSlotMs(definition, entry);
		const tierConfig = WORKER_BULLMQ_TIERS[definition.id];
		const activeTierSeconds =
			tierConfig && entry?.every ? entry.every / 1000 : null;
		return {
			worker: definition.id,
			activeTierSeconds,
			schedule:
				activeTierSeconds !== null
					? { type: "interval", seconds: activeTierSeconds }
					: definition.schedule.type === "cron"
						? {
								type: "cron",
								pattern: definition.schedule.pattern,
								timezone: definition.schedule.timezone ?? "Etc/UTC",
							}
						: definition.schedule,
			nextRunAt: entry?.next ? new Date(entry.next).toISOString() : null,
			lastScheduledAt: previous ? new Date(previous).toISOString() : null,
			iterationCount: entry?.iterationCount ?? null,
			retainedFailedCount: failed?.count ?? 0,
			lastError: failed?.lastError ?? null,
			lastFailureAt: failed?.lastFailureAt
				? new Date(failed.lastFailureAt).toISOString()
				: null,
		};
	});
}

/**
 * Replaces stale `worker_schedules` times with live Redis times for
 * BullMQ-scheduled workers (trigger-CLI display, WP4/G6). Runner rows
 * pass through untouched; rows on lanes whose Redis read failed also
 * pass through (stale beats falsely-empty during an outage). A
 * BullMQ-scheduled row with no Redis definition reads as unknown
 * (null times) rather than a frozen runner-era timestamp.
 */
export async function mergeBullmqScheduleTimes<
	T extends { id: string; lastRunAt: Date | null; nextRunAt: Date | null },
>(
	rows: readonly T[],
	definitions: readonly BullmqWorkerDefinition[],
	options: { queueForLane?: (lane: JobLane) => SentinelQueue } = {},
): Promise<T[]> {
	if (definitions.length === 0) return [...rows];
	const queueForLane = options.queueForLane ?? defaultQueueForLane;
	const { byWorker, failedLanes } = await fetchSchedulersByLane(
		definitions,
		queueForLane,
		false,
	);
	const defById = new Map(definitions.map((d) => [d.id, d]));
	return rows.map((row) => {
		const definition = defById.get(row.id);
		if (!definition) return row;
		if (failedLanes.has(definition.lane ?? "standard")) return row;
		const entry = pickSchedulerEntry(definition, byWorker);
		const previous = previousSlotMs(definition, entry);
		return {
			...row,
			lastRunAt: previous ? new Date(previous) : null,
			nextRunAt: entry?.next ? new Date(entry.next) : null,
		};
	});
}
