/**
 * BullMQ job-scheduler prototype for the scheduler-spof evaluation
 * (docs/scheduler-bullmq-job-schedulers.md).
 *
 * This is a measurement harness, NOT a migration: it never touches the
 * production lanes (`sentinel-fast|standard|slow`), never writes to
 * Postgres, and never imports a real worker handler. It upserts job
 * schedulers for three real fixed-cron workers' *patterns* (read from the
 * registry, so pattern drift fails loudly) onto disposable
 * `sentinel-proto-<runId>-*` queues with fake handlers, then measures:
 *
 *   A. pattern -> next-tick job id/delay, and re-upsert (scheduler restart)
 *      idempotence for the production patterns of stocks:accounting
 *      (plain every-5-minutes), stocks:daily_digest (skipBootRun),
 *      stocks:history (bootRun), plus bounty_finder's 6-field pattern.
 *   B. an every-second cron clone: ticks continue after the producer
 *      queue is closed, and ticks missed while the worker is down collapse
 *      to the single pending delayed job instead of a catch-up burst.
 *   C. an `every` clone whose handler outlives its cadence: the next
 *      iteration is already created when the current one is picked up, so
 *      cycles overlap (the runner serialises per worker).
 *   D. failure semantics: a processor returning `{ ok: false }` (what the
 *      production worker does) completes the BullMQ job — attempts/backoff
 *      never fire — while a throwing processor is retried by BullMQ.
 *   E. the conditional-bootstrap shape a `bootRun` worker would need:
 *      pattern-only upsert never runs at boot, so "no scheduler yet ->
 *      upsert + one delayed one-off under the `scheduled:<id>` dedupe id"
 *      is measured against a simulated producer restart.
 *
 * Run (local Redis over the unix socket only):
 *   REDIS_SOCKET_PATH=/tmp/redis.sock bun run \
 *     services/scheduler/src/scripts/bullmq-scheduler-prototype.ts
 *
 * The socket path is allowlisted (see `./prototype-redis-guard`): the
 * production socket (`/var/run/redis/redis.sock`) is refused even though
 * merely pointing `REDIS_SOCKET_PATH` at it would satisfy a presence check.
 *
 * Queues are obliterated in a finally block. The final line of output is
 * `PROTOTYPE_RESULT <json>` with every measured number the doc cites.
 */
import {
	createQueue,
	createWorker,
	type JobEnvelope,
	type SentinelQueue,
	type SentinelWorker,
} from "@sentinel/queue";

import { REGISTERED_WORKERS } from "../workers/registry";
import { isAllowedLocalRedisSocketPath } from "./prototype-redis-guard";

const runId = crypto.randomUUID().slice(0, 8);
const queueName = (phase: string) => `sentinel-proto-${runId}-${phase}`;

function envelope(name: string): JobEnvelope {
	return {
		name,
		correlationId: `prototype:${name}`,
		payload: {},
		enqueuedAt: Date.now(),
	};
}

async function waitFor(
	label: string,
	condition: () => boolean | Promise<boolean>,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await condition()) return;
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
		}
		await Bun.sleep(50);
	}
}

function schedulerNextMillis(jobId: string | undefined): number | null {
	if (!jobId) return null;
	const millis = Number(jobId.slice(jobId.lastIndexOf(":") + 1));
	return Number.isFinite(millis) ? millis : null;
}

const counts = async (queue: SentinelQueue) => {
	const raw = await queue.getJobCounts();
	return {
		waiting: raw.waiting ?? 0,
		active: raw.active ?? 0,
		delayed: raw.delayed ?? 0,
		completed: raw.completed ?? 0,
		failed: raw.failed ?? 0,
	};
};

