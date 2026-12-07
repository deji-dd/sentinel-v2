import { describe, expect, spyOn, test } from "bun:test";

import {
	type JobExecutor,
	QueuedExecutor,
	WORKER_TIMEOUT_BUDGETS_MS,
} from "@sentinel/queue";

import { HANDLERS, ONE_OFF_JOB_NAMES } from "../../worker/src/handlers";
import {
	resolveEffectiveTimeoutMs,
	ScheduledRunner,
	stopWorkerByName,
} from "../src/lib/scheduler";
import {
	filterWorkersForBoot,
	REGISTERED_WORKERS,
	startRegisteredWorkers,
	type WorkerDefinition,
} from "../src/workers/registry";

const queuedWorker: WorkerDefinition = {
	id: "torn:territory_data",
	description: "queued (decoupled) worker",
	lane: "slow",
	schedule: { type: "cron", pattern: "0 3 * * *", timezone: "Etc/UTC" },
};

const queuedReferencesWorker: WorkerDefinition = {
	id: "torn:references",
	description: "queued (decoupled) worker",
	lane: "slow",
	schedule: { type: "cron", pattern: "15 0 * * *", timezone: "Etc/UTC" },
};

const disabledWorker: WorkerDefinition = {
	id: "system:maintenance",
	description: "disabled worker (enabled: false)",
	lane: "slow",
	schedule: { type: "cron", pattern: "0 4 * * *", timezone: "Etc/UTC" },
	enabled: false,
};

const fixtureWorkers: WorkerDefinition[] = [
	queuedWorker,
	queuedReferencesWorker,
	disabledWorker,
];

/**
 * Schedules transcribed from the original per-worker starter functions
 * (`defaultCadenceSeconds` there becomes an interval schedule here). The
 * three event-driven workers mirror their internal timers: retal broadcast
 * every 5s, hit-counter rebuild every 60s, merc watchdog every 30s. Update
 * only deliberate schedule changes — a transcription error must fail here.
 */
const ORIGINAL_STARTER_SCHEDULES: Record<string, WorkerDefinition["schedule"]> =
	{
		"system:maintenance": {
			type: "cron",
			pattern: "0 4 * * *",
			timezone: "Etc/UTC",
		},
		"system:retention": {
			type: "cron",
			pattern: "0 */6 * * *",
			timezone: "Etc/UTC",
		},
		"torn:territory_data": {
			type: "cron",
			pattern: process.env.TORN_TERRITORY_CRON ?? "0 3 * * *",
			timezone: "Etc/UTC",
		},
		"torn:references": {
			type: "cron",
			pattern: process.env.TORN_REFERENCE_CRON ?? "15 0 * * *",
			timezone: "Etc/UTC",
		},
		"torn:territory_activity": { type: "interval", seconds: 15 },
		"bot:verification": {
			type: "cron",
			pattern: "0 * * * *",
			timezone: "Etc/UTC",
		},
		"bot:monitoring": { type: "interval", seconds: 60 },
		"personal:log_manager": { type: "interval", seconds: 60 },
		"personal:state": { type: "interval", seconds: 300 },
		"personal:reference_sync": {
			type: "cron",
			pattern: "40 0 * * *",
			timezone: "Etc/UTC",
		},
		"elims:team_tracker": { type: "interval", seconds: 30 },
		"elims:member_stats": { type: "interval", seconds: 900 },
		"subversive:recruitment": { type: "interval", seconds: 300 },
		"subversive:bounty_finder": {
			type: "cron",
			pattern: "1 */5 * * * *",
			timezone: "Etc/UTC",
		},
		"subversive:membership_auditor": { type: "interval", seconds: 900 },
		"subversive:target_finder": { type: "interval", seconds: 900 },
		"subversive:ffscouter_crawler": { type: "interval", seconds: 15 },
		"subversive:ranked_war": { type: "interval", seconds: 30 },
		"subversive:snapshot_ingestion": {
			type: "interval",
			seconds: 86400,
		},
		"stocks:engine": {
			type: "cron",
			pattern: "* * * * *",
			timezone: "Etc/UTC",
		},
		"stocks:history": {
			type: "cron",
			pattern: "17 * * * *",
			timezone: "Etc/UTC",
		},
		"stocks:ml": { type: "cron", pattern: "23 * * * *", timezone: "Etc/UTC" },
		"stocks:ml:train": {
			type: "cron",
			pattern: "17 3 * * *",
			timezone: "Etc/UTC",
		},
		"stocks:ml_health": {
			type: "cron",
			pattern: "37 * * * *",
			timezone: "Etc/UTC",
		},
		"stocks:accounting": {
			type: "cron",
			pattern: "*/5 * * * *",
			timezone: "Etc/UTC",
		},
		"stocks:alerts": {
			type: "cron",
			pattern: "* * * * *",
			timezone: "Etc/UTC",
		},
		"stocks:daily_digest": {
			type: "cron",
			pattern: "0 7 * * *",
			timezone: "Etc/UTC",
		},
		"stocks:reconcile": {
			type: "cron",
			pattern: "*/5 * * * *",
			timezone: "Etc/UTC",
		},
		"subversive:stock_alerts": {
			type: "cron",
			pattern: "*/5 * * * *",
			timezone: "Etc/UTC",
		},
		"subversive:shoplifting_alerts": {
			type: "cron",
			pattern: "* * * * *",
			timezone: "Etc/UTC",
		},
		"subversive:chain_monitor": { type: "interval", seconds: 60 },
		"subversive:contract": { type: "interval", seconds: 1 },
		"subversive:faction_attack_feed": { type: "interval", seconds: 60 },
		"subversive:personal_attack_feed": { type: "interval", seconds: 60 },
		"subversive:retal_tracker": { type: "interval", seconds: 5 },
		"subversive:hit_counter": { type: "interval", seconds: 60 },
		"subversive:attack_validator": { type: "interval", seconds: 30 },
	};

