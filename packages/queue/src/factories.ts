import { Logger, runWithLogContext } from "@sentinel/logger";
import { type Job, type Processor, Queue, QueueEvents, Worker } from "bullmq";
import Redis from "ioredis";

import { getRedisConnectionOptions } from "./connection";
import {
	JOB_LANE_CONCURRENCY,
	JOB_LANE_QUEUE_NAMES,
	type JobLane,
	QUEUE_PREFIX,
	STANDARD_QUEUE_NAME,
} from "./constants";
import { createJobEnvelope, type JobEnvelope, type JobResult } from "./types";

export type SentinelJobData = JobEnvelope;
export type SentinelJobResult = JobResult;

export type SentinelQueue = Queue<JobEnvelope, JobResult, string>;
export type SentinelWorker = Worker<JobEnvelope, JobResult, string>;

/** Minimal shape of a BullMQ component that can report backend errors. */
export interface QueueErrorEmitter {
	on(event: "error", listener: (error: Error) => void): unknown;
}

/** Shared logger for backend (Redis) errors on queue components. */
const queueLogger = new Logger("Queue");

/**
 * Attach the backend-error handler every BullMQ component needs at
 * construction. BullMQ re-emits Redis connection failures as an `error`
 * event on the Queue, Worker and QueueEvents instances themselves, and an
 * `error` event with no listener is an uncaught exception — a Redis outage
 * would then crash the very health/producer paths meant to report it.
 * Logging here keeps the component alive (BullMQ/ioredis reconnect) while
 * making the outage visible.
 *
 * This is the *single* log line for a backend error: it goes through the
 * `Logger`, so it honours `LOG_FORMAT=json` and any active ALS log context
 * instead of bypassing both with a raw `console.error`. Callers must NOT
 * attach their own `error` listener for the same component — that double-
 * logs every Redis failure. (Job-failure `failed` listeners are a
 * different signal and stay with the owning service.)
 */
export function attachQueueErrorHandler(
	emitter: QueueErrorEmitter,
	kind: "Queue" | "QueueEvents" | "Worker",
	name: string,
	logger: { error(message: string, error?: unknown): void } = queueLogger,
): void {
	emitter.on("error", (error) => {
		logger.error(`[queue] ${kind} "${name}" Redis error:`, error);
	});
}

/** Create a producer side queue. No connection is opened until this is called. */
export function createQueue(name: string = STANDARD_QUEUE_NAME): SentinelQueue {
	const queue = new Queue<JobEnvelope, JobResult, string>(name, {
		connection: getRedisConnectionOptions(),
		prefix: QUEUE_PREFIX,
		defaultJobOptions: {
			removeOnComplete: { count: 100 },
			removeOnFail: { count: 100 },
		},
	});
	attachQueueErrorHandler(queue, "Queue", name);
	return queue;
}

const laneQueues = new Map<JobLane, SentinelQueue>();

/** Create a fresh (non-shared) producer queue for a lane. */
export function createLaneQueue(lane: JobLane): SentinelQueue {
	return createQueue(JOB_LANE_QUEUE_NAMES[lane]);
}

/**
 * Shared producer queue for a lane. Created lazily so importing this
 * package never opens a Redis connection; callers/tests that opened one
 * can release the lane queues with `await closeLaneQueues()`.
 */
export function getLaneQueue(lane: JobLane): SentinelQueue {
	let queue = laneQueues.get(lane);
	if (!queue) {
		queue = createLaneQueue(lane);
		laneQueues.set(lane, queue);
	}
	return queue;
}

/** Shared producer queue for the fast lane. */
export function getFastQueue(): SentinelQueue {
	return getLaneQueue("fast");
}

/** Shared producer queue for the standard lane. */
export function getStandardQueue(): SentinelQueue {
	return getLaneQueue("standard");
}

/** Shared producer queue for the slow lane (long sweeps, rebuilds, retrains). */
export function getSlowQueue(): SentinelQueue {
	return getLaneQueue("slow");
}

/**
 * The BullMQ job ID a deduped one-off publishes under.
 *
 * The ID is stable for a given dedupe key: while a one-off with this ID
 * is waiting or active, re-adding it returns the existing job instead of
 * creating a duplicate. {@link enqueueOneOffJob} removes the job on
 * completion and on failure, which frees the ID immediately, so a later
 * trigger after the job finishes always publishes a fresh job.
 */
export function oneOffJobId(dedupeId: string): string {
	// Dash-encoded like `scheduledJobId` (executors.ts): BullMQ rejects
	// custom IDs containing ":" unless they split into exactly 3 parts,
	// so `oneoff:<dedupeId>` (2 parts) threw on every enqueue.
	return `oneoff-${dedupeId.replaceAll(":", "-")}`;
}

