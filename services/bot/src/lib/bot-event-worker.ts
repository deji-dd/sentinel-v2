import { getTargetGuildIds } from "@sentinel/database";
import {
	attachQueueJobTimingLogger,
	BOT_BACKGROUND_EVENT_QUEUE_NAME,
	BOT_EVENT_QUEUE_NAME,
	createBotBackgroundEventWorker,
	createBotEventWorker,
	enqueueWorkerEvent,
	type SentinelWorker,
} from "@sentinel/queue";
import type {
	BulkVerificationProgressData,
	CapitalAlertPayload,
	CapitalPersonalAlertPayload,
	FactionMember,
	RwDisplaysUpdate,
	RwFriendlyUpdate,
	RwTravelingUpdate,
	SubversiveChainAlertPayload,
	SubversiveStockAlertsPayload,
	UserShopliftingAlertsPayload,
	UserStockAlertsPayload,
} from "@sentinel/schemas";
import {
	isBulkVerificationProgressEvent,
	isCapitalAlertPayload,
	isCapitalAlertReplacePayload,
	isCapitalPersonalAlertPayload,
	isDibsRecord,
	isDibsRequest,
	isFiniteNumber,
	isNonEmptyString,
	isPostMercTargetAlertPayload,
	isRecord,
	isRwDisplaysUpdate,
	isRwFriendlyUpdate,
	isRwTravelingUpdate,
	isString,
	isStringArray,
	isSubversiveChainAlertPayload,
	isSubversiveRecruitmentAlertPayload,
	isSubversiveStockAlertsPayload,
	isUpdateMercRevivablesListPayload,
	isUpdateMercTargetAlertPayload,
	isUserShopliftingAlertsPayload,
	isUserStockAlertsPayload,
} from "@sentinel/schemas";
import { runWithLogContext } from "@sentinel/utils";
import type { Client } from "discord.js";

import { deployGuildCommands } from "../scripts/deploy-commands";
import { updateAllianceKeyDonationChannel } from "./alliance-key-donation";
import {
	handleCapitalAlert,
	handleCapitalAlertReplace,
} from "./capital-alert-distributor";
import { handleCapitalPersonalAlert } from "./capital-personal-alert-distributor";
import { handleSubversiveChainAlert } from "./chain-alert-distributor";
import { handleCronVerificationProgress } from "./cron-verification-logger";
import {
	deleteDibsAlert,
	postDibsAlert,
	sweepDibsChannel,
	syncDibsRequestsBoard,
	updateDibsAlert,
} from "./dibs-alert-distributor";
import { updateElimsArmoryStorageChannel } from "./elims-armory-storage";
import { updateElimsItemRequestsChannel } from "./elims-item-requests";
import { updateElimsKeyDonationChannel } from "./elims-key-donation";
import { updateElimsLiveDataChannel } from "./elims-live-data";
import { autoAssignElimsStatRoles } from "./elims-stat-roles";
import { syncElimsStockHoldersChannel } from "./elims-stock-holders";
import { updateFactionMapChannel } from "./faction-map-channel";
import { updateFactionRevivesChannel } from "./faction-monitoring-channel";
import { updateGiveawayChannel } from "./giveaways";
import { logger } from "./logger";
import {
	deleteAllMercTargetAlerts,
	deleteMercTargetAlert,
	deleteUpcomingContractAnnouncement,
	postMercContractAnnouncement,
	postMercContractEndSummary,
	postMercContractPaid,
	postMercHitLog,
	postMercTargetAlert,
	updateMercTargetAlert,
} from "./merc-alert-distributor";
import {
	archiveMercClientChannel,
	cleanupOldArchivedMercChannels,
	processExpiredMercContractTokens,
	updateMercContractCreationChannel,
} from "./merc-contract-creation";
import { updateMercRevivablesList } from "./merc-revivables";
import { syncReactionRoleMessages } from "./reaction-roles";
import { handleSubversiveRecruitmentAlert } from "./recruitment-alert-distributor";
import { updateRwFriendlyDisplays } from "./rw-friendly-displays";
import { updateRwPrimaryDisplays } from "./rw-primary-displays";
import { updateRwTravelingDisplays } from "./rw-traveling-displays";
import { handleUserShopliftingAlerts } from "./shoplifting-alert-distributor";
import {
	handleSubversiveStockAlerts,
	handleUserStockAlerts,
} from "./stock-alert-distributor";
import { handleTerritoryAlert } from "./territory-alert-distributor";
import { handleBulkVerificationProgress } from "./worker-requests";

