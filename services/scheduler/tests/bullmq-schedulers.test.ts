import { afterEach, describe, expect, test } from "bun:test";

import {
	buildBullmqTierTemplate,
	bullmqTierSchedulerId,
	type JobLane,
	type SentinelQueue,
} from "@sentinel/queue";

import {
	buildTemplate,
	type BullmqWorkerDefinition,
	forceRunBullmqScheduledWorker,
	getBullmqSchedulerStatus,
	type JobSchedulerJsonLike,
	mergeBullmqScheduleTimes,
	previousSlotMs,
	reconcileBullmqSchedulers,
	resetBullmqSchedulerStatusForTests,
	synthesizeBullmqWorkerStatuses,
} from "../src/lib/bullmq-schedulers";
import {
	getBullmqScheduledWorkers,
	isBullmqScheduledWorker,
	REGISTERED_WORKERS,
} from "../src/workers/registry";

const cronDef: BullmqWorkerDefinition = {
	id: "stocks:ml_health",
	lane: "standard",
	schedule: { type: "cron", pattern: "37 * * * *", timezone: "Etc/UTC" },
};

const intervalDef: BullmqWorkerDefinition = {
	id: "test:interval",
	lane: "fast",
	schedule: { type: "interval", seconds: 30 },
};

type UpsertCall = {
	id: string;
	repeatOpts: unknown;
	template: { name?: string; data?: unknown; opts?: unknown };
};

/**
 * Fake lane queue implementing just the job-scheduler surface the
 * reconciler uses. `upsertJobScheduler` stores an entry shaped like
 * BullMQ's `JobSchedulerJson` (key = scheduler id, name = job name).
 */
class FakeQueue {
	schedulers = new Map<string, JobSchedulerJsonLike>();
	jobStates = new Map<string, string>();
	failedJobs: Array<{
		name: string;
		failedReason: string;
		finishedOn: number;
	}> = [];
	upserts: UpsertCall[] = [];
	removals: string[] = [];
	failUpsertFor: string | null = null;

	async getJobs(types: string[] = []) {
		return types.includes("failed") ? this.failedJobs : [];
	}

	seed(entry: JobSchedulerJsonLike): void {
		this.schedulers.set(entry.id ?? entry.key, entry);
	}

	seedMatching(
		def: BullmqWorkerDefinition,
		next: number,
		iterationCount = 2,
	): void {
		const template = buildTemplate(def);
		const entry: JobSchedulerJsonLike = {
			key: def.id,
			name: template.name,
			next,
			iterationCount,
			template: { data: template.data, opts: template.opts },
		};
		if ("pattern" in template.repeatOpts) {
			entry.pattern = template.repeatOpts.pattern;
			entry.tz = template.repeatOpts.tz;
		} else {
			entry.every = template.repeatOpts.every;
		}
		this.seed(entry);
	}

	async getJobSchedulersCount(): Promise<number> {
		return this.schedulers.size;
	}

	async getJobSchedulers(start = 0, end = -1): Promise<JobSchedulerJsonLike[]> {
		const all = [...this.schedulers.values()];
		return all.slice(start, end === -1 ? undefined : end + 1);
	}

	async getJob(id: string) {
		const state = this.jobStates.get(id);
		return state ? { getState: async () => state } : undefined;
	}

	async upsertJobScheduler(
		id: string,
		repeatOpts: UpsertCall["repeatOpts"],
		template: UpsertCall["template"],
	) {
		if (this.failUpsertFor === id) {
			throw new Error(`upsert failed for ${id}`);
		}
		this.upserts.push({ id, repeatOpts, template });
		const opts = repeatOpts as {
			pattern?: string;
			tz?: string;
			every?: number;
		};
		this.schedulers.set(id, {
			key: id,
			name: template.name ?? id,
			next: Date.now() + 60_000,
			pattern: opts.pattern,
			every: opts.every,
			tz: opts.tz,
			template: { data: template.data, opts: template.opts },
		});
		return {};
	}

	async removeJobScheduler(id: string): Promise<boolean> {
		this.removals.push(id);
		return this.schedulers.delete(id);
	}

	asQueue(): SentinelQueue {
		return this as unknown as SentinelQueue;
	}
}

function fakeLanes(queues: Partial<Record<JobLane, FakeQueue>>) {
	return (lane: JobLane): SentinelQueue =>
		(queues[lane] ??= new FakeQueue()).asQueue();
}

