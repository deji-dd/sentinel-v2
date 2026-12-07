import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import {
	createQueue,
	createWorker,
	ensureBullmqWorkerTier,
	isSchedulerOriginJob,
	type SentinelQueue,
	type SentinelWorker,
} from "@sentinel/queue";

import { runQueuedJobHandler } from "../../worker/src/job-processor";
import {
	type BullmqWorkerDefinition,
	forceRunBullmqScheduledWorker,
	reconcileBullmqSchedulers,
	synthesizeBullmqWorkerStatuses,
} from "../src/lib/bullmq-schedulers";

// Local-only integration (mirrors packages/queue/tests/redis-integration):
// runs when the dev Redis socket is present, skipped in CI without one.
const integrationTest = existsSync("/tmp/redis.sock") ? test : test.skip;

async function withRedisSocket<T>(fn: () => Promise<T>): Promise<T> {
	const previousSocket = process.env.REDIS_SOCKET_PATH;
	const previousPassword = process.env.REDIS_PASSWORD;
	process.env.REDIS_SOCKET_PATH = "/tmp/redis.sock";
	delete process.env.REDIS_PASSWORD;
	try {
		return await fn();
	} finally {
		if (previousSocket === undefined) delete process.env.REDIS_SOCKET_PATH;
		else process.env.REDIS_SOCKET_PATH = previousSocket;
		if (previousPassword === undefined) delete process.env.REDIS_PASSWORD;
		else process.env.REDIS_PASSWORD = previousPassword;
	}
}

async function waitFor(
	condition: () => boolean | Promise<boolean>,
	timeoutMs: number,
	label: string,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await condition()) return;
		if (Date.now() > deadline)
			throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

