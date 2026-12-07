import { afterEach, describe, expect, test } from "bun:test";

import type { JobLane, SentinelQueue } from "@sentinel/queue";

import {
	buildTemplate,
	type BullmqWorkerDefinition,
	getBullmqSchedulerStatus,
	type JobSchedulerJsonLike,
	reconcileBullmqSchedulers,
	resetBullmqSchedulerStatusForTests,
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
	upserts: UpsertCall[] = [];
	removals: string[] = [];
	failUpsertFor: string | null = null;

	seed(entry: JobSchedulerJsonLike): void {
		this.schedulers.set(entry.id ?? entry.key, entry);
	}

	seedMatching(def: BullmqWorkerDefinition, next: number): void {
		const template = buildTemplate(def);
		const entry: JobSchedulerJsonLike = {
			key: def.id,
			name: template.name,
			next,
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
			"stocks:ml",
			"stocks:ml_health",
		]);
		expect(isBullmqScheduledWorker("stocks:ml_health")).toBe(true);
		expect(isBullmqScheduledWorker("stocks:engine")).toBe(false);
		expect(isBullmqScheduledWorker("no:such_worker")).toBe(false);
	});

	test("DISABLED_WORKERS excludes a flagged worker", () => {
		const orig = process.env.DISABLED_WORKERS;
		try {
			process.env.DISABLED_WORKERS = "stocks:ml_health";
			expect(isBullmqScheduledWorker("stocks:ml_health")).toBe(false);
			expect(getBullmqScheduledWorkers().map((w) => w.id)).toEqual([
				"stocks:ml",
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
