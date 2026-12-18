import {
	FAST_QUEUE_NAME,
	SLOW_QUEUE_NAME,
	STANDARD_QUEUE_NAME,
} from "./constants";
import {
	API_EVENT_QUEUE_NAME,
	BOT_BACKGROUND_EVENT_QUEUE_NAME,
	BOT_EVENT_QUEUE_NAME,
	getApiEventQueue,
	getBotBackgroundEventQueue,
	getBotEventQueue,
	getSchedulerEventQueue,
	getWorkerEventQueue,
	SCHEDULER_EVENT_QUEUE_NAME,
	WORKER_EVENT_QUEUE_NAME,
} from "./event-queues";
import { getFastQueue, getSlowQueue, getStandardQueue } from "./factories";
import type { SentinelQueue } from "./factories";
import {
	BOT_RPC_QUEUE_NAME,
	getRpcQueue,
	getWorkerRpcQueue,
	WORKER_RPC_QUEUE_NAME,
} from "./rpc";

/**
 * Operator-facing queue administration: the fixed registry of every queue
 * in the system plus the read/inspect/retry operations over retained failed
 * jobs.
 *
 * This module is the shared core behind both admin surfaces:
 *
 * - the Bull Board dashboard mounted by the API service
 *   (`services/api/src/routes/queue-admin.ts`, admin-auth gated), and
 * - the zero-dependency local CLI (`scripts/queue-admin.ts`).
 *
 * The registry is an allowlist on purpose: admin surfaces resolve queue
 * names only through {@link ADMIN_QUEUE_NAMES}/{@link getAllSentinelQueues},
 * never from a free-form name, so an operator mistake (or a forged request)
 * cannot point these tools at an unrelated Redis queue.
 *
 * Retry is deliberately narrow: only jobs in the `failed` state may be
 * retried through here. Completed jobs are never re-run by these helpers —
 * several queues carry side-effecting work (Discord posts, RPC requests)
 * where re-running a job that already succeeded could duplicate effects,
 * and the retained-failed set exists precisely so failures stay
 * inspectable/retryable manually (see `bot-events` in `./bot-events`).
 */

/** Every BullMQ queue name in the system, in registry order. */
export const ADMIN_QUEUE_NAMES = [
	BOT_EVENT_QUEUE_NAME,
	BOT_BACKGROUND_EVENT_QUEUE_NAME,
	API_EVENT_QUEUE_NAME,
	WORKER_EVENT_QUEUE_NAME,
	SCHEDULER_EVENT_QUEUE_NAME,
	BOT_RPC_QUEUE_NAME,
	WORKER_RPC_QUEUE_NAME,
	FAST_QUEUE_NAME,
	STANDARD_QUEUE_NAME,
	SLOW_QUEUE_NAME,
] as const;

export type AdminQueueName = (typeof ADMIN_QUEUE_NAMES)[number];

/** Whether `name` is one of the registered admin queues. */
export function isAdminQueueName(name: string): name is AdminQueueName {
	return (ADMIN_QUEUE_NAMES as readonly string[]).includes(name);
}

/**
 * The shared producer queue for every registered queue, keyed by name.
 *
 * Queues are opened lazily by their existing getters, so building this
 * record is what first opens connections in a process that calls it (for
 * example the API process when the queue-admin board is enabled). Callers
 * release them through the usual `closeAllQueues()` shutdown path, which
 * already covers every lazy queue these getters return.
 */
export function getAllSentinelQueues(): Record<AdminQueueName, SentinelQueue> {
	return {
		[BOT_EVENT_QUEUE_NAME]: getBotEventQueue(),
		[BOT_BACKGROUND_EVENT_QUEUE_NAME]: getBotBackgroundEventQueue(),
		[API_EVENT_QUEUE_NAME]: getApiEventQueue(),
		[WORKER_EVENT_QUEUE_NAME]: getWorkerEventQueue(),
		[SCHEDULER_EVENT_QUEUE_NAME]: getSchedulerEventQueue(),
		[BOT_RPC_QUEUE_NAME]: getRpcQueue(),
		[WORKER_RPC_QUEUE_NAME]: getWorkerRpcQueue(),
		[FAST_QUEUE_NAME]: getFastQueue(),
		[STANDARD_QUEUE_NAME]: getStandardQueue(),
		[SLOW_QUEUE_NAME]: getSlowQueue(),
	};
}

/**
 * The shared producer queue for one registered queue, opening only that
 * queue's connection. Callers must pass a name accepted by
 * {@link isAdminQueueName} (typed here, validated at runtime by CLIs).
 */
