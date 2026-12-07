import type { QueueEvents } from "bullmq";

import type { JobLane } from "./constants";
import {
	createLaneQueue,
	createLaneQueueEvents,
	type SentinelQueue,
} from "./factories";
import {
	createJobEnvelope,
	type JobExecutionRequest,
	type JobExecutor,
	type JobResult,
} from "./types";

/**
 * Thrown when the worker service reports a failed cycle — either as an
 * `ok: false` {@link JobResult} value (one-off/legacy path) or, for
 * scheduler-origin jobs, as a thrown processor error that BullMQ records
 * as a failed job and this executor maps back from the rejection (WP1).
 * The marker matters to callers (the
 * scheduler runner) that report unexpected failures: the worker already
 * saw — and reports — the original handler error, so re-reporting this
 * reconstructed message-only error from the scheduler would duplicate
 * the event with a degraded stack. A job that finishes with no result at
 * all keeps the plain `Error` below, which is a protocol failure only
 * the scheduler ever sees — as do infrastructure rejections from the
 * wait itself (Redis/queue connection failures): those were never
 * worker-reported, so they must stay plain errors for the scheduler to
 * report, not `JobResultError`s it suppresses as duplicates.
 */
export class JobResultError extends Error {
	readonly jobName: string;

	constructor(message: string, jobName: string) {
		super(message);
		this.name = "JobResultError";
		this.jobName = jobName;
	}
}

/**
 * Signatures of queue-infrastructure failures in a `waitUntilFinished`
 * rejection message (Redis connection lost/refused/reset, a closing
 * queue stream, …). Such a rejection never came from the worker's
 * handler, so it must not be relabelled `JobResultError` (which the
 * scheduler runner suppresses as already-reported). A genuine
 * worker-reported failure is recognised first by its BullMQ `failed`
 * event (see `execute`), so handler errors that merely mention e.g.
 * Redis still map correctly on the real path.
 */
// Deliberately no bare `redis` alternative here: a handler error that
// merely mentions Redis (no `failed` event seen) is worker-reported, not
// infra. The one exception is the `unknown`-state case in `execute`
// (see QUEUE_INFRA_ERROR_UNKNOWN_STATE_RE below).
const QUEUE_INFRA_ERROR_RE =
	/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|Connection is closed|connection (?:lost|closed|refused|reset)|Redis connection|closing queue|queue (?:is )?(?:closing|closed)/i;

/**
 * Wider net applied ONLY when the job's state reads `unknown` — the
 * inconclusive case (`removeOnFail` deletes the failed job, so a
 * genuinely worker-failed job can present as unknown) with no `failed`
 * event seen. There the evidence is weakest, so err towards reporting:
 * a bare Redis mention is treated as infrastructure (plain error the
 * scheduler reports) rather than worker-reported (a `JobResultError`
 * the scheduler suppresses as a duplicate). The cost of being wrong
 * that way is a duplicate Sentry report; the cost of the old behaviour
 * was a Redis outage silenced entirely. A `failed` job state remains
 * positive worker-reported evidence and still maps to
 * `JobResultError` even for Redis-mentioning messages, as does any
 * message when the state is not `unknown`.
 */
const QUEUE_INFRA_ERROR_UNKNOWN_STATE_RE = /\bredis\b/i;

export type QueuedExecutorOptions = {
	/**
	 * Lane whose queue this executor publishes to (see constants.ts). The
	 * scheduler selects per-worker executors by lane at registry level;
	 * defaults to `standard`.
	 */
	lane?: JobLane;
	/** Override the producer factory (used by tests to inject a fake queue). */
	createQueue?: (lane: JobLane) => SentinelQueue;
	/** Override the event-stream factory (used by tests with a fake queue). */
	createQueueEvents?: (lane: JobLane) => QueueEvents;
};

/**
 * The BullMQ job ID every scheduled cycle for a worker publishes under.
 *
 * Per-worker dedupe: while a cycle for this worker is waiting or active,
 * re-adding the same job ID returns the existing job instead of creating
 * a duplicate — so a scheduler restart (or a briefly overlapping second
 * scheduler during a deploy) that re-enqueues the current tick collapses
 * onto the in-flight cycle rather than running it twice, and missed
 * ticks while the scheduler was down collapse into the single job the
 * restarted runner enqueues. The ID is freed when the job finishes
 * (see `removeOnComplete`/`removeOnFail` in `execute`), so the next tick
 * after completion always publishes a fresh job.
 */