export type EnqueueOneOffJobOptions = {
	/**
	 * Dedupe key for this one-off. The job publishes under
	 * `oneOffJobId(dedupeId)`; when omitted the job name itself is the
	 * dedupe key, so at most one instance of the named job is ever
	 * waiting/active at a time.
	 */
	dedupeId?: string;
	/**
	 * Correlation ID stamped on the envelope. Defaults to a fresh UUID
	 * per enqueue; pass an existing ID when the caller already tracks
	 * the request by one (e.g. bulk verification's `requestId`).
	 */
	correlationId?: string;
	/**
	 * Delay before the job becomes available, in ms (BullMQ `delay`).
	 * Used by the scheduler's bootRun bootstrap (WP3.1): a one-off
	 * delayed by the worker's `minInitialDelayMs` so a migrated
	 * bootRun worker fires once shortly after its scheduler definition
	 * is first created, mirroring the runner's boot behaviour.
	 */
	delayMs?: number;
	/** Override the producer factory (used by tests to inject a fake queue). */
	createQueue?: (lane: JobLane) => SentinelQueue;
};

/** Alias following the `*EnqueueOptions` naming of the event queues. */
export type OneOffJobEnqueueOptions = EnqueueOneOffJobOptions;

function queueForLane(lane: JobLane): SentinelQueue {
	switch (lane) {
		case "fast":
			return getFastQueue();
		case "standard":
			return getStandardQueue();
		case "slow":
			return getSlowQueue();
	}
}

/**
 * Enqueue a one-off job on a lane, deduped by {@link oneOffJobId}.
 *
 * This is the shared form of the former per-callsite slow-lane pattern
 * (ledger rebuilds in the API service, bulk verification in the bot):
 * the envelope is `{ name, correlationId, payload, enqueuedAt }`, the
 * job publishes under a deterministic ID derived from `dedupeId` (or
 * the job name), and `attempts: 1` with `removeOnComplete` /
 * `removeOnFail` set means a duplicate trigger while the job is
 * waiting/active collapses onto it — no retries behind the caller's
 * back — while the ID frees as soon as the job finishes so the next
 * trigger runs again. The queue-level `{ count: 100 }` retention from
 * {@link createQueue} must not apply here, or a retained completed job
 * would swallow every subsequent trigger.
 */
export async function enqueueOneOffJob<TPayload = unknown>(
	lane: JobLane,
	name: string,
	payload: TPayload,
	options: EnqueueOneOffJobOptions = {},
) {
	const queue = options.createQueue
		? options.createQueue(lane)
		: queueForLane(lane);
	return await queue.add(
		name,
		createJobEnvelope(name, payload, {
			correlationId: options.correlationId,
		}),
		{
			jobId: oneOffJobId(options.dedupeId ?? name),
			attempts: 1,
			removeOnComplete: true,
			removeOnFail: true,
			...(options.delayMs !== undefined ? { delay: options.delayMs } : {}),
		},
	);
}

/**
 * Redis key for a worker's armed force-run flag. The flag replaced the
 * `worker_schedules.force_run` DB column when that table was retired:
 * the scheduler-event consumer arms it (`armWorkerForceRun`), and a
 * handler-side gate (recruitment's paused-scan bypass) atomically
 * consumes-and-clears it (`consumeWorkerForceRun`, GETDEL).
 */
export function workerForceRunKey(workerId: string): string {
	return `${QUEUE_PREFIX}:worker-force-run:${workerId}`;
}

let forceRunClient: Redis | null = null;

function getForceRunClient(): Redis {
	forceRunClient ??= (() => {
		const client = new Redis(getRedisConnectionOptions());
		// Same rule as the BullMQ components: a Redis `error` event with
		// no listener is an uncaught exception.
		client.on("error", (error) => {
			queueLogger.error("[queue] worker-force-run Redis error:", error);
		});
		lazyQueueClosers.add(async () => {
			await client.quit().catch(() => {});
			if (forceRunClient === client) forceRunClient = null;
		});
		return client;
	})();
	return forceRunClient;
}

/** Arms a worker's force-run flag (7-day TTL safety bound). */
export async function armWorkerForceRun(workerId: string): Promise<void> {
	await getForceRunClient().set(
		workerForceRunKey(workerId),
		"1",
		"EX",
		604_800,
	);
}

/** Atomically reads and clears a worker's force-run flag. */
export async function consumeWorkerForceRun(
	workerId: string,
): Promise<boolean> {
	const value = await getForceRunClient().getdel(workerForceRunKey(workerId));
	return value !== null;
}

/** Release every lazily opened lane producer queue (shutdown paths). */
export async function closeLaneQueues(): Promise<void> {
	await Promise.allSettled([...laneQueues.values()].map((q) => q.close()));
	laneQueues.clear();
}

/**
 * Create a consumer side worker. `processor` is required by BullMQ; callers
 * that intentionally handle nothing pass a processor that rejects unknown jobs.
 *
 * Every job run executes under `runWithLogContext` carrying the envelope's
 * `job` name and `correlationId` (falling back to the BullMQ job id), so log
 * lines emitted anywhere inside a consumer — bot-events, bot-RPC,
 * worker-RPC, the generic event queues, and the lane workers — tie back to
 * the exact enqueue that produced them. This is the single choke point for
 * all consumers; the worker lane path additionally wraps in its job
 * processor, which merges the same values idempotently.
 */
