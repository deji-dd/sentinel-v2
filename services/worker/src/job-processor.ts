import { runWithLogContext } from "@sentinel/logger";
import { type JobResult, resolveJobDeadlineAt } from "@sentinel/queue";
import { captureJobError } from "@sentinel/sentry";

/**
 * A queued cycle handler: receives the per-job abort signal (see below) and
 * the job's payload. Scheduled cycles carry no payload (`undefined`); one-off
 * jobs enqueued on demand (ledger rebuilds, bulk verification) pass theirs
 * through the envelope, so handlers that need it read the second argument.
 */
export type QueuedJobHandler = (
	signal?: AbortSignal,
	payload?: unknown,
) => Promise<number | boolean | void>;

function deadlineExceededError(name: string, deadlineAt: number): Error {
	return new Error(
		`Job "${name}" exceeded its deadline (${new Date(deadlineAt).toISOString()})`,
	);
}

/**
 * Runs one queued handler under the job's deadline.
 *
 * The scheduler owns the timeout budget but its `AbortSignal` cannot cross
 * Redis, so it forwards an absolute `deadlineAt` instead. This processor is
 * the worker-side half of that contract: it arms one `AbortController` per
 * job from the deadline and passes the signal to the handler.
 *
 * WP2 (gate G2): when the envelope carries no (valid) deadline — the shape
 * a BullMQ job-scheduler template produces, since templates cannot carry
 * per-tick deadlines — the deadline is derived on pickup from the shared
 * `WORKER_TIMEOUT_BUDGETS_MS` map (`processedOn + budget`), so cooperative
 * handlers still get their abort signal at the worker's budget.
 *
 * WP1 (gate G1): for scheduler-origin jobs (`schedulerOrigin`, see
 * `isSchedulerOriginJob`) a failed cycle is *thrown*, not returned as an
 * `ok: false` value. BullMQ only retries and counts `failed` for thrown
 * processor errors; an `ok: false` return value completed the job and
 * silently defeated attempts/backoff and failure visibility *for
 * BullMQ-scheduler templates* (WP3), which will carry attempts/backoff
 * and bounded failed retention. Runner-origin jobs are the exception:
 * the queued executor still enqueues them with `attempts: 1` /
 * `removeOnFail: true` because the scheduler runner owns retry/backoff
 * and health, so for those the throw's job is to make
 * `waitUntilFinished` reject and map back to `JobResultError` (no
 * BullMQ retry or lane `failed` count fires — see `executors.ts`).
 * One-off jobs keep returning `ok: false` values for their
 * fire-and-forget producers.
 *
 * Semantics:
 * - No (valid or derivable) deadline: the handler still receives a signal,
 *   which simply never fires — handler code can rely on the parameter
 *   being present.
 * - Deadline already passed when the job is picked up: the handler is not
 *   invoked at all. The scheduler has already timed this cycle out and will
 *   retry/back off; running the stale cycle late is exactly how overlapping
 *   executions of the same worker would otherwise happen.
 * - Deadline passes mid-flight: the signal aborts (with a timeout reason).
 *   Cancellation is cooperative — a handler that never checks the signal
 *   keeps running to completion and cannot be force-killed — but its late
 *   result is reported as a deadline failure rather than success, whether it
 *   returned normally after bailing out or threw the abort reason.
 *
 * Every handler run executes inside `runWithLogContext`, so log lines and
 * the Sentry capture below carry `job`/`correlationId` (see @sentinel/logger
 * and @sentinel/sentry).
 */
export async function runQueuedJobHandler(params: {
	name: string;
	/** Deadline from the job envelope (runner-forwarded), when present. */
	deadlineAt?: number;
	/** `job.processedOn` — pickup time WP2 derives a missing deadline from. */
	processedOn?: number;
	/** Explicit budget override for WP2 derivation (tests); map otherwise. */
	timeoutBudgetMs?: number;
	/** Envelope correlation id, attached to log/Sentry scope. */
	correlationId?: string;
	/** Scheduler-origin job: throw on `ok: false` (WP1) instead of returning it. */
	schedulerOrigin?: boolean;
	/** The job envelope's payload, forwarded to the handler as-is. */
	payload?: unknown;
	handler: QueuedJobHandler;
	/** Called with the thrown error when the handler itself fails. */
	onError?: (error: unknown) => void;
}): Promise<JobResult> {
	const { name, handler, onError, payload, correlationId } = params;
	const startedAt = Date.now();
	const deadlineAt = resolveJobDeadlineAt({
		worker: name,
		envelopeDeadlineAt: params.deadlineAt,
		pickedUpAt: params.processedOn,
		...(params.timeoutBudgetMs !== undefined
			? { timeoutBudgetMs: params.timeoutBudgetMs }
			: {}),
		now: startedAt,
	});

	const finish = (result: JobResult): JobResult => {
		if (!result.ok && params.schedulerOrigin) {
			// BullMQ records the failedReason message only; the queued
			// executor reconstructs `JobResultError` from it. Sentry/onError
			// already fired exactly once on the paths above that report.
			throw new Error(result.error ?? `Job "${name}" failed`);
		}
		return result;
	};

	return runWithLogContext(
		{
			job: name,
			...(correlationId ? { correlationId } : {}),
		},
		async (): Promise<JobResult> => {
			const controller = new AbortController();
			let timer: NodeJS.Timeout | null = null;

			if (deadlineAt !== undefined) {
				const timeoutError = deadlineExceededError(name, deadlineAt);
				if (deadlineAt <= startedAt) {
					controller.abort(timeoutError);
					return finish({
						ok: false,
						error: timeoutError.message,
						durationMs: Date.now() - startedAt,
					});
				}
				timer = setTimeout(
					() => controller.abort(timeoutError),
					deadlineAt - startedAt,
				);
			}

			// `finish` throws for scheduler-origin failures. It must run
			// AFTER the try/catch below: previously it was called inside
			// the try, so its synthetic throw for the expected
			// deadline path landed in the handler catch, fired `onError`
			// (a spurious ERROR log) for a timeout, and was then thrown
			// again by the catch's own `finish` call.
			let result: JobResult;
			try {
				const data = await handler(controller.signal, payload);
				if (controller.signal.aborted) {
					// The handler bailed out (or finished late) after the deadline:
					// report the timeout, not a success the scheduler never saw.
					const reason = controller.signal.reason;
					result = {
						ok: false,
						error: reason instanceof Error ? reason.message : String(reason),
						durationMs: Date.now() - startedAt,
					};
				} else {
					result = {
						ok: true,
						data,
						durationMs: Date.now() - startedAt,
					};
				}
			} catch (error) {
				result = {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					durationMs: Date.now() - startedAt,
				};
				// A throw after the deadline fired (the abort reason
				// itself, or a bail-out error raised in response to it)
				// is the expected timeout path: the `ok: false` result
				// above is thrown onward for scheduler-origin jobs for
				// the scheduler to retry/back off — it is not an error
				// event, so neither `onError` nor Sentry fires. The
				// already-passed and returned-normally deadline paths
				// likewise never report.
				if (!controller.signal.aborted) {
					onError?.(error);
					// Report genuine handler failures with the job name (and
					// correlation id) as tags. Inert when SENTRY_DSN is
					// unset (see @sentinel/sentry).
					captureJobError(error, name, correlationId);
				}
			} finally {
				if (timer) clearTimeout(timer);
			}
			return finish(result);
		},
	);
}