export function getAdminQueue(name: AdminQueueName): SentinelQueue {
	switch (name) {
		case BOT_EVENT_QUEUE_NAME:
			return getBotEventQueue();
		case BOT_BACKGROUND_EVENT_QUEUE_NAME:
			return getBotBackgroundEventQueue();
		case API_EVENT_QUEUE_NAME:
			return getApiEventQueue();
		case WORKER_EVENT_QUEUE_NAME:
			return getWorkerEventQueue();
		case SCHEDULER_EVENT_QUEUE_NAME:
			return getSchedulerEventQueue();
		case BOT_RPC_QUEUE_NAME:
			return getRpcQueue();
		case WORKER_RPC_QUEUE_NAME:
			return getWorkerRpcQueue();
		case FAST_QUEUE_NAME:
			return getFastQueue();
		case STANDARD_QUEUE_NAME:
			return getStandardQueue();
		case SLOW_QUEUE_NAME:
			return getSlowQueue();
	}
}

/** Default cap for {@link listFailedJobs}; retained sets are bounded at 100. */
export const DEFAULT_FAILED_JOB_LIMIT = 100;
/** Hard cap for {@link listFailedJobs}, whatever the caller asks for. */
export const MAX_FAILED_JOB_LIMIT = 500;

/** One retained failed job, flattened for display/serialisation. */
export interface FailedJobSummary {
	id: string;
	name: string;
	failedReason: string | null;
	attemptsMade: number;
	timestamp: number | null;
	finishedOn: number | null;
	data: unknown;
}

/** Full inspection record for a single job, whatever its state. */
export interface QueueJobInspection extends FailedJobSummary {
	state: string | null;
	processedOn: number | null;
	stacktrace: string[];
}

/**
 * List a queue's retained failed jobs, newest-set order as stored by
 * BullMQ, capped at `limit` (clamped to 1..{@link MAX_FAILED_JOB_LIMIT}).
 */
export async function listFailedJobs(
	queue: SentinelQueue,
	limit: number = DEFAULT_FAILED_JOB_LIMIT,
): Promise<FailedJobSummary[]> {
	const capped = Math.min(
		Math.max(1, Math.floor(limit) || DEFAULT_FAILED_JOB_LIMIT),
		MAX_FAILED_JOB_LIMIT,
	);
	const jobs = await queue.getJobs(["failed"], 0, capped - 1);
	return jobs.filter(Boolean).map((job) => ({
		id: job.id ?? "",
		name: job.name,
		failedReason: job.failedReason ?? null,
		attemptsMade: job.attemptsMade,
		timestamp: job.timestamp ?? null,
		finishedOn: job.finishedOn ?? null,
		data: job.data,
	}));
}

/** Inspect one job by id, or `null` when the queue holds no such job. */
export async function inspectQueueJob(
	queue: SentinelQueue,
	jobId: string,
): Promise<QueueJobInspection | null> {
	const job = await queue.getJob(jobId);
	if (!job) return null;
	return {
		id: job.id ?? jobId,
		name: job.name,
		state: await job.getState(),
		failedReason: job.failedReason ?? null,
		attemptsMade: job.attemptsMade,
		timestamp: job.timestamp ?? null,
		processedOn: job.processedOn ?? null,
		finishedOn: job.finishedOn ?? null,
		stacktrace: job.stacktrace ?? [],
		data: job.data,
	};
}

/** The current BullMQ state of one job, or `null` when it does not exist. */
export async function getQueueJobState(
	queue: SentinelQueue,
	jobId: string,
): Promise<{ jobId: string; state: string } | null> {
	const job = await queue.getJob(jobId);
	if (!job) return null;
	return { jobId: job.id ?? jobId, state: await job.getState() };
}

export type RetryFailedJobResult =
	| { status: "retried"; jobId: string }
	| { status: "not-found"; jobId: string }
	| { status: "not-failed"; jobId: string; state: string | null };

/**
 * Retry one retained failed job by id.
 *
 * Refuses (without mutating anything) when the job does not exist or is not
 * in the `failed` state — see the module header for why completed jobs are
 * never re-run through admin tooling.
 */
export async function retryFailedJob(
	queue: SentinelQueue,
	jobId: string,
): Promise<RetryFailedJobResult> {
	const current = await getQueueJobState(queue, jobId);
	if (!current) return { status: "not-found", jobId };
	if (current.state !== "failed") {
		return { status: "not-failed", jobId, state: current.state };
	}
	const job = await queue.getJob(jobId);
	if (!job) return { status: "not-found", jobId };
	await job.retry(current.state);
	return { status: "retried", jobId: job.id ?? jobId };
}
