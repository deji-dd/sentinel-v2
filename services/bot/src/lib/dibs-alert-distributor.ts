import type { DibsRecord, DibsRequest } from "@sentinel/schemas";
import {
	ActionRowBuilder,
	ButtonBuilder,
	type ButtonInteraction,
	ButtonStyle,
	type Client,
	ComponentType,
	type Message,
	MessageFlags,
	type TextChannel,
} from "discord.js";

import { createBaseEmbed, EMBED_COLORS } from "./embeds";
import { internalBotHeaders } from "./internal-bot-auth";
import { logger } from "./logger";

const API_BASE_URL =
	process.env.API_URL ||
	(process.env.API_PORT
		? `http://127.0.0.1:${process.env.API_PORT}`
		: "http://127.0.0.1:3002");

function formatStats(num: number | null | undefined): string {
	if (!num || !Number.isFinite(num)) return "Unknown";
	if (num >= 1e15) return `${(num / 1e15).toFixed(2)}Q`;
	if (num >= 1e12) return `${(num / 1e12).toFixed(2)}T`;
	if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
	if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
	if (num >= 1e3) return `${(num / 1e3).toFixed(1)}k`;
	return Math.round(num).toLocaleString();
}

/**
 * Builds the ActionRow containing interactive buttons for a Dibs embed (strictly zero emojis).
 */
function buildDibsActionRow(
	targetId: number,
	status: "open" | "claimed",
): ActionRowBuilder<ButtonBuilder> {
	const row = new ActionRowBuilder<ButtonBuilder>();

	if (status === "open") {
		row.addComponents(
			new ButtonBuilder()
				.setCustomId(`dibs_claim:${targetId}`)
				.setLabel("Claim Dibs")
				.setStyle(ButtonStyle.Primary),
		);
	} else {
		row.addComponents(
			new ButtonBuilder()
				.setCustomId(`dibs_release:${targetId}`)
				.setLabel("Release Dibs")
				.setStyle(ButtonStyle.Secondary),
		);
	}

	row.addComponents(
		new ButtonBuilder()
			.setStyle(ButtonStyle.Link)
			.setLabel("Profile")
			.setURL(`https://www.torn.com/profiles.php?XID=${targetId}`),
		new ButtonBuilder()
			.setStyle(ButtonStyle.Link)
			.setLabel("Attack")
			.setURL(`https://www.torn.com/page.php?sid=attack&user2ID=${targetId}`),
	);

	return row;
}

/**
 * Posts a new Dibs callout embed to the specified Discord channel when target enters lead time.
 */
export async function postDibsAlert(
	client: Client,
	channelId: string,
	dibs: DibsRecord,
): Promise<void> {
	try {
		const channel = (await client.channels
			.fetch(channelId)
			.catch(() => null)) as TextChannel | null;
		if (!channel || !("send" in channel)) {
			logger.warn(`Dibs channel not found or not sendable: ${channelId}`);
			return;
		}

		const targetProfileUrl = `https://www.torn.com/profiles.php?XID=${dibs.targetId}`;
		const embed = createBaseEmbed(
			`${dibs.targetName} [${dibs.targetId}]`,
			`Target: [${dibs.targetName} [${dibs.targetId}]](${targetProfileUrl})\nLevel ${dibs.targetLevel} | Estimated BS: ${formatStats(dibs.estimatedBs)}`,
			EMBED_COLORS.PRIMARY,
		);

		embed.addFields(
			{
				name: "Hospital Exit",
				value: `<t:${dibs.hospitalUntil}:R> (<t:${dibs.hospitalUntil}:T>)`,
				inline: true,
			},
			{
				name: "Status",
				value: "Available for Claim",
				inline: true,
			},
		);

		const row = buildDibsActionRow(dibs.targetId, "open");
		const msg = await channel.send({ embeds: [embed], components: [row] });

		// Notify API of messageId so future edits/deletes know the exact Discord message
		await fetch(`${API_BASE_URL}/v2/subversive/dibs/record-message`, {
			method: "POST",
			headers: internalBotHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({
				targetId: dibs.targetId,
				channelId,
				messageId: msg.id,
			}),
		}).catch((err) => {
			logger.warn("Failed recording dibs message ID with Sentinel API:", err);
		});
	} catch (err) {
		logger.error("Failed to post dibs alert to Discord:", err);
	}
}

/**
 * Updates an existing Dibs alert message when claimed, released, or lock expired.
 */
