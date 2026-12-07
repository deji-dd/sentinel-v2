import { db, workerSchedules } from "@sentinel/database";
import {
	createSchedulerEventWorker,
	type JobResult,
	type SentinelWorker,
} from "@sentinel/queue";
import { isNonEmptyString, isRecord } from "@sentinel/schemas";
import { Logger, runWithLogContext } from "@sentinel/utils";

import {
	getBullmqScheduledWorker,
	isBullmqScheduledWorker,
} from "../workers/registry";
import { forceRunBullmqScheduledWorker } from "./bullmq-schedulers";
import { triggerWorkerByName } from "./scheduler";

const logger = new Logger("Scheduler", "SchedulerEvents");

/** Arms the legacy `forceRun` DB flag consumed by handler-side gates (recruitment). */
async function persistForceRunFlag(workerName: string): Promise<void> {
	await db
		.insert(workerSchedules)
		.values({ id: workerName, forceRun: true })
		.onConflictDoUpdate({
			target: workerSchedules.id,
			set: { forceRun: true },
		});
}

/**
 * Applies one scheduler-event job. Exported for tests; the consumer below
 * is the production entry point.
 *
 * `force_run_worker` persists `forceRun` on the worker's schedule row (so
 * the request survives a scheduler restart and is honoured on boot) and
 * then triggers the live in-memory runner immediately. If the worker is
 * mid-cycle, `triggerWorkerByName` queues the re-run for when it finishes.
 * BullMQ-scheduled workers have no runner: their next scheduled tick is
 * promoted instead (see `forceRunBullmqScheduledWorker`).
 */
export async function processSchedulerEvent(job: {
	name: string;
	data: { payload?: unknown };
}): Promise<JobResult> {
	switch (job.name) {
		case "force_run_worker": {
			const payload = job.data.payload;
			const workerName =
				isRecord(payload) && isNonEmptyString(payload.workerName)
					? payload.workerName
					: null;
			if (!workerName) {
				return { ok: false, error: "force_run_worker requires a workerName" };
			}
			// BullMQ-scheduled workers have no in-memory runner to trigger:
			// promote their next scheduled tick instead (WP4, gate G5 —
			// see forceRunBullmqScheduledWorker for the exact semantics).
			// The DB `forceRun` flag is still armed first (as on the
			// runner path below): handler-side gates (recruitment's
			// paused-scan bypass) read it, and the recruitment handler
			// now consumes-and-clears it itself since BullMQ cycles
			// have no runner persist step to clear it.
			if (isBullmqScheduledWorker(workerName)) {
				const definition = getBullmqScheduledWorker(workerName);
				if (!definition) {
					return {
						ok: false,
						error: `Worker '${workerName}' is scheduled by BullMQ but has no active definition.`,
					};
				}
				try {
					await persistForceRunFlag(workerName);
					const result = await forceRunBullmqScheduledWorker(definition);
					logger.info(
						`Force-run for BullMQ worker '${workerName}': ${result.action}.`,
					);
					return { ok: true, data: result.action };
				} catch (err) {
					logger.error(
						`Failed to force-run BullMQ worker '${workerName}':`,
						err,
					);
					return {
						ok: false,
						error: err instanceof Error ? err.message : String(err),
					};
				}
			}
			try {
				await persistForceRunFlag(workerName);

				logger.info(`Set forceRun = true for worker '${workerName}'.`);

				const triggered = triggerWorkerByName(workerName);
				if (triggered) {
					logger.info(
						`Triggered active in-memory runner for '${workerName}' immediately.`,
					);
				}
				return { ok: true };
			} catch (err) {
				logger.error(`Failed to force trigger worker '${workerName}':`, err);
				return {
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		}
		default:
			logger.warn(`Unknown scheduler event action: ${job.name}`);
			return {
				ok: false,
				error: `Unknown scheduler event action: ${job.name}`,
			};
	}
}

/**
 * Start consuming scheduler events from the scheduler-events queue.
 *
 * This replaces the scheduler's former Unix-socket IPC server (which,
 * confusingly, listened on `sentinel_worker.sock`): force-run requests
 * from the API and the operator trigger CLI now arrive here. Everything
 * else the socket server handled executes in the worker (ledger rebuilds
 * on the main queue, capital smoke and verification over worker-rpc) or
 * is sent directly by the API (capital alerts and ledger re-triggers).
 * The returned worker must be closed by the caller's shutdown path.
 */
export function startSchedulerEventWorker(): SentinelWorker {
	const worker = createSchedulerEventWorker(processSchedulerEvent);

	// No local "error" listener: the queue factory's handler already logs
	// Redis/backend errors once through the Logger — a second listener
	// here would double-log every outage.

	worker.on("failed", (job, error) => {
		runWithLogContext(
			{
				job: job?.name ?? "unknown",
				correlationId: job?.data?.correlationId ?? String(job?.id ?? ""),
			},
			() => {
				logger.error(
					`Scheduler event job failed: ${job?.name ?? "unknown"} (${job?.id ?? "no-id"})`,
					error,
				);
			},
		);
	});

	logger.info(
		"Scheduler event worker started; listening for scheduler-events queue jobs.",
	);

	return worker;
}