export function createWorker(
	processor: Processor<JobEnvelope, JobResult, string>,
	name: string = STANDARD_QUEUE_NAME,
	options?: { concurrency?: number },
): SentinelWorker {
	const processorWithLogContext: Processor<JobEnvelope, JobResult, string> = (
		job,
		token,
	) =>
		runWithLogContext(
			{
				job: job.name,
				// `||` not `??`: BullMQ job-scheduler templates carry an
				// empty correlationId (frozen at upsert time), and each tick
				// must log under its own repeat job id instead.
				correlationId: job.data?.correlationId || String(job.id),
			},
			() => processor(job, token),
		);
	const worker = new Worker<JobEnvelope, JobResult, string>(
		name,
		processorWithLogContext,
		{
			connection: getRedisConnectionOptions(),
			prefix: QUEUE_PREFIX,
			...(options?.concurrency !== undefined
				? { concurrency: options.concurrency }
				: {}),
		},
	);
	attachQueueErrorHandler(worker, "Worker", name);
	return worker;
}

export interface QueueJobTimingLogger {
	debug(message: string, ...meta: unknown[]): void;
	warn(message: string, ...meta: unknown[]): void;
}

export interface QueueJobTimingOptions {
	/** Queue name included in every timing line. */
	queueName: string;
	/** Warn when a job waited this long for a worker slot. */
	slowWaitMs?: number;
	/** Warn when a job's handler ran this long. */
	slowRunMs?: number;
}

export const QUEUE_SLOW_WAIT_LOG_MS = 2_000;
export const QUEUE_SLOW_RUN_LOG_MS = 5_000;

/**
 * Log every completed job's queue wait (time from enqueue to a worker
 * picking it up) and handler run time. Fast jobs are debug-only; a job
 * that waited or ran past its threshold logs a warning. This is the signal
 * that exposes a single-concurrency consumer being starved by one slow
 * neighbour, which otherwise looks like an inexplicably delayed Discord
 * edit with no timing visible anywhere.
 */
export function attachQueueJobTimingLogger(
	worker: SentinelWorker,
	logger: QueueJobTimingLogger,
	options: QueueJobTimingOptions,
): void {
	const slowWaitMs = options.slowWaitMs ?? QUEUE_SLOW_WAIT_LOG_MS;
	const slowRunMs = options.slowRunMs ?? QUEUE_SLOW_RUN_LOG_MS;

	worker.on("completed", (job) => {
		const startedAt = job.processedOn ?? job.timestamp;
		const waitMs = Math.max(0, startedAt - job.timestamp);
		const runMs = Math.max(0, (job.finishedOn ?? Date.now()) - startedAt);
		const detail = `${options.queueName} job ${job.name} (${job.id ?? "no-id"}) wait=${waitMs}ms run=${runMs}ms`;

		if (waitMs >= slowWaitMs || runMs >= slowRunMs) {
			logger.warn(`Slow queue job: ${detail}`);
			return;
		}
		logger.debug(detail);
	});
}

/**
 * Create the consumer side worker for one lane, with that lane's
 * concurrency bound (fast 4 / standard 4 / slow 1). Lanes are separate
 * BullMQ queues, so a long job on one lane can never occupy a slot a
 * fast-loop job needs on another.
 */
export function createLaneWorker(
	processor: Processor<JobEnvelope, JobResult, string>,
	lane: JobLane,
): SentinelWorker {
	return createWorker(processor, JOB_LANE_QUEUE_NAMES[lane], {
		concurrency: JOB_LANE_CONCURRENCY[lane],
	});
}

/** Create the event stream used to observe jobs on a queue. */
export function createQueueEvents(
	name: string = STANDARD_QUEUE_NAME,
): QueueEvents {
	const queueEvents = new QueueEvents(name, {
		connection: getRedisConnectionOptions(),
		prefix: QUEUE_PREFIX,
	});
	attachQueueErrorHandler(queueEvents, "QueueEvents", name);
	return queueEvents;
}

/** Create the event stream used to observe jobs on one lane. */
export function createLaneQueueEvents(lane: JobLane): QueueEvents {
	return createQueueEvents(JOB_LANE_QUEUE_NAMES[lane]);
}

export type EventQueueEnqueueOptions = {
	/** Override the producer factory (used by tests to inject a fake queue). */
	createQueue?: () => SentinelQueue;
};

export type LazyEventQueueOptions = {
	/**
	 * Retention for completed jobs. Defaults to removing them immediately;
	 * queues carrying durable deliveries may keep a bounded history instead.
	 */
	removeOnComplete?: boolean | { count: number; age?: number };
	/**
	 * Retention for failed jobs. Defaults to removing them immediately
	 * (the ephemeral/latest-wins queues); durable queues retain a bounded
	 * failed set (the last `count` failures) so a lost delivery stays
	 * inspectable and retryable instead of vanishing.
	 */
	removeOnFail?: boolean | { count: number; age?: number };
};

