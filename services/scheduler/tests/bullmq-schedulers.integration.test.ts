import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import {
	createQueue,
	createWorker,
	isSchedulerOriginJob,
	type SentinelQueue,
	type SentinelWorker,
} from "@sentinel/queue";

import { runQueuedJobHandler } from "../../worker/src/job-processor";
import {
	type BullmqWorkerDefinition,
	reconcileBullmqSchedulers,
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
