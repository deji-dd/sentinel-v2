import {
	API_EVENT_QUEUE_NAME,
	attachQueueJobTimingLogger,
	createApiEventWorker,
	type SentinelWorker,
} from "@sentinel/queue";
import {
	isFiniteNumber,
	isRecord,
	isSubversiveWarUpdatedPayload,
} from "@sentinel/schemas";
import { Logger, runWithLogContext } from "@sentinel/utils";

import { broadcastWarUpdate } from "../routes/ws-subversive-war";
import { subversiveDibsManager } from "./dibs-manager";
import {
	type CurrentWarInfo,
	type FactionWarSnapshot,
	type RankedWarOpponent,
	subversiveTargetCache,
} from "./subversive-target-cache";
import { subversiveWarEventManager } from "./subversive-war-events";

const logger = new Logger("API", "ApiEventWorker");

/**
 * Applies a ranked war hit counts update: refreshes the in-memory tally
 * and broadcasts the fresh war state to WebSockets.
 */
export function applySubversiveHitCountsUpdated(data: unknown): void {
	if (!isRecord(data)) return;
	const payload = data as {
		factionId?: number;
		warId?: number | null;
		counts?: Record<string, number>;
	};
	if (
		(payload.warId !== undefined &&
			payload.warId !== null &&
			!isFiniteNumber(payload.warId)) ||
		(payload.counts !== undefined &&
			(!isRecord(payload.counts) ||
				!Object.values(payload.counts).every(isFiniteNumber)))
	) {
		logger.warn("Ignoring invalid subversive_hit_counts_updated payload");
		return;
	}
	if (isFiniteNumber(payload.factionId)) {
		subversiveTargetCache.applyHitCounts(
			payload.factionId,
			payload.warId ?? null,
			payload.counts ?? {},
		);
		broadcastWarUpdate();
		subversiveWarEventManager.notifyUpdate();
	}
}

/**
 * Applies a ranked war update: refreshes the in-memory war snapshot,
 * evaluates the hospital dibs queue, and broadcasts the fresh war state
 * to WebSockets.
 */
export function applySubversiveWarUpdated(data: unknown): void {
	if (!isSubversiveWarUpdatedPayload(data)) {
		logger.warn("Ignoring invalid subversive_war_updated payload");
		return;
	}
	const payload = data as {
		wars?: Record<string, FactionWarSnapshot>;
		war?: CurrentWarInfo;
		opponents?: RankedWarOpponent[];
	};
	subversiveTargetCache.applyWarUpdate({
		wars: payload.wars,
		war: payload.war,
		opponents: payload.opponents,
	});
	void (async () => {
		await subversiveDibsManager.evaluateHospitalQueue();
		broadcastWarUpdate();
		subversiveWarEventManager.notifyUpdate();
	})();
}

/**
 * Applies a retal update: refreshes the in-memory retal set and broadcasts
 * the fresh war state to WebSockets.
 */
export function applySubversiveRetalUpdated(data: unknown): void {
	if (!isRecord(data)) return;
	const payload = data as {
		factionId?: number;
		retalIds?: number[];
		updatedAt?: number;
	};
	if (
		payload.retalIds !== undefined &&
		(!Array.isArray(payload.retalIds) ||
			!payload.retalIds.every(isFiniteNumber))
	) {
		logger.warn("Ignoring invalid subversive_retal_updated payload");
		return;
	}
	if (isFiniteNumber(payload.factionId)) {
		subversiveTargetCache.applyRetalUpdate(
			payload.factionId,
			Array.isArray(payload.retalIds) ? payload.retalIds : [],
			payload.updatedAt,
		);
		broadcastWarUpdate();
		subversiveWarEventManager.notifyUpdate();
	}
}

/**
 * Start consuming API events from the api-events queue: the worker's
 * ranked-war, retal-tracker and hit-counter state snapshots, applied to
 * this process's in-memory caches and broadcast to WebSockets. The
 * returned worker must be closed by the caller's shutdown path.
 */
export function startApiEventWorker(): SentinelWorker {
	const worker = createApiEventWorker(async (job) => {
		switch (job.name) {
			case "subversive_hit_counts_updated":
				applySubversiveHitCountsUpdated(job.data.payload);
				return { ok: true };
			case "subversive_retal_updated":
				applySubversiveRetalUpdated(job.data.payload);
				return { ok: true };
			case "subversive_war_updated":
				applySubversiveWarUpdated(job.data.payload);
				return { ok: true };
			default:
				logger.warn(`Unknown API event action: ${job.name}`);
				return {
					ok: false,
					error: `Unknown API event action: ${job.name}`,
				};
		}
	});
	attachQueueJobTimingLogger(worker, logger, {
		queueName: API_EVENT_QUEUE_NAME,
	});

	// No local "error" listener: the queue factory's handler already logs
	// Redis/backend errors once through the Logger (and keeps them from
	// crashing the process), so a Redis absence cannot take the HTTP
	// routes down. A second listener here would double-log every outage.

	worker.on("failed", (job, error) => {
		runWithLogContext(
			{
				job: job?.name ?? "unknown",
				correlationId: job?.data?.correlationId ?? String(job?.id ?? ""),
			},
			() => {
				logger.error(
					`API event job failed: ${job?.name ?? "unknown"} (${job?.id ?? "no-id"})`,
					error,
				);
			},
		);
	});

	logger.info("API event worker started; listening for api-events queue jobs.");

	return worker;
}