/**
 * Closers for every lazy queue created through {@link createLazyEventQueue}
 * (and its {@link createLazyQueue} alias), so `closeAllQueues` can release
 * every lazily opened producer/events connection in the process at
 * shutdown regardless of which module opened it.
 */
const lazyQueueClosers = new Set<() => Promise<void>>();

export function createLazyEventQueue(
	queueName: string,
	queueOptions: LazyEventQueueOptions = {},
) {
	let queue: SentinelQueue | null = null;
	let queueEvents: QueueEvents | null = null;
	// Both factories attach a Redis `error` handler at construction, so the
	// lazy producer/event-stream singletons are covered too.
	const getQueue = (): SentinelQueue => (queue ??= createQueue(queueName));
	const getQueueEvents = (): QueueEvents =>
		(queueEvents ??= createQueueEvents(queueName));
	async function enqueue<TData = unknown>(
		action: string,
		data: TData,
		correlationId?: string,
		options?: EventQueueEnqueueOptions,
	) {
		const envelope = createJobEnvelope(action, data, { correlationId });
		const q = options?.createQueue ? options.createQueue() : getQueue();
		return await q.add(action, envelope, {
			jobId: envelope.correlationId,
			attempts: 1,
			removeOnComplete: queueOptions.removeOnComplete ?? true,
			removeOnFail: queueOptions.removeOnFail ?? true,
		});
	}
	function createEventWorker(
		processor: (
			job: Job<JobEnvelope, JobResult, string>,
		) => Promise<JobResult | void>,
	): SentinelWorker {
		return createWorker(async (job) => {
			const result = await processor(job);
			if (result && !result.ok) {
				// A processor-reported failure (`ok: false`) must fail the
				// BullMQ job, not complete it with a failure-shaped return
				// value: only a failed job is counted by `getJobCounts()`
				// and retained/inspectable on queues configured that way.
				throw new Error(
					result.error ?? `Event job "${job.name}" reported failure`,
				);
			}
			return result ?? { ok: true };
		}, queueName);
	}
	/**
	 * Create a raw consumer worker for this queue (no `ok: false` → throw
	 * conversion). RPC queues use this: their processors report failures as
	 * `ok: false` results the requester unwraps, not as thrown job failures.
	 */
	function createQueueWorker(
		processor: Processor<JobEnvelope, JobResult, string>,
	): SentinelWorker {
		return createWorker(processor, queueName);
	}
	async function close(): Promise<void> {
		await Promise.allSettled([queue?.close(), queueEvents?.close()]);
		queue = null;
		queueEvents = null;
	}
	lazyQueueClosers.add(close);
	return {
		getQueue,
		getQueueEvents,
		enqueue,
		createEventWorker,
		createWorker: createQueueWorker,
		close,
	};
}

/**
 * General-purpose name for the lazy queue factory. `createLazyEventQueue`
 * is the same factory under its original (event-queue) name; both return
 * the lazy queue/events singletons, the correlated enqueue, the raw and
 * event-flavoured consumer creators, and `close()` (registered for
 * `closeAllQueues`).
 */
export const createLazyQueue = createLazyEventQueue;

/** One named event-queue dispatch, as handed to a lazy queue's `enqueue`. */
export interface EventJobData<TData = unknown> {
	action: string;
	data: TData;
	correlationId: string;
}

/**
 * Processor for named event-queue jobs. The BullMQ job name is the event
 * action and `job.data` is a {@link JobEnvelope} whose `payload` is the
 * event data. Returning nothing is treated as successful handling.
 */
export type EventProcessor = (
	job: Job<JobEnvelope, JobResult, string>,
) => Promise<JobResult | void>;

/**
 * A named fire-and-forget event queue: the {@link createLazyEventQueue}
 * surface plus its queue name. This is the factory the named event queues
 * (`api-events`, `bot-events`, `bot-background-events`, `worker-events`,
 * `scheduler-events`) are built from in `event-queues.ts` — each is one
 * `createNamedEventQueue` call plus its name constant, instead of a
 * bespoke wrapper module re-declaring the same get/enqueue/createWorker
 * trio.
 */
export function createNamedEventQueue(
	queueName: string,
	queueOptions: LazyEventQueueOptions = {},
) {
	const lazy = createLazyEventQueue(queueName, queueOptions);
	return {
		queueName,
		getQueue: lazy.getQueue,
		getQueueEvents: lazy.getQueueEvents,
		enqueue: lazy.enqueue,
		createEventWorker: lazy.createEventWorker,
		createWorker: lazy.createWorker,
		close: lazy.close,
	};
}

export type NamedEventQueue = ReturnType<typeof createNamedEventQueue>;

/**
 * Close every producer/event-stream connection opened through the lazy
 * queue factory in this process, plus the shared lane producer queues.
 * Safe to call when nothing was opened; subsequent use reopens lazily.
 * Consumer `Worker` instances are owned by their services and are closed
 * separately — this covers the producer side uniformly.
 */
