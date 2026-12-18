import {
	attachQueueJobTimingLogger,
	BOT_RPC_QUEUE_NAME,
	createBotRpcWorker,
	type SentinelWorker,
} from "@sentinel/queue";
import {
	type GuildMemberVerificationInput,
	isNonEmptyString,
	isRecord,
} from "@sentinel/schemas";
import type { Client } from "discord.js";

import { logger } from "./logger";

/**
 * Dispatches one bot-rpc job by name, validating the payload at the queue
 * boundary first. Exported for tests; the consumer below is the production
 * entry point.
 */
export async function handleBotRpcJob(
	client: Client,
	job: { name: string; data: { payload?: unknown } },
) {
	switch (job.name) {
		case "guild_members_request": {
			const payload = job.data.payload;
			const guildId =
				isRecord(payload) && isNonEmptyString(payload.guildId)
					? payload.guildId
					: null;
			if (!guildId) {
				return {
					ok: false,
					error: "guild_members_request payload requires a guildId",
				};
			}
			try {
				const guild =
					client.guilds.cache.get(guildId) ||
					(await client.guilds.fetch(guildId).catch(() => null));
				if (!guild) {
					return {
						ok: false,
						error: `Guild ${guildId} not found on Discord client.`,
					};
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

				return { ok: true, data: { members } };
			} catch (err) {
				const guildName = client.guilds.cache.get(guildId)?.name;
				logger.error(
					`Failed to fetch guild members for ${guildName ? `server "${guildName}"` : "guild"}:`,
					err,
				);
				return {
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		}
		default:
			return { ok: false, error: `Unknown RPC action: ${job.name}` };
	}
}

/**
 * Start consuming synchronous RPC requests from the bot-rpc queue.
 *
 * The `guild_members_request` case answers queued callers (the worker
 * service's verification cycle and member-stats sync) that need the bot's
 * live guild roster — state only this process can see. The returned worker
 * must be closed by the caller's shutdown path.
 */
export function startBotRpcWorker(client: Client): SentinelWorker {
	const worker = createBotRpcWorker((job) => handleBotRpcJob(client, job));
	attachQueueJobTimingLogger(worker, logger, {
		queueName: BOT_RPC_QUEUE_NAME,
	});

	// No local "error" listener: the queue factory's handler already logs
	// Redis/backend errors once through the Logger — a second listener
	// here would double-log every outage.

	return worker;
}
