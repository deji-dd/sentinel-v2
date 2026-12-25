import type { JobLane } from "@sentinel/queue";
import { Logger } from "@sentinel/utils";

import type { RetryPolicy, RunnerSchedule } from "../lib/scheduler-types";

const logger = new Logger("Scheduler", "WorkerRegistry");

/**
 * Budget for the whole maintenance run. Well above the runner's 5-minute cron
 * default because the run performs five retention sweeps plus three historical
 * ledger reconciliations; a timeout here would start a concurrent second run.
 */
const MAINTENANCE_TIMEOUT_MS = 30 * 60_000;

export type WorkerDefinition = {
	id: string;
	description: string;
	/**
	 * Queue lane for cycles, by expected duration/latency class (see
	 * `JOB_LANE_*` in `@sentinel/queue`): `fast` for sub-minute loops whose
	 * latency matters, `standard` (default when omitted) for minute-scale
	 * cycles and quick hourly checks, `slow` for long sweeps/retrains/daily
	 * syncs that must never occupy fast/standard slots. Every entry below
	 * sets this explicitly; the registry test guards that.
	 *
	 * There is no execution-mode switch left to express: every registered
	 * worker's cycles run in the worker service via a lane queued executor.
	 */
	lane?: JobLane;
	/**
	 * How ticks for this worker are produced. Every registered worker
	 * is `"bullmq"`: the cadence lives in Redis as a BullMQ job
	 * scheduler, reconciled at scheduler boot (and periodically) by
	 * `lib/bullmq-schedulers.ts`. The in-process runner was deleted
	 * once the adaptive wave completed; a definition without this
	 * flag no longer ticks at all (boot logs a warning). Tiered
	 * (adaptive) workers' active scheduler is one Redis tier at a
	 * time, resolved via `WORKER_BULLMQ_TIERS` in `@sentinel/queue`
	 * (the `schedule` field below is then only the seed/fallback shape).
	 */
	scheduleSource?: "runner" | "bullmq";
	schedule: RunnerSchedule;
	timeoutMs?: number;
	retryPolicy?: RetryPolicy;
	/** bootRun workers get one delayed bootstrap run when their scheduler is first created (WP3.1). */
	bootRun?: boolean;
	/** Bootstrap one-off delay for bootRun workers (WP3.1). */
	minInitialDelayMs?: number;
	enabled?: boolean;
};

/**
 * Declarative registry of all background workers. Schedules, lanes and
 * runner options are transcribed from the original worker starter
 * configuration; see `tests/registry.test.ts` for the guard against
 * transcription drift. Every worker's cycle runs in the worker service
 * via its lane's queued executor — there are no local handlers.
 */
