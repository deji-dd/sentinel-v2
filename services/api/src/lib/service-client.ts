import {
	enqueueBotEvent,
	enqueueOneOffJob,
	enqueueSchedulerEvent,
	enqueueWorkerEvent,
	requestFromWorker,
} from "@sentinel/queue";
import type { CapitalPersonalAlertPayload } from "@sentinel/schemas";
import { Logger } from "@sentinel/utils";

const logger = new Logger("API", "ServiceClient");

/**
 * Queue-based requests from the API to the scheduler and worker services.
 *
 * These replace the former Unix-socket IPC client to the scheduler
 * (`sentinel_worker.sock`): force-runs go to the scheduler-events queue
 * (the scheduler is the only process that can trigger its live runners),
 * ledger rebuilds are enqueued directly as slow-lane one-offs in the
 * worker, and synchronous worker requests (merc claims, verification) use
 * worker-rpc.
 */

/**
 * Enqueues a `force_run_worker` scheduler event. The scheduler persists
 * `forceRun` on the worker schedule row and triggers the live runner.
 * Resolves `false` only when the event could not be queued at all.
 */
export async function notifySchedulerForceRun(
	workerName: string,
): Promise<boolean> {
	try {
		await enqueueSchedulerEvent("force_run_worker", { workerName });
		return true;
	} catch (err) {
		logger.warn(`Could not enqueue force-run for worker '${workerName}':`, err);
		return false;
	}
}

/**
 * Enqueues a ledger wipe-and-rebuild as a deduped one-off slow-lane job
 * in the worker. The deterministic job ID suppresses double-triggers
 * while a rebuild is queued/running; `removeOnComplete`/`removeOnFail`
 * clear it afterwards so a later trigger runs again.
 */
async function enqueueLedgerReinitialize(jobName: string): Promise<boolean> {
	try {
		await enqueueOneOffJob("slow", jobName, {}, { dedupeId: jobName });
		return true;
	} catch (err) {
		logger.warn(`Could not enqueue ${jobName} ledger rebuild:`, err);
		return false;
	}
}

/**
 * Enqueues a crime-ledger wipe-and-rebuild (wipes `crime_logs` and
 * regenerates all records from `personal_logs`) in the worker.
 */
export async function requestCrimeLedgerReinitialize(): Promise<boolean> {
	return enqueueLedgerReinitialize("reinitialize_crime_ledger");
}

/**
 * Enqueues a battlestats-ledger wipe-and-rebuild (wipes
 * `battlestats_ledgers` and regenerates all records from `personal_logs`)
 * in the worker.
 */
export async function requestBattlestatsLedgerReinitialize(): Promise<boolean> {
	return enqueueLedgerReinitialize("reinitialize_battlestats_ledger");
}

/**
 * Enqueues a worker event to clear the in-memory evaluated ranked wars
 * cache in the worker service, where the live recruitment cache lives.
 */
export async function notifySchedulerResetRecruitment(): Promise<boolean> {
	try {
		await enqueueWorkerEvent("reset_subversive_recruitment", {});
		return true;
	} catch (err) {
		logger.error("Failed to enqueue recruitment cache reset:", err);
		return false;
	}
}

/**
 * Enqueues a defeat event to the worker service via the worker-events
 * queue so a defeated/hospitalized target is instantly moved out of
 * readyTargets in worker memory.
 */
export async function notifyBountyDefeated(
	targetId: number,
	outcome?: string,
): Promise<boolean> {
	try {
		await enqueueWorkerEvent("personal_bounty_defeated", {
			targetId,
			outcome,
		});
		return true;
	} catch (err) {
		logger.warn("Failed to notify worker of bounty defeat:", err);
		return false;
	}
}

/**
 * Dispatches a worker RPC request to claim a mercenary target in worker
 * memory.
 */
export async function requestMercClaimTarget(
	contractId: string,
	targetId: number,
	claimant: {
		discordId: string;
		discordTag: string;
		tornId?: number;
		tornName?: string;
	},
): Promise<{ success: boolean; reason?: string }> {
	try {
		const result = await requestFromWorker<{
			success: boolean;
			reason?: string;
		}>(
			"merc_claim_target",
			{ contractId, targetId, claimant },
			{ timeoutMs: 2500, retries: 0 },
		);
		return result ?? { success: false, reason: "Worker unreachable" };
	} catch (err) {
		logger.warn("Failed requesting merc claim via worker RPC:", err);
		return {
			success: false,
			reason: err instanceof Error ? err.message : "Worker unreachable",
		};
	}
}

/**
 * Dispatches a worker RPC request to release a claimed mercenary target in
 * worker memory.
 */
export async function requestMercReleaseTarget(
	contractId: string,
	targetId: number,
	discordUserId: string,
): Promise<{ success: boolean; reason?: string }> {
	try {
		const result = await requestFromWorker<{
			success: boolean;
			reason?: string;
		}>(
			"merc_release_target",
			{ contractId, targetId, discordUserId },
			{ timeoutMs: 2500, retries: 0 },
		);
		return result ?? { success: false, reason: "Worker unreachable" };
	} catch (err) {
		logger.warn("Failed requesting merc release via worker RPC:", err);
		return {
			success: false,
			reason: err instanceof Error ? err.message : "Worker unreachable",
		};
	}
}

/**
 * Sends one labelled test DM to the requesting user through the same
 * bot-events path a real personal alert uses, and returns the result the
 * route reports.
 *
 * It never creates an order or touches the book: the point is to let any
 * Discord-linked user prove the API → bot → DM wiring works for them.
 * Throws when the alert cannot be queued, so the route can answer 503.
 */
export async function sendCapitalTestAlert(
	recipientDiscordId: string,
): Promise<{ success: boolean }> {
	const payload: CapitalPersonalAlertPayload = {
		recipientDiscordId,
		// `test` bypasses the per-book mute: it exists to prove the alert path.
		kind: "test",
		book: "live",
		title: "TEST ALERT — DMs work",
		body: "This is a test alert from your portfolio. If you received it, the bot can DM you.",
		link: "https://stocks.blasted-labs.tech/portfolio",
	};
	await enqueueBotEvent("capital_personal_alert", payload);
	return { success: true };
}