export async function updateDibsAlert(
	client: Client,
	channelId: string,
	messageId: string,
	dibs: DibsRecord,
	status: "open" | "claimed",
): Promise<void> {
	try {
		const channel = (await client.channels
			.fetch(channelId)
			.catch(() => null)) as TextChannel | null;
		if (!channel || !("messages" in channel)) return;

		const isClaimed = status === "claimed";
		const claimantDisplay =
			dibs.claimedBy?.tornId && dibs.claimedBy?.tornName
				? `[${dibs.claimedBy.tornName} [${dibs.claimedBy.tornId}]](https://www.torn.com/profiles.php?XID=${dibs.claimedBy.tornId})`
				: (dibs.claimedBy?.tornName ??
					dibs.claimedBy?.discordTag ??
					"Teammate");

		const statusText = isClaimed
			? `Claimed by ${claimantDisplay} (<t:${Math.floor((dibs.claimedAt || Date.now()) / 1000)}:R>)`
			: "Available for Claim (Lock released)";

		const targetProfileUrl = `https://www.torn.com/profiles.php?XID=${dibs.targetId}`;
		const embed = createBaseEmbed(
			`${dibs.targetName} [${dibs.targetId}]`,
			`Target: [${dibs.targetName} [${dibs.targetId}]](${targetProfileUrl})\nLevel ${dibs.targetLevel} | Estimated BS: ${formatStats(dibs.estimatedBs)}`,
			isClaimed ? EMBED_COLORS.WARNING : EMBED_COLORS.PRIMARY,
		);

		embed.addFields(
			{
				name: "Hospital Exit",
				value: `<t:${dibs.hospitalUntil}:R> (<t:${dibs.hospitalUntil}:T>)`,
				inline: true,
			},
			{
				name: "Status",
				value: statusText,
				inline: true,
			},
		);

		const row = buildDibsActionRow(dibs.targetId, status);
		// Edit by id instead of fetching first: claim/release runs on the same
		// latency-sensitive path as the merc target buttons.
		const edited = await channel.messages
			.edit(messageId, { embeds: [embed], components: [row] })
			.catch(() => null);
		if (!edited) return;
	} catch (err) {
		logger.warn("Failed to update dibs alert in Discord:", err);
	}
}

/**
 * Deletes a Dibs message when the target has been downed in hospital.
 */
export async function deleteDibsAlert(
	client: Client,
	channelId: string,
	messageId: string,
): Promise<void> {
	try {
		const channel = (await client.channels
			.fetch(channelId)
			.catch(() => null)) as TextChannel | null;
		if (!channel || !("messages" in channel)) return;

		await channel.messages.delete(messageId).catch(() => {});
	} catch (err) {
		logger.warn("Failed deleting downed target dibs alert:", err);
	}
}

/**
 * Identifies whether a message is one of our dibs callouts.
 *
 * The claim/release button customIds are the discriminator: only this bot posts
 * `dibs_claim:` / `dibs_release:` components, and it authorises deletion on that
 * basis alone. We never delete anything we cannot prove we created.
 */
function isDibsCalloutMessage(message: Message): boolean {
	return message.components.some((row) => {
		// TopLevelComponent may be a FileComponent, which has no sub-components.
		if (row.type !== ComponentType.ActionRow) return false;

		return row.components.some((component) => {
			const data = component.toJSON() as { custom_id?: string };
			const customId = data.custom_id;
			return (
				typeof customId === "string" &&
				(customId.startsWith("dibs_claim:") ||
					customId.startsWith("dibs_release:"))
			);
		});
	});
}

export interface DibsSweepResult {
	deleted: number;
	skippedNotOurs: number;
	deletedTooOld: number;
	deletedOrphaned: number;
}

/**
 * Reconciles a dibs channel by deleting our own dibs messages that are either
 * past the configured max age or no longer present in the API's live set.
 *
 * This is the safety net for orphans the normal lifecycle cannot clean:
 * wars that were termed, API restarts that lost in-memory state, and queue
 * deliveries that failed. Messages are only ever deleted when this bot authored
 * them, so unrelated channel content is never touched.
 */
