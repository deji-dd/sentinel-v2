import { enqueueBotEvent } from "@sentinel/queue";
import {
	type BulkVerificationJobPayload,
	type BulkVerificationProgressData,
	isBulkVerificationJobPayload,
	isGuildMemberVerificationInputs,
	isNonEmptyString,
	isRecord,
} from "@sentinel/schemas";
import { Logger } from "@sentinel/utils";

import { runBulkGuildVerification } from "../../lib/verification";

const logger = new Logger("Worker", "BulkVerification");

/** Payload of a `bulk_verification_request` one-off slow-lane job. */
export type { BulkVerificationJobPayload };

/**
 * Runs one bot-requested bulk guild verification as a slow-lane one-off.
 *
 * This is the `/verifyall` path: the bot enqueues the job and awaits the
 * outcome through `bulk_verification_progress` bot-events, which stream
 * every progress tick (including the terminal `completed`/`failed` one)
 * back to the requesting interaction. `requestId` travels inside the
 * payload rather than as the job correlation ID so the bot can match
 * progress events to its pending request — the same trick the cron sweep
 * in `verification.handler.ts` uses for its audit-log messages.
 *
 * It runs on the slow lane (concurrency 1), like the ledger rebuilds,
 * instead of on the single-concurrency worker-rpc queue a minutes-long
 * sweep would otherwise block (merc claims, elims resolutions).
 *
 * `runBulkGuildVerification` reports its own failures as a terminal
 * `failed` progress event and a zeroed result, so the catch here is only a
 * backstop for errors thrown before/around it: it still emits that
 * terminal event so the bot's pending request resolves (as a failure)
 * instead of waiting out its inactivity timeout.
 */
export async function runBulkVerificationJob(payload: unknown): Promise<void> {
	// One schema guard narrows the payload (no cast); the failure branch
	// re-probes fields only to keep the operator-facing messages specific.
	if (!isBulkVerificationJobPayload(payload)) {
		if (!isRecord(payload) || !isNonEmptyString(payload.guildId)) {
			throw new Error(
				"Invalid bulk_verification_request payload: guildId is required",
			);
		}
		if (
			payload.triggeredBy !== undefined &&
			payload.triggeredBy !== "admin" &&
			payload.triggeredBy !== "cron" &&
			payload.triggeredBy !== "user"
		) {
			throw new Error(
				"Invalid bulk_verification_request payload: triggeredBy must be admin, cron, or user",
			);
		}
		if (
			payload.members !== undefined &&
			!isGuildMemberVerificationInputs(payload.members)
		) {
			throw new Error(
				"Invalid bulk_verification_request payload: members must be guild member inputs",
			);
		}
		throw new Error(
			"Invalid bulk_verification_request payload: requestId must be a non-empty string when present",
		);
	}
	const { requestId, guildId, triggeredBy, members } = payload;

	const progress = async (data: BulkVerificationProgressData) => {
		await enqueueBotEvent("bulk_verification_progress", {
			requestId,
			...data,
		}).catch((err) => {
			logger.warn("Could not enqueue bulk verification progress:", err);
		});
	};

	try {
		await runBulkGuildVerification(
			guildId,
			triggeredBy ?? "admin",
			progress,
			members,
		);
	} catch (err) {
		logger.error(`Bulk verification failed for guild ${guildId}:`, err);
		await progress({
			guildId,
			processed: 0,
			total: 0,
			updated: 0,
			errors: 1,
			status: "failed",
			message: err instanceof Error ? err.message : String(err),
		});
	}
}
