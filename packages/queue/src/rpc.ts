import { Logger } from "@sentinel/logger";
import { withRetry } from "@sentinel/utils/retry";
import type { Processor, QueueEvents } from "bullmq";

import {
	createLazyQueue,
	type SentinelQueue,
	type SentinelWorker,
} from "./factories";
import type { JobEnvelope, JobResult } from "./types";

/** Bidirectional RPC queue carrying synchronous requests to the Discord bot. */
export const BOT_RPC_QUEUE_NAME = "bot-rpc";

/** Bidirectional RPC queue carrying synchronous requests to the worker service. */
export const WORKER_RPC_QUEUE_NAME = "worker-rpc";

/** Processor for bot RPC jobs. The BullMQ job name is the RPC action. */
export type BotRpcProcessor = Processor<JobEnvelope, JobResult, string>;

/** Processor for worker RPC jobs. The BullMQ job name is the RPC action. */
export type WorkerRpcProcessor = Processor<JobEnvelope, JobResult, string>;

export type BotRpcRequestOptions = {
	timeoutMs?: number;
	retries?: number;
	/** Override the producer factory (used by tests to inject a fake queue). */
	createQueue?: () => SentinelQueue;
	/** Override the event-stream factory (used by tests with a fake queue). */
	createQueueEvents?: () => QueueEvents;
};

export type WorkerRpcRequestOptions = {
	timeoutMs?: number;
	retries?: number;
	/** Override the producer factory (used by tests to inject a fake queue). */
	createQueue?: () => SentinelQueue;
	/** Override the event-stream factory (used by tests with a fake queue). */
	createQueueEvents?: () => QueueEvents;
};

/**
 * RPC retention matches the queues' previous `createQueue` defaults
 * (last 100 completed/failed), expressed as job options here because the
 * lazy factory sets removal explicitly per enqueue.
 */
const RPC_RETENTION = {
	removeOnComplete: { count: 100 },
	removeOnFail: { count: 100 },
} as const;

const botRpc = createLazyQueue(BOT_RPC_QUEUE_NAME, RPC_RETENTION);
const workerRpc = createLazyQueue(WORKER_RPC_QUEUE_NAME, RPC_RETENTION);

type LazyRpcQueue = ReturnType<typeof createLazyQueue>;

/**
 * Shared producer queue for bot RPC requests. Created lazily so importing
 * this package never opens a Redis connection.
 */
export function getRpcQueue(): SentinelQueue {
	return botRpc.getQueue();
}

/** Shared event stream used to await bot RPC job results. */
export function getRpcQueueEvents(): QueueEvents {
	return botRpc.getQueueEvents();
}

/** Release lazily opened RPC connections (used by tests and shutdown paths). */
export async function closeRpc(): Promise<void> {
	await botRpc.close();
}

/**
 * Shared producer queue for worker RPC requests. Created lazily so
 * importing this package never opens a Redis connection.
 */
export function getWorkerRpcQueue(): SentinelQueue {
	return workerRpc.getQueue();
}

/** Shared event stream used to await worker RPC job results. */
export function getWorkerRpcQueueEvents(): QueueEvents {
	return workerRpc.getQueueEvents();
}

/** Release lazily opened worker RPC connections (used by tests and shutdown). */
export async function closeWorkerRpc(): Promise<void> {
	await workerRpc.close();
}

/** Create the consumer side worker for the bot RPC queue (runs in the bot). */
export function createBotRpcWorker(processor: BotRpcProcessor): SentinelWorker {
	return botRpc.createWorker(processor);
}

/** Create the consumer side worker for the worker RPC queue (runs in the worker). */
export function createWorkerRpcWorker(
	processor: WorkerRpcProcessor,
): SentinelWorker {
	return workerRpc.createWorker(processor);
}

type RpcRequestDeps = {
	queue: LazyRpcQueue;
	createQueueEvents: () => QueueEvents;
};

const logger = new Logger("Queue", "Rpc");

/**
 * Process-wide RPC counters (both directions). The retry loop used to swallow
 * every error silently, so a dead bot/worker was indistinguishable from a
 * slow one; failures now log and land here for health surfaces and tests.
 */
export interface RpcStats {
	/** Logical requests started (each may take several attempts). */
	requests: number;
	/** Individual attempts made. */
	attempts: number;
	/** Attempts that failed and were followed by a retry. */
	retries: number;
	/** Logical requests that exhausted their attempts. */
	failures: number;
	/** Logical requests that succeeded. */
	successes: number;
}

