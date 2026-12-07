import { createWorkerRpcWorker, type SentinelWorker } from "@sentinel/queue";
import {
	type FactionMembersResponse,
	isFiniteNumber,
	isMercClaimTargetPayload,
	isMercReleaseTargetPayload,
	isNonEmptyString,
	isRecord,
	isVerificationRequest,
	type VerificationFailureResponse,
} from "@sentinel/schemas";
import { tornApi } from "@sentinel/torn-api";
import { Logger } from "@sentinel/utils";

import { verifyElimsKey } from "./handlers/elimination/key-verifier";
import { syncTeamMemberStats } from "./handlers/elimination/member-stats-sync";
import { runElimsTrackingCycle } from "./handlers/elimination/team-tracker.handler";
import { resolveElimsUser } from "./handlers/elimination/user-resolver";
import { runCapitalSmokeTest } from "./handlers/stocks/smoke";
import { mercTargetManager } from "./handlers/subversive/contract.handler";
import { runVerificationJob } from "./lib/verification";

const logger = new Logger("Worker", "WorkerRpc");

// NOTE: this process deliberately does NOT persist the elims
// `workersStopped` flag. It used to read-modify-write the
// `elims:guild_config` blob here while the API did the same from
// `/v2/elims/worker/stop` — the cross-process whole-blob race that
// `.agents/AGENTS.md` forbids. The flag is now the typed
// `system_states.workers_stopped` column whose sole writer is the API
// (`setElimsWorkersStopped`); the elims cycles in this process only read
// it (`getElimsWorkersStopped`). The stop/start RPC cases below remain as
// acknowledgement no-ops for rolling-deploy compatibility with an older
// API that still calls them.

/**
 * Dispatches one worker-rpc job by name. Exported for tests; the consumer
 * below is the production entry point.
 */