describe("Worker Registry", () => {
	test("starts all registered background workers with staggered boot delays", async () => {
		const { startedRunners: count } = await startRegisteredWorkers({
			staggerMs: 1,
		});
		expect(count).toBeGreaterThanOrEqual(1);
	});

	test("respects DISABLED_WORKERS environment variable", async () => {
		const orig = process.env.DISABLED_WORKERS;
		try {
			process.env.DISABLED_WORKERS = "system:maintenance,torn:territory_data";
			const { startedRunners: count } = await startRegisteredWorkers({
				staggerMs: 1,
			});
			// Runners started = enabled, not env-disabled, not BullMQ-flagged.
			// (Both env-disabled workers here are BullMQ-flagged, so they
			// must not be subtracted twice.)
			const envDisabled = new Set([
				"system:maintenance",
				"torn:territory_data",
			]);
			const expectedCount = REGISTERED_WORKERS.filter(
				(w) =>
					w.enabled !== false &&
					!envDisabled.has(w.id) &&
					w.scheduleSource !== "bullmq",
			).length;
			expect(count).toBe(expectedCount);
		} finally {
			if (orig === undefined) {
				delete process.env.DISABLED_WORKERS;
			} else {
				process.env.DISABLED_WORKERS = orig;
			}
		}
	});

	test("boots every registered worker outside production too", async () => {
		const origDisabled = process.env.DISABLED_WORKERS;
		const origNodeEnv = process.env.NODE_ENV;
		try {
			process.env.NODE_ENV = "development";
			delete process.env.DISABLED_WORKERS;
			const { startedRunners: count } = await startRegisteredWorkers({
				staggerMs: 1,
			});
			const expectedCount =
				REGISTERED_WORKERS.filter((w) => w.enabled !== false).length -
				REGISTERED_WORKERS.filter(
					(w) => w.enabled !== false && w.scheduleSource === "bullmq",
				).length;
			expect(count).toBe(expectedCount);
		} finally {
			if (origDisabled === undefined) {
				delete process.env.DISABLED_WORKERS;
			} else {
				process.env.DISABLED_WORKERS = origDisabled;
			}
			// Restore NODE_ENV too: bun test runs every file in one process, so
			// leaking "development" would poison later suites that key off the
			// ambient test environment (e.g. the crime-ledger auth bypass).
			if (origNodeEnv === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = origNodeEnv;
			}
			stopWorkerByName("system:maintenance");
			stopWorkerByName("system:retention");
			stopWorkerByName("torn:territory_data");
			stopWorkerByName("torn:references");
			stopWorkerByName("torn:territory_activity");
			stopWorkerByName("personal:log_manager");
			stopWorkerByName("personal:state");
			stopWorkerByName("personal:reference_sync");
			stopWorkerByName("elims:team_tracker");
			stopWorkerByName("elims:member_stats");
			stopWorkerByName("subversive:recruitment");
			stopWorkerByName("subversive:bounty_finder");
			stopWorkerByName("subversive:membership_auditor");
			stopWorkerByName("subversive:target_finder");
			stopWorkerByName("subversive:ffscouter_crawler");
			stopWorkerByName("subversive:ranked_war");
			stopWorkerByName("subversive:snapshot_ingestion");
			stopWorkerByName("stocks:engine");
			stopWorkerByName("stocks:history");
			stopWorkerByName("stocks:ml");
			stopWorkerByName("stocks:ml:train");
			stopWorkerByName("stocks:ml_health");
			stopWorkerByName("stocks:accounting");
			stopWorkerByName("stocks:alerts");
			stopWorkerByName("stocks:daily_digest");
			stopWorkerByName("stocks:reconcile");
			stopWorkerByName("subversive:stock_alerts");
			stopWorkerByName("subversive:shoplifting_alerts");
			stopWorkerByName("subversive:chain_monitor");
			stopWorkerByName("subversive:contract");
			stopWorkerByName("subversive:faction_attack_feed");
			stopWorkerByName("subversive:personal_attack_feed");
			stopWorkerByName("subversive:retal_tracker");
			stopWorkerByName("bot:verification");
			stopWorkerByName("bot:monitoring");
			stopWorkerByName("subversive:hit_counter");
			stopWorkerByName("subversive:attack_validator");
		}
	});

	test("registry schedules match the original starter config", () => {
		const byId = new Map(REGISTERED_WORKERS.map((w) => [w.id, w]));

		expect([...byId.keys()]).toEqual(Object.keys(ORIGINAL_STARTER_SCHEDULES));
		for (const [id, schedule] of Object.entries(ORIGINAL_STARTER_SCHEDULES)) {
			expect(byId.get(id)?.schedule).toEqual(schedule);
		}
	});

	test("all thirty-seven registered workers are listed", () => {
		const queued = REGISTERED_WORKERS;

		expect(queued.map((w) => w.id)).toEqual([
			"system:maintenance",
			"system:retention",
			"torn:territory_data",
			"torn:references",
			"torn:territory_activity",
			"bot:verification",
			"bot:monitoring",
			"personal:log_manager",
			"personal:state",
			"personal:reference_sync",
			"elims:team_tracker",
			"elims:member_stats",
			"subversive:recruitment",
			"subversive:bounty_finder",
			"subversive:membership_auditor",
			"subversive:target_finder",
			"subversive:ffscouter_crawler",
			"subversive:ranked_war",
			"subversive:snapshot_ingestion",
			"stocks:engine",
			"stocks:history",
			"stocks:ml",
			"stocks:ml:train",
			"stocks:ml_health",
			"stocks:accounting",
			"stocks:alerts",
			"stocks:daily_digest",
			"stocks:reconcile",
			"subversive:stock_alerts",
			"subversive:shoplifting_alerts",
			"subversive:chain_monitor",
			"subversive:contract",
			"subversive:faction_attack_feed",
			"subversive:personal_attack_feed",
			"subversive:retal_tracker",
			"subversive:hit_counter",
			"subversive:attack_validator",
		]);
	});

	test("every registered worker has a worker-process handler and vice versa", () => {
		const queuedIds = REGISTERED_WORKERS.map((w) => w.id).sort();
		// One-off jobs (ledger reinitialisation) are HANDLERS entries with no
		// scheduled registry worker: enqueued on demand on the main queue.
		expect(Object.keys(HANDLERS).sort()).toEqual(
			[...queuedIds, ...ONE_OFF_JOB_NAMES].sort(),
		);
		expect([...ONE_OFF_JOB_NAMES].sort()).toEqual([
			"bulk_verification_request",
			"reinitialize_battlestats_ledger",
			"reinitialize_crime_ledger",
			"reinitialize_stocks_ledger",
		]);
	});

	test("registry preserves starter runner options", () => {
		const byId = new Map(REGISTERED_WORKERS.map((w) => [w.id, w]));

		expect(byId.get("system:maintenance")?.timeoutMs).toBe(30 * 60_000);
		expect(byId.get("system:retention")?.timeoutMs).toBe(30 * 60_000);
		expect(byId.get("bot:verification")?.timeoutMs).toBe(15 * 60_000);
		expect(byId.get("subversive:contract")?.timeoutMs).toBe(25_000);

		const bounty = byId.get("subversive:bounty_finder");
		expect(bounty?.defaultCadenceSeconds).toBe(300);
		expect(bounty?.timeoutMs).toBe(25_000);
		expect(bounty?.retryPolicy).toEqual({
			maxRetries: 3,
			initialBackoffMs: 5_000,
			maxBackoffMs: 30_000,
		});

		expect(byId.get("stocks:history")?.timeoutMs).toBe(8 * 60_000 + 120_000);
		expect(byId.get("stocks:history")?.minInitialDelayMs).toBe(15_000);
		expect(byId.get("stocks:history")?.bootRun).toBe(true);
		expect(byId.get("stocks:ml:train")?.timeoutMs).toBe(20 * 60_000);
		expect(byId.get("stocks:ml:train")?.minInitialDelayMs).toBe(10 * 60_000);
		expect(byId.get("stocks:ml:train")?.bootRun).toBe(true);
		expect(byId.get("stocks:daily_digest")?.skipBootRun).toBe(true);

		expect(byId.get("subversive:ffscouter_crawler")?.minInitialDelayMs).toBe(
			5_000,
		);
		expect(byId.get("elims:team_tracker")?.minInitialDelayMs).toBe(1_000);
		expect(byId.get("elims:member_stats")?.minInitialDelayMs).toBe(5_000);
	});

	test("every worker declares a lane; long sweeps are slow, fast loops are fast", () => {
		const byId = new Map(REGISTERED_WORKERS.map((w) => [w.id, w]));

		for (const worker of REGISTERED_WORKERS) {
			expect(
				worker.lane,
				`${worker.id} must declare an explicit lane`,
			).toBeDefined();
			expect(["fast", "standard", "slow"]).toContain(worker.lane as string);
		}

		// The head-of-line cases that motivated lanes: a 1-second loop must
		// never queue behind 20–30 minute sweeps.
		expect(byId.get("subversive:contract")?.lane).toBe("fast");
		expect(byId.get("subversive:retal_tracker")?.lane).toBe("fast");
		expect(byId.get("torn:territory_activity")?.lane).toBe("fast");
		expect(byId.get("system:maintenance")?.lane).toBe("slow");
		expect(byId.get("system:retention")?.lane).toBe("slow");
		expect(byId.get("stocks:ml:train")?.lane).toBe("slow");
		expect(byId.get("bot:verification")?.lane).toBe("slow");
		expect(byId.get("stocks:engine")?.lane).toBe("standard");
	});

	test("every worker gets its lane queued executor", async () => {
		const origDisabled = process.env.DISABLED_WORKERS;
		const seen = new Map<string, JobExecutor>();
		// Capture runners without starting them (no Redis/Postgres needed).
		const startSpy = spyOn(
			ScheduledRunner.prototype,
			"start",
		).mockImplementation(async function (this: ScheduledRunner) {
			seen.set(
				this.getStatus().worker,
				(this as unknown as { executor: JobExecutor }).executor,
			);
		});

		try {
			delete process.env.DISABLED_WORKERS;
			const { startedRunners: count, bullmqWorkers } =
				await startRegisteredWorkers({
					staggerMs: 1,
				});

			expect(seen.size).toBe(count);
			// BullMQ-flagged workers (WP3 wave 1) get no runner; they are
			// returned for the boot reconcile instead.
			expect(bullmqWorkers.map((w) => w.id)).toEqual([
				"system:maintenance",
				"system:retention",
				"torn:territory_data",
				"torn:references",
				"bot:verification",
				"personal:reference_sync",
				"subversive:bounty_finder",
				"stocks:engine",
				"stocks:history",
				"stocks:ml",
				"stocks:ml:train",
				"stocks:ml_health",
				"stocks:accounting",
				"stocks:alerts",
				"stocks:daily_digest",
				"stocks:reconcile",
				"subversive:stock_alerts",
				"subversive:shoplifting_alerts",
			]);
			expect(seen.get("stocks:ml")).toBeUndefined();
			expect(seen.get("stocks:ml_health")).toBeUndefined();
			// system:*, torn:territory_data/references, bot:verification,
			// personal:reference_sync, subversive:bounty_finder are
			// BullMQ-scheduled (partition asserted above).
			expect(seen.get("torn:territory_activity")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("bot:monitoring")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("personal:log_manager")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("personal:state")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("elims:team_tracker")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("elims:member_stats")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("subversive:recruitment")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("subversive:membership_auditor")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:target_finder")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:ffscouter_crawler")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:ranked_war")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("subversive:snapshot_ingestion")).toBeInstanceOf(
				QueuedExecutor,
			);
			// stocks:engine is BullMQ-scheduled (asserted absent above).
			// stocks:history + stocks:ml:train are BullMQ-scheduled.
			// stocks:ml is BullMQ-scheduled (asserted absent above).
			// stocks:ml_health is BullMQ-scheduled (asserted absent above).
			// stocks:accounting is BullMQ-scheduled (asserted absent above).
			// stocks:alerts is BullMQ-scheduled (asserted absent above).
			// stocks:daily_digest is BullMQ-scheduled.
			// stocks:reconcile + subversive:stock_alerts are BullMQ-scheduled.
			// subversive:shoplifting_alerts is BullMQ-scheduled.
			expect(seen.get("subversive:chain_monitor")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:contract")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("subversive:faction_attack_feed")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:personal_attack_feed")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:retal_tracker")).toBeInstanceOf(
				QueuedExecutor,
			);
			expect(seen.get("subversive:hit_counter")).toBeInstanceOf(QueuedExecutor);
			expect(seen.get("subversive:attack_validator")).toBeInstanceOf(
				QueuedExecutor,
			);
			// system:maintenance is BullMQ-scheduled.
			// One shared executor per lane: same-lane workers share an
			// instance, different lanes get different instances.
			expect(seen.get("subversive:contract")).toBe(
				seen.get("subversive:retal_tracker"),
			);
			expect(seen.get("subversive:contract")).not.toBe(
				seen.get("subversive:snapshot_ingestion"),
			);
			expect(seen.get("subversive:recruitment")).not.toBe(
				seen.get("subversive:contract"),
			);
		} finally {
			startSpy.mockRestore();
			for (const workerId of seen.keys()) {
				stopWorkerByName(workerId);
			}
			if (origDisabled === undefined) {
				delete process.env.DISABLED_WORKERS;
			} else {
				process.env.DISABLED_WORKERS = origDisabled;
			}
		}
	});
});