export function scheduledJobId(worker: string): string {
	// BullMQ rejects custom job IDs containing ":" unless the ID splits
	// into exactly 3 colon-separated parts (repeat-job compatibility):
	// `scheduled:stocks:ml:train` (4 parts) failed every enqueue with
	// "Custom Id cannot contain :", which kept that one worker — and
	// with it the scheduler's degraded health — permanently broken.
	// Encode with dashes instead: zero colons, always valid. (The
	// legacy `scheduled:<worker>` form is still recognised by
	// `isSchedulerOriginJob` for jobs enqueued before this change.)
	return `scheduled-${worker.replaceAll(":", "-")}`;
}

/**
 * Hands a cycle to the worker service through Redis instead of running the
 * handler locally. Connections are created on first execution, so importing
 * this class (or creating one) never opens a socket.
 */
export class QueuedExecutor implements JobExecutor {
	private queue: SentinelQueue | null = null;
	private queueEvents: QueueEvents | null = null;

	constructor(private readonly options: QueuedExecutorOptions = {}) {}

	/** Lane this executor publishes to. */
	get lane(): JobLane {
		return this.options.lane ?? "standard";
	}

	private getQueue(): SentinelQueue {
		this.queue ??= (
			this.options.createQueue ?? ((lane) => createLaneQueue(lane))
		)(this.lane);
		return this.queue;
	}

	private getQueueEvents(): QueueEvents {
		this.queueEvents ??= (
			this.options.createQueueEvents ?? ((lane) => createLaneQueueEvents(lane))
		)(this.lane);
		return this.queueEvents;
	}

