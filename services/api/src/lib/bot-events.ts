import { enqueueBotEvent } from "@sentinel/queue";
import { Logger } from "@sentinel/utils";

const logger = new Logger("API", "BotEvents");

/**
 * Enqueues one fire-and-forget bot event on the bot-events queue.
 *
 * Resolves `true` once the job is queued, `false` if enqueueing failed
 * (Redis unreachable). Delivery to Discord is the bot's job; callers treat
 * `false` as "the bot will pick this up late or not at all" and continue.
 * This replaces the former per-call Unix-socket connection to the bot
 * (`notifyBotAction` over UDS).
 */
export async function notifyBotAction(
	action: string,
	data?: Record<string, unknown>,
): Promise<boolean> {
	try {
		await enqueueBotEvent(action, data ?? {});
		return true;
	} catch (err) {
		logger.warn(`Could not enqueue bot event (${action}):`, err);
		return false;
	}
}

/**
 * Dispatches a bot event to re-synchronize registered slash commands for
 * the given guild.
 */
export async function syncGuildCommands(guildId: string): Promise<boolean> {
	return notifyBotAction("sync_guild_commands", { guildId });
}

/**
 * Dispatches a bot event to update or refresh faction monitoring embeds
 * for the given guild.
 */
export async function syncFactionMonitoring(
	guildId: string,
	monitorId?: string,
): Promise<boolean> {
	return notifyBotAction("sync_faction_monitoring", { guildId, monitorId });
}

/**
 * Dispatches a bot event to update reaction roles for the given guild.
 */
export async function syncReactionRoles(guildId: string): Promise<boolean> {
	return notifyBotAction("sync_reaction_roles", { guildId });
}

/**
 * Dispatches a bot event to refresh the faction territory map channel for
 * the given guild.
 */
export async function syncFactionMap(guildId: string): Promise<boolean> {
	return notifyBotAction("sync_faction_map", { guildId });
}

/**
 * Dispatches a bot event when the Elims tournament guild configuration
 * (active server or admin roles) is set up or updated.
 */
export async function syncElimsGuild(
	guildId: string,
	data?: Record<string, unknown>,
): Promise<boolean> {
	return notifyBotAction("sync_elims_guild", { guildId, ...data });
}

/**
 * Dispatches a bot event when the Elims guild configuration is reset.
 */
export async function resetElimsGuild(): Promise<boolean> {
	return notifyBotAction("reset_elims_guild");
}

/**
 * Dispatches a bot event to synchronize the Elims Item Requests module
 * (channels, roles, allowed items, or embed maintenance).
 */
export async function syncElimsItemRequests(
	guildId: string,
	config?: Record<string, unknown>,
): Promise<boolean> {
	return notifyBotAction("sync_elims_item_requests", { guildId, config });
}

/**
 * Dispatches a bot event to synchronize the Elims Giveaways module
 * (channels, roles, or persistent embed maintenance).
 */
export async function syncElimsGiveaways(guildId: string): Promise<boolean> {
	return notifyBotAction("sync_elims_giveaways", { guildId });
}

/**
 * Dispatches a bot event to refresh the Alliance key donation embed.
 */
export async function syncAllianceKeyDonation(
	guildId: string,
): Promise<boolean> {
	return notifyBotAction("sync_alliance_key_donation", { guildId });
}

/**
 * Dispatches a bot event to synchronize the Elims API Key Donation module
 * (persistent channel embed maintenance).
 */
export async function syncElimsKeyDonation(guildId: string): Promise<boolean> {
	return notifyBotAction("sync_elims_key_donation", { guildId });
}

/**
 * Dispatches a bot event to synchronize the Elims Live Data module
 * (persistent standings embed maintenance).
 */
export async function syncElimsLiveData(
	guildId: string,
	options?: {
		previousChannelId?: string | null;
		previousMessageId?: string | null;
	},
): Promise<boolean> {
	return notifyBotAction("sync_elims_live_data", {
		guildId,
		previousChannelId: options?.previousChannelId,
		previousMessageId: options?.previousMessageId,
	});
}

/**
 * Dispatches a bot event when a guild is authorized in Sentinel.
 */
export async function syncAuthorizedGuilds(guildId: string): Promise<boolean> {
	return notifyBotAction("sync_authorized_guilds", { guildId });
}

/**
 * Dispatches a bot event when a guild is deauthorized. (Named distinctly
 * from the database layer's `deauthorizeGuild` row update.)
 */
export async function notifyGuildDeauthorized(
	guildId: string,
): Promise<boolean> {
	return notifyBotAction("deauthorize_guild", { guildId });
}

/**
 * Dispatches a bot event to auto-assign roles to guild members based on
 * stat distribution.
 */
export async function assignElimsStatRoles(
	guildId: string,
	roleMappings: Record<string, string>,
): Promise<boolean> {
	return notifyBotAction("elims_assign_stat_roles", { guildId, roleMappings });
}

/**
 * Dispatches a bot event to synchronize the mercenary contract creation
 * embed.
 */
export async function syncMercContractCreation(
	guildId: string,
): Promise<boolean> {
	return notifyBotAction("sync_merc_contract_creation", { guildId });
}