describe("filterWorkersForBoot", () => {
	test("boots every non-disabled worker (environment is irrelevant)", () => {
		const { activeWorkers, skippedDisabled } = filterWorkersForBoot(
			fixtureWorkers,
			new Set(),
		);

		expect(activeWorkers.map((w) => w.id)).toEqual([
			"torn:territory_data",
			"torn:references",
		]);
		// system:maintenance fixture has enabled: false.
		expect(skippedDisabled).toBe(1);
	});

	test("boots all registered workers when nothing is disabled", () => {
		const { activeWorkers } = filterWorkersForBoot(
			REGISTERED_WORKERS,
			new Set(),
		);

		expect(activeWorkers.map((w) => w.id)).toEqual([
			"system:maintenance",
			"system:retention",
			"torn:territory_data",
			"torn:references",
			"torn:territory_activity",
			"bot:verification",
			"bot:monitoring",
			"personal:log_manager",
			"personal:state",
			"personal:reference_sync",
			"elims:team_tracker",
			"elims:member_stats",
			"subversive:recruitment",
			"subversive:bounty_finder",
			"subversive:membership_auditor",
			"subversive:target_finder",
			"subversive:ffscouter_crawler",
			"subversive:ranked_war",
			"subversive:snapshot_ingestion",
			"stocks:engine",
			"stocks:history",
			"stocks:ml",
			"stocks:ml:train",
			"stocks:ml_health",
			"stocks:accounting",
			"stocks:alerts",
			"stocks:daily_digest",
			"stocks:reconcile",
			"subversive:stock_alerts",
			"subversive:shoplifting_alerts",
			"subversive:chain_monitor",
			"subversive:contract",
			"subversive:faction_attack_feed",
			"subversive:personal_attack_feed",
			"subversive:retal_tracker",
			"subversive:hit_counter",
			"subversive:attack_validator",
		]);
	});

	test("DISABLED_WORKERS skips every listed worker", () => {
		const { activeWorkers, skippedDisabled } = filterWorkersForBoot(
			fixtureWorkers,
			new Set(["torn:territory_data", "torn:references", "system:maintenance"]),
		);

		expect(activeWorkers).toEqual([]);
		expect(skippedDisabled).toBe(3);
	});

	// WP2/gate G2: the worker derives missing envelope deadlines from
	// `WORKER_TIMEOUT_BUDGETS_MS` (`@sentinel/queue`). The map must cover
	// exactly the registered workers at their runner-effective budgets,
	// or a BullMQ-template job would get a different abort signal than
	// the runner path gives it today.
	test("shared timeout map matches every registered worker's effective budget", () => {
		expect(Object.keys(WORKER_TIMEOUT_BUDGETS_MS).toSorted()).toEqual(
			REGISTERED_WORKERS.map((w) => w.id).toSorted(),
		);
		for (const worker of REGISTERED_WORKERS) {
			expect(WORKER_TIMEOUT_BUDGETS_MS[worker.id]).toBe(
				resolveEffectiveTimeoutMs({
					timeoutMs: worker.timeoutMs,
					schedule: worker.schedule,
				}),
			);
		}
	});
});