	async execute(
		request: JobExecutionRequest,
	): Promise<number | boolean | void> {
		// A live AbortSignal cannot cross Redis, so the caller's budget is
		// forwarded as an absolute deadline; the worker arms its own
		// AbortController from it and hands that signal to the handler.
		const envelope = createJobEnvelope(
			request.worker,
			{},
			{
				correlationId: request.correlationId,
				deadlineAt: request.deadlineAt,
			},
		);

		// Track BullMQ's own `failed:<jobId>` event so a rejection can be
		// attributed: only a job the worker actually failed (event seen,
		// or a failed job state) is worker-reported. `waitUntilFinished`
		// also rejects for queue-stream failures (queue closing, Redis
		// connection loss during its readiness polls) with a bare
		// message-only `Error` — mapping *every* such rejection to
		// `JobResultError` (the pre-fix behaviour) labelled a Redis
		// outage "worker-reported" and silenced it in the scheduler's
		// Sentry suppression. The listener is removed on every settle.
		//
		// Registered BEFORE `queue.add` below: a fast-failing job can emit
		// its `failed` event before an after-add registration lands, and
		// would then be misattributed by the message/state fallback.
		const queueEvents = this.getQueueEvents();
		const events = queueEvents as unknown as {
			on?: (event: string, listener: (...args: unknown[]) => void) => void;
			removeListener?: (
				event: string,
				listener: (...args: unknown[]) => void,
			) => void;
		};
		const failedEventName = `failed:${scheduledJobId(request.worker)}`;
		const completedEventName = `completed:${scheduledJobId(request.worker)}`;
		let sawFailedEvent = false;
		let failedReasonFromEvent: string | undefined;
		const onFailedEvent = (args?: unknown): void => {
			sawFailedEvent = true;
			if (typeof args === "string") {
				failedReasonFromEvent = args;
			} else if (args !== null && typeof args === "object") {
				const reason = (args as { failedReason?: unknown }).failedReason;
				if (typeof reason === "string") failedReasonFromEvent = reason;
			}
		};
		// Completed listener, also registered BEFORE `queue.add`: BullMQ's
		// `waitUntilFinished` registers its own listeners only after
		// `queue.waitUntilReady()`, then polls `isFinished` — a job that
		// finished (and was removed by `removeOnComplete`/`removeOnFail`)
		// before that poll throws "Missing key for job … isFinished"
		// instead of settling with the real outcome. Capturing the
		// outcome here, ahead of the add, lets the catch below recover
		// the true result/reason for such fast jobs (observed in prod at
		// boot on sub-millisecond handlers: retal_tracker, hit_counter,
		// attack_validator — spurious runner failures + retries).
		let sawCompletedEvent = false;
		let completedReturnValue: unknown;
		const onCompletedEvent = (args?: unknown): void => {
			sawCompletedEvent = true;
			completedReturnValue = (args as { returnvalue?: unknown } | undefined)
				?.returnvalue;
		};
		events.on?.(failedEventName, onFailedEvent);
		events.on?.(completedEventName, onCompletedEvent);

		let job: Awaited<ReturnType<SentinelQueue["add"]>>;
		try {
			job = await this.getQueue().add(request.worker, envelope, {
				// Per-worker dedupe (see scheduledJobId): re-enqueues of the
				// current tick while this job is waiting/active return this job
				// instead of duplicating the cycle. Removing the job on
				// completion/failure frees the ID immediately, so the next tick
				// after this cycle finishes always runs — the queue's default
				// {count: 100} retention must not apply here, or the retained
				// completed job would swallow every subsequent cycle. The
				// per-cycle correlation ID still travels in the envelope for
				// tracing; the scheduler runner's DB status is the run record.
				jobId: scheduledJobId(request.worker),
				removeOnComplete: true,
				removeOnFail: true,
				// Backoff/retry belong to the scheduler runner; a queued cycle must
				// not be retried behind the runner's back. (The timeout budget
				// itself travels in the envelope as `deadlineAt`, above.)
				//
				// Consequence, stated plainly so the gate docs don't overclaim:
				// with `attempts: 1` + `removeOnFail: true`, BullMQ attempts/
				// backoff and lane `failed`/`recentFailed` counts do NOT fire
				// for runner-origin failures — the runner's own retry policy,
				// `consecutiveFailures` (scheduler /health 503) and the
				// worker's Sentry report are the visibility for this path.
				// retaining the failed job here instead would also break the
				// per-worker job-id dedupe above (the retained job would
				// swallow the next tick's `add`). BullMQ attempts/backoff/
				// retention belong to the WP3 job-scheduler templates, whose
				// per-iteration job ids (`repeat:…`) have no dedupe conflict.
				attempts: 1,
			});
		} catch (err) {
			// Enqueue itself failed: nothing was published, so there is no
			// outcome to attribute — drop the listeners and surface the
			// enqueue error as-is.
			events.removeListener?.(failedEventName, onFailedEvent);
			events.removeListener?.(completedEventName, onCompletedEvent);
			throw err;
		}

		// Bound the wait by the caller's deadline too: BullMQ's ttl is a
		// relative budget, so derive it from the absolute `deadlineAt` at
		// wait time. Without it, the scheduler's timeout wins its race and
		// abandons this promise while the listeners BullMQ registered on
		// the shared QueueEvents stream stay registered forever. BullMQ
		// only arms its timer for a truthy ttl, so clamp an already-past
		// deadline to 1ms instead of passing 0 (which would wait forever).
		// No (finite) deadline → no ttl: the wait stays unbounded and the
		// scheduler's race remains the only backstop, as before.
		const ttl =
			request.deadlineAt !== undefined && Number.isFinite(request.deadlineAt)
				? Math.max(1, request.deadlineAt - Date.now())
				: undefined;

		let rawResult: unknown;
		try {
			rawResult = await job.waitUntilFinished(queueEvents, ttl);
		} catch (err) {
			// WP1 (gate G1): since the worker throws on `ok: false` for
			// scheduler-origin jobs, `waitUntilFinished` rejects with the
			// failedReason message — the only part of the thrown error
			// that survives Redis. Map a *worker-reported* rejection
			// back to `JobResultError` so runner-path behaviour (no
			// duplicate Sentry report: the worker already reported the
			// handler error) is unchanged. Note `attempts: 1` above
			// means BullMQ retry/backoff and lane `failed` counts still
			// do not fire for runner-origin jobs (runner-owned retry);
			// the throw exists for this mapping and for the WP3
			// job-scheduler templates.
			//
			// Not worker-reported, hence plain `Error` (scheduler
			// reports it): this wait's own TTL expiry, and queue/Redis
			// infrastructure failures — recognised by the `failed`
			// event's absence plus an infra-shaped message, or by a
			// non-failed/non-unknown job state when the job can still
			// be inspected. (`unknown` is inconclusive — `removeOnFail`
			// deletes the failed job — so it falls through to the
			// message check; there, and only there, the message check
			// uses the wider Redis regex above.)
			const message = err instanceof Error ? err.message : String(err);
			// Fast-job race (see the pre-add listeners above): the job
			// finished and was removed before BullMQ's initial
			// `isFinished` poll, so the wait rejects with "Missing key
			// for job … isFinished" instead of the real outcome.
			// Recover that outcome from the events captured BEFORE the
			// add: a seen failure keeps the worker-reported mapping
			// (with the real failedReason), a seen completion returns
			// its return value through the normal result handling
			// below. With neither event seen the removal is
			// unexplained — fall through to the attribution below.
			//
			// Grace window: QueueEvents delivery is stream-based and can
			// lag BullMQ's poll by a few ms, so neither flag may be set
			// yet even though the event is already in the stream (seen
			// in prod: retal_tracker, one spurious failure ~100s after
			// boot despite the pre-add listeners). Wait briefly for
			// delivery before concluding "unexplained" — this path is
			// rare (fast jobs only), so ≤250ms latency here is fine.
			let recoveredCompletedResult = false;
			if (/Missing key for job .*\. isFinished/.test(message)) {
				for (let i = 0; i < 10 && !sawFailedEvent && !sawCompletedEvent; i++) {
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				if (sawFailedEvent) {
					throw new JobResultError(
						failedReasonFromEvent ?? message,
						request.worker,
					);
				}
				if (sawCompletedEvent) {
					rawResult = completedReturnValue;
					recoveredCompletedResult = true;
				}
			}
			if (recoveredCompletedResult) {
				// Recovered above; the normal result handling below
				// (ok/error/data extraction) applies to rawResult.
			} else if (/Job wait .*timed out before finishing/.test(message)) {
				throw err;
			} else if (!sawFailedEvent) {
				if (QUEUE_INFRA_ERROR_RE.test(message)) {
					throw err;
				}
				let state: string | undefined;
				try {
					state = await (
						job as { getState?: () => Promise<string> }
					).getState?.();
				} catch {
					throw err;
				}
				if (state && state !== "failed" && state !== "unknown") {
					throw err;
				}
				if (
					state === "unknown" &&
					QUEUE_INFRA_ERROR_UNKNOWN_STATE_RE.test(message)
				) {
					// No failed event and no inspectable job: the weakest
					// evidence there is. A generic Redis message here is
					// more likely a queue-stream/Redis failure during
					// the wait (already past the narrow regex above, or
					// no `failed` listener fired because the stream
					// itself dropped) than a handler error the worker
					// reported — keep it plain so it is reported, not
					// Sentry-suppressed as a duplicate.
					throw err;
				}
			}
			if (!recoveredCompletedResult) {
				throw new JobResultError(message, request.worker);
			}
		} finally {
			events.removeListener?.(failedEventName, onFailedEvent);
			events.removeListener?.(completedEventName, onCompletedEvent);
		}
		const result = rawResult as JobResult | undefined;
		if (!result?.ok) {
			if (result?.error) {
				throw new JobResultError(result.error, request.worker);
			}
			throw new Error(
				`Queued job "${request.worker}" finished without a result.`,
			);
		}
		return result.data as number | boolean | void;
	}

	/** Release lazily opened connections (used by tests and shutdown paths). */
	async close(): Promise<void> {
		await Promise.allSettled([this.queue?.close(), this.queueEvents?.close()]);
		this.queue = null;
		this.queueEvents = null;
	}
}

const queuedExecutors = new Map<JobLane, QueuedExecutor>();

/**
 * Shared queue-backed executor per lane. No connection is opened until it
 * executes. Calling without a lane keeps the historical standard-lane
 * singleton behaviour.
 */
export function getQueuedExecutor(lane: JobLane = "standard"): QueuedExecutor {
	let executor = queuedExecutors.get(lane);
	if (!executor) {
		executor = new QueuedExecutor({ lane });
		queuedExecutors.set(lane, executor);
	}
	return executor;
}

/**
 * Close every cached per-lane queued executor (its producer queue and
 * event stream) and clear the cache so later use recreates them. This is
 * what the scheduler's shutdown path runs — previously nothing closed the
 * executors' connections at all.
 */
export async function closeAllQueuedExecutors(): Promise<void> {
	const executors = [...queuedExecutors.values()];
	queuedExecutors.clear();
	await Promise.allSettled(executors.map((executor) => executor.close()));
}
