/**
 * Shared per-worker timeout budgets (WP2 / gate G2 of
 * `docs/scheduler-bullmq-job-schedulers.md`).
 *
 * The scheduler runner owns each cycle's budget today and forwards it as
 * an absolute `deadlineAt` in the job envelope. A BullMQ job-scheduler
 * template is frozen at upsert time, so it cannot carry a per-tick
 * `deadlineAt` — when scheduler migration happens (WP3), the worker must
 * derive the deadline itself on pickup from this map
 * (`processedOn + budget`). The worker therefore consumes the same map
 * now, for every job whose envelope lacks a deadline, so the migration
 * does not change deadline behaviour.
 *
 * Values are the runner's *effective* budgets (registry `timeoutMs` where
 * set, else the runner defaults: cron 5m; interval ≤60s → 85% of cadence
 * (floor 5s); interval >60s → 5m), transcribed for all 37 registered
 * workers. `services/scheduler/tests/registry.test.ts` guards this map
 * against the registry so the two cannot drift silently — change the
 * registry and this map together.
 */
export const WORKER_TIMEOUT_BUDGETS_MS: Readonly<Record<string, number>> = {
	// Explicit registry timeouts.
	"system:maintenance": 30 * 60_000,
	"system:retention": 30 * 60_000,
	"bot:verification": 15 * 60_000,
	"subversive:bounty_finder": 25_000,
	"stocks:history": 8 * 60_000 + 120_000,
	"stocks:ml:train": 20 * 60_000,
	"subversive:contract": 25_000,

	// Cron defaults (5 minutes).
	"torn:territory_data": 300_000,
	"torn:references": 300_000,
	"personal:reference_sync": 300_000,
	"stocks:engine": 300_000,
	"stocks:ml": 300_000,
	"stocks:ml_health": 300_000,
	"stocks:accounting": 300_000,
	"stocks:alerts": 300_000,
	"stocks:daily_digest": 300_000,
	"stocks:reconcile": 300_000,
	"subversive:stock_alerts": 300_000,
	"subversive:shoplifting_alerts": 300_000,

	// Interval ≤ 60s defaults: 85% of cadence, floored at 5s.
	"torn:territory_activity": 12_750, // 15s
	"bot:monitoring": 51_000, // 60s
	"personal:log_manager": 51_000, // 60s
	"elims:team_tracker": 25_500, // 30s
	"subversive:ffscouter_crawler": 12_750, // 15s
	"subversive:ranked_war": 25_500, // 30s
	"subversive:chain_monitor": 51_000, // 60s
	"subversive:faction_attack_feed": 51_000, // 60s
	"subversive:personal_attack_feed": 51_000, // 60s
	"subversive:retal_tracker": 5_000, // 5s → 4.25s floored to 5s
	"subversive:hit_counter": 51_000, // 60s
	"subversive:attack_validator": 25_500, // 30s

	// Interval > 60s defaults (5 minutes).
	"personal:state": 300_000,
	"elims:member_stats": 300_000,
	"subversive:recruitment": 300_000,
	"subversive:membership_auditor": 300_000,
	"subversive:target_finder": 300_000,
	"subversive:snapshot_ingestion": 300_000,
};

/** Effective timeout budget for a registered worker, if it has one. */
export function getWorkerTimeoutBudgetMs(worker: string): number | undefined {
	return WORKER_TIMEOUT_BUDGETS_MS[worker];
}

/**
 * Whether a BullMQ job is scheduler-origin — produced by the scheduler
 * runner (`scheduled-<worker>` job id; the legacy `scheduled:<worker>`
 * form is also accepted for jobs enqueued before the dash encoding) or
 * by a BullMQ job scheduler (`repeatJobKey` set, job id
 * `repeat:<schedulerId>:<millis>`). One-off jobs (`oneoff-<dedupeId>`)
 * and event/RPC jobs are not scheduler-origin.
 *
 * WP1 (gate G1): only scheduler-origin failures are thrown by the worker
 * processor, so BullMQ failed-state fires for scheduled cycles without
 * changing one-off/event job semantics. For runner-origin jobs the
 * executor's `attempts: 1`/`removeOnFail: true` still mean BullMQ
 * retry/backoff and lane `failed` counts do not fire (the runner owns
 * retry); attempts/backoff/retention arrive with the WP3 job-scheduler
 * templates that carry per-iteration job ids.
 */
export function isSchedulerOriginJob(job: {
	id?: string | null;
	repeatJobKey?: string | null;
}): boolean {
	if (job.repeatJobKey) return true;
	return (
		typeof job.id === "string" &&
		(job.id.startsWith("scheduled:") || job.id.startsWith("scheduled-"))
	);
}

/**
 * Resolve the absolute deadline (epoch ms) for a picked-up job: the
 * envelope's `deadlineAt` when finite, else `pickedUpAt + budget` for a
 * known worker, else `undefined` (no deadline). Pure so the worker
 * processor and its tests share one derivation.
 */
export function resolveJobDeadlineAt(params: {
	worker: string;
	/** Deadline carried in the job envelope, when the producer set one. */
	envelopeDeadlineAt?: number;
	/** Epoch ms the worker picked the job up (`job.processedOn`). */
	pickedUpAt?: number;
	/** Explicit budget override (tests); defaults to the shared map. */
	timeoutBudgetMs?: number;
	now?: number;
}): number | undefined {
	if (
		params.envelopeDeadlineAt !== undefined &&
		Number.isFinite(params.envelopeDeadlineAt)
	) {
		return params.envelopeDeadlineAt;
	}
	const budget =
		params.timeoutBudgetMs ?? getWorkerTimeoutBudgetMs(params.worker);
	if (budget === undefined || budget <= 0) return undefined;
	const pickedUpAt = params.pickedUpAt ?? params.now ?? Date.now();
	return pickedUpAt + budget;
}
