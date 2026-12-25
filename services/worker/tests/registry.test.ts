import { describe, expect, spyOn, test } from "bun:test";

import { WORKER_TIMEOUT_BUDGETS_MS } from "@sentinel/queue";

import { HANDLERS, ONE_OFF_JOB_NAMES } from "../src/handlers";
import { resolveEffectiveTimeoutMs } from "../src/lib/scheduler-types";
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
			// Fixed-interval wave: boot-anchored 86400s interval became
			// a fixed daily cron slot (operator decision, §8 status).
			type: "cron",
			pattern: "0 5 * * *",
			timezone: "Etc/UTC",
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
		"stocks:alpha_reestimate": {
			type: "cron",
			pattern: "47 3 1 1,4,7,10 *",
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
		"stocks:monthly_report": {
			type: "cron",
			pattern: "0 8 2 * *",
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
	test("starts no runners and returns every enabled worker as BullMQ-scheduled", async () => {
		const origDisabled = process.env.DISABLED_WORKERS;
		try {
			delete process.env.DISABLED_WORKERS;
			const { startedRunners, bullmqWorkers } = await startRegisteredWorkers();
			expect(startedRunners).toBe(0);
			expect(bullmqWorkers.map((w) => w.id)).toEqual(
				REGISTERED_WORKERS.filter((w) => w.enabled !== false).map((w) => w.id),
			);
		} finally {
			if (origDisabled === undefined) {
				delete process.env.DISABLED_WORKERS;
			} else {
				process.env.DISABLED_WORKERS = origDisabled;
			}
		}
	});

	test("respects DISABLED_WORKERS environment variable", async () => {
		const orig = process.env.DISABLED_WORKERS;
		try {
			process.env.DISABLED_WORKERS = "system:maintenance,torn:territory_data";
			const { startedRunners: count, bullmqWorkers } =
				await startRegisteredWorkers();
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
			expect(bullmqWorkers.map((w) => w.id)).not.toContain(
				"system:maintenance",
			);
			expect(bullmqWorkers.map((w) => w.id)).not.toContain(
				"torn:territory_data",
			);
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
			const { startedRunners: count } = await startRegisteredWorkers();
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
		}
	});

	test("registry schedules match the original starter config", () => {
		const byId = new Map(REGISTERED_WORKERS.map((w) => [w.id, w]));

		expect([...byId.keys()]).toEqual(Object.keys(ORIGINAL_STARTER_SCHEDULES));
		for (const [id, schedule] of Object.entries(ORIGINAL_STARTER_SCHEDULES)) {
			expect(byId.get(id)?.schedule).toEqual(schedule);
		}
	});

	test("all registered workers are listed", () => {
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
			"stocks:alpha_reestimate",
			"stocks:accounting",
			"stocks:alerts",
			"stocks:daily_digest",
			"stocks:monthly_report",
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
		// The dormant elims handlers likewise remain registered in the
		// worker (definitions removed with the runner; re-added for the
		// Sept 2027 event).
		expect(Object.keys(HANDLERS).sort()).toEqual(
			[
				...queuedIds,
				...ONE_OFF_JOB_NAMES,
				"elims:member_stats",
				"elims:team_tracker",
			].sort(),
		);
		expect([...ONE_OFF_JOB_NAMES].sort()).toEqual([
			"bulk_verification_request",
			"reinitialize_battlestats_ledger",
			"reinitialize_crime_ledger",
			"reinitialize_stocks_ledger",
		]);
	});

	test("registry preserves starter timeout/bootstrap options", () => {
		const byId = new Map(REGISTERED_WORKERS.map((w) => [w.id, w]));

		expect(byId.get("system:maintenance")?.timeoutMs).toBe(30 * 60_000);
		expect(byId.get("system:retention")?.timeoutMs).toBe(30 * 60_000);
		expect(byId.get("bot:verification")?.timeoutMs).toBe(15 * 60_000);
		expect(byId.get("subversive:contract")?.timeoutMs).toBe(25_000);

		const bounty = byId.get("subversive:bounty_finder");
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
		expect(byId.get("subversive:ffscouter_crawler")?.minInitialDelayMs).toBe(
			5_000,
		);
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

	test("starts no runners; every enabled worker is returned BullMQ-scheduled", async () => {
		const origDisabled = process.env.DISABLED_WORKERS;
		try {
			delete process.env.DISABLED_WORKERS;
			const { startedRunners, bullmqWorkers } = await startRegisteredWorkers();

			expect(startedRunners).toBe(0);
			expect(bullmqWorkers.map((w) => w.id)).toEqual(
				REGISTERED_WORKERS.filter((w) => w.enabled !== false).map((w) => w.id),
			);
			expect(bullmqWorkers.every((w) => w.scheduleSource === "bullmq")).toBe(
				true,
			);
		} finally {
			if (origDisabled === undefined) {
				delete process.env.DISABLED_WORKERS;
			} else {
				process.env.DISABLED_WORKERS = origDisabled;
			}
		}
	});
});