export async function handleWorkerRpcJob(job: {
	name: string;
	data: { payload?: unknown };
}) {
	switch (job.name) {
		case "merc_claim_target": {
			const payload = job.data.payload;
			if (!isMercClaimTargetPayload(payload)) {
				return {
					ok: false,
					error:
						"Invalid merc_claim_target payload: contractId, targetId and claimant.discordId/discordTag are required",
				};
			}
			const { success, reason } = await mercTargetManager.claimTarget(
				payload.contractId,
				payload.targetId,
				payload.claimant,
			);
			return { ok: true, data: { success, reason } };
		}
		case "merc_release_target": {
			const payload = job.data.payload;
			if (!isMercReleaseTargetPayload(payload)) {
				return {
					ok: false,
					error:
						"Invalid merc_release_target payload: contractId and targetId are required",
				};
			}
			const { success, reason } = await mercTargetManager.releaseTarget(
				payload.contractId,
				payload.targetId,
				payload.discordUserId,
			);
			return { ok: true, data: { success, reason } };
		}
		case "elims_resolve_user": {
			const payload = job.data.payload;
			if (
				!isRecord(payload) ||
				!isNonEmptyString(payload.discordId) ||
				!isNonEmptyString(payload.guildId)
			) {
				return {
					ok: true,
					data: {
						user: null,
						error:
							"Invalid elims_resolve_user payload: discordId and guildId are required",
					},
				};
			}
			try {
				const user = await resolveElimsUser(payload.discordId, payload.guildId);
				return { ok: true, data: { user } };
			} catch (err) {
				logger.error("Elims user resolution failed via worker RPC:", err);
				return {
					ok: true,
					data: {
						user: null,
						error:
							err instanceof Error ? err.message : "Internal worker error.",
					},
				};
			}
		}
		case "elims_verify_key": {
			const payload = job.data.payload;
			if (!isRecord(payload) || !isNonEmptyString(payload.apiKey)) {
				return {
					ok: true,
					data: {
						error: "Invalid elims_verify_key payload: apiKey is required",
					},
				};
			}
			try {
				const { tornId, tornName } = await verifyElimsKey(payload.apiKey);
				return { ok: true, data: { tornId, tornName } };
			} catch (err) {
				logger.error("Elims key verification failed via worker RPC:", err);
				return {
					ok: true,
					data: {
						error:
							err instanceof Error
								? err.message
								: "Torn API verification failed.",
					},
				};
			}
		}
		case "elims_fetch_member_stats": {
			const rawPayload = job.data.payload ?? {};
			const payload = isRecord(rawPayload) ? rawPayload : {};
			if (
				(payload.guildId !== undefined &&
					typeof payload.guildId !== "string") ||
				(payload.roleId !== undefined && typeof payload.roleId !== "string") ||
				(payload.forceRefresh !== undefined &&
					typeof payload.forceRefresh !== "boolean")
			) {
				return {
					ok: true,
					data: {
						total: 0,
						newProcessed: 0,
						resolved: 0,
						ffScouterHits: 0,
						error: "Invalid elims_fetch_member_stats payload field types",
					},
				};
			}
			try {
				const result = await syncTeamMemberStats({
					guildId: payload.guildId as string | undefined,
					roleId: payload.roleId as string | undefined,
					forceRefresh: payload.forceRefresh as boolean | undefined,
				});
				return { ok: true, data: result };
			} catch (err) {
				logger.error("Elims member stats sync failed via worker RPC:", err);
				return {
					ok: true,
					data: {
						total: 0,
						newProcessed: 0,
						resolved: 0,
						ffScouterHits: 0,
						error:
							err instanceof Error
								? err.message
								: "Failed to sync member stats.",
					},
				};
			}
		}
		case "elims_sync_teams": {
			try {
				await runElimsTrackingCycle();
				return {
					ok: true,
					data: { success: true, isMock: false, teamsCount: 12 },
				};
			} catch (err) {
				logger.error("Elims teams sync failed via worker RPC:", err);
				return {
					ok: true,
					data: {
						success: false,
						isMock: false,
						teamsCount: 0,
						error:
							err instanceof Error
								? err.message
								: "Failed to sync elims teams.",
					},
				};
			}
		}
		case "elims_stop_workers": {
			// Acknowledgement only — the API (sole writer) has already set
			// the typed `workers_stopped` column; both elims cycles check
			// it each tick and pause themselves. This case persists
			// nothing (see the note above `handleWorkerRpcJob`).
			return {
				ok: true,
				data: {
					stopped: ["elims:team_tracker", "elims:member_stats"],
					workersStopped: true,
				},
			};
		}
		case "elims_start_workers": {
			// Acknowledgement only (see elims_stop_workers): no DB write here.
			// Do not kick cycles here — the API route force-runs them via
			// the scheduler, replicating the old immediate-start behaviour.
			return {
				ok: true,
				data: {
					started: ["elims:team_tracker", "elims:member_stats"],
					workersStopped: false,
				},
			};
		}
		case "stocks_smoke_test": {
			const payload = job.data.payload ?? {};
			if (
				!isRecord(payload) ||
				(payload.startingCash !== undefined &&
					payload.startingCash !== null &&
					typeof payload.startingCash !== "string")
			) {
				return {
					ok: false,
					error:
						"Invalid stocks_smoke_test payload: startingCash must be a string or null",
				};
			}
			try {
				const report = await runCapitalSmokeTest(
					(payload.startingCash as string | null | undefined) ?? null,
				);
				return { ok: true, data: report };
			} catch (err) {
				logger.error("Capital smoke test failed via worker RPC:", err);
				return {
					ok: false,
					error:
						err instanceof Error ? err.message : "Capital smoke test failed.",
				};
			}
		}
		case "verification_request": {
			const payload = job.data.payload;
			if (!isVerificationRequest(payload)) {
				return {
					ok: false,
					error: "Invalid verification_request payload",
				};
			}
			try {
				const result = await runVerificationJob(payload);
				return { ok: true, data: result };
			} catch (err) {
				logger.error("Verification job failed via worker RPC:", err);
				const failure: VerificationFailureResponse = {
					guildId: payload.guildId,
					channelId: payload.channelId,
					discordId: payload.discordId,
					error: {
						message:
							err instanceof Error ? err.message : "Internal worker error.",
					},
				};
				return { ok: true, data: failure };
			}
		}
		case "fetch_faction_members_request": {
			const payload = job.data.payload;
			if (!isRecord(payload) || !isFiniteNumber(payload.factionId)) {
				return {
					ok: true,
					data: {
						factionId: 0,
						members: [],
						error:
							"Invalid fetch_faction_members_request payload: factionId must be a number",
					},
				};
			}
			try {
				const res = (await tornApi.get("/faction/{id}/members", {
					pathParams: { id: payload.factionId },
				})) as FactionMembersResponse;
				return {
					ok: true,
					data: { factionId: payload.factionId, members: res.members ?? [] },
				};
			} catch (err) {
				logger.error(
					`Failed to fetch faction members for faction ${payload.factionId}:`,
					err,
				);
				return {
					ok: true,
					data: {
						factionId: payload.factionId,
						members: [],
						error:
							err instanceof Error
								? err.message
								: "Failed to fetch faction members",
					},
				};
			}
		}
		default:
			logger.warn(`Unknown worker RPC action: ${job.name}`);
			return {
				ok: false,
				error: `Unknown worker RPC action: ${job.name}`,
			};
	}
}

/**
 * Start consuming synchronous RPC requests from the worker-rpc queue.
 *
 * These are the mercenary target mutations the API used to send to the
 * scheduler over IPC: applying them here mutates this process's live
 * MercTargetManager singleton — the same instance the contract cycle and
 * the attack validator use. The `elims_*` cases are the elimination RPCs
 * the bot and API used to send to the scheduler over IPC, now answered by
 * the elimination handlers that run in this process. The
 * `stocks_smoke_test` case runs the paper-book smoke cycle here (instead
 * of in the scheduler, where the IPC handler used to execute it
 * in-process). The `verification_request` and
 * `fetch_faction_members_request` cases are the bot's former
 * scheduler-socket requests, answered here where the verification engine
 * and Torn key pool already run for the cron cycles. The returned worker
 * must be closed by the caller's shutdown path.
 */
export function startWorkerRpcConsumer(): SentinelWorker {
	const worker = createWorkerRpcWorker(handleWorkerRpcJob);

	// No local "error" listener: the queue factory's handler already logs
	// Redis/backend errors once through the Logger — a second listener
	// here would double-log every outage.

	logger.info(
		"Worker RPC consumer started; listening for worker-rpc queue jobs.",
	);

	return worker;
}