export async function closeAllLazyQueues(): Promise<void> {
	await Promise.allSettled([
		...[...lazyQueueClosers].map((close) => close()),
		closeLaneQueues(),
	]);
}

/** Per-queue job counts as returned by BullMQ `getJobCounts()` (`failed` included). */
export type QueueJobCounts = Awaited<ReturnType<SentinelQueue["getJobCounts"]>>;

/**
 * Failures finished within this window count as *recent* for health
 * purposes: they degrade the service (liveness). Failures older than the
 * window are retained for inspection (e.g. bot-events keeps the last 100)
 * but must not poison liveness indefinitely — one undelivered message
 * would otherwise keep a service 503/Docker-unhealthy forever. Older
 * retained failures surface as attention-needed instead.
 */
export const QUEUE_HEALTH_RECENT_FAILURE_WINDOW_MS = 15 * 60_000;

/** Upper bound on retained failed jobs scanned per queue for recency. */
const MAX_FAILED_JOBS_SCANNED_FOR_RECENCY = 500;

/**
 * Per-queue health counts: BullMQ counts plus, when failed jobs are
 * retained and their recency could be determined, how many of them failed
 * within {@link QUEUE_HEALTH_RECENT_FAILURE_WINDOW_MS} (`recentFailed`).
 *
 * When failures exist but recency could NOT be determined (the recency
 * scan threw/timed out, or the queue exposes no `getJobs`),
 * a `recentFailedUnknown` count is set instead and `recentFailed` stays
 * absent: the failures are *not proven old*, so they must not read as
 * the proven-old case (`recentFailed: 0`). Unknown recency is
 * attention-needed with an explicit alert marker — it never silently
 * passes as healthy (see {@link isQueueHealthAttentionNeeded}) — but
 * it does not degrade liveness, which is reserved for counts that
 * cannot be fetched at all (`null`) or failures proven recent.
 */
export type QueueHealthCount = QueueJobCounts & {
	recentFailed?: number;
	/**
	 * Count-like marker (the number of failed jobs whose recency is
	 * unknown — i.e. all of them when the scan is unavailable) kept
	 * numeric so health payloads stay `Record<string, number>` shaped.
	 */
	recentFailedUnknown?: number;
};

export type QueueHealthCounts = Record<string, QueueHealthCount | null>;

/**
 * Races `promise` against `timeoutMs`, rejecting on expiry. A rejection
 * of the losing promise afterwards is swallowed by the race's own
 * handlers; the explicit `catch` keeps that true even for callers that
 * abandon the returned promise.
 */
function raceHealthTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
): Promise<T> {
	promise.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() => reject(new Error("Timed out fetching queue health")),
				timeoutMs,
			);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

/**
 * How long a queue's health counts are memoised by default. The API's
 * `/health` is unauthenticated on a published port, and an uncached hit
 * costs a `getJobCounts` per queue plus up to
 * {@link MAX_FAILED_JOBS_SCANNED_FOR_RECENCY} full failed-job payloads
 * per queue for the recency scan — several seconds worst-case against a
 * 5s Docker healthcheck, repeatable by anyone who can reach the port.
 * A short TTL (with single-flight sharing of the in-flight promise)
 * makes repeat hits within the window a map lookup; staleness of a few
 * seconds is immaterial to a healthcheck that runs every 60s.
 */
export const QUEUE_HEALTH_CACHE_TTL_MS = 5_000;

type QueueHealthCacheEntry = {
	expiresAt: number;
	promise: Promise<QueueHealthCount | null>;
};

let queueHealthCache = new WeakMap<SentinelQueue, QueueHealthCacheEntry>();

/** Drops every memoised queue-health result (test seam). */
export function clearQueueHealthCache(): void {
	queueHealthCache = new WeakMap();
}

type ResolvedQueueHealthOptions = {
	timeoutMs: number;
	recencyTimeoutMs: number;
	now: number;
	recentFailureWindowMs: number;
};

async function fetchQueueHealthCount(
	queue: SentinelQueue,
	options: ResolvedQueueHealthOptions,
): Promise<QueueHealthCount | null> {
	const { timeoutMs, recencyTimeoutMs, now, recentFailureWindowMs } = options;
	// Phase 1: counts only, under the counts timeout.
	let raw: QueueJobCounts;
	try {
		raw = await raceHealthTimeout(queue.getJobCounts(), timeoutMs);
	} catch {
		return null;
	}

	const failed = raw.failed ?? 0;
	if (failed <= 0) return raw;
	if (typeof queue.getJobs !== "function") {
		return { ...raw, recentFailedUnknown: failed };
	}

	// Phase 2: recency scan under its own timeout. Failure here
	// keeps the (good) counts and marks recency unknown.
	try {
		const jobs = await raceHealthTimeout(
			queue.getJobs(
				["failed"],
				0,
				Math.min(failed, MAX_FAILED_JOBS_SCANNED_FOR_RECENCY) - 1,
			),
			recencyTimeoutMs,
		);
		const cutoff = now - recentFailureWindowMs;
		const recentFailed = jobs.filter(Boolean).filter((job) => {
			const ts = job.finishedOn ?? job.timestamp;
			// No timestamp to prove age: treat conservatively as recent.
			return ts == null || ts >= cutoff;
		}).length;
		return { ...raw, recentFailed };
	} catch {
		return { ...raw, recentFailedUnknown: failed };
	}
}

