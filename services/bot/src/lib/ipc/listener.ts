import { getTargetGuildIds } from "@sentinel/database";
import type {
	BulkVerificationProgressData,
	FactionMember,
	GuildMemberVerificationInput,
	IpcMessage,
	ResolvedElimsUser,
	VerificationResponse,
} from "@sentinel/schemas";
import { IPC_SOCKET_PATHS, IpcClient, IpcServer } from "@sentinel/utils/ipc";
import type { Client } from "discord.js";

import { deployGuildCommands } from "../../scripts/deploy-commands";
import { updateAllianceKeyDonationChannel } from "../alliance-key-donation";
import {
	handleCapitalAlert,
	handleCapitalPaperAlert,
} from "../capital-alert-distributor";
import { handleCapitalPersonalAlert } from "../capital-personal-alert-distributor";
import { handleSubversiveChainAlert } from "../chain-alert-distributor";
import { handleCronVerificationProgress } from "../cron-verification-logger";
import {
	deleteDibsAlert,
	postDibsAlert,
	sweepDibsChannel,
	syncDibsRequestsBoard,
	updateDibsAlert,
} from "../dibs-alert-distributor";
import { updateElimsArmoryStorageChannel } from "../elims-armory-storage";
import { updateElimsItemRequestsChannel } from "../elims-item-requests";
import { updateElimsKeyDonationChannel } from "../elims-key-donation";
import { updateElimsLiveDataChannel } from "../elims-live-data";
import { autoAssignElimsStatRoles } from "../elims-stat-roles";
import { syncElimsStockHoldersChannel } from "../elims-stock-holders";
import { updateFactionMapChannel } from "../faction-map-channel";
import { updateFactionRevivesChannel } from "../faction-monitoring-channel";
import { updateGiveawayChannel } from "../giveaways";
import { logger } from "../logger";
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
} from "../merc-alert-distributor";
import {
	archiveMercClientChannel,
	cleanupOldArchivedMercChannels,
	processExpiredMercContractTokens,
	updateMercContractCreationChannel,
} from "../merc-contract-creation";
import { updateMercRevivablesList } from "../merc-revivables";
import { syncReactionRoleMessages } from "../reaction-roles";
import { handleSubversiveRecruitmentAlert } from "../recruitment-alert-distributor";
import { updateRwFriendlyDisplays } from "../rw-friendly-displays";
import { updateRwPrimaryDisplays } from "../rw-primary-displays";
import { updateRwTravelingDisplays } from "../rw-traveling-displays";
import { handleUserShopliftingAlerts } from "../shoplifting-alert-distributor";
import {
	handleSubversiveStockAlerts,
	handleUserStockAlerts,
} from "../stock-alert-distributor";
import { handleTerritoryAlert } from "../territory-alert-distributor";
import {
	handleYabaCharts,
	syncYabaChartChannels,
} from "../yaba-charts-distributor";

type PendingRequest = {
	resolve: (data: VerificationResponse) => void;
	reject: (reason: Error) => void;
	timer: NodeJS.Timeout;
};

export type BulkVerificationResult = {
	guildId: string;
	processed: number;
	total: number;
	updated: number;
	errors: number;
};

export type PendingBulkRequest = {
	resolve: (data: BulkVerificationResult) => void;
	reject: (reason: Error) => void;
	onProgress?: (progress: BulkVerificationProgressData) => void | Promise<void>;
	inactivityTimeoutMs: number;
	timer: NodeJS.Timeout;
};

type IpcMessageListener = (message: IpcMessage) => void;

type PendingElimsResolveUserRequest = {
	resolve: (user: ResolvedElimsUser | null) => void;
	reject: (reason: Error) => void;
	timer: NodeJS.Timeout;
};

type PendingElimsVerifyKeyRequest = {
	resolve: (data: { tornId: number; tornName: string }) => void;
	reject: (reason: Error) => void;
	timer: NodeJS.Timeout;
};