/**
 * Validates a queue payload with a schemas guard, or throws — failing the
 * job into bot-events' retained failed set instead of casting unchecked
 * JSON into a distributor.
 */
function payloadOrThrow<T>(
	payload: unknown,
	guard: (value: unknown) => value is T,
	label: string,
): T {
	if (!guard(payload)) {
		throw new Error(`Invalid ${label} payload`);
	}
	return payload;
}

function recordPayload(
	payload: unknown,
	label: string,
): Record<string, unknown> {
	if (!isRecord(payload)) {
		throw new Error(`Invalid ${label} payload: expected an object`);
	}
	return payload;
}

function requiredString(
	record: Record<string, unknown>,
	key: string,
	label: string,
): string {
	const value = record[key];
	if (!isNonEmptyString(value)) {
		throw new Error(
			`Invalid ${label} payload: ${key} must be a non-empty string`,
		);
	}
	return value;
}

function requiredFiniteNumber(
	record: Record<string, unknown>,
	key: string,
	label: string,
): number {
	const value = record[key];
	if (!isFiniteNumber(value)) {
		throw new Error(`Invalid ${label} payload: ${key} must be a finite number`);
	}
	return value;
}

function requiredRecord(
	record: Record<string, unknown>,
	key: string,
	label: string,
): Record<string, unknown> {
	const value = record[key];
	if (!isRecord(value)) {
		throw new Error(`Invalid ${label} payload: ${key} must be an object`);
	}
	return value;
}

function optionalString(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = record[key];
	return isString(value) ? value : undefined;
}

function optionalNullableString(
	record: Record<string, unknown>,
	key: string,
	label: string,
): string | null | undefined {
	const value = record[key];
	if (value === undefined || value === null || isString(value)) {
		return value;
	}
	throw new Error(
		`Invalid ${label} payload: ${key} must be a string, null, or absent`,
	);
}

/**
 * Dispatches one bot-events job by action name. Exported for tests; the
 * consumer below is the production entry point. Payloads are validated
 * with the @sentinel/schemas guards — a malformed payload throws, failing
 * the job into bot-events' retained failed set instead of reaching a
 * distributor as a plausible-looking cast.
 */