async function main(): Promise<Record<string, unknown>> {
	// Allowlist, not mere presence: the production socket
	// (/var/run/redis/redis.sock) is a *set* REDIS_SOCKET_PATH in production
	// environments, and this harness obliterates its queues — pointing it
	// there would destroy sentinel-proto-* (and only its own) queues on the
	// production Redis. Only local disposable socket paths are accepted.
	if (!isAllowedLocalRedisSocketPath(process.env.REDIS_SOCKET_PATH)) {
		throw new Error(
			`Refusing to run: REDIS_SOCKET_PATH=${JSON.stringify(process.env.REDIS_SOCKET_PATH ?? null)} is not an allowlisted local socket path (expected a local socket under /tmp, $TMPDIR, or the working directory; this harness must never point at a production Redis).`,
		);
	}

	const queues: SentinelQueue[] = [];
	const workers: SentinelWorker[] = [];
	const openQueue = (phase: string): SentinelQueue => {
		const queue = createQueue(queueName(phase));
		queues.push(queue);
		return queue;
	};
	const openWorker = (
		phase: string,
		processor: Parameters<typeof createWorker>[0],
		concurrency?: number,
	): SentinelWorker => {
		const worker = createWorker(
			processor,
			queueName(phase),
			concurrency === undefined ? undefined : { concurrency },
		);
		workers.push(worker);
		return worker;
	};

	try {
		// ── Phase A: production patterns, producer-restart idempotence ──
		const byId = new Map(REGISTERED_WORKERS.map((w) => [w.id, w]));
		const phaseAIds = [
			"stocks:accounting",
			"stocks:daily_digest",
			"stocks:history",
			"subversive:bounty_finder",
		];
		const queueA = openQueue("a");
		const firstIds = new Map<string, string | undefined>();
		const phaseA: Record<string, unknown> = {};
		for (const id of phaseAIds) {
			const def = byId.get(id);
			if (!def || def.schedule.type !== "cron") {
				throw new Error(`Prototype phase A expected a cron worker, got ${id}`);
			}
			const job = await queueA.upsertJobScheduler(
				`proto:${id}`,
				{ pattern: def.schedule.pattern, tz: def.schedule.timezone },
				{
					name: id,
					data: envelope(id),
					opts: {
						attempts: 1,
						removeOnComplete: true,
						removeOnFail: { count: 100 },
					},
				},
			);
			firstIds.set(id, job.id);
			phaseA[id] = {
				pattern: def.schedule.pattern,
				jobId: job.id,
				delayMs: job.delay,
				nextMillis: schedulerNextMillis(job.id),
			};
		}
		// Simulated scheduler-process restart: upsert the same ids again.
		const reupsertSameJobId: Record<string, boolean> = {};
		for (const id of phaseAIds) {
			const def = byId.get(id);
			if (!def || def.schedule.type !== "cron") continue;
			const job = await queueA.upsertJobScheduler(
				`proto:${id}`,
				{ pattern: def.schedule.pattern, tz: def.schedule.timezone },
				{
					name: id,
					data: envelope(id),
					opts: {
						attempts: 1,
						removeOnComplete: true,
						removeOnFail: { count: 100 },
					},
				},
			);
			reupsertSameJobId[id] = job.id === firstIds.get(id);
			phaseA[id] = {
				...(phaseA[id] as Record<string, unknown>),
				reupsertSameJobId: job.id === firstIds.get(id),
			};
		}
		const afterReupsert = await counts(queueA);
		const schedulers = await queueA.getJobSchedulers();
		const resultA = {
			workers: phaseA,
			reupsertSameJobId,
			delayedJobsAfterReupsert: afterReupsert.delayed,
			schedulerCount: schedulers.length,
			schedulerNextMatchesJob: phaseAIds.every((id) => {
				const sched = schedulers.find((s) => s.key === `proto:${id}`);
				const entry = phaseA[id] as { nextMillis?: number } | undefined;
				return sched?.next === entry?.nextMillis;
			}),
		};

		// ── Phase B: every-second cron clone, producer-down, collapse ──
		const ticksB: number[] = [];
		const processorB = async () => {
			ticksB.push(Date.now());
			return { ok: true };
		};
		const queueB = openQueue("b");
		openWorker("b", processorB, 1);
		await queueB.upsertJobScheduler(
			"proto:accel",
			{ pattern: "* * * * * *", tz: "Etc/UTC" },
			{
				name: "proto:accel",
				data: envelope("proto:accel"),
				opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
			},
		);
		await waitFor("3 accel ticks", () => ticksB.length >= 3, 6_000);
		const ticksBeforeProducerClose = ticksB.length;
		await queueB.close();
		queues.splice(queues.indexOf(queueB), 1);
		await waitFor(
			"2 more ticks with producer closed",
			() => ticksB.length >= ticksBeforeProducerClose + 2,
			4_000,
		);
		const ticksWhileProducerClosed = ticksB.length - ticksBeforeProducerClose;
		// Worker down: the one already-created delayed job waits in Redis.
		const workerB = workers[workers.length - 1];
		if (!workerB) throw new Error("phase B worker missing");
		await workerB.close(true);
		workers.splice(workers.indexOf(workerB), 1);
		const ticksAtWorkerStop = ticksB.length;
		await Bun.sleep(3_200);
		const queueBInspect = openQueue("b");
		const pendingWhileWorkerDown = await counts(queueBInspect);
		const pendingTotal =
			pendingWhileWorkerDown.delayed + pendingWhileWorkerDown.waiting;
		const restartAt = Date.now();
		openWorker("b", processorB, 1);
		await waitFor(
			"post-restart tick",
			() => ticksB.length > ticksAtWorkerStop,
			3_000,
		);
		const firstPostRestartLatencyMs =
			(ticksB[ticksAtWorkerStop] ?? 0) - restartAt;
		const postRestartCountAtStop = ticksB.length;
		await Bun.sleep(2_500);
		const ticksInFirst2Point5sAfterRestart =
			ticksB.length - postRestartCountAtStop + 1;
		const resultB = {
			ticksBeforeProducerClose,
			ticksWhileProducerClosed,
			pendingJobsWhileWorkerDown3Point2s: pendingTotal,
			firstPostRestartLatencyMs,
			ticksInFirst2Point5sAfterRestart,
			totalTicks: ticksB.length,
		};

		// ── Phase C: handler longer than cadence overlaps ──
		let active = 0;
		let maxActive = 0;
		const startsC: number[] = [];
		const queueC = openQueue("c");
		openWorker(
			"c",
			async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				startsC.push(Date.now());
				await Bun.sleep(2_600);
				active--;
				return { ok: true };
			},
			2,
		);
		await queueC.upsertJobScheduler(
			"proto:overlap",
			{ every: 1_200 },
			{
				name: "proto:overlap",
				data: envelope("proto:overlap"),
				opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
			},
		);
		await waitFor("overlap (maxActive>=2)", () => maxActive >= 2, 6_000);
		const resultC = { starts: startsC.length, maxConcurrent: maxActive };

		// ── Phase D: ok:false return vs throw, attempts/backoff ──
		const callsD: Record<string, number> = {};
		const queueD = openQueue("d");
		openWorker(
			"d",
			async (job) => {
				callsD[job.name] = (callsD[job.name] ?? 0) + 1;
				if (job.name === "proto:fail-throw") {
					throw new Error("simulated handler failure");
				}
				return { ok: false, error: "simulated handler failure" };
			},
			1,
		);
		for (const name of ["proto:fail-return", "proto:fail-throw"]) {
			await queueD.upsertJobScheduler(
				name,
				{ every: 60_000 },
				{
					name,
					data: envelope(name),
					opts: {
						attempts: 3,
						backoff: { type: "exponential", delay: 200 },
						removeOnComplete: true,
						removeOnFail: { count: 100 },
					},
				},
			);
		}
		await waitFor(
			"throw-variant failed job retained",
			async () => (await counts(queueD)).failed >= 1,
			8_000,
		);
		await Bun.sleep(500);
		const failedJobs = await queueD.getJobs(["failed"]);
		const throwJob = failedJobs.find((j) => j.name === "proto:fail-throw");
		const countsD = await counts(queueD);
		const resultD = {
			returnVariantHandlerCalls: callsD["proto:fail-return"] ?? 0,
			throwVariantHandlerCalls: callsD["proto:fail-throw"] ?? 0,
			throwVariantAttemptsMade: throwJob?.attemptsMade ?? null,
			queueCounts: countsD,
			nextTickStillScheduled: (
				await Promise.all([
					queueD.getJobScheduler("proto:fail-return"),
					queueD.getJobScheduler("proto:fail-throw"),
				])
			).every((s) => typeof s?.next === "number" && s.next > Date.now()),
		};

		// ── Phase E: bootRun conditional bootstrap ──
		let bootstrapRuns = 0;
		const queueE = openQueue("e");
		openWorker(
			"e",
			async (job) => {
				if (job.name === "proto:history-boot") bootstrapRuns++;
				return { ok: true };
			},
			1,
		);
		const ensureBootstrapped = async (): Promise<boolean> => {
			const existing = await queueE.getJobScheduler("proto:history-boot");
			if (existing) {
				// Scheduler-restart path: pattern only, never a second boot run.
				await queueE.upsertJobScheduler(
					"proto:history-boot",
					{ pattern: "17 * * * *", tz: "Etc/UTC" },
					{
						name: "proto:history-boot",
						data: envelope("proto:history-boot"),
						opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
					},
				);
				return false;
			}
			await queueE.upsertJobScheduler(
				"proto:history-boot",
				{ pattern: "17 * * * *", tz: "Etc/UTC" },
				{
					name: "proto:history-boot",
					data: envelope("proto:history-boot"),
					opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
				},
			);
			await queueE.add("proto:history-boot", envelope("proto:history-boot"), {
				jobId: "scheduled:proto:history-boot",
				delay: 1_500,
				attempts: 1,
				removeOnComplete: true,
				removeOnFail: true,
			});
			return true;
		};
		const bootstrappedFirstBoot = await ensureBootstrapped();
		await waitFor("bootstrap run", () => bootstrapRuns >= 1, 5_000);
		const bootstrappedSecondBoot = await ensureBootstrapped();
		await Bun.sleep(2_000);
		const bootScheduler = await queueE.getJobScheduler("proto:history-boot");
		const resultE = {
			bootstrappedFirstBoot,
			bootstrappedSecondBoot,
			bootstrapRunsTotal: bootstrapRuns,
			patternNextIsFuture:
				typeof bootScheduler?.next === "number" &&
				bootScheduler.next > Date.now(),
			counts: await counts(queueE),
		};

		return {
			postgresWritesByPrototype: 0,
			phaseA,
			resultA,
			resultB,
			resultC,
			resultD,
			resultE,
		};
	} finally {
		await Promise.allSettled(workers.map((w) => w.close(true)));
		for (const queue of queues) {
			await Promise.allSettled([
				queue.obliterate({ force: true }).catch(() => {}),
			]);
			await Promise.allSettled([queue.close()]);
		}
	}
}

const result = await main();
console.log(`PROTOTYPE_RESULT ${JSON.stringify(result)}`);
process.exit(0);