/**
 * Fetches job counts for each named queue, bounding every fetch by
 * `timeoutMs` so a Redis outage degrades the answer (per-queue `null`)
 * instead of hanging the caller — health endpoints call this on a timer
 * and must respond promptly either way.
 *
 * The failed-job *recency scan* is a separate phase with its own,
 * shorter bound (`recencyTimeoutMs`, default `min(timeoutMs, 1000)`):
 * it fetches up to {@link MAX_FAILED_JOBS_SCANNED_FOR_RECENCY} full job
 * payloads per queue, and a slow scan must never consume the counts
 * fetch's budget — previously both shared one race, so a slow scan
 * timed out the counts and paradoxically 503'd a service whose counts
 * were perfectly fetchable. A scan that throws or times out returns
 * the counts with `recentFailedUnknown` set (attention-needed, never
 * silent) instead of discarding them.
 *
 * Results are memoised per queue instance for
 * {@link QUEUE_HEALTH_CACHE_TTL_MS} (override with `cacheTtlMs`, 0
 * disables) so repeated unauthenticated `/health` hits within the
 * window do not re-run the counts + recency scans; concurrent hits
 * share the single in-flight fetch. Calls that override the fetch
 * options (`timeoutMs`/`recencyTimeoutMs`/`now`/`recentFailureWindowMs`)
 * bypass the cache, since their result depends on those values.
 *
 * Accepted quirks of this memo (bounded, health-only): the TTL clock
 * starts when the fetch *starts*, so a slow cold fetch (up to the
 * 2s+1s phase timeouts) eats into its own memo life; a transient
 * failure is memoised as a full-TTL `null` (only an outright rejecting
 * fetch evicts its slot early); and the first cacheable writer's
 * `cacheTtlMs` wins for that window — later callers with a different
 * TTL still read the entry the first writer stamped.
 */
export async function getQueueHealthCounts(
	queues: Record<string, SentinelQueue>,
	options: {
		timeoutMs?: number;
		recencyTimeoutMs?: number;
		now?: number;
		recentFailureWindowMs?: number;
		cacheTtlMs?: number;
	} = {},
): Promise<QueueHealthCounts> {
	const timeoutMs = options.timeoutMs ?? 2_000;
	const resolved: ResolvedQueueHealthOptions = {
		timeoutMs,
		recencyTimeoutMs: options.recencyTimeoutMs ?? Math.min(timeoutMs, 1_000),
		now: options.now ?? Date.now(),
		recentFailureWindowMs:
			options.recentFailureWindowMs ?? QUEUE_HEALTH_RECENT_FAILURE_WINDOW_MS,
	};
	const cacheTtlMs = options.cacheTtlMs ?? QUEUE_HEALTH_CACHE_TTL_MS;
	const cacheable =
		cacheTtlMs > 0 &&
		options.timeoutMs === undefined &&
		options.recencyTimeoutMs === undefined &&
		options.now === undefined &&
		options.recentFailureWindowMs === undefined;
	const entries = Object.entries(queues);
	const counts = await Promise.all(
		entries.map(async ([name, queue]) => {
			if (!cacheable) {
				return [name, await fetchQueueHealthCount(queue, resolved)] as const;
			}
			const cached = queueHealthCache.get(queue);
			if (cached && cached.expiresAt > Date.now()) {
				return [name, await cached.promise] as const;
			}
			const promise = fetchQueueHealthCount(queue, resolved);
			queueHealthCache.set(queue, {
				expiresAt: Date.now() + cacheTtlMs,
				promise,
			});
			// Defensive: an unexpectedly rejecting fetch must not poison
			// the cache slot for the rest of the TTL.
			promise.catch(() => {
				const current = queueHealthCache.get(queue);
				if (current?.promise === promise) queueHealthCache.delete(queue);
			});
			return [name, await promise] as const;
		}),
	);
	return Object.fromEntries(counts);
}

/**
 * Whether queue health counts represent a degraded (not-live) service:
 * any queue whose counts could not be fetched (Redis unreachable/timing
 * out), or that has *recent* failures. Retained failures that are not
 * proven recent do not degrade liveness — see
 * {@link isQueueHealthAttentionNeeded}.
 */
export function isQueueHealthDegraded(counts: QueueHealthCounts): boolean {
	return Object.values(counts).some(
		(count) => count === null || (count?.recentFailed ?? 0) > 0,
	);
}