export async function handleBotEventJob(
	client: Client,
	job: { name: string; data: { payload?: unknown } },
) {
	switch (job.name) {
		case "subversive_chain_alert": {
			const delivered = await handleSubversiveChainAlert(
				client,
				payloadOrThrow(
					job.data.payload,
					isSubversiveChainAlertPayload,
					"subversive_chain_alert",
				),
			);
			return { ok: delivered, data: delivered };
		}
		case "bulk_verification_progress": {
			const { requestId, ...progress } = payloadOrThrow(
				job.data.payload,
				isBulkVerificationProgressEvent,
				"bulk_verification_progress",
			);
			if (await handleBulkVerificationProgress(requestId, progress)) {
				// Interactive `/verifyall` stream: forwarded to the pending
				// request (progress callback / resolve / reject).
			} else if (requestId?.startsWith("cron-")) {
				await handleCronVerificationProgress(client, requestId, progress);
			} else {
				logger.debug(
					`Ignoring bulk_verification_progress for unknown request: ${requestId}`,
				);
			}
			return { ok: true };
		}
		case "sync_faction_monitoring": {
			const payload = recordPayload(
				job.data.payload,
				"sync_faction_monitoring",
			);
			const members = payload.members;
			if (members !== undefined && !Array.isArray(members)) {
				throw new Error(
					"Invalid sync_faction_monitoring payload: members must be an array",
				);
			}
			const factionId =
				payload.factionId === undefined
					? undefined
					: requiredFiniteNumber(
							payload,
							"factionId",
							"sync_faction_monitoring",
						);
			await updateFactionRevivesChannel(
				client,
				optionalString(payload, "guildId"),
				optionalString(payload, "monitorId"),
				members && factionId
					? {
							factionId,
							factionName: optionalString(payload, "factionName"),
							members: members as FactionMember[],
						}
					: undefined,
			);
			return { ok: true };
		}
		case "capital_alert": {
			await handleCapitalAlert(
				client,
				payloadOrThrow(
					job.data.payload,
					isCapitalAlertPayload,
					"capital_alert",
				),
			);
			return { ok: true };
		}
		case "capital_alert_replace": {
			await handleCapitalAlertReplace(
				client,
				payloadOrThrow(
					job.data.payload,
					isCapitalAlertReplacePayload,
					"capital_alert_replace",
				),
			);
			return { ok: true };
		}
		case "capital_personal_alert": {
			await handleCapitalPersonalAlert(
				client,
				payloadOrThrow(
					job.data.payload,
					isCapitalPersonalAlertPayload,
					"capital_personal_alert",
				),
			);
			return { ok: true };
		}
		case "subversive_stock_alerts": {
			const delivered = await handleSubversiveStockAlerts(
				client,
				payloadOrThrow(
					job.data.payload,
					isSubversiveStockAlertsPayload,
					"subversive_stock_alerts",
				),
			);
			return delivered
				? { ok: true }
				: { ok: false, error: "Subversive stock alerts were not delivered" };
		}
		case "user_stock_alerts": {
			await handleUserStockAlerts(
				client,
				payloadOrThrow(
					job.data.payload,
					isUserStockAlertsPayload,
					"user_stock_alerts",
				),
			);
			return { ok: true };
		}
		case "user_shoplifting_alerts": {
			await handleUserShopliftingAlerts(
				client,
				payloadOrThrow(
					job.data.payload,
					isUserShopliftingAlertsPayload,
					"user_shoplifting_alerts",
				),
			);
			return { ok: true };
		}
		case "elims_assign_stat_roles": {
			const payload = recordPayload(
				job.data.payload,
				"elims_assign_stat_roles",
			);
			const guildId = requiredString(
				payload,
				"guildId",
				"elims_assign_stat_roles",
			);
			const roleMappings = payload.roleMappings;
			if (
				!isRecord(roleMappings) ||
				!Object.values(roleMappings).every((v) => typeof v === "string")
			) {
				throw new Error(
					"Invalid elims_assign_stat_roles payload: roleMappings must be a string record",
				);
			}
			await autoAssignElimsStatRoles(
				client,
				guildId,
				roleMappings as Record<string, string>,
			);
			return { ok: true };
		}
		case "sync_guild_commands": {
			const guildId = requiredString(
				recordPayload(job.data.payload, "sync_guild_commands"),
				"guildId",
				"sync_guild_commands",
			);
			await deployGuildCommands(guildId);
			return { ok: true };
		}
		case "sync_reaction_roles": {
			await syncReactionRoleMessages(
				client,
				optionalString(
					recordPayload(job.data.payload, "sync_reaction_roles"),
					"guildId",
				),
			);
			return { ok: true };
		}
		case "sync_faction_map": {
			await updateFactionMapChannel(
				client,
				optionalString(
					recordPayload(job.data.payload, "sync_faction_map"),
					"guildId",
				),
			);
			return { ok: true };
		}
		case "sync_elims_item_requests": {
			const payload = recordPayload(
				job.data.payload,
				"sync_elims_item_requests",
			);
			const guildId = optionalString(payload, "guildId");
			const config = payload.config;
			if (config !== undefined && !isRecord(config)) {
				throw new Error(
					"Invalid sync_elims_item_requests payload: config must be an object",
				);
			}
			await updateElimsItemRequestsChannel(client, guildId, config);
			await updateElimsArmoryStorageChannel(client, guildId);
			await syncElimsStockHoldersChannel(client, guildId);
			return { ok: true };
		}
		case "sync_elims_giveaways": {
			await updateGiveawayChannel(
				client,
				optionalString(
					recordPayload(job.data.payload, "sync_elims_giveaways"),
					"guildId",
				),
			);
			return { ok: true };
		}
		case "sync_alliance_key_donation": {
			await updateAllianceKeyDonationChannel(
				client,
				optionalString(
					recordPayload(job.data.payload, "sync_alliance_key_donation"),
					"guildId",
				),
			);
			return { ok: true };
		}
		case "sync_elims_key_donation": {
			await updateElimsKeyDonationChannel(
				client,
				optionalString(
					recordPayload(job.data.payload, "sync_elims_key_donation"),
					"guildId",
				),
			);
			return { ok: true };
		}
		case "sync_elims_live_data": {
			const payload = recordPayload(job.data.payload, "sync_elims_live_data");
			await updateElimsLiveDataChannel(
				client,
				optionalString(payload, "guildId"),
				{
					previousChannelId: optionalNullableString(
						payload,
						"previousChannelId",
						"sync_elims_live_data",
					),
					previousMessageId: optionalNullableString(
						payload,
						"previousMessageId",
						"sync_elims_live_data",
					),
				},
			);
			return { ok: true };
		}
		case "sync_elims_guild": {
			const guildId = requiredString(
				recordPayload(job.data.payload, "sync_elims_guild"),
				"guildId",
				"sync_elims_guild",
			);
			{
				const guildName = client.guilds.cache.get(guildId)?.name;
				logger.info(
					`Elims guild configuration updated for ${guildName ? `server "${guildName}"` : "guild"}.`,
				);
				await getTargetGuildIds();
				await deployGuildCommands(guildId, guildName);
				await updateElimsItemRequestsChannel(client, guildId);
				await updateGiveawayChannel(client, guildId);
				await updateElimsKeyDonationChannel(client, guildId);
				await updateElimsLiveDataChannel(client, guildId);
			}
			return { ok: true };
		}
		case "reset_elims_guild": {
			logger.info("Elims guild configuration was reset.");
			await getTargetGuildIds();
			return { ok: true };
		}
		case "sync_authorized_guilds": {
			const guildId = requiredString(
				recordPayload(job.data.payload, "sync_authorized_guilds"),
				"guildId",
				"sync_authorized_guilds",
			);
			{
				const guildName = client.guilds.cache.get(guildId)?.name;
				logger.info(
					`Authorized target guilds updated for ${guildName ? `server "${guildName}"` : "guild"}.`,
				);
				await getTargetGuildIds();
				await deployGuildCommands(guildId, guildName);
			}
			return { ok: true };
		}
		case "deauthorize_guild": {
			const guildId = requiredString(
				recordPayload(job.data.payload, "deauthorize_guild"),
				"guildId",
				"deauthorize_guild",
			);
			{
				const guild = client.guilds.cache.get(guildId);
				const guildName = guild?.name;
				logger.info(`Server "${guildName ?? "guild"}" was deauthorized.`);
				await getTargetGuildIds();
				if (guild) {
					await guild.leave().catch((err) => {
						logger.error(
							`Failed to leave deauthorized server "${guild.name}":`,
							err,
						);
					});
				}
			}
			return { ok: true };
		}
		case "subversive_recruitment_alert": {
			const delivered = await handleSubversiveRecruitmentAlert(
				client,
				payloadOrThrow(
					job.data.payload,
					isSubversiveRecruitmentAlertPayload,
					"subversive_recruitment_alert",
				),
			);
			return delivered
				? { ok: true }
				: {
						ok: false,
						error: "Subversive recruitment alert was not delivered",
					};
		}
		case "post_dibs_alert": {
			const label = "post_dibs_alert";
			const payload = recordPayload(job.data.payload, label);
			const channelId = requiredString(payload, "channelId", label);
			const dibs = payloadOrThrow(payload.dibs, isDibsRecord, label);
			await postDibsAlert(client, channelId, dibs);
			return { ok: true };
		}
		case "edit_dibs_alert": {
			const label = "edit_dibs_alert";
			const payload = recordPayload(job.data.payload, label);
			const channelId = requiredString(payload, "channelId", label);
			const messageId = requiredString(payload, "messageId", label);
			const dibs = payloadOrThrow(payload.dibs, isDibsRecord, label);
			const status = payload.status;
			if (status !== "open" && status !== "claimed") {
				throw new Error(
					`Invalid ${label} payload: status must be "open" or "claimed"`,
				);
			}
			await updateDibsAlert(client, channelId, messageId, dibs, status);
			return { ok: true };
		}
		case "delete_dibs_alert": {
			const label = "delete_dibs_alert";
			const payload = recordPayload(job.data.payload, label);
			await deleteDibsAlert(
				client,
				requiredString(payload, "channelId", label),
				requiredString(payload, "messageId", label),
			);
			return { ok: true };
		}
		case "sync_dibs_requests_board": {
			const label = "sync_dibs_requests_board";
			const payload = recordPayload(job.data.payload, label);
			const channelId = requiredString(payload, "channelId", label);
			const factionId = requiredFiniteNumber(payload, "factionId", label);
			if (
				!Array.isArray(payload.requests) ||
				!payload.requests.every(isDibsRequest)
			) {
				throw new Error(
					`Invalid ${label} payload: requests must be a DibsRequest[]`,
				);
			}
			if (!Array.isArray(payload.dibs) || !payload.dibs.every(isDibsRecord)) {
				throw new Error(
					`Invalid ${label} payload: dibs must be a DibsRecord[]`,
				);
			}
			await syncDibsRequestsBoard(client, channelId, {
				factionId,
				requests: payload.requests,
				dibs: payload.dibs,
			});
			return { ok: true };
		}
		case "sweep_dibs_channel": {
			const label = "sweep_dibs_channel";
			const payload = recordPayload(job.data.payload, label);
			const channelId = requiredString(payload, "channelId", label);
			if (!isStringArray(payload.liveMessageIds)) {
				throw new Error(
					`Invalid ${label} payload: liveMessageIds must be a string[]`,
				);
			}
			if (!isStringArray(payload.trackedMessageIds)) {
				throw new Error(
					`Invalid ${label} payload: trackedMessageIds must be a string[]`,
				);
			}
			await sweepDibsChannel(client, channelId, {
				liveMessageIds: payload.liveMessageIds,
				trackedMessageIds: payload.trackedMessageIds,
				maxAgeHours: requiredFiniteNumber(payload, "maxAgeHours", label),
			});
			return { ok: true };
		}
		case "cleanup_archived_merc_channels": {
			const label = "cleanup_archived_merc_channels";
			const payload = recordPayload(job.data.payload, label);
			const maxAgeDays =
				payload.maxAgeDays === undefined
					? 7
					: requiredFiniteNumber(payload, "maxAgeDays", label);
			await cleanupOldArchivedMercChannels(client, maxAgeDays);
			return { ok: true };
		}
		case "post_merc_contract_announcement": {
			const label = "post_merc_contract_announcement";
			const payload = recordPayload(job.data.payload, label);
			await postMercContractAnnouncement(
				client,
				requiredString(payload, "guildId", label),
				requiredString(payload, "channelName", label),
				requiredRecord(
					payload,
					"contract",
					label,
				) as unknown as import("@sentinel/database").MercContract,
				optionalNullableString(payload, "mercRoleId", label),
			);
			return { ok: true };
		}
		case "delete_all_merc_target_alerts": {
			const label = "delete_all_merc_target_alerts";
			const payload = recordPayload(job.data.payload, label);
			await deleteAllMercTargetAlerts(
				client,
				requiredString(payload, "guildId", label),
				requiredString(payload, "channelName", label),
				requiredString(payload, "contractId", label),
			);
			return { ok: true };
		}
		case "post_merc_contract_paid": {
			const label = "post_merc_contract_paid";
			const payload = recordPayload(job.data.payload, label);
			await postMercContractPaid(
				client,
				requiredString(payload, "guildId", label),
				requiredString(payload, "channelName", label),
				requiredRecord(
					payload,
					"contract",
					label,
				) as unknown as import("@sentinel/database").MercContract,
				requiredRecord(
					payload,
					"summary",
					label,
				) as unknown as import("@sentinel/database").MercContractSummaryReport,
				requiredString(payload, "paidAt", label),
			);
			return { ok: true };
		}
		case "sync_merc_contract_creation": {
			const payload = recordPayload(
				job.data.payload,
				"sync_merc_contract_creation",
			);
			await updateMercContractCreationChannel(
				client,
				optionalString(payload, "guildId"),
			);
			return { ok: true };
		}
		case "archive_merc_client_channel": {
			const label = "archive_merc_client_channel";
			const payload = recordPayload(job.data.payload, label);
			const guildId = requiredString(payload, "guildId", label);
			const channelId = requiredString(payload, "channelId", label);
			const archived = await archiveMercClientChannel(
				client,
				guildId,
				channelId,
				optionalString(payload, "clientDiscordId"),
				optionalString(payload, "reason"),
			);
			if (!archived) {
				return {
					ok: false,
					error: `Merc client channel archive failed for guild ${guildId} channel ${channelId}`,
				};
			}
			return { ok: true };
		}
		case "post_merc_hit_log": {
			const label = "post_merc_hit_log";
			const payload = recordPayload(job.data.payload, label);
			const guildId = requiredString(payload, "guildId", label);
			const channelName = requiredString(payload, "channelName", label);
			const hitData = requiredRecord(payload, "hitData", label);
			for (const key of ["attackerName", "defenderName", "result"]) {
				requiredString(hitData, key, label);
			}
			for (const key of [
				"attackerId",
				"defenderId",
				"payoutValue",
				"attackId",
			]) {
				requiredFiniteNumber(hitData, key, label);
			}
			if (typeof hitData.isStricken !== "boolean") {
				throw new Error(
					`Invalid ${label} payload: hitData.isStricken must be a boolean`,
				);
			}
			await postMercHitLog(
				client,
				guildId,
				channelName,
				hitData as {
					attackerName: string;
					attackerId: number;
					defenderName: string;
					defenderId: number;
					result: string;
					isStricken: boolean;
					payoutValue: number;
					attackId: number;
					attackCode?: string;
					mode?: "hospitalize" | "assist" | "mug";
					strickenMode?: "none" | "preferred" | "only";
					timestamp: string | Date;
				},
			);
			return { ok: true };
		}
		case "post_merc_contract_end_summary": {
			const label = "post_merc_contract_end_summary";
			const payload = recordPayload(job.data.payload, label);
			await postMercContractEndSummary(
				client,
				requiredString(payload, "guildId", label),
				requiredString(payload, "channelName", label),
				requiredRecord(
					payload,
					"contract",
					label,
				) as unknown as import("@sentinel/database").MercContract,
				requiredRecord(
					payload,
					"summary",
					label,
				) as unknown as import("@sentinel/database").MercContractSummaryReport,
			);
			return { ok: true };
		}
		case "delete_merc_upcoming_announcement": {
			const label = "delete_merc_upcoming_announcement";
			const payload = recordPayload(job.data.payload, label);
			await deleteUpcomingContractAnnouncement(
				client,
				requiredString(payload, "guildId", label),
				{
					id: requiredString(payload, "contractId", label),
					factionId: requiredFiniteNumber(payload, "factionId", label),
					upcomingMessageId: optionalString(payload, "messageId"),
					upcomingChannelId: optionalString(payload, "channelName"),
				},
			);
			return { ok: true };
		}
		case "post_merc_target_alert": {
			const label = "post_merc_target_alert";
			const payload = payloadOrThrow(
				job.data.payload,
				isPostMercTargetAlertPayload,
				label,
			);
			const messageId = await postMercTargetAlert(
				client,
				payload.guildId,
				payload.channelName,
				payload.contractId,
				payload.target,
				payload.mercRoleId,
			);
			if (messageId) {
				void enqueueWorkerEvent("merc_target_message_recorded", {
					contractId: payload.contractId,
					targetId: payload.target.targetId,
					messageId,
					channelName: payload.channelName,
				}).catch((err) =>
					logger.warn("Could not enqueue merc target message recorded:", err),
				);
			}
			return { ok: true };
		}
		case "update_merc_target_alert": {
			const label = "update_merc_target_alert";
			const payload = payloadOrThrow(
				job.data.payload,
				isUpdateMercTargetAlertPayload,
				label,
			);
			await updateMercTargetAlert(
				client,
				payload.guildId,
				payload.channelName,
				payload.messageId,
				payload.contractId,
				payload.target,
			);
			return { ok: true };
		}
		case "delete_merc_target_alert": {
			const label = "delete_merc_target_alert";
			const payload = recordPayload(job.data.payload, label);
			await deleteMercTargetAlert(
				client,
				requiredString(payload, "guildId", label),
				requiredString(payload, "channelName", label),
				requiredString(payload, "messageId", label),
			);
			return { ok: true };
		}
		case "check_expired_merc_tokens": {
			await processExpiredMercContractTokens(client);
			return { ok: true };
		}
		case "update_merc_revivables_list": {
			const payload = payloadOrThrow(
				job.data.payload,
				isUpdateMercRevivablesListPayload,
				"update_merc_revivables_list",
			);
			await updateMercRevivablesList(client, payload);
			return { ok: true };
		}
		case "assault_start":
		case "assault_succeed":
		case "assault_fail":
		case "peace_treaty":
		case "tt_claim":
		case "tt_drop":
		case "racket_spawn":
		case "racket_despawn":
		case "racket_level_up":
		case "racket_level_down": {
			await handleTerritoryAlert(
				client,
				job.name,
				recordPayload(job.data.payload, job.name),
			);
			return { ok: true };
		}
		case "subversive_rw_displays_update": {
			await updateRwPrimaryDisplays(
				client,
				payloadOrThrow(
					job.data.payload,
					isRwDisplaysUpdate,
					"subversive_rw_displays_update",
				),
			);
			return { ok: true };
		}
		case "subversive_rw_traveling_update": {
			await updateRwTravelingDisplays(
				client,
				payloadOrThrow(
					job.data.payload,
					isRwTravelingUpdate,
					"subversive_rw_traveling_update",
				),
			);
			return { ok: true };
		}
		case "subversive_rw_friendly_update": {
			await updateRwFriendlyDisplays(
				client,
				payloadOrThrow(
					job.data.payload,
					isRwFriendlyUpdate,
					"subversive_rw_friendly_update",
				),
			);
			return { ok: true };
		}
		default:
			logger.warn(`Unknown bot event action: ${job.name}`);
			return {
				ok: false,
				error: `Unknown bot event action: ${job.name}`,
			};
	}
}