const rpcStats: RpcStats = {
	requests: 0,
	attempts: 0,
	retries: 0,
	failures: 0,
	successes: 0,
};

/** Snapshot copy of the RPC counters. */
export function getRpcStats(): RpcStats {
	return { ...rpcStats };
}

/** Resets the RPC counters (test seam). */
export function resetRpcStats(): void {
	rpcStats.requests = 0;
	rpcStats.attempts = 0;
	rpcStats.retries = 0;
	rpcStats.failures = 0;
	rpcStats.successes = 0;
}

function describeRpcError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function requestFromRpc<TData = unknown>(
	action: string,
	payload: unknown,
	options: BotRpcRequestOptions,
	deps: RpcRequestDeps,
): Promise<TData | null> {
	const timeoutMs = options.timeoutMs ?? 10_000;
	const retries = options.retries ?? 2;

	rpcStats.requests += 1;

	try {
		const data = await withRetry(
			async () => {
				rpcStats.attempts += 1;
				const requestId = crypto.randomUUID();

				// Open the event stream before publishing so the finish event
				// cannot be missed on a very fast consumer reply.
				const queueEvents = deps.createQueueEvents();
				const job = await deps.queue.enqueue(
					action,
					payload,
					requestId,
					options.createQueue
						? { createQueue: options.createQueue }
						: undefined,
				);

				// BullMQ's ttl bounds the wait itself and removes its
				// QueueEvents listeners when it fires, so no hand-rolled
				// timeout race is needed (a race would abandon the wait and
				// leak those listeners on the shared event stream). A
				// non-positive timeout would mean "no expiry" to BullMQ
				// (its timer only arms for a truthy ttl), so clamp it to
				// expire immediately instead of hanging.
				const ttl = timeoutMs > 0 ? timeoutMs : 1;
				const rawResult: unknown = await job.waitUntilFinished(
					queueEvents,
					ttl,
				);

				const result = rawResult as JobResult<TData> | undefined;
				if (result?.ok) {
					return result.data as TData;
				}
				// `ok: false` (consumer reported an error) or an empty result:
				// throw so the retry loop logs it and retries, instead of
				// silently falling through like the old swallowed-error loop.
				throw new Error(
					result?.ok === false
						? (result.error ?? "RPC consumer reported failure")
						: "RPC returned no result",
				);
			},
			{
				retries,
				// `1500 * attempt` linear backoff as before, plus jitter so
				// callers failing together do not retry in lockstep.
				delayMs: (attempt) => 1500 * attempt + Math.floor(Math.random() * 250),
				onRetry: ({ error, attempt, delayMs }) => {
					rpcStats.retries += 1;
					logger.warn(
						`RPC ${action} attempt ${attempt} failed (${describeRpcError(error)}); retrying in ${delayMs}ms...`,
					);
				},
			},
		);
		rpcStats.successes += 1;
		return data;
	} catch (error) {
		rpcStats.failures += 1;
		logger.warn(
			`RPC ${action} failed after ${retries + 1} attempt(s) (${describeRpcError(error)}); returning null.`,
			error,
		);
		return null;
	}
}

/**
 * Send a synchronous request to the bot and await its reply.
 *
 * Each attempt gets a fresh correlation ID, waits `1500 * attempt` ms
 * before retrying, and any failure, `ok: false` result or timeout
 * resolves to `null` so callers can treat the bot as unreachable and
 * skip the cycle without side effects.
 */
export async function requestFromBot<TData = unknown>(
	action: string,
	payload: unknown,
	options: BotRpcRequestOptions = {},
): Promise<TData | null> {
	return requestFromRpc<TData>(action, payload, options, {
		queue: botRpc,
		createQueueEvents: () =>
			(options.createQueueEvents ?? botRpc.getQueueEvents)(),
	});
}

/**
 * Send a synchronous request to the worker service and await its reply.
 *
 * Identical semantics to {@link requestFromBot}: each attempt gets a fresh
 * correlation ID, waits `1500 * attempt` ms before retrying, and any
 * failure, `ok: false` result or timeout resolves to `null` so callers can
 * treat the worker as unreachable.
 */
export async function requestFromWorker<TData = unknown>(
	action: string,
	payload: unknown,
	options: WorkerRpcRequestOptions = {},
): Promise<TData | null> {
	return requestFromRpc<TData>(action, payload, options, {
		queue: workerRpc,
		createQueueEvents: () =>
			(options.createQueueEvents ?? workerRpc.getQueueEvents)(),
	});
}