afterEach(() => {
	resetBullmqSchedulerStatusForTests();
});

describe("buildTemplate", () => {
	test("cron defaults: attempts = 5 retries + 1, 60s exponential backoff, bounded retention", () => {
		const template = buildTemplate(cronDef);
		expect(template.repeatOpts).toEqual({
			pattern: "37 * * * *",
			tz: "Etc/UTC",
		});
		expect(template.name).toBe("stocks:ml_health");
		expect(template.data.name).toBe("stocks:ml_health");
		// Frozen templates must not stamp one correlation on every tick.
		expect(template.data.correlationId).toBe("");
		expect(template.opts).toEqual({
			attempts: 6,
			backoff: { type: "exponential", delay: 60_000 },
			removeOnComplete: true,
			removeOnFail: { count: 100 },
		});
	});

	test("interval defaults: every in ms, 3 retries + 1, 10s backoff", () => {
		const template = buildTemplate(intervalDef);
		expect(template.repeatOpts).toEqual({ every: 30_000 });
		expect(template.opts.attempts).toBe(4);
		expect(template.opts.backoff).toEqual({
			type: "exponential",
			delay: 10_000,
		});
		expect(template.lane).toBe("fast");
	});

	test("custom retry policy maps to attempts/backoff (bounty_finder shape)", () => {
		const template = buildTemplate({
			id: "subversive:bounty_finder",
			schedule: { type: "cron", pattern: "1 */5 * * * *", timezone: "Etc/UTC" },
			retryPolicy: {
				maxRetries: 3,
				initialBackoffMs: 5_000,
				maxBackoffMs: 30_000,
			},
		});
		expect(template.opts.attempts).toBe(4);
		expect(template.opts.backoff.delay).toBe(5_000);
	});

	test("backoff sequence never exceeds the runner maxBackoffMs for any registered worker", () => {
		for (const def of REGISTERED_WORKERS) {
			const template = buildTemplate(def);
			const isCron = def.schedule.type === "cron";
			const maxBackoffMs =
				def.retryPolicy?.maxBackoffMs ?? (isCron ? 3_600_000 : 300_000);
			const retries = template.opts.attempts - 1;
			// BullMQ exponential: delay, 2x, 4x, ... per retry attempt.
			const worst = template.opts.backoff.delay * 2 ** Math.max(0, retries - 1);
			expect(worst).toBeLessThanOrEqual(maxBackoffMs);
		}
	});
});