const messageListeners = new Set<IpcMessageListener>();
export const pendingRequests = new Map<string, PendingRequest>();
export const pendingBulkRequests = new Map<string, PendingBulkRequest>();
export const pendingElimsResolveUserRequests = new Map<
	string,
	PendingElimsResolveUserRequest
>();
export const pendingElimsVerifyKeyRequests = new Map<
	string,
	PendingElimsVerifyKeyRequest
>();

type PendingFetchFactionMembersRequest = {
	resolve: (members: FactionMember[]) => void;
	reject: (reason: Error) => void;
	timer: NodeJS.Timeout;
};

export const pendingFetchFactionMembersRequests = new Map<
	string,
	PendingFetchFactionMembersRequest
>();

export function addIpcMessageListener(listener: IpcMessageListener): void {
	messageListeners.add(listener);
}

// Point-to-Point Client connecting directly to worker.sock to receive incoming responses
export const workerIpcClient = new IpcClient<IpcMessage>(
	IPC_SOCKET_PATHS.worker,
	(message) => {
		if (message.action === "verification_response" && message.requestId) {
			const pending = pendingRequests.get(message.requestId);
			if (pending) {
				clearTimeout(pending.timer);
				pendingRequests.delete(message.requestId);
				pending.resolve(message.data);
			}
		}

		if (message.action === "bulk_verification_progress" && message.requestId) {
			const pending = pendingBulkRequests.get(message.requestId);
			if (pending) {
				clearTimeout(pending.timer);

				if (pending.onProgress) {
					try {
						void pending.onProgress(message.data);
					} catch (err) {
						logger.error(
							"Error in onProgress callback for bulk verification:",
							err,
						);
					}
				}

				if (message.data.status === "failed") {
					pendingBulkRequests.delete(message.requestId);
					pending.reject(
						new Error(message.data.message || "Bulk verification failed."),
					);
				} else if (message.data.status === "completed") {
					pendingBulkRequests.delete(message.requestId);
					pending.resolve({
						guildId: message.data.guildId,
						processed: message.data.processed,
						total: message.data.total,
						updated: message.data.updated,
						errors: message.data.errors,
					});
				} else {
					pending.timer = setTimeout(() => {
						pendingBulkRequests.delete(message.requestId);
						pending.reject(
							new Error(
								"Bulk verification timed out. Worker process became unresponsive during streaming.",
							),
						);
					}, pending.inactivityTimeoutMs);
				}
			}
		}

		if (message.action === "bulk_verification_response" && message.requestId) {
			const pending = pendingBulkRequests.get(message.requestId);
			if (pending) {
				clearTimeout(pending.timer);
				pendingBulkRequests.delete(message.requestId);
				pending.resolve({
					guildId: message.data.guildId,
					processed: message.data.processed,
					total: message.data.total ?? message.data.processed,
					updated: message.data.updated,
					errors: message.data.errors,
				});
			}
		}

		if (message.action === "elims_resolve_user_response" && message.requestId) {
			const pending = pendingElimsResolveUserRequests.get(message.requestId);
			if (pending) {
				clearTimeout(pending.timer);
				pendingElimsResolveUserRequests.delete(message.requestId);
				if (message.data.error) {
					logger.warn(
						`Error returned for elims resolve user request [${message.requestId}]: ${message.data.error}`,
					);
				}
				pending.resolve(message.data.user);
			}
		}

		if (message.action === "elims_verify_key_response" && message.requestId) {
			const pending = pendingElimsVerifyKeyRequests.get(message.requestId);
			if (pending) {
				clearTimeout(pending.timer);
				pendingElimsVerifyKeyRequests.delete(message.requestId);
				if (message.data.error) {
					pending.reject(new Error(message.data.error));
				} else if (message.data.tornId && message.data.tornName) {
					pending.resolve({
						tornId: message.data.tornId,
						tornName: message.data.tornName,
					});
				} else {
					pending.reject(
						new Error(
							"Invalid verification response received from scheduler worker.",
						),
					);
				}
			}
		}

		if (
			message.action === "fetch_faction_members_response" &&
			message.requestId
		) {
			const pending = pendingFetchFactionMembersRequests.get(message.requestId);
			if (pending) {
				clearTimeout(pending.timer);
				pendingFetchFactionMembersRequests.delete(message.requestId);
				if (
					message.data.error &&
					(!message.data.members || message.data.members.length === 0)
				) {
					pending.reject(new Error(message.data.error));
				} else {
					pending.resolve(message.data.members ?? []);
				}
			}
		}

		for (const listener of messageListeners) {
			try {
				listener(message);
			} catch (err) {
				logger.error("Error in IPC message listener:", err);
			}
		}
	},
);