export const REGISTERED_WORKERS: WorkerDefinition[] = [
	{
		id: "system:maintenance",
		lane: "slow",
		// WP3 wave 4 (daily plain cron, slow lane): period ≫ duration.
		scheduleSource: "bullmq",
		description:
			"Daily 04:00 UTC off-peak sweeps: personal ledger historical reconciliations and guild/module reconciliation",
		schedule: { type: "cron", pattern: "0 4 * * *", timezone: "Etc/UTC" },
		timeoutMs: MAINTENANCE_TIMEOUT_MS,
	},
	{
		id: "system:retention",
		lane: "slow",
		// WP3 wave 4 (6-hourly plain cron, slow lane).
		scheduleSource: "bullmq",
		description:
			"Six-hourly bounded table retention pruning (war ledgers, verification logs, faction attacks, elims history, metrics)",
		schedule: { type: "cron", pattern: "0 */6 * * *", timezone: "Etc/UTC" },
		timeoutMs: MAINTENANCE_TIMEOUT_MS,
	},
	{
		id: "torn:territory_data",
		lane: "slow",
		// WP3 wave 4 (daily plain cron, slow lane; env pattern applies
		// at reconcile like a definition change).
		scheduleSource: "bullmq",
		description: "Daily territory blueprints extraction via Torn API",
		schedule: {
			type: "cron",
			pattern: process.env.TORN_TERRITORY_CRON ?? "0 3 * * *",
			timezone: "Etc/UTC",
		},
	},
	{
		id: "torn:references",
		lane: "slow",
		// WP3 wave 4 (daily plain cron, slow lane; env pattern as above).
		scheduleSource: "bullmq",
		description:
			"Daily static reference sync (items, crimes, properties, gyms, stocks)",
		schedule: {
			type: "cron",
			pattern: process.env.TORN_REFERENCE_CRON ?? "15 0 * * *",
			timezone: "Etc/UTC",
		},
	},
	{
		id: "torn:territory_activity",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60/30/15/10/5 ladder in
		// @sentinel/queue WORKER_BULLMQ_TIERS; handler cadence
		// quantises up). The interval schedule below is the legacy
		// runner fallback shape only.
		scheduleSource: "bullmq",
		description: "15-second high-frequency territory and war assault monitor",
		schedule: { type: "interval", seconds: 15 },
	},
	{
		id: "bot:verification",
		lane: "slow",
		// WP3 wave 4 (hourly plain cron, slow lane; prod duration ~64ms,
		// 15m timeout budget, slow-lane serialisation bounds overlap).
		scheduleSource: "bullmq",
		description: "Hourly target guild verification and Discord role sync",
		schedule: { type: "cron", pattern: "0 * * * *", timezone: "Etc/UTC" },
		timeoutMs: 15 * 60_000,
	},
	{
		id: "bot:monitoring",
		lane: "standard",
		// Fixed-interval wave: prod avg ~10ms vs 60s slot interval.
		scheduleSource: "bullmq",
		description: "1-minute faction member hospital and state monitor",
		schedule: { type: "interval", seconds: 60 },
	},
	{
		id: "personal:log_manager",
		lane: "standard",
		// Fixed-interval wave: backfill/reset feature removed, so the
		// plain 60s every-slot is the whole cadence now.
		scheduleSource: "bullmq",
		description:
			"1-minute continuous personal log ingestion and backfill engine",
		schedule: { type: "interval", seconds: 60 },
	},
	{
		id: "personal:state",
		lane: "standard",
		// Fixed-interval wave: prod avg ~128ms vs 300s slot interval.
		scheduleSource: "bullmq",
		description: "5-minute personal states, cooldowns, and travel monitor",
		schedule: { type: "interval", seconds: 300 },
	},
	{
		id: "personal:reference_sync",
		lane: "slow",
		// WP3 wave 4 (daily plain cron, slow lane).
		scheduleSource: "bullmq",
		description: "Daily personal perks and gym unlock calculation",
		schedule: { type: "cron", pattern: "40 0 * * *", timezone: "Etc/UTC" },
	},
	// NOTE: elims:team_tracker / elims:member_stats definitions were
	// removed with the runner deletion (2026-12). They were env-disabled
	// (dormant until the Sept 2027 event); their worker handlers remain
	// registered. Re-adding them = restore two bullmq definitions here
	// (see git history) and drop them from DISABLED_WORKERS.
	{
		id: "subversive:recruitment",
		lane: "standard",
		// Fixed-interval wave: forceRun flag redesign landed
		// (handler consume-and-clear + in-flight guard in worker).
		// Prod paused-path cycle ~286ms vs 300s slot interval.
		scheduleSource: "bullmq",
		description:
			"5-minute ranked war recruitment scanner and termed war filtering engine",
		schedule: { type: "interval", seconds: 300 },
		minInitialDelayMs: 10_000,
	},
	{
		id: "subversive:bounty_finder",
		lane: "standard",
		// WP3 wave 4 (6-field cron proven in prototype Phase A; prod
		// avg ~11.5s vs 300s cadence; custom retry 3×5s→30s maps to
		// template attempts/backoff).
		scheduleSource: "bullmq",
		description:
			"5-minute Subversive Alliance bounty target finder with FF filtering and hospital monitor",
		schedule: { type: "cron", pattern: "1 */5 * * * *", timezone: "Etc/UTC" },

		timeoutMs: 25_000,
		retryPolicy: {
			maxRetries: 3,
			initialBackoffMs: 5_000,
			maxBackoffMs: 30_000,
		},
	},
	{
		id: "subversive:membership_auditor",
		lane: "standard",
		// Fixed-interval wave: 900s slot interval vs 5m timeout budget
		// bounds any worst-case cycle well under the cadence.
		scheduleSource: "bullmq",
		description:
			"15-minute Subversive family membership auditor (2013 Subversive Alliance, 27312 SA Succession) against each user's own faction roster",
		schedule: { type: "interval", seconds: 900 },
	},
	{
		id: "subversive:target_finder",
		lane: "standard",
		// Fixed-interval wave: prod avg ~399ms vs 900s slot interval.
		scheduleSource: "bullmq",
		description:
			"15-minute Subversive Alliance target maintenance, expired hospital status cleaner and stat enricher",
		schedule: { type: "interval", seconds: 900 },
	},
	{
		id: "subversive:ffscouter_crawler",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60/15 tiers).
		scheduleSource: "bullmq",
		description:
			"Adaptive (15s active / 60s idle) continuous target discovery crawler via FFScouter get-targets API (PAUSED FOR RANKED WAR)",
		schedule: { type: "interval", seconds: 15 },
		minInitialDelayMs: 5_000,
	},
	{
		id: "subversive:ranked_war",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60 idle / 15 scheduled / 1 active).
		scheduleSource: "bullmq",
		description:
			"30-second per-faction ranked war state auditor and monitoring engine (tracks the ranked war of every Subversive family faction concurrently)",
		schedule: { type: "interval", seconds: 30 },
		minInitialDelayMs: 1_000,
	},
	{
		id: "subversive:snapshot_ingestion",
		lane: "slow",
		// Fixed-interval wave: operator picked a fixed daily slot
		// (05:00 UTC, after the 04:00 maintenance window) instead of
		// the boot-anchored 86400s interval.
		scheduleSource: "bullmq",
		description:
			"Daily Torn active players snapshot CSV ingestion and filtering engine",
		schedule: { type: "cron", pattern: "0 5 * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:engine",
		lane: "standard",
		// WP3 wave 3 (1-minute plain cron): prod avg ~2.7s over 38 cycles
		// vs 60s cadence (~22x margin, G3).
		scheduleSource: "bullmq",
		description:
			"60-second market poll, share-level signal engine, paper auto-fill and owner recommendations",
		schedule: { type: "cron", pattern: "* * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:history",
		lane: "standard",
		// WP3 wave 5 (bootRun hourly cron): WP3.1 bootstrap enqueues the
		// delayed boot run when the definition is first created; the
		// handler self-guards (seeds only missing history).
		scheduleSource: "bullmq",
		description:
			"Hourly check that seeds missing stock history once on a fresh deploy (daily/hourly full, one week of minutes), then repairs recent missed-tick gaps",
		schedule: { type: "cron", pattern: "17 * * * *", timezone: "Etc/UTC" },
		timeoutMs: 8 * 60_000 + 120_000,
		minInitialDelayMs: 15_000,
		bootRun: true,
	},
	{
		id: "stocks:ml",
		lane: "standard",
		// WP3 wave 1: plain hourly cron on a BullMQ job scheduler
		// (docs/scheduler-bullmq-job-schedulers.md §8). Rollback =
		// remove this flag; boot reconcile deletes the Redis definition.
		scheduleSource: "bullmq",
		description:
			"Hourly outcome scoring for shadow ML predictions (fills realized return and barrier outcome; never trades)",
		schedule: { type: "cron", pattern: "23 * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:ml:train",
		lane: "slow",
		// WP3 wave 5 (bootRun daily cron, slow lane): WP3.1 bootstrap;
		// handler self-guards on model age.
		scheduleSource: "bullmq",
		description:
			"Daily check that retrains and shadow-activates the ML meta-label when the active model is older than 30 days",
		schedule: { type: "cron", pattern: "17 3 * * *", timezone: "Etc/UTC" },
		timeoutMs: 20 * 60_000,
		minInitialDelayMs: 10 * 60_000,
		bootRun: true,
	},
	{
		id: "stocks:ml_health",
		lane: "standard",
		// WP3 canary (docs/scheduler-bullmq-job-schedulers.md §8):
		// hourly plain cron, idempotent scoring, no boot flags.
		scheduleSource: "bullmq",
		description:
			"Hourly health check on scored ML predictions that auto-disables the overlay only on corroborated breaches (two metrics at once, or the same metric in two consecutive cycles)",
		schedule: { type: "cron", pattern: "37 * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:alpha_reestimate",
		lane: "slow",
		// Quarterly on the first of Jan/Apr/Jul/Oct. bootRun gives missed-cron
		// catch-up; the handler self-guards on the latest estimate's age, so a
		// restart cannot re-run or re-apply inside the same quarter.
		scheduleSource: "bullmq",
		description:
			"Quarterly re-estimation of the reversal alpha thresholds, with a conservative both-window gate and an audited auto-apply",
		schedule: {
			type: "cron",
			pattern: "47 3 1 1,4,7,10 *",
			timezone: "Etc/UTC",
		},
		timeoutMs: 20 * 60_000,
		minInitialDelayMs: 10 * 60_000,
		bootRun: true,
	},
	{
		id: "stocks:accounting",
		lane: "standard",
		// WP3 wave 2 (5-minute plain cron): prod duration evidence
		// ~1.6s avg vs 300s cadence (G3, >100x margin).
		scheduleSource: "bullmq",
		description:
			"5-minute NAV snapshots, payout obligations and reserve checks",
		schedule: { type: "cron", pattern: "*/5 * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:alerts",
		lane: "standard",
		// WP3 wave 3 (1-minute plain cron): prod avg ~0.08s vs 60s (G3).
		scheduleSource: "bullmq",
		description:
			"1-minute unit-price insights: new highs/lows, 1h/1d moves, hourly trends, return and drawdown milestones, and exposure alerts (both books)",
		schedule: { type: "cron", pattern: "* * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:daily_digest",
		lane: "standard",
		// WP3 wave 4 (skipBootRun daily cron): pattern upsert's
		// next-future-tick is exactly skipBootRun semantics; the
		// handler's own 24h cooldown dedupes any stray tick.
		scheduleSource: "bullmq",
		description:
			"Fixed 07:00 UTC book digest for both books (no boot run, deduped across restarts)",
		schedule: { type: "cron", pattern: "0 7 * * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:monthly_report",
		lane: "standard",
		// Plain monthly cron. Fires on the 2nd so every closed term from the
		// reported month is already past the 24-hour public disclosure delay.
		scheduleSource: "bullmq",
		description:
			"Monthly forum-ready image report for the live book (2nd at 08:00 UTC, deduped per month)",
		schedule: { type: "cron", pattern: "0 8 2 * *", timezone: "Etc/UTC" },
	},
	{
		id: "stocks:reconcile",
		lane: "standard",
		// WP3 wave 2 (5-minute plain cron): prod duration ~0.1s vs 300s (G3).
		scheduleSource: "bullmq",
		description: "5-minute live account position and cash reconciliation",
		schedule: { type: "cron", pattern: "*/5 * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "subversive:stock_alerts",
		lane: "standard",
		// WP3 wave 2 (5-minute plain cron): prod duration ~2.2s vs 300s (G3).
		scheduleSource: "bullmq",
		description:
			"5-minute Torn stock market scanner: 24-hour and all-time highs/lows plus significant price moves for the Subversive family factions",
		schedule: { type: "cron", pattern: "*/5 * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "subversive:shoplifting_alerts",
		lane: "standard",
		// WP3 wave 3 (1-minute plain cron): prod avg ~0.11s vs 60s (G3).
		scheduleSource: "bullmq",
		description:
			"1-minute Torn shoplifting security monitor: DMs users when cameras, guards or all security at a shop are disabled",
		schedule: { type: "cron", pattern: "* * * * *", timezone: "Etc/UTC" },
	},
	{
		id: "subversive:chain_monitor",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60/30/15/10/5 ladder).
		scheduleSource: "bullmq",
		description:
			"Adaptive (idle / 5s active) per-faction chain monitor: warns a configured role when a chain's timer is low, with three low-stat okay targets",
		schedule: { type: "interval", seconds: 60 },
	},
	{
		id: "subversive:contract",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60 idle / 1 active).
		scheduleSource: "bullmq",
		description:
			"1-second continuous mercenary contract target monitoring, dibs alerts, and hospital lead tracker",
		schedule: { type: "interval", seconds: 1 },
		timeoutMs: 25_000,
		minInitialDelayMs: 1_000,
	},
	{
		id: "subversive:faction_attack_feed",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60/5, catch-up burst quantises to 1s).
		scheduleSource: "bullmq",
		description:
			"10-second shared /v2/faction/attacks ingester for the Subversive family factions (single source of truth for merc hit validation and Retal tracking)",
		// Boot on the idle tier; the first cycle re-evaluates activity.
		schedule: { type: "interval", seconds: 60 },
		minInitialDelayMs: 1500,
	},
	{
		id: "subversive:personal_attack_feed",
		lane: "fast",
		// Adaptive wave: tiered BullMQ (60/5 tiers).
		scheduleSource: "bullmq",
		description:
			"Owner personal-key /v2/user/attacks feed that records mercenary hits while the owner is between Subversive family factions",
		schedule: { type: "interval", seconds: 60 },
		minInitialDelayMs: 7_500,
	},
	{
		id: "subversive:retal_tracker",
		lane: "fast",
		// Fixed-interval wave: subscription-ensure cycle, prod ~5ms.
		scheduleSource: "bullmq",
		description:
			"Event-driven Retal badge tracker: opponents that struck a family member within the last 5 minutes, scoped to the current ranked war",
		schedule: { type: "interval", seconds: 5 },
	},
	{
		id: "subversive:hit_counter",
		lane: "fast",
		// Fixed-interval wave: subscription-ensure cycle, prod ~4ms.
		scheduleSource: "bullmq",
		description:
			"Event-driven ranked war hit counter tracking each member's landed hits this war, consumed by the userscript scorecard",
		schedule: { type: "interval", seconds: 60 },
	},
	{
		id: "subversive:attack_validator",
		lane: "fast",
		// Fixed-interval wave: subscription-ensure cycle, prod ~6ms.
		scheduleSource: "bullmq",
		description:
			"Event-driven mercenary hit validation engine consuming the shared faction attack feed",
		schedule: { type: "interval", seconds: 30 },
	},
];

function getDisabledWorkerIds(): Set<string> {
	const raw = process.env.DISABLED_WORKERS?.trim();
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

/**
 * Partitions registered workers into those that may boot and those skipped.
 * Workers with `enabled === false` or listed in DISABLED_WORKERS are
 * skipped; everything else boots — in every environment, since all cycles
 * run in the worker service via the queue (there is no in-process mode
 * left to gate on NODE_ENV).
 */
export function filterWorkersForBoot(
	workers: WorkerDefinition[],
	disabledIds: ReadonlySet<string>,
): {
	activeWorkers: WorkerDefinition[];
	skippedDisabled: number;
} {
	const activeWorkers: WorkerDefinition[] = [];
	let skippedDisabled = 0;

	for (const worker of workers) {
		if (worker.enabled === false || disabledIds.has(worker.id)) {
			skippedDisabled++;
			logger.warn(`Worker '${worker.id}' is disabled. Skipping boot.`);
			continue;
		}
		activeWorkers.push(worker);
	}

	return { activeWorkers, skippedDisabled };
}

/**
 * Enabled, non-env-disabled registered workers (the boot partition's
 * active set). Used by operator tooling (trigger CLI) that lists
 * workers without the boot-time disabled warnings mattering.
 */
export function getActiveWorkerDefinitions(
	workers: WorkerDefinition[] = REGISTERED_WORKERS,
): WorkerDefinition[] {
	return filterWorkersForBoot(workers, getDisabledWorkerIds()).activeWorkers;
}

/**
 * Workers whose ticks are produced by BullMQ job schedulers (WP3)
 * rather than in-process runners: enabled, not in `DISABLED_WORKERS`,
 * and flagged `scheduleSource: "bullmq"`. Pure (no boot logging) so
 * hot paths like the scheduler-event worker can consult it per event.
 */
export function getBullmqScheduledWorkers(
	workers: readonly WorkerDefinition[] = REGISTERED_WORKERS,
): WorkerDefinition[] {
	const disabledIds = getDisabledWorkerIds();
	return workers.filter(
		(w) =>
			w.scheduleSource === "bullmq" &&
			w.enabled !== false &&
			!disabledIds.has(w.id),
	);
}

/** Whether `workerId` currently ticks from Redis (BullMQ) not a runner. */
export function isBullmqScheduledWorker(
	workerId: string,
	workers: readonly WorkerDefinition[] = REGISTERED_WORKERS,
): boolean {
	return getBullmqScheduledWorkers(workers).some((w) => w.id === workerId);
}

/** The BullMQ-flagged definition for `workerId`, if it currently ticks from Redis. */
export function getBullmqScheduledWorker(
	workerId: string,
	workers: readonly WorkerDefinition[] = REGISTERED_WORKERS,
): WorkerDefinition | undefined {
	return getBullmqScheduledWorkers(workers).find((w) => w.id === workerId);
}

export type StartRegisteredWorkersResult = {
	/** Always 0 since the runner deletion; kept for call-site shape. */
	startedRunners: number;
	/** Enabled workers flagged for BullMQ job schedulers. */
	bullmqWorkers: WorkerDefinition[];
};

/**
 * Partitions active workers for boot. The in-process runner loop was
 * deleted once every active worker migrated to BullMQ: this now only
 * filters disabled workers, logs the partition, and returns the
 * BullMQ-desired set for the reconcile in `lib/bullmq-schedulers.ts`.
 * A definition without `scheduleSource: "bullmq"` no longer ticks at
 * all — that is logged loudly rather than silently skipped.
 */
export async function startRegisteredWorkers(): Promise<StartRegisteredWorkersResult> {
	const disabledIds = getDisabledWorkerIds();

	const { activeWorkers, skippedDisabled } = filterWorkersForBoot(
		REGISTERED_WORKERS,
		disabledIds,
	);

	if (skippedDisabled > 0) {
		logger.info(`Skipped ${skippedDisabled} disabled workers.`);
	}

	const bullmqWorkers = activeWorkers.filter(
		(w) => w.scheduleSource === "bullmq",
	);
	const unflaggedWorkers = activeWorkers.filter(
		(w) => w.scheduleSource !== "bullmq",
	);
	if (unflaggedWorkers.length > 0) {
		logger.error(
			`Worker(s) without scheduleSource "bullmq" will NOT tick (runner deleted): ${unflaggedWorkers
				.map((w) => w.id)
				.join(", ")}`,
		);
	}
	if (bullmqWorkers.length > 0) {
		logger.info(
			`${bullmqWorkers.length} worker(s) tick from BullMQ job schedulers: ${bullmqWorkers
				.map((w) => w.id)
				.join(", ")}`,
		);
	}

	if (activeWorkers.length === 0) {
		logger.info("No background workers currently active in worker registry.");
	}

	return { startedRunners: 0, bullmqWorkers };
}
