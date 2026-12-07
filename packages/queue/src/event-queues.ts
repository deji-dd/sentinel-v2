import {
	createNamedEventQueue,
	type EventJobData,
	type EventProcessor,
	type EventQueueEnqueueOptions,
	type SentinelQueue,
	type SentinelWorker,
} from "./factories";

/**
 * The four named fire-and-forget event queues, all built by the one
 * {@link createNamedEventQueue} factory. BullMQ delivers each job to a
 * single consumer, which is why each consuming process gets its own
 * queue; the wrappers differ only in name, retention, and the
 * get/enqueue/createWorker export trio named after the queue.
 *
 * Ephemeral queues (api/worker/scheduler events) remove jobs on
 * completion and on failure (`attempts: 1`): they are latest-wins state
 * snapshots or idempotent mutations, not durable deliveries. The one
 * exception is bot-events, whose failures are retained (last 100) for
 * inspection/manual retry — a blind automatic retry could post the same
 * Discord message twice, so no retries, but the failure record stays
 * visible in the bot's `/health`.
 */

export const API_EVENT_QUEUE_NAME = "api-events";
export const BOT_EVENT_QUEUE_NAME = "bot-events";
export const WORKER_EVENT_QUEUE_NAME = "worker-events";
export const SCHEDULER_EVENT_QUEUE_NAME = "scheduler-events";

export type ApiEventJobData<TData = unknown> = EventJobData<TData>;
export type BotEventJobData<TData = unknown> = EventJobData<TData>;
export type WorkerEventJobData<TData = unknown> = EventJobData<TData>;
export type SchedulerEventJobData<TData = unknown> = EventJobData<TData>;

export type ApiEventProcessor = EventProcessor;
export type BotEventProcessor = EventProcessor;
export type WorkerEventProcessor = EventProcessor;
export type SchedulerEventProcessor = EventProcessor;

export type ApiEventEnqueueOptions = EventQueueEnqueueOptions;
export type WorkerEventEnqueueOptions = EventQueueEnqueueOptions;
export type SchedulerEventEnqueueOptions = EventQueueEnqueueOptions;

/**
 * API-facing event broadcasts (consumed by the API service). Ephemeral
 * latest-wins snapshots: a producer-supplied `correlationId` dedupes only
 * waiting/active jobs and stays reusable for the next update.
 */
const apiEvents = createNamedEventQueue(API_EVENT_QUEUE_NAME);

/** Shared producer queue for API events. Created lazily so importing this package never opens a Redis connection. */
export function getApiEventQueue(): SentinelQueue {
	return apiEvents.getQueue();
}

/** Enqueue one API event for the API service to broadcast. */
export async function enqueueApiEvent<TData = unknown>(
	action: string,
	data: TData,
	correlationId?: string,
	options?: ApiEventEnqueueOptions,
) {
	return await apiEvents.enqueue(action, data, correlationId, options);
}

/** Create the consumer side worker for the API events queue. */
export function createApiEventWorker(
	processor: ApiEventProcessor,
): SentinelWorker {
	return apiEvents.createEventWorker(processor);
}

/**
 * Bot event dispatches (consumed by the Discord bot). Durable on failure:
 * jobs that fail are retained (last 100) for inspection/manual retry and
 * counted in the bot's `/health`, unlike the ephemeral queues above.
 */
const botEvents = createNamedEventQueue(BOT_EVENT_QUEUE_NAME, {
	removeOnFail: { count: 100 },
});

/** Shared producer queue for bot events. Created lazily so importing this package never opens a Redis connection. */
export function getBotEventQueue(): SentinelQueue {
	return botEvents.getQueue();
}

/** Enqueue one bot event for the bot to deliver. */
export async function enqueueBotEvent<TData = unknown>(
	action: string,
	data: TData,
	correlationId?: string,
	options?: EventQueueEnqueueOptions,
) {
	return await botEvents.enqueue(action, data, correlationId, options);
}

/** Create the consumer side worker for the bot-events queue. */
export function createBotEventWorker(
	processor: BotEventProcessor,
): SentinelWorker {
	return botEvents.createEventWorker(processor);
}

/**
 * Worker-process events produced by the API service (consumed by the
 * worker). Both actions are idempotent state mutations applied to the
 * worker process's live in-memory copies, hence ephemeral retention.
 */
const workerEvents = createNamedEventQueue(WORKER_EVENT_QUEUE_NAME);

/** Shared producer queue for worker events. Created lazily so importing this package never opens a Redis connection. */
export function getWorkerEventQueue(): SentinelQueue {
	return workerEvents.getQueue();
}

/** Enqueue one worker event for the worker service to apply. */
export async function enqueueWorkerEvent<TData = unknown>(
	action: string,
	data: TData,
	correlationId?: string,
	options?: WorkerEventEnqueueOptions,
) {
	return await workerEvents.enqueue(action, data, correlationId, options);
}

/** Create the consumer side worker for the worker-events queue. */
export function createWorkerEventWorker(
	processor: WorkerEventProcessor,
): SentinelWorker {
	return workerEvents.createEventWorker(processor);
}

/**
 * Scheduler-process events produced by the API service and operator
 * scripts (currently `force_run_worker`; consumed by the scheduler
 * itself, the queue replacement for its former Unix-socket IPC server).
 * `force_run_worker` also persists the `forceRun` flag DB-side before
 * triggering, so a lost event is recovered on the runner's next
 * boot/tick rather than by queue retries.
 */
const schedulerEvents = createNamedEventQueue(SCHEDULER_EVENT_QUEUE_NAME);

/** Shared producer queue for scheduler events. Created lazily so importing this package never opens a Redis connection. */
export function getSchedulerEventQueue(): SentinelQueue {
	return schedulerEvents.getQueue();
}

/** Enqueue one scheduler event for the scheduler to apply. */
export async function enqueueSchedulerEvent<TData = unknown>(
	action: string,
	data: TData,
	correlationId?: string,
	options?: SchedulerEventEnqueueOptions,
) {
	return await schedulerEvents.enqueue(action, data, correlationId, options);
}

/** Create the consumer side worker for the scheduler-events queue. */
export function createSchedulerEventWorker(
	processor: SchedulerEventProcessor,
): SentinelWorker {
	return schedulerEvents.createEventWorker(processor);
}
