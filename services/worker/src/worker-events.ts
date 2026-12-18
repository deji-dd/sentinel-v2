import {
	attachQueueJobTimingLogger,
	createWorkerEventWorker,
	type SentinelWorker,
	WORKER_EVENT_QUEUE_NAME,
} from "@sentinel/queue";
import {
	isFiniteNumber,
	isMercTargetMessageRecordedPayload,
	isRecord,
} from "@sentinel/schemas";
import { Logger, runWithLogContext } from "@sentinel/utils";

import { recordTargetDefeated } from "./handlers/subversive/bounty-finder.handler";
import { mercTargetManager } from "./handlers/subversive/contract.handler";
import { resetRecruitmentCache } from "./handlers/subversive/recruitment.handler";

const logger = new Logger("Worker", "WorkerEvents");

/**
 * Dispatches one worker-events job by name, validating the payload at the
 * queue boundary first. Exported for tests; the consumer below is the
 * production entry point. Invalid payloads return `ok: false`, which the
 * event-worker wrapper turns into a thrown job failure.
 */
export async function handleWorkerEventJob(job: {
	name: string;
	data: { payload?: unknown };
}) {
	switch (job.name) {
		case "personal_bounty_defeated": {
			const payload = job.data.payload;
			if (
				!isRecord(payload) ||
				!(
					isFiniteNumber(payload.targetId) ||
					(typeof payload.targetId === "string" &&
						payload.targetId.trim() !== "" &&
						Number.isFinite(Number(payload.targetId)))
				) ||
				(payload.outcome !== undefined && typeof payload.outcome !== "string")
			) {
				return {
					ok: false,
					error:
						"Invalid personal_bounty_defeated payload: targetId is required",
				};
			}
			recordTargetDefeated(
				Number(payload.targetId),
				payload.outcome as string | undefined,
			);
			return { ok: true };
		}
		case "reset_subversive_recruitment":
			resetRecruitmentCache();
			return { ok: true };
		case "merc_target_message_recorded": {
			// The bot reports the Discord message id it just posted for a
			// merc target alert; recording it here keeps this process's
			// live MercTargetManager able to edit/delete that alert later.
			const payload = job.data.payload;
			if (!isMercTargetMessageRecordedPayload(payload)) {
				return {
					ok: false,
					error:
						"Invalid merc_target_message_recorded payload: contractId, targetId, messageId and channelName are required",
				};
			}
			mercTargetManager.recordMessageId(
				payload.contractId,
				payload.targetId,
				payload.messageId,
				payload.channelName,
			);
			return { ok: true };
		}
		default:
			logger.warn(`Unknown worker event action: ${job.name}`);
			return {
				ok: false,
				error: `Unknown worker event action: ${job.name}`,
			};
	}
}

/**
 * Start consuming worker events from the worker-events queue.
 *
 * These are the split-brain IPC mutations the API used to send to the
 * scheduler: applying them here mutates this process's live in-memory copies
 * (the bounty board, the recruitment cache and the merc target manager)
 * instead. The returned worker must be closed by the caller's shutdown path.
 */
export function startWorkerEventConsumer(): SentinelWorker {
	const worker = createWorkerEventWorker(handleWorkerEventJob);
	attachQueueJobTimingLogger(worker, logger, {
		queueName: WORKER_EVENT_QUEUE_NAME,
	});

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
					`Worker event job failed: ${job?.name ?? "unknown"} (${job?.id ?? "no-id"})`,
					error,
				);
			},
		);
	});

	logger.info(
		"Worker event consumer started; listening for worker-events queue jobs.",
	);

	return worker;
}