export async function sweepDibsChannel(
	client: Client,
	channelId: string,
	options: {
		liveMessageIds: string[];
		trackedMessageIds: string[];
		maxAgeHours: number;
		scanLimit?: number;
	},
): Promise<DibsSweepResult> {
	const result: DibsSweepResult = {
		deleted: 0,
		skippedNotOurs: 0,
		deletedTooOld: 0,
		deletedOrphaned: 0,
	};

	try {
		const channel = (await client.channels
			.fetch(channelId)
			.catch(() => null)) as TextChannel | null;
		if (!channel || !("messages" in channel)) return result;

		const live = new Set(options.liveMessageIds);
		const tracked = new Set(options.trackedMessageIds);
		const scanLimit = options.scanLimit ?? 100;

		// Only look back as far as the configured max age plus a margin, so a long
		// channel does not turn every sweep into a full-history scan.
		const maxAgeMs = Math.max(1, options.maxAgeHours) * 60 * 60 * 1000;
		const oldestRelevant = Date.now() - maxAgeMs * 2;

		const messages = await channel.messages
			.fetch({ limit: scanLimit })
			.catch(() => null);
		if (!messages) return result;

		const toDelete: Message[] = [];

		for (const message of messages.values()) {
			// Never delete a live dibs, regardless of age.
			if (live.has(message.id)) continue;

			// Author gate: only delete messages this bot posted.
			if (
				message.author?.bot !== true ||
				message.author.id !== client.user?.id ||
				!isDibsCalloutMessage(message)
			) {
				if (tracked.has(message.id)) result.skippedNotOurs++;
				continue;
			}

			if (message.createdTimestamp < oldestRelevant) continue;

			const tooOld = Date.now() - message.createdTimestamp >= maxAgeMs * 1000;

			// Orphan = ours, not live, and still tracked (so the API knows about it
			// but no longer considers it active). Older ones are removed purely on age.
			const orphaned = tracked.has(message.id);

			if (tooOld || orphaned) {
				toDelete.push(message);
				if (tooOld) result.deletedTooOld++;
				if (orphaned) result.deletedOrphaned++;
			}
		}

		if (toDelete.length > 0) {
			// bulkDelete only accepts messages younger than 14 days.
			const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
			const bulkDeleteable = toDelete.filter(
				(m) => m.createdTimestamp > cutoff,
			);

			if (bulkDeleteable.length > 0) {
				await channel.bulkDelete(bulkDeleteable, true).catch(() => {});
				result.deleted += bulkDeleteable.length;
			}

			for (const message of toDelete) {
				if (message.createdTimestamp <= cutoff) {
					await message.delete().catch(() => {});
					result.deleted++;
				}
			}
		}

		logger.info(
			`Dibs sweep ${channelId}: removed ${result.deleted} message(s) ` +
				`(${result.deletedOrphaned} orphaned, ${result.deletedTooOld} expired).`,
		);
	} catch (err) {
		logger.warn("Failed sweeping dibs channel:", err);
	}

	return result;
}

/**
 * Handles a Discord button interaction for claiming dibs.
 */
export async function handleDibsClaimButton(
	interaction: ButtonInteraction,
): Promise<void> {
	const targetIdStr = interaction.customId.split(":")[1];
	const targetId = Number.parseInt(targetIdStr ?? "", 10);
	if (!targetId || Number.isNaN(targetId)) return;

	try {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const res = await fetch(
			`${API_BASE_URL}/v2/subversive/dibs/claim-discord`,
			{
				method: "POST",
				headers: internalBotHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({
					targetId,
					discordUserId: interaction.user.id,
					discordUsername: interaction.user.tag || interaction.user.username,
				}),
			},
		);

		let json: {
			success?: boolean;
			error?: string;
			dibs?: DibsRecord;
			postHospTimeoutSeconds?: number;
		} = {};

		try {
			json = (await res.json()) as typeof json;
		} catch {
			json = { error: `Server response error (${res.status})` };
		}

		if (json.success && json.dibs) {
			const claimant =
				json.dibs.claimedBy?.tornName && json.dibs.claimedBy?.tornId
					? `${json.dibs.claimedBy.tornName} [${json.dibs.claimedBy.tornId}]`
					: "You";

			const timeout = json.postHospTimeoutSeconds ?? 20;
			await interaction.editReply({
				content: `Dibs confirmed for ${json.dibs.targetName} [${json.dibs.targetId}] by ${claimant}. You have ${timeout} seconds after hospital exit to initiate attack.`,
			});
		} else {
			await interaction.editReply({
				content: json.error || "Unable to claim dibs.",
			});
		}
	} catch (err) {
		logger.error("Error claiming dibs via Discord button:", err);
		if (interaction.deferred || interaction.replied) {
			await interaction
				.editReply({
					content: "Internal error processing claim. Please try again.",
				})
				.catch(() => {});
		} else {
			await interaction
				.reply({
					content: "Internal error processing claim. Please try again.",
					flags: MessageFlags.Ephemeral,
				})
				.catch(() => {});
		}
	}
}