/**
 * Whether retained failures exist that are not (all) recent — or whose
 * recency is *unknown* (`recentFailedUnknown`, or `recentFailed` absent
 * with failures present): the service is live, but an operator should
 * look at the retained failed jobs (e.g. retry a bot-events delivery),
 * and monitors should alert on the unknown case in particular because
 * those failures may be fresh. This is the attention-needed half of
 * the liveness/attention split — surfaced in health payloads with
 * HTTP 200 so Docker's `curl -f` healthcheck stays green. Crucially,
 * unknown-plus-failures is attention, never silence: it must not pass
 * as the proven-old `recentFailed: 0` case.
 */
export function isQueueHealthAttentionNeeded(
	counts: QueueHealthCounts,
): boolean {
	return Object.values(counts).some(
		(count) =>
			count !== null &&
			(count.failed ?? 0) > 0 &&
			((count.recentFailedUnknown ?? 0) > 0 ||
				count.recentFailed === undefined ||
				(count.recentFailed ?? 0) < (count.failed ?? 0)),
	);
}

/** Split health verdict for a set of queue counts (liveness vs attention). */
export function assessQueueHealth(counts: QueueHealthCounts): {
	degraded: boolean;
	attentionNeeded: boolean;
} {
	return {
		degraded: isQueueHealthDegraded(counts),
		attentionNeeded: isQueueHealthAttentionNeeded(counts),
	};
}

export type QueueHealthPayloadOptions<
	TPayload extends Record<string, unknown> = Record<string, unknown>,
> = {
	/** Service name stamped as `service`; omitted entirely when unset. */
	service?: string;
	/**
	 * Degraded override (the caller already folded any extra signals in).
	 * Defaults to {@link isQueueHealthDegraded} over `counts`.
	 */
	degraded?: boolean;
	/** Extra per-service fields merged over the shared base payload. */
	payload?: TPayload;
};

/**
 * The shared health payload body: `{status, service?, uptime, queues,
 * attentionNeeded, ...payload}` with the liveness/attention split applied
 * (`status: "degraded"` for unfetchable counts or recent failures,
 * otherwise `"ok"`; retained older failures only set `attentionNeeded`).
 *
 * This is the payload half of {@link createHealthServer}, exported so
 * framework-embedded health routes (the API's Elysia `/health`, which
 * cannot use the standalone `Bun.serve` server) build exactly the same
 * body instead of hand-rolling `status`/`queues`/`attentionNeeded`.
 */
export function buildQueueHealthPayload<
	const TPayload extends Record<string, unknown> = Record<string, unknown>,
>(
	counts: QueueHealthCounts,
	options: QueueHealthPayloadOptions<TPayload> = {},
): {
	status: string;
	service?: string;
	uptime: number;
	queues: QueueHealthCounts;
	attentionNeeded: boolean;
} & TPayload {
	const degraded = options.degraded ?? isQueueHealthDegraded(counts);
	return {
		status: degraded ? "degraded" : "ok",
		...(options.service !== undefined ? { service: options.service } : {}),
		uptime: process.uptime(),
		queues: counts,
		attentionNeeded: isQueueHealthAttentionNeeded(counts),
		...options.payload,
	} as {
		status: string;
		service?: string;
		uptime: number;
		queues: QueueHealthCounts;
		attentionNeeded: boolean;
	} & TPayload;
}

export type HealthServerOptions = {
	port: number;
	service: string;
	queues?: Record<string, SentinelQueue>;
	degraded?:
		boolean | ((counts: QueueHealthCounts) => boolean | Promise<boolean>);
	payload?:
		| Record<string, unknown>
		| ((
				counts: QueueHealthCounts,
		  ) => Record<string, unknown> | Promise<Record<string, unknown>>);
};

/**
 * Shared scheduler/bot/worker healthcheck: `/health` (or `/`) returns `{status, service, uptime, queues, attentionNeeded, ...payload}` (other paths 404), counting `queues` via {@link getQueueHealthCounts} with its timeout; `degraded`/`payload` may be static or per-request callbacks receiving those counts.
 * Liveness and attention are split: degraded (unfetchable counts, recent failures, or `degraded`) is 503 so Docker's `curl -f` healthcheck fails, not passes a 200 body, while retained older failures only set `attentionNeeded: true` on a 200 body so one stale failure cannot mark a live service unhealthy forever.
 */
export function createHealthServer(options: HealthServerOptions) {
	const { port, service, queues, degraded, payload } = options;
	return Bun.serve({
		port,
		async fetch(req) {
			const { pathname } = new URL(req.url);
			if (pathname !== "/health" && pathname !== "/")
				return new Response("Not Found", { status: 404 });
			const counts = await getQueueHealthCounts(queues ?? {});
			const isDegraded =
				isQueueHealthDegraded(counts) ||
				(typeof degraded === "function" ? await degraded(counts) : !!degraded);
			const extra =
				typeof payload === "function" ? await payload(counts) : (payload ?? {});
			return Response.json(
				buildQueueHealthPayload(counts, {
					service,
					degraded: isDegraded,
					payload: extra,
				}),
				{ status: isDegraded ? 503 : 200 },
			);
		},
	});
}