/**
 * Start consuming durable bot events from the bot-events queue.
 *
 * This is the bot's only inbound event channel: every action the former
 * Unix-socket IPC listener handled (dashboard syncs, dibs/merc alerts,
 * capital and stock alerts, territory alerts, guild lifecycle) is
 * dispatched here by action name. The returned worker must be closed by
 * the caller's shutdown path.
 *
 * Handlers are awaited: a job only completes once its delivery attempt
 * has finished, so an attempt that throws — or reports non-delivery via
 * `ok: false`, which the queue wrapper turns into a thrown failure —
 * lands in the queue's retained failed set (last 100, see
 * `enqueueBotEvent`) and in this process's `/health` failed counts,
 * instead of vanishing. Automatic retries stay at one attempt because a
 * blind retry could duplicate a Discord post that actually landed.
 * Per-recipient failures inside a distributor that isolates them (one
 * user's closed DMs) remain that distributor's logged, counted business
 * and do not fail the whole job.
 */
export function startBotEventWorker(client: Client): SentinelWorker {
	const worker = createBotEventWorker((job) => handleBotEventJob(client, job));
	attachBotEventWorkerLogging(worker, BOT_EVENT_QUEUE_NAME);
	return worker;
}

/**
 * Start consuming the bot's background repaint queue. Its dedicated
 * concurrency-1 consumer isolates slow, latest-wins Discord renders
 * (ranked-war displays, the merc revivables board) from the main bot-events
 * queue, so merc claim confirmations and target-alert edits are not stuck
 * behind a 20-second display repaint.
 */
export function startBotBackgroundEventWorker(client: Client): SentinelWorker {
	const worker = createBotBackgroundEventWorker((job) =>
		handleBotEventJob(client, job),
	);
	attachBotEventWorkerLogging(worker, BOT_BACKGROUND_EVENT_QUEUE_NAME);
	return worker;
}

function attachBotEventWorkerLogging(
	worker: SentinelWorker,
	queueName: string,
): void {
	// No local "error" listener: the queue factory's handler already logs
	// Redis/backend errors once through the Logger — a second listener
	// here would double-log every outage.

	attachQueueJobTimingLogger(worker, logger, { queueName });

	worker.on("failed", (job, error) => {
		runWithLogContext(
			{
				job: job?.name ?? "unknown",
				correlationId: job?.data?.correlationId ?? String(job?.id ?? ""),
			},
			() => {
				logger.error(
					`Bot event job failed (retained in ${queueName} for inspection/retry): ${job?.name ?? "unknown"} (${job?.id ?? "no-id"})`,
					error,
				);
			},
		);
	});
}