integrationTest(
	"template-shaped job retries via BullMQ attempts and lands retained-failed (Phase D rerun)",
	async () => {
		await withRedisSocket(async () => {
			const queueName = `sentinel-wp3-phase-d-${crypto.randomUUID()}`;
			const def: BullmqWorkerDefinition = {
				id: "test:wp3-fail",
				lane: "standard",
				schedule: { type: "interval", seconds: 60 },
				retryPolicy: { maxRetries: 2, initialBackoffMs: 50 },
			};
			let handlerCalls = 0;
			let queue: SentinelQueue | undefined;
			let worker: SentinelWorker | undefined;
			try {
				queue = createQueue(queueName);
				worker = createWorker(
					async (job) =>
						runQueuedJobHandler({
							name: job.name,
							deadlineAt: job.data.deadlineAt,
							processedOn: job.processedOn,
							correlationId: job.data.correlationId || String(job.id),
							schedulerOrigin: isSchedulerOriginJob(job),
							payload: job.data.payload,
							handler: async () => {
								handlerCalls++;
								throw new Error("simulated handler failure");
							},
						}),
					queueName,
					{ concurrency: 1 },
				);
				const summary = await reconcileBullmqSchedulers([def], {
					queueForLane: () => queue as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(summary.created).toEqual([def.id]);

				await waitFor(() => handlerCalls >= 3, 10_000, "3 attempts");
				await waitFor(
					async () =>
						(await (queue as SentinelQueue).getJobs(["failed"])).length >= 1,
					5_000,
					"retained failed job",
				);
				// attempts = maxRetries(2) + 1, and no second tick interferes
				// (60s cadence): exactly 3 handler calls.
				expect(handlerCalls).toBe(3);
				const [failedJob] = await (queue as SentinelQueue).getJobs(["failed"]);
				expect(failedJob?.attemptsMade).toBe(3);
				// The next iteration is still scheduled despite the failure.
				const scheduler = await (queue as SentinelQueue).getJobScheduler(
					def.id,
				);
				expect(scheduler?.next).toBeGreaterThan(Date.now());
			} finally {
				await worker?.close().catch(() => {});
				await queue?.obliterate({ force: true }).catch(() => {});
				await queue?.close().catch(() => {});
			}
		});
	},
	20_000,
);

integrationTest(
	"ticks continue without the producer, overdue tick survives reconcile (G4), removal stops ticks (G9)",
	async () => {
		await withRedisSocket(async () => {
			const queueName = `sentinel-wp3-g4-${crypto.randomUUID()}`;
			const def: BullmqWorkerDefinition = {
				id: "test:wp3-ticks",
				lane: "standard",
				schedule: { type: "interval", seconds: 1 },
			};
			let tickCount = 0;
			let producer: SentinelQueue | undefined;
			let producer2: SentinelQueue | undefined;
			let worker: SentinelWorker | undefined;
			const processor: Parameters<typeof createWorker>[0] = async (job) =>
				runQueuedJobHandler({
					name: job.name,
					deadlineAt: job.data.deadlineAt,
					processedOn: job.processedOn,
					correlationId: job.data.correlationId || String(job.id),
					schedulerOrigin: isSchedulerOriginJob(job),
					payload: job.data.payload,
					handler: async () => {
						tickCount++;
					},
				});
			try {
				producer = createQueue(queueName);
				worker = createWorker(processor, queueName, { concurrency: 1 });
				const created = await reconcileBullmqSchedulers([def], {
					queueForLane: () => producer as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(created.created).toEqual([def.id]);
				await waitFor(() => tickCount >= 2, 6_000, "initial ticks");

				// Producer independence: closing the producer queue (the
				// scheduler process gone) does not stop ticks.
				const beforeProducerClose = tickCount;
				await producer.close();
				await waitFor(
					() => tickCount >= beforeProducerClose + 2,
					5_000,
					"ticks after producer close",
				);

				// Worker down: the next tick matures and sits overdue.
				await worker.close();
				await sleep(2_300);

				// Producer restart reconcile must preserve the overdue tick.
				producer2 = createQueue(queueName);
				const preserved = await reconcileBullmqSchedulers([def], {
					queueForLane: () => producer2 as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(preserved.preservedOverdue).toEqual([def.id]);
				expect(preserved.updated).toEqual([]);
				expect(preserved.created).toEqual([]);

				// Worker returns: exactly the late tick runs, then scheduled
				// slots resume without a catch-up burst.
				const beforeReturn = tickCount;
				worker = createWorker(processor, queueName, { concurrency: 1 });
				await waitFor(() => tickCount > beforeReturn, 4_000, "late tick");
				const afterLateTick = tickCount;
				await sleep(2_100);
				expect(tickCount - afterLateTick).toBeLessThanOrEqual(3);
				expect(tickCount).toBeGreaterThan(beforeReturn);

				// G9: removing the definition stops future ticks entirely.
				const removed = await reconcileBullmqSchedulers([], {
					queueForLane: () => producer2 as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(removed.removed).toEqual([def.id]);
				const afterRemoval = tickCount;
				await sleep(2_300);
				expect(tickCount).toBe(afterRemoval);
			} finally {
				await worker?.close().catch(() => {});
				await producer2?.obliterate({ force: true }).catch(() => {});
				await producer2?.close().catch(() => {});
				await producer?.close().catch(() => {});
			}
		});
	},
	30_000,
);

integrationTest(
	"force-run promotes the next scheduled tick to run immediately, exactly once (WP4)",
	async () => {
		await withRedisSocket(async () => {
			const queueName = `sentinel-wp4-force-${crypto.randomUUID()}`;
			const def: BullmqWorkerDefinition = {
				id: "test:wp4-force",
				lane: "standard",
				schedule: { type: "interval", seconds: 60 },
			};
			let tickCount = 0;
			let queue: SentinelQueue | undefined;
			let worker: SentinelWorker | undefined;
			try {
				queue = createQueue(queueName);
				worker = createWorker(
					async (job) =>
						runQueuedJobHandler({
							name: job.name,
							deadlineAt: job.data.deadlineAt,
							processedOn: job.processedOn,
							correlationId: job.data.correlationId || String(job.id),
							schedulerOrigin: isSchedulerOriginJob(job),
							payload: job.data.payload,
							handler: async () => {
								tickCount++;
							},
						}),
					queueName,
					{ concurrency: 1 },
				);
				const created = await reconcileBullmqSchedulers([def], {
					queueForLane: () => queue as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(created.created).toEqual([def.id]);
				// The first every-job fires immediately at upsert.
				await waitFor(() => tickCount >= 1, 5_000, "first tick");
				await sleep(300);

				const forced = await forceRunBullmqScheduledWorker(def, {
					queueForLane: () => queue as SentinelQueue,
				});
				expect(forced.action).toBe("promoted");

				await waitFor(() => tickCount >= 2, 4_000, "promoted tick");
				await sleep(700);
				// Exactly one extra run: the promoted tick, no duplicate
				// (the following scheduled slot is 60s out).
				expect(tickCount).toBe(2);
			} finally {
				await worker?.close().catch(() => {});
				await queue?.obliterate({ force: true }).catch(() => {});
				await queue?.close().catch(() => {});
			}
		});
	},
	20_000,
);

integrationTest(
	"synthesized status reports the live next slot and previous scheduled slot (G6)",
	async () => {
		await withRedisSocket(async () => {
			const queueName = `sentinel-wp4-g6-${crypto.randomUUID()}`;
			const def: BullmqWorkerDefinition = {
				id: "test:wp4-g6",
				lane: "standard",
				schedule: { type: "interval", seconds: 60 },
			};
			let tickCount = 0;
			let queue: SentinelQueue | undefined;
			let worker: SentinelWorker | undefined;
			try {
				queue = createQueue(queueName);
				worker = createWorker(
					async (job) =>
						runQueuedJobHandler({
							name: job.name,
							deadlineAt: job.data.deadlineAt,
							processedOn: job.processedOn,
							correlationId: job.data.correlationId || String(job.id),
							schedulerOrigin: isSchedulerOriginJob(job),
							payload: job.data.payload,
							handler: async () => {
								tickCount++;
							},
						}),
					queueName,
					{ concurrency: 1 },
				);
				await reconcileBullmqSchedulers([def], {
					queueForLane: () => queue as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				await waitFor(() => tickCount >= 1, 5_000, "first tick");

				const [status] = await synthesizeBullmqWorkerStatuses([def], {
					queueForLane: () => queue as SentinelQueue,
				});
				expect(status?.worker).toBe(def.id);
				const nextMs = status?.nextRunAt ? Date.parse(status.nextRunAt) : NaN;
				expect(Number.isFinite(nextMs)).toBe(true);
				expect(nextMs).toBeGreaterThan(Date.now());
				// Previous scheduled slot is exactly one interval back.
				expect(status?.lastScheduledAt).toBe(
					new Date(nextMs - 60_000).toISOString(),
				);
				expect(status?.iterationCount ?? 0).toBeGreaterThanOrEqual(2);
				expect(status?.retainedFailedCount).toBe(0);
			} finally {
				await worker?.close().catch(() => {});
				await queue?.obliterate({ force: true }).catch(() => {});
				await queue?.close().catch(() => {});
			}
		});
	},
	20_000,
);

integrationTest(
	"bootRun worker gets exactly one delayed bootstrap run when its scheduler is created (WP3.1)",
	async () => {
		await withRedisSocket(async () => {
			const queueName = `sentinel-wp31-boot-${crypto.randomUUID()}`;
			const def: BullmqWorkerDefinition = {
				id: "test:wp31-boot",
				lane: "standard",
				// Pattern next tick is tomorrow 03:17 — any immediate run
				// can only be the bootstrap one-off.
				schedule: {
					type: "cron",
					pattern: "17 3 * * *",
					timezone: "Etc/UTC",
				},
				bootRun: true,
				minInitialDelayMs: 100,
			};
			let tickCount = 0;
			let queue: SentinelQueue | undefined;
			let worker: SentinelWorker | undefined;
			try {
				queue = createQueue(queueName);
				worker = createWorker(
					async (job) =>
						runQueuedJobHandler({
							name: job.name,
							deadlineAt: job.data.deadlineAt,
							processedOn: job.processedOn,
							correlationId: job.data.correlationId || String(job.id),
							schedulerOrigin: isSchedulerOriginJob(job),
							payload: job.data.payload,
							handler: async () => {
								tickCount++;
							},
						}),
					queueName,
					{ concurrency: 1 },
				);
				const created = await reconcileBullmqSchedulers([def], {
					queueForLane: () => queue as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(created.created).toEqual([def.id]);
				expect(created.bootstrapped).toEqual([def.id]);

				await waitFor(() => tickCount >= 1, 5_000, "bootstrap tick");
				await sleep(600);
				expect(tickCount).toBe(1);

				// Reconcile again (scheduler exists): no second bootstrap.
				const again = await reconcileBullmqSchedulers([def], {
					queueForLane: () => queue as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(again.bootstrapped).toEqual([]);
				await sleep(400);
				expect(tickCount).toBe(1);
			} finally {
				await worker?.close().catch(() => {});
				await queue?.obliterate({ force: true }).catch(() => {});
				await queue?.close().catch(() => {});
			}
		});
	},
	20_000,
);

integrationTest(
	"tiered worker seeds the idle tier, then ensureTier switches it live (adaptive wave)",
	async () => {
		await withRedisSocket(async () => {
			const queueName = `sentinel-wp-adaptive-${crypto.randomUUID()}`;
			const def: BullmqWorkerDefinition = {
				id: "subversive:contract",
				lane: "fast",
				schedule: { type: "interval", seconds: 60 },
			};
			let tickCount = 0;
			let queue: SentinelQueue | undefined;
			let worker: SentinelWorker | undefined;
			try {
				queue = createQueue(queueName);
				worker = createWorker(
					async (job) =>
						runQueuedJobHandler({
							name: job.name,
							deadlineAt: job.data.deadlineAt,
							processedOn: job.processedOn,
							correlationId: job.data.correlationId || String(job.id),
							schedulerOrigin: isSchedulerOriginJob(job),
							payload: job.data.payload,
							handler: async () => {
								tickCount++;
							},
						}),
					queueName,
					{ concurrency: 1 },
				);
				const created = await reconcileBullmqSchedulers([def], {
					queueForLane: () => queue as SentinelQueue,
					registeredWorkerIds: [def.id],
				});
				expect(created.created).toEqual([def.id]);
				const seeded = await (queue as SentinelQueue).getJobScheduler(
					"subversive:contract:tier:60",
				);
				expect(seeded?.next).toBeGreaterThan(Date.now());
				expect(
					await (queue as SentinelQueue).getJobScheduler(
						"subversive:contract:tier:1",
					),
				).toBeUndefined();
				// The seeded every-tier fires its first job immediately.
				await waitFor(() => tickCount >= 1, 5_000, "seed tick");

				// Switch to the 1s tier (what the worker hook does with a
				// handler-returned +1000ms epoch): old tier removed, new
				// tier ticking.
				const switched = await ensureBullmqWorkerTier(
					"subversive:contract",
					1_000,
					{ queueForLane: () => queue as SentinelQueue },
				);
				expect(switched).toMatchObject({
					activeTierSeconds: 1,
					changed: true,
				});
				expect(
					await (queue as SentinelQueue).getJobScheduler(
						"subversive:contract:tier:60",
					),
				).toBeUndefined();
				const before = tickCount;
				await waitFor(() => tickCount >= before + 2, 4_000, "tier-1 ticks");
			} finally {
				await worker?.close().catch(() => {});
				await queue?.obliterate({ force: true }).catch(() => {});
				await queue?.close().catch(() => {});
			}
		});
	},
	20_000,
);