/**
 * Adaptive (tiered) BullMQ workers and their cadence ladders (WP3
 * adaptive wave). One tier scheduler is active per worker at a time
 * (`<worker>:tier:<seconds>`); handlers keep computing a desired
 * delay, which is quantised **up** to the next ladder tier (never
 * faster than the handler asked for). Idle is 60s for every tiered
 * worker. This map is the single source both the scheduler's boot
 * reconcile/seed and the worker's tier switching read.
 */
export const WORKER_BULLMQ_TIERS: Readonly<
	Record<string, { lane: JobLane; tiers: readonly number[] }>
> = {
	"torn:territory_activity": { lane: "fast", tiers: [60, 30, 15, 10, 5] },
	"subversive:chain_monitor": { lane: "fast", tiers: [60, 30, 15, 10, 5] },
	"subversive:ffscouter_crawler": { lane: "fast", tiers: [60, 15] },
	"subversive:ranked_war": { lane: "fast", tiers: [60, 15, 1] },
	"subversive:contract": { lane: "fast", tiers: [60, 1] },
	"subversive:faction_attack_feed": { lane: "fast", tiers: [60, 5, 1] },
	"subversive:personal_attack_feed": { lane: "fast", tiers: [60, 5] },
};

/** Scheduler id for one tier of a tiered worker. */
export function bullmqTierSchedulerId(
	workerId: string,
	tierSeconds: number,
): string {
	return `${workerId}:tier:${tierSeconds}`;
}

/**
 * Smallest ladder tier whose interval is >= the desired delay
 * (quantise up, capped at the largest tier; delays below the
 * smallest tier use the smallest tier).
 */
export function quantizeTierSeconds(
	tiers: readonly number[],
	delayMs: number,
): number {
	const sortedAsc = [...tiers].sort((a, b) => a - b);
	const delaySec = delayMs / 1000;
	for (const tier of sortedAsc) {
		if (tier >= delaySec) return tier;
	}
	return sortedAsc[sortedAsc.length - 1] ?? 60;
}

/** Job-scheduler template for one tier (shared by seed + switch paths). */
export function buildBullmqTierTemplate(workerId: string, tierSeconds: number) {
	return {
		repeatOpts: { every: tierSeconds * 1000 },
		name: workerId,
		data: {
			name: workerId,
			correlationId: "",
			payload: {},
			enqueuedAt: 0,
		} as JobEnvelope,
		opts: {
			attempts: 4,
			backoff: { type: "exponential" as const, delay: 10_000 },
			removeOnComplete: true as const,
			removeOnFail: { count: 100 },
		},
	};
}

export type BullmqWorkerTierConfig =
	(typeof WORKER_BULLMQ_TIERS)[keyof typeof WORKER_BULLMQ_TIERS];

export type EnsureBullmqWorkerTierResult = {
	workerId: string;
	activeTierSeconds: number;
	schedulerId: string;
	changed: boolean;
};

/**
 * Switches a tiered worker's active BullMQ scheduler to the tier for
 * `delayMs` (quantised up). Worker-side counterpart of the scheduler's
 * boot seed: handlers keep returning their desired next-run epoch;
 * the worker processor converts it to a delay and calls this. The new
 * tier is upserted before the old one is removed, so there is no
 * zero-tier window (a crash in between leaves two tiers ticking until
 * the next switch/reconcile cleans up — handlers are pollers and the
 * 1s-tier handlers carry in-flight guards).
 */
export async function ensureBullmqWorkerTier(
	workerId: string,
	delayMs: number,
	options: { queueForLane?: (lane: JobLane) => SentinelQueue } = {},
): Promise<EnsureBullmqWorkerTierResult> {
	const config = WORKER_BULLMQ_TIERS[workerId];
	if (!config) {
		throw new Error(`No BullMQ tiers configured for worker '${workerId}'`);
	}
	const tierSeconds = quantizeTierSeconds(config.tiers, delayMs);
	const schedulerId = bullmqTierSchedulerId(workerId, tierSeconds);
	const queue = (options.queueForLane ?? queueForLane)(config.lane);

	const count = await queue.getJobSchedulersCount();
	const existing = count > 0 ? await queue.getJobSchedulers(0, count - 1) : [];
	const tierPrefix = `${workerId}:tier:`;
	const current = existing.filter((entry) =>
		(entry.id ?? entry.key).startsWith(tierPrefix),
	);
	if (
		current.length === 1 &&
		(current[0]?.id ?? current[0]?.key) === schedulerId
	) {
		return {
			workerId,
			activeTierSeconds: tierSeconds,
			schedulerId,
			changed: false,
		};
	}

	const template = buildBullmqTierTemplate(workerId, tierSeconds);
	await queue.upsertJobScheduler(schedulerId, template.repeatOpts, {
		name: template.name,
		data: template.data,
		opts: template.opts,
	});
	for (const entry of current) {
		const id = entry.id ?? entry.key;
		if (id !== schedulerId) await queue.removeJobScheduler(id);
	}
	return {
		workerId,
		activeTierSeconds: tierSeconds,
		schedulerId,
		changed: true,
	};
}