export const ipcClient = workerIpcClient;

// Bot Socket Server listening for direct incoming requests on bot.sock
export const botIpcServer = new IpcServer<IpcMessage>(
	IPC_SOCKET_PATHS.bot,
	(message) => {
		for (const listener of messageListeners) {
			try {
				listener(message);
			} catch (err) {
				logger.error("Error in Bot IPC message listener:", err);
			}
		}
	},
);

if (process.env.NODE_ENV !== "test" && !process.env.BUN_TEST) {
	botIpcServer.start().catch((err) => {
		logger.error("Failed to start Bot IPC server:", err);
	});
}

/**
 * Registers IPC message listeners for real-time bot event dispatches (reaction roles, faction map, territory alerts, cron verification).
 */
export function setupBotIpcListeners(client: Client): void {
	addIpcMessageListener((message) => {
		if (message.action === "sync_guild_commands") {
			const guildId = message.data?.guildId;
			if (typeof guildId === "string") {
				void deployGuildCommands(guildId);
			}
		} else if (message.action === "sync_reaction_roles") {
			void syncReactionRoleMessages(client, message.data?.guildId);
		} else if (message.action === "sync_faction_map") {
			void updateFactionMapChannel(client, message.data?.guildId);
		} else if (message.action === "sync_faction_monitoring") {
			void updateFactionRevivesChannel(
				client,
				message.data?.guildId,
				message.data?.monitorId,
				message.data?.members && message.data?.factionId
					? {
							factionId: message.data.factionId,
							factionName: message.data.factionName,
							members: message.data.members,
						}
					: undefined,
			);
		} else if (message.action === "sync_elims_item_requests") {
			void updateElimsItemRequestsChannel(
				client,
				message.data?.guildId,
				message.data?.config,
			);
			void updateElimsArmoryStorageChannel(client, message.data?.guildId);
			void syncElimsStockHoldersChannel(client, message.data?.guildId);
		} else if (message.action === "sync_elims_giveaways") {
			void updateGiveawayChannel(client, message.data?.guildId);
		} else if (message.action === "sync_alliance_key_donation") {
			void updateAllianceKeyDonationChannel(client, message.data?.guildId);
		} else if (message.action === "sync_elims_key_donation") {
			void updateElimsKeyDonationChannel(client, message.data?.guildId);
		} else if (message.action === "sync_elims_live_data") {
			void updateElimsLiveDataChannel(client, message.data?.guildId, {
				previousChannelId: message.data?.previousChannelId,
				previousMessageId: message.data?.previousMessageId,
			});
		} else if (message.action === "elims_assign_stat_roles") {
			const guildId = message.data?.guildId;
			const roleMappings = message.data?.roleMappings as
				Record<string, string> | undefined;
			if (typeof guildId === "string" && roleMappings) {
				void autoAssignElimsStatRoles(client, guildId, roleMappings);
			}
		} else if (message.action === "sync_elims_guild") {
			const guildId = message.data?.guildId;
			if (typeof guildId === "string") {
				const guildName = client.guilds.cache.get(guildId)?.name;
				logger.info(
					`Elims guild configuration updated via IPC for ${guildName ? `server "${guildName}"` : "guild"}.`,
				);
				void getTargetGuildIds();
				void deployGuildCommands(guildId, guildName);
				void updateElimsItemRequestsChannel(client, guildId);
				void updateGiveawayChannel(client, guildId);
				void updateElimsKeyDonationChannel(client, guildId);
				void updateElimsLiveDataChannel(client, guildId);
			}
		} else if (message.action === "reset_elims_guild") {
			logger.info("Elims guild configuration was reset via IPC.");
			void getTargetGuildIds();
		} else if (message.action === "sync_authorized_guilds") {
			const guildId = message.data?.guildId;
			if (typeof guildId === "string") {
				const guildName = client.guilds.cache.get(guildId)?.name;
				logger.info(
					`Authorized target guilds updated via IPC for ${guildName ? `server "${guildName}"` : "guild"}.`,
				);
				void getTargetGuildIds();
				void deployGuildCommands(guildId, guildName);
			}
		} else if (message.action === "deauthorize_guild") {
			const guildId = message.data?.guildId;
			if (typeof guildId === "string") {
				const guild = client.guilds.cache.get(guildId);
				const guildName = guild?.name;
				logger.info(
					`Server "${guildName ?? "guild"}" was deauthorized via IPC.`,
				);
				void getTargetGuildIds();
				if (guild) {
					void guild.leave().catch((err) => {
						logger.error(
							`Failed to leave deauthorized server "${guild.name}":`,
							err,
						);
					});
				}
			}
		} else if (message.action === "subversive_recruitment_alert") {
			void handleSubversiveRecruitmentAlert(client, message.data);
		} else if (message.action === "subversive_stock_alerts" && message.data) {
			void handleSubversiveStockAlerts(client, message.data);
		} else if (message.action === "subversive_chain_alert" && message.data) {
			void handleSubversiveChainAlert(client, message.data);
		} else if (message.action === "user_stock_alerts" && message.data) {
			void handleUserStockAlerts(client, message.data);
		} else if (message.action === "capital_alert" && message.data) {
			void handleCapitalAlert(client, message.data);
		} else if (message.action === "capital_paper_alert" && message.data) {
			void handleCapitalPaperAlert(client, message.data);
		} else if (message.action === "capital_personal_alert" && message.data) {
			void handleCapitalPersonalAlert(client, message.data);
		} else if (message.action === "yaba_charts") {
			void handleYabaCharts(client, message.data);
		} else if (
			(message.action as string) === "sync_yaba_channels" &&
			"data" in message &&
			message.data
		) {
			const guildId = (message.data as unknown as { guildId?: string }).guildId;
			void syncYabaChartChannels(client, guildId);
		} else if (message.action === "user_shoplifting_alerts" && message.data) {
			void handleUserShopliftingAlerts(client, message.data);
		} else if (
			message.action === "subversive_rw_displays_update" &&
			message.data
		) {
			void updateRwPrimaryDisplays(client, message.data);
		} else if (
			message.action === "subversive_rw_traveling_update" &&
			message.data
		) {
			void updateRwTravelingDisplays(client, message.data);
		} else if (
			message.action === "subversive_rw_friendly_update" &&
			message.data
		) {
			void updateRwFriendlyDisplays(client, message.data);
		} else if (message.action === "post_dibs_alert" && message.data) {
			const channelId = message.data.channelId as string;
			const dibs = message.data
				.dibs as unknown as import("@sentinel/schemas").DibsRecord;
			if (channelId && dibs) {
				void postDibsAlert(client, channelId, dibs);
			}
		} else if (message.action === "edit_dibs_alert" && message.data) {
			const channelId = message.data.channelId as string;
			const messageId = message.data.messageId as string;
			const dibs = message.data
				.dibs as unknown as import("@sentinel/schemas").DibsRecord;
			const status = message.data.status as "open" | "claimed";
			if (channelId && messageId && dibs && status) {
				void updateDibsAlert(client, channelId, messageId, dibs, status);
			}
		} else if (message.action === "delete_dibs_alert" && message.data) {
			const channelId = message.data.channelId as string;
			const messageId = message.data.messageId as string;
			if (channelId && messageId) {
				void deleteDibsAlert(client, channelId, messageId);
			}
		} else if (message.action === "sync_dibs_requests_board" && message.data) {
			const channelId = message.data.channelId as string;
			const factionId = message.data.factionId as number;
			const requests = (message.data.requests ??
				[]) as import("@sentinel/schemas").DibsRequest[];
			const dibs = (message.data.dibs ??
				[]) as import("@sentinel/schemas").DibsRecord[];
			if (channelId && Number.isFinite(factionId)) {
				void syncDibsRequestsBoard(client, channelId, {
					factionId,
					requests,
					dibs,
				});
			}
		} else if (message.action === "sweep_dibs_channel" && message.data) {
			const channelId = message.data.channelId as string;
			const liveMessageIds = (message.data.liveMessageIds ?? []) as string[];
			const trackedMessageIds = (message.data.trackedMessageIds ??
				[]) as string[];
			const maxAgeHours = (message.data.maxAgeHours as number) ?? 6;
			if (channelId) {
				void sweepDibsChannel(client, channelId, {
					liveMessageIds,
					trackedMessageIds,
					maxAgeHours,
				});
			}
		} else if (
			message.action === "post_merc_contract_announcement" &&
			message.data
		) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const contract = message.data
				.contract as import("@sentinel/database").MercContract;
			const mercRoleId = message.data.mercRoleId as string | undefined | null;
			if (guildId && channelName && contract) {
				void postMercContractAnnouncement(
					client,
					guildId,
					channelName,
					contract,
					mercRoleId,
				);
			}
		} else if (message.action === "post_merc_target_alert" && message.data) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const contractId = message.data.contractId as string;
			const target = message.data
				.target as import("../merc-alert-distributor").MercTargetAlertData;
			const mercRoleId = message.data.mercRoleId as string | undefined | null;
			if (guildId && channelName && contractId && target) {
				void (async () => {
					const messageId = await postMercTargetAlert(
						client,
						guildId,
						channelName,
						contractId,
						target,
						mercRoleId,
					);
					if (messageId) {
						workerIpcClient.send({
							action: "merc_target_message_recorded",
							data: {
								contractId,
								targetId: target.targetId,
								messageId,
								channelName,
							},
						});
					}
				})();
			}
		} else if (message.action === "update_merc_target_alert" && message.data) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const messageId = message.data.messageId as string;
			const contractId = message.data.contractId as string;
			const target = message.data
				.target as import("../merc-alert-distributor").MercTargetAlertData;
			if (guildId && channelName && messageId && contractId && target) {
				void updateMercTargetAlert(
					client,
					guildId,
					channelName,
					messageId,
					contractId,
					target,
				);
			}
		} else if (message.action === "delete_merc_target_alert" && message.data) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const messageId = message.data.messageId as string;
			if (guildId && channelName && messageId) {
				void deleteMercTargetAlert(client, guildId, channelName, messageId);
			}
		} else if (
			message.action === "delete_all_merc_target_alerts" &&
			message.data
		) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const contractId = message.data.contractId as string;
			if (guildId && channelName && contractId) {
				void deleteAllMercTargetAlerts(
					client,
					guildId,
					channelName,
					contractId,
				);
			}
		} else if (message.action === "post_merc_hit_log" && message.data) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const hitData = message.data.hitData as {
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
			};
			if (guildId && channelName && hitData) {
				void postMercHitLog(client, guildId, channelName, hitData);
			}
		} else if (
			message.action === "post_merc_contract_end_summary" &&
			message.data
		) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const contract = message.data
				.contract as import("@sentinel/database").MercContract;
			const summary = message.data
				.summary as import("@sentinel/database").MercContractSummaryReport;
			if (guildId && channelName && contract && summary) {
				void postMercContractEndSummary(
					client,
					guildId,
					channelName,
					contract,
					summary,
				);
			}
		} else if (message.action === "post_merc_contract_paid" && message.data) {
			const guildId = message.data.guildId as string;
			const channelName = message.data.channelName as string;
			const contract = message.data
				.contract as import("@sentinel/database").MercContract;
			const summary = message.data
				.summary as import("@sentinel/database").MercContractSummaryReport;
			const paidAt = message.data.paidAt as string;
			if (guildId && channelName && contract && summary) {
				void postMercContractPaid(
					client,
					guildId,
					channelName,
					contract,
					summary,
					paidAt,
				);
			}
		} else if (
			message.action === "delete_merc_upcoming_announcement" &&
			message.data
		) {
			const guildId = message.data.guildId as string;
			const contractId = message.data.contractId as string;
			const factionId = message.data.factionId as number;
			const messageId = message.data.messageId as string | undefined;
			const channelName = message.data.channelName as string | undefined;
			if (guildId && contractId) {
				void deleteUpcomingContractAnnouncement(client, guildId, {
					id: contractId,
					factionId,
					upcomingMessageId: messageId,
					upcomingChannelId: channelName,
				});
			}
		} else if (
			message.action === "sync_merc_contract_creation" &&
			message.data
		) {
			const guildId = message.data.guildId as string | undefined;
			void updateMercContractCreationChannel(client, guildId);
		} else if (
			message.action === "archive_merc_client_channel" &&
			message.data
		) {
			const guildId = message.data.guildId as string;
			const channelId = message.data.channelId as string;
			const clientDiscordId = message.data.clientDiscordId as
				string | undefined;
			const reason = message.data.reason as string | undefined;
			if (guildId && channelId) {
				void archiveMercClientChannel(
					client,
					guildId,
					channelId,
					clientDiscordId,
					reason,
				);
			}
		} else if (message.action === "check_expired_merc_tokens") {
			void processExpiredMercContractTokens(client);
		} else if (message.action === "cleanup_archived_merc_channels") {
			const maxAge = (message.data as { maxAgeDays?: number } | undefined)
				?.maxAgeDays;
			void cleanupOldArchivedMercChannels(client, maxAge ?? 7);
		} else if (
			message.action === "update_merc_revivables_list" &&
			message.data
		) {
			void updateMercRevivablesList(client, message.data);
		} else if (
			message.action === "bulk_verification_progress" &&
			message.requestId?.startsWith("cron-")
		) {
			void handleCronVerificationProgress(
				client,
				message.requestId,
				message.data,
			);
		} else if (
			message.action === "guild_members_request" &&
			message.requestId &&
			message.data?.guildId
		) {
			const guildId = message.data.guildId;
			const requestId = message.requestId;
			void (async () => {
				try {
					const guild =
						client.guilds.cache.get(guildId) ||
						(await client.guilds.fetch(guildId).catch(() => null));
					if (!guild) {
						workerIpcClient.send({
							action: "guild_members_response",
							requestId,
							data: {
								guildId,
								members: [],
								error: `Guild ${guildId} not found on Discord client.`,
							},
						});
						return;
					}

					const guildMembers = await guild.members.fetch();
					const humanMembers = guildMembers.filter((m) => !m.user.bot);
					const members: GuildMemberVerificationInput[] = humanMembers.map(
						(m) => ({
							discordId: m.id,
							currentRoleIds: Array.from(m.roles.cache.keys()),
							currentNickname: m.nickname,
						}),
					);

					workerIpcClient.send({
						action: "guild_members_response",
						requestId,
						data: {
							guildId,
							members,
						},
					});
				} catch (err) {
					const guildName = client.guilds.cache.get(guildId)?.name;
					logger.error(
						`Failed to fetch guild members for ${guildName ? `server "${guildName}"` : "guild"}:`,
						err,
					);
					workerIpcClient.send({
						action: "guild_members_response",
						requestId,
						data: {
							guildId,
							members: [],
							error: err instanceof Error ? err.message : String(err),
						},
					});
				}
			})();
		} else if ("data" in message && message.data) {
			handleTerritoryAlert(
				client,
				message.action,
				message.data as Record<string, unknown>,
			);
		}
	});
}