/**
 * Handles a Discord button interaction for releasing dibs.
 */
const BOARD_FOOTER_PREFIX = "Sentinel · dibs-board:";
const boardLocks = new Map<string, Promise<void>>();
const boardMessageIds = new Map<string, string>();

function boardKey(channelId: string, factionId: number): string {
	return `${channelId}:${factionId}`;
}

/**
 * Maintains the single persistent dibs board embed in a channel.
 *
 * The marker lives in the footer so the message can be found again after a bot
 * restart. Board updates are serialised per channel/faction: two rapid claim or
 * request changes must not each create their own copy of the board.
 */
export async function syncDibsRequestsBoard(
	client: Client,
	channelId: string,
	data: {
		factionId: number;
		requests: DibsRequest[];
		dibs: DibsRecord[];
	},
): Promise<void> {
	const key = boardKey(channelId, data.factionId);
	const previous = boardLocks.get(key) ?? Promise.resolve();
	const run = previous.then(async () => {
		try {
			const channel = (await client.channels
				.fetch(channelId)
				.catch(() => null)) as TextChannel | null;
			if (!channel || !("messages" in channel)) return;

			const marker = `${BOARD_FOOTER_PREFIX}${data.factionId}`;
			let message: Message | null = null;
			const cachedId = boardMessageIds.get(key);
			if (cachedId) {
				message = await channel.messages.fetch(cachedId).catch(() => null);
			}
			if (
				!message ||
				!message.embeds.some((embed) => embed.footer?.text === marker)
			) {
				const recent = await channel.messages
					.fetch({ limit: 50 })
					.catch(() => null);
				message =
					recent?.find(
						(candidate) =>
							candidate.author?.id === client.user?.id &&
							candidate.embeds.some((embed) => embed.footer?.text === marker),
					) ?? null;
			}

			const embed = createBaseEmbed(
				"Upcoming Dibs",
				"Standing requests and hospital callouts. The next eligible dibs goes to the first member in range — requests made here and in the userscript share one list.",
				EMBED_COLORS.DARK,
			).setFooter({ text: marker });

			const queue = [...data.requests].sort(
				(a, b) => a.requestedAt - b.requestedAt || a.tornId - b.tornId,
			);
			const queueLines = queue.slice(0, 15).map((request, index) => {
				const name =
					request.tornName && request.tornId
						? `[${request.tornName} [${request.tornId}]](https://www.torn.com/profiles.php?XID=${request.tornId})`
						: request.tornName;
				return `**${index + 1}.** ${name} · FF ${request.minFF.toFixed(1)}–${request.maxFF.toFixed(1)} · ${request.platform}`;
			});
			if (queue.length > 15) queueLines.push(`…and ${queue.length - 15} more`);
			embed.addFields({
				name: `Request Queue (${queue.length})`,
				value:
					queueLines.length > 0
						? queueLines.join("\n")
						: "No standing requests.",
				inline: false,
			});

			const upcoming = [...data.dibs].sort(
				(a, b) => a.hospitalUntil - b.hospitalUntil,
			);
			const upcomingLines = upcoming.slice(0, 15).map((dibs) => {
				const holder =
					dibs.status === "claimed"
						? `claimed by ${dibs.claimedBy?.tornName ?? dibs.claimedBy?.discordTag ?? "a member"}`
						: "open";
				return `• ${dibs.targetName} [${dibs.targetId}] · FF ${dibs.fairFight.toFixed(2)} · <t:${dibs.hospitalUntil}:R> · ${holder}`;
			});
			if (upcoming.length > 15)
				upcomingLines.push(`…and ${upcoming.length - 15} more`);
			embed.addFields({
				name: `Upcoming Dibs (${upcoming.length})`,
				value:
					upcomingLines.length > 0
						? upcomingLines.join("\n")
						: "No targets in hospital range right now.",
				inline: false,
			});

			const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setCustomId(`dibs_board_request:${data.factionId}`)
					.setLabel("Request Dibs (FF 2–4)")
					.setStyle(ButtonStyle.Primary),
				new ButtonBuilder()
					.setCustomId(`dibs_board_cancel:${data.factionId}`)
					.setLabel("Cancel Request")
					.setStyle(ButtonStyle.Secondary),
			);

			if (message) {
				await message.edit({ embeds: [embed], components: [row] });
				boardMessageIds.set(key, message.id);
			} else {
				const posted = await channel.send({
					embeds: [embed],
					components: [row],
				});
				boardMessageIds.set(key, posted.id);
			}
		} catch (err) {
			logger.warn("Failed to sync dibs request board:", err);
		}
	});

	boardLocks.set(key, run);
	void run.finally(() => {
		if (boardLocks.get(key) === run) boardLocks.delete(key);
	});
	await run;
}