describe("BullMQ registry partition", () => {
	test("getBullmqScheduledWorkers returns the flagged, enabled workers", () => {
		expect(getBullmqScheduledWorkers().map((w) => w.id)).toEqual([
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
		expect(isBullmqScheduledWorker("stocks:ml_health")).toBe(true);
		expect(isBullmqScheduledWorker("elims:team_tracker")).toBe(false);
		expect(isBullmqScheduledWorker("no:such_worker")).toBe(false);
	});

	test("DISABLED_WORKERS excludes a flagged worker", () => {
		const orig = process.env.DISABLED_WORKERS;
		try {
			process.env.DISABLED_WORKERS = "stocks:ml_health";
			expect(isBullmqScheduledWorker("stocks:ml_health")).toBe(false);
			expect(getBullmqScheduledWorkers().map((w) => w.id)).toEqual([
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
		} finally {
			if (orig === undefined) delete process.env.DISABLED_WORKERS;
			else process.env.DISABLED_WORKERS = orig;
		}
	});
});

describe("reconcileBullmqSchedulers", () => {
	test("creates a missing scheduler", async () => {
		const standard = new FakeQueue();
		const summary = await reconcileBullmqSchedulers([cronDef], {
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.created).toEqual([cronDef.id]);
		expect(standard.upserts).toHaveLength(1);
		expect(standard.upserts[0]?.id).toBe(cronDef.id);
		expect(getBullmqSchedulerStatus().present).toBe(1);
	});

	test("bootRun worker bootstraps exactly once when its scheduler is created", async () => {
		const standard = new FakeQueue();
		const bootDef: BullmqWorkerDefinition = {
			...cronDef,
			id: "stocks:history",
			bootRun: true,
			minInitialDelayMs: 15_000,
		};
		const bootstrapped: string[] = [];
		const created = await reconcileBullmqSchedulers([bootDef], {
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [bootDef.id],
			enqueueBootOneOff: async (def) => {
				bootstrapped.push(def.id);
			},
		});
		expect(created.created).toEqual([bootDef.id]);
		expect(created.bootstrapped).toEqual([bootDef.id]);
		expect(bootstrapped).toEqual([bootDef.id]);

		// Second reconcile (scheduler now exists): no second bootstrap.
		bootstrapped.length = 0;
		const again = await reconcileBullmqSchedulers([bootDef], {
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [bootDef.id],
			enqueueBootOneOff: async (def) => {
				bootstrapped.push(def.id);
			},
		});
		expect(again.bootstrapped).toEqual([]);
		expect(bootstrapped).toEqual([]);
	});

	test("non-bootRun creation never bootstraps", async () => {
		const standard = new FakeQueue();
		let calls = 0;
		const summary = await reconcileBullmqSchedulers([cronDef], {
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
			enqueueBootOneOff: async () => {
				calls++;
			},
		});
		expect(summary.created).toEqual([cronDef.id]);
		expect(summary.bootstrapped).toEqual([]);
		expect(calls).toBe(0);
	});

	test("matching scheduler with a future next is left unchanged (no upsert)", async () => {
		const standard = new FakeQueue();
		const now = Date.now();
		standard.seedMatching(cronDef, now + 60_000);
		const summary = await reconcileBullmqSchedulers([cronDef], {
			now,
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.unchanged).toEqual([cronDef.id]);
		expect(standard.upserts).toHaveLength(0);
	});

	test("matching but overdue scheduler with a pending job is preserved, not re-upserted", async () => {
		const standard = new FakeQueue();
		const now = Date.now();
		const overdueNext = now - 5_000;
		standard.seedMatching(cronDef, overdueNext);
		standard.jobStates.set(`repeat:${cronDef.id}:${overdueNext}`, "delayed");
		const summary = await reconcileBullmqSchedulers([cronDef], {
			now,
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.preservedOverdue).toEqual([cronDef.id]);
		expect(standard.upserts).toHaveLength(0);
	});

	test("matching but overdue scheduler whose job is gone is recreated", async () => {
		const standard = new FakeQueue();
		const now = Date.now();
		standard.seedMatching(cronDef, now - 5_000);
		const summary = await reconcileBullmqSchedulers([cronDef], {
			now,
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.recreated).toEqual([cronDef.id]);
		expect(standard.upserts).toHaveLength(1);
	});

	test("changed pattern is re-upserted", async () => {
		const standard = new FakeQueue();
		const now = Date.now();
		standard.seedMatching(cronDef, now + 60_000);
		const changed = standard.schedulers.get(cronDef.id);
		if (changed) changed.pattern = "17 * * * *";
		const summary = await reconcileBullmqSchedulers([cronDef], {
			now,
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.updated).toEqual([cronDef.id]);
		expect(standard.upserts).toHaveLength(1);
	});

	test("changed template opts (attempts) are re-upserted", async () => {
		const standard = new FakeQueue();
		const now = Date.now();
		standard.seedMatching(cronDef, now + 60_000);
		const changed = standard.schedulers.get(cronDef.id);
		const opts = changed?.template?.opts as { attempts: number };
		opts.attempts = 2;
		const summary = await reconcileBullmqSchedulers([cronDef], {
			now,
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.updated).toEqual([cronDef.id]);
	});

	test("schedulers for no-longer-desired registered workers are removed; foreign ids untouched", async () => {
		const standard = new FakeQueue();
		const now = Date.now();
		standard.seedMatching(cronDef, now + 60_000);
		standard.seed({
			key: "some-foreign-scheduler",
			name: "some-foreign-scheduler",
			next: now + 60_000,
		});
		const summary = await reconcileBullmqSchedulers([], {
			now,
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.removed).toEqual([cronDef.id]);
		expect(standard.removals).toEqual([cronDef.id]);
		expect(standard.schedulers.has("some-foreign-scheduler")).toBe(true);
	});

	test("upsert failure is collected as missing/error, not thrown", async () => {
		const standard = new FakeQueue();
		standard.failUpsertFor = cronDef.id;
		const summary = await reconcileBullmqSchedulers([cronDef], {
			queueForLane: fakeLanes({ standard }),
			registeredWorkerIds: [cronDef.id],
		});
		expect(summary.missing).toEqual([cronDef.id]);
		expect(summary.errors).toHaveLength(1);
		expect(summary.errors[0]?.worker).toBe(cronDef.id);
		const status = getBullmqSchedulerStatus();
		expect(status.present).toBe(0);
		expect(status.missing).toEqual([cronDef.id]);
	});
});

type FakeForceJob = {
	id: string;
	name: string;
	state: string;
	promote: () => Promise<void>;
	getState: () => Promise<string>;
};

class FakeForceQueue {
	schedulerNext: number | undefined;
	jobs = new Map<string, FakeForceJob>();
	promoted: string[] = [];

	addJob(
		id: string,
		name: string,
		state: string,
		onPromote?: () => void,
	): FakeForceJob {
		const job: FakeForceJob = {
			id,
			name,
			state,
			promote: async () => {
				this.promoted.push(id);
				job.state = "waiting";
				onPromote?.();
			},
			getState: async () => job.state,
		};
		this.jobs.set(id, job);
		return job;
	}

	entries = new Map<
		string,
		{ key: string; name: string; next: number; every: number }
	>();

	async getJobSchedulersCount() {
		return this.entries.size;
	}

	async getJobSchedulers() {
		return [...this.entries.values()];
	}

	async getJobScheduler(id: string) {
		return (
			this.entries.get(id) ??
			(this.schedulerNext !== undefined
				? { key: id, name: id, next: this.schedulerNext }
				: undefined)
		);
	}

	async getJob(id: string) {
		return this.jobs.get(id);
	}

	async getJobs(types: string[] = []) {
		return [...this.jobs.values()].filter((job) => types.includes(job.state));
	}

	asQueue(): SentinelQueue {
		return this as unknown as SentinelQueue;
	}
}

describe("forceRunBullmqScheduledWorker (WP4)", () => {
	const def: BullmqWorkerDefinition = {
		id: "test:force",
		lane: "standard",
		schedule: { type: "interval", seconds: 60 },
	};
	const queueFor = (queue: FakeForceQueue) => () => queue.asQueue();

	test("promotes a delayed next tick to run immediately, exactly once", async () => {
		const queue = new FakeForceQueue();
		queue.schedulerNext = 1_000;
		queue.addJob("repeat:test:force:1000", def.id, "delayed");

		const result = await forceRunBullmqScheduledWorker(def, {
			queueForLane: queueFor(queue),
		});

		expect(result.action).toBe("promoted");
		expect(result.waitedForActive).toBe(false);
		expect(queue.promoted).toEqual(["repeat:test:force:1000"]);
	});

	test("a waiting next tick is already-queued (no promote, no duplicate)", async () => {
		const queue = new FakeForceQueue();
		queue.schedulerNext = 1_000;
		queue.addJob("repeat:test:force:1000", def.id, "waiting");

		const result = await forceRunBullmqScheduledWorker(def, {
			queueForLane: queueFor(queue),
		});

		expect(result.action).toBe("already-queued");
		expect(queue.promoted).toEqual([]);
	});

	test("missing scheduler definition falls back to a deduped one-off", async () => {
		const queue = new FakeForceQueue();
		const enqueued: string[] = [];
		const result = await forceRunBullmqScheduledWorker(def, {
			queueForLane: queueFor(queue),
			enqueueForceOneOff: async (d) => {
				enqueued.push(d.id);
			},
		});

		expect(result.action).toBe("one-off-enqueued");
		expect(enqueued).toEqual([def.id]);
	});

	test("waits for the active cycle to finish, then promotes the next tick (no concurrent duplicate)", async () => {
		const queue = new FakeForceQueue();
		queue.schedulerNext = 2_000;
		const active = queue.addJob("repeat:test:force:1000", def.id, "active");
		let activeStateAtPromote: string | null = null;
		// (typed explicitly: assigned from the promote callback below)
		queue.addJob("repeat:test:force:2000", def.id, "delayed", () => {
			activeStateAtPromote = active.state;
		});
		setTimeout(() => {
			active.state = "completed";
			queue.jobs.delete(active.id);
		}, 30);

		const result = await forceRunBullmqScheduledWorker(def, {
			queueForLane: queueFor(queue),
			pollIntervalMs: 5,
			timeoutMs: 2_000,
		});

		expect(result.action).toBe("promoted");
		expect(result.waitedForActive).toBe(true);
		expect(queue.promoted).toEqual(["repeat:test:force:2000"]);
		expect(String(activeStateAtPromote)).toBe("completed");
	});

	test("times out when the active cycle never finishes", async () => {
		const queue = new FakeForceQueue();
		queue.schedulerNext = 2_000;
		queue.addJob("repeat:test:force:1000", def.id, "active");
		queue.addJob("repeat:test:force:2000", def.id, "delayed");

		await expect(
			forceRunBullmqScheduledWorker(def, {
				queueForLane: queueFor(queue),
				pollIntervalMs: 5,
				timeoutMs: 40,
			}),
		).rejects.toThrow("Timed out");
		expect(queue.promoted).toEqual([]);
	});
});

describe("previousSlotMs", () => {
	test("every workers: previous slot is next - every, once a tick has been scheduled", () => {
		expect(
			previousSlotMs(intervalDef, {
				next: 1_000_000,
				iterationCount: 3,
				every: 30_000,
			}),
		).toBe(970_000);
		expect(
			previousSlotMs(intervalDef, {
				next: 1_000_000,
				iterationCount: 1,
				every: 30_000,
			}),
		).toBeNull();
		expect(previousSlotMs(intervalDef, undefined)).toBeNull();
	});

	test("cron workers: previous slot is the prior pattern tick", () => {
		const next = Date.parse("2026-12-07T16:37:00.000Z");
		expect(previousSlotMs(cronDef, { next, iterationCount: 2 })).toBe(
			Date.parse("2026-12-07T15:37:00.000Z"),
		);
	});
});

describe("synthesizeBullmqWorkerStatuses + mergeBullmqScheduleTimes (G6)", () => {
	const nextMs = Date.parse("2026-12-07T16:37:00.000Z");
	const prevMs = Date.parse("2026-12-07T15:37:00.000Z");

	test("synthesizes next/last-scheduled and retained-failure state per worker", async () => {
		const standard = new FakeQueue();
		standard.seedMatching(cronDef, nextMs, 2);
		standard.failedJobs = [
			{ name: cronDef.id, failedReason: "older boom", finishedOn: 1_000 },
			{ name: cronDef.id, failedReason: "newest boom", finishedOn: 2_000 },
			{
				name: "stocks:engine",
				failedReason: "other worker",
				finishedOn: 3_000,
			},
		];
		const fast = new FakeQueue();

		const statuses = await synthesizeBullmqWorkerStatuses(
			[cronDef, intervalDef],
			{ queueForLane: fakeLanes({ standard, fast }) },
		);
		const cron = statuses.find((s) => s.worker === cronDef.id);
		expect(cron?.nextRunAt).toBe("2026-12-07T16:37:00.000Z");
		expect(cron?.lastScheduledAt).toBe("2026-12-07T15:37:00.000Z");
		expect(cron?.iterationCount).toBe(2);
		expect(cron?.retainedFailedCount).toBe(2);
		expect(cron?.lastError).toBe("newest boom");
		expect(cron?.lastFailureAt).toBe(new Date(2_000).toISOString());

		const interval = statuses.find((s) => s.worker === intervalDef.id);
		expect(interval?.nextRunAt).toBeNull();
		expect(interval?.lastScheduledAt).toBeNull();
		expect(interval?.retainedFailedCount).toBe(0);
	});

	test("merge replaces stale DB times for BullMQ workers only", async () => {
		const standard = new FakeQueue();
		standard.seedMatching(cronDef, nextMs, 2);
		const stale = new Date(0);
		const rows = [
			{ id: cronDef.id, lastRunAt: stale, nextRunAt: stale },
			{ id: "stocks:engine", lastRunAt: stale, nextRunAt: stale },
		];
		const merged = await mergeBullmqScheduleTimes(rows, [cronDef], {
			queueForLane: fakeLanes({ standard }),
		});
		expect(merged[0]?.nextRunAt?.getTime()).toBe(nextMs);
		expect(merged[0]?.lastRunAt?.getTime()).toBe(prevMs);
		expect(merged[1]).toBe(rows[1]);
	});

	test("merge reads unknown (null) when the scheduler definition is missing", async () => {
		const rows = [
			{ id: cronDef.id, lastRunAt: new Date(0), nextRunAt: new Date(0) },
		];
		const merged = await mergeBullmqScheduleTimes(rows, [cronDef], {
			queueForLane: fakeLanes({ standard: new FakeQueue() }),
		});
		expect(merged[0]?.nextRunAt).toBeNull();
		expect(merged[0]?.lastRunAt).toBeNull();
	});
});

describe("tiered (adaptive) workers", () => {
	const contractDef: BullmqWorkerDefinition = {
		id: "subversive:contract",
		lane: "fast",
		schedule: { type: "interval", seconds: 1 },
	};

	function seedTier(
		queue: FakeQueue,
		workerId: string,
		tier: number,
		next: number,
		iterationCount = 2,
	): void {
		const tpl = buildBullmqTierTemplate(workerId, tier);
		queue.seed({
			key: bullmqTierSchedulerId(workerId, tier),
			name: workerId,
			next,
			iterationCount,
			every: tier * 1000,
			template: { data: tpl.data, opts: tpl.opts },
		});
	}

	test("seeds the idle (largest) tier when none exists", async () => {
		const fast = new FakeQueue();
		const summary = await reconcileBullmqSchedulers([contractDef], {
			queueForLane: fakeLanes({ fast }),
			registeredWorkerIds: [contractDef.id],
		});
		expect(summary.created).toEqual([contractDef.id]);
		expect(fast.upserts.map((u) => u.id)).toEqual([
			"subversive:contract:tier:60",
		]);
	});

	test("keeps an existing active tier unchanged (no forced idle reset)", async () => {
		const fast = new FakeQueue();
		const now = Date.now();
		seedTier(fast, contractDef.id, 1, now + 60_000);
		const summary = await reconcileBullmqSchedulers([contractDef], {
			now,
			queueForLane: fakeLanes({ fast }),
			registeredWorkerIds: [contractDef.id],
		});
		expect(summary.unchanged).toEqual([contractDef.id]);
		expect(fast.upserts).toHaveLength(0);
	});

	test("duplicate tiers from a crashed switch: keeps soonest-next, removes the rest", async () => {
		const fast = new FakeQueue();
		const now = Date.now();
		seedTier(fast, contractDef.id, 60, now + 600_000);
		seedTier(fast, contractDef.id, 1, now + 1_000);
		const summary = await reconcileBullmqSchedulers([contractDef], {
			now,
			queueForLane: fakeLanes({ fast }),
			registeredWorkerIds: [contractDef.id],
		});
		expect(summary.unchanged).toEqual([contractDef.id]);
		expect(fast.removals).toEqual(["subversive:contract:tier:60"]);
	});

	test("removing tier schedulers when the worker is no longer desired", async () => {
		const fast = new FakeQueue();
		const now = Date.now();
		seedTier(fast, contractDef.id, 60, now + 60_000);
		seedTier(fast, contractDef.id, 1, now + 1_000);
		const summary = await reconcileBullmqSchedulers([], {
			now,
			queueForLane: fakeLanes({ fast }),
			registeredWorkerIds: [contractDef.id],
		});
		expect(summary.removed).toEqual([
			"subversive:contract:tier:60",
			"subversive:contract:tier:1",
		]);
	});

	test("synthesis reports the active tier", async () => {
		const fast = new FakeQueue();
		seedTier(fast, contractDef.id, 1, 1_000_000, 5);
		const [status] = await synthesizeBullmqWorkerStatuses([contractDef], {
			queueForLane: fakeLanes({ fast }),
		});
		expect(status?.activeTierSeconds).toBe(1);
		expect(status?.schedule).toEqual({ type: "interval", seconds: 1 });
		expect(status?.nextRunAt).toBe(new Date(1_000_000).toISOString());
		expect(status?.lastScheduledAt).toBe(new Date(999_000).toISOString());
	});

	test("force-run promotes the active tier's next job", async () => {
		const queue = new FakeForceQueue();
		queue.entries.set("subversive:contract:tier:60", {
			key: "subversive:contract:tier:60",
			name: contractDef.id,
			next: 2_000,
			every: 60_000,
		});
		queue.entries.set("subversive:contract:tier:1", {
			key: "subversive:contract:tier:1",
			name: contractDef.id,
			next: 1_000,
			every: 1_000,
		});
		queue.addJob(
			"repeat:subversive:contract:tier:1:1000",
			contractDef.id,
			"delayed",
		);

		const result = await forceRunBullmqScheduledWorker(contractDef, {
			queueForLane: () => queue.asQueue(),
		});

		expect(result.action).toBe("promoted");
		expect(queue.promoted).toEqual(["repeat:subversive:contract:tier:1:1000"]);
	});
});