/** Handles "Request Dibs" on the persistent board (always the default 2–4 range). */
export async function handleDibsBoardRequestButton(
	interaction: ButtonInteraction,
): Promise<void> {
	const factionId = Number.parseInt(
		interaction.customId.split(":")[1] ?? "",
		10,
	);
	await submitDibsBoardRequest(interaction, "request-discord", factionId);
}

/** Handles "Cancel Request" on the persistent board. */
export async function handleDibsBoardCancelButton(
	interaction: ButtonInteraction,
): Promise<void> {
	const factionId = Number.parseInt(
		interaction.customId.split(":")[1] ?? "",
		10,
	);
	await submitDibsBoardRequest(
		interaction,
		"request/cancel-discord",
		factionId,
	);
}

async function submitDibsBoardRequest(
	interaction: ButtonInteraction,
	endpoint: string,
	factionId: number,
): Promise<void> {
	try {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const res = await fetch(`${API_BASE_URL}/v2/subversive/dibs/${endpoint}`, {
			method: "POST",
			headers: internalBotHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({
				discordUserId: interaction.user.id,
				discordUsername: interaction.user.tag || interaction.user.username,
				factionId: Number.isFinite(factionId) ? factionId : 2013,
			}),
		});

		let json: {
			success?: boolean;
			error?: string;
			position?: number;
			request?: { minFF?: number; maxFF?: number };
		} = {};
		try {
			json = (await res.json()) as typeof json;
		} catch {
			json = { error: `Server response error (${res.status})` };
		}

		if (json.success) {
			const range =
				json.request?.minFF !== undefined && json.request?.maxFF !== undefined
					? ` (FF ${json.request.minFF.toFixed(1)}–${json.request.maxFF.toFixed(1)})`
					: "";
			const position = json.position
				? ` You are #${json.position} in the list.`
				: "";
			await interaction.editReply({
				content: `Dibs request confirmed${range}.${position} You will be auto-assigned the next target in range.`,
			});
		} else {
			await interaction.editReply({
				content: json.error ?? "Unable to update your dibs request.",
			});
		}
	} catch (err) {
		logger.error("Error updating dibs request via Discord:", err);
		if (interaction.deferred || interaction.replied) {
			await interaction
				.editReply({ content: "Internal error. Please try again." })
				.catch(() => {});
		} else {
			await interaction
				.reply({
					content: "Internal error. Please try again.",
					flags: MessageFlags.Ephemeral,
				})
				.catch(() => {});
		}
	}
}

export async function handleDibsReleaseButton(
	interaction: ButtonInteraction,
): Promise<void> {
	const targetIdStr = interaction.customId.split(":")[1];
	const targetId = Number.parseInt(targetIdStr ?? "", 10);
	if (!targetId || Number.isNaN(targetId)) return;

	try {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const res = await fetch(
			`${API_BASE_URL}/v2/subversive/dibs/release-discord`,
			{
				method: "POST",
				headers: internalBotHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({
					targetId,
					discordUserId: interaction.user.id,
				}),
			},
		);

		let json: {
			success?: boolean;
			error?: string;
		} = {};

		try {
			json = (await res.json()) as typeof json;
		} catch {
			json = { error: `Server response error (${res.status})` };
		}

		if (json.success) {
			await interaction.editReply({
				content: "Dibs claim released.",
			});
		} else {
			await interaction.editReply({
				content: json.error || "Unable to release dibs.",
			});
		}
	} catch (err) {
		logger.error("Error releasing dibs via Discord button:", err);
		if (interaction.deferred || interaction.replied) {
			await interaction
				.editReply({
					content: "Internal error releasing claim. Please try again.",
				})
				.catch(() => {});
		} else {
			await interaction
				.reply({
					content: "Internal error releasing claim. Please try again.",
					flags: MessageFlags.Ephemeral,
				})
				.catch(() => {});
		}
	}
}
