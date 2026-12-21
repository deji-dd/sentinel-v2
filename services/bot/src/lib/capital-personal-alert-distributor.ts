import { recordCapitalAlertDelivery } from "@sentinel/database";
import type { CapitalPersonalAlertPayload } from "@sentinel/schemas";
import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	type Client,
} from "discord.js";

import {
	handleCapitalAlert,
	isCapitalAlertsEnabled,
} from "./capital-alert-distributor";
import { CAPITAL_EMBED_COLORS } from "./capital-theme";
import { isDmClosedError } from "./dm-errors";
import { createBaseEmbed } from "./embeds";
import { logger } from "./logger";

function embedColor(kind: CapitalPersonalAlertPayload["kind"]): number {
	if (
		kind === "payout_paid" ||
		kind === "return" ||
		kind === "investor_added" ||
		kind === "deposit" ||
		kind === "withdrawal_approved" ||
		kind === "withdrawal_paid"
	)
		return CAPITAL_EMBED_COLORS.success;
	if (
		kind === "payout_due" ||
		kind === "withdrawal_requested" ||
		kind === "withdrawal_rejected"
	)
		return CAPITAL_EMBED_COLORS.warning;
	return CAPITAL_EMBED_COLORS.primary;
}

/**
 * Delivers one investor's portfolio alert to their Discord DM.
 *
 * A muted book silences these too, except the explicit `test` kind: that one
 * exists to prove the DM path works. The recipient is explicit in the payload,
 * so no investor identity is inferred here.
 */
export async function handleCapitalPersonalAlert(
	client: Client,
	payload: CapitalPersonalAlertPayload,
): Promise<void> {
	if (
		payload.kind !== "test" &&
		!(await isCapitalAlertsEnabled(payload.book))
	) {
		logger.info(
			`Suppressed muted ${payload.book} personal alert: ${payload.title}`,
		);
		return;
	}
	if (!payload.recipientDiscordId) {
		logger.warn(`Personal capital alert had no recipient: ${payload.title}`);
		return;
	}

	const embed = createBaseEmbed(
		payload.title,
		payload.body,
		embedColor(payload.kind),
	);
	for (const field of payload.fields ?? []) {
		embed.addFields({
			name: field.name,
			value: field.value,
			inline: field.inline,
		});
	}
	const link = payload.link || "https://stocks.blasted-labs.tech/portfolio";
	const components = [
		new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder()
				.setLabel("Open portfolio")
				.setStyle(ButtonStyle.Link)
				.setURL(link),
		),
	];

	try {
		const user = await client.users.fetch(payload.recipientDiscordId);
		await user.send({ embeds: [embed], components });
		await recordCapitalAlertDelivery(payload.recipientDiscordId, {
			ok: true,
			dmClosed: false,
		});
	} catch (error) {
		const dmClosed = isDmClosedError(error);
		if (dmClosed) {
			logger.warn(
				`Could not DM capital alert to ${payload.recipientDiscordId}: direct messages are closed.`,
			);
		} else {
			logger.error(
				`Failed to DM capital alert to ${payload.recipientDiscordId}:`,
				error,
			);
		}
		await recordCapitalAlertDelivery(payload.recipientDiscordId, {
			ok: false,
			dmClosed,
		}).catch((dbError) => {
			logger.error("Could not record capital DM delivery result:", dbError);
		});
		await reportDmFailure(client, payload, {
			dmClosed,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Tells the owner which investor DM failed and why, so they can follow up
 * with that person. The owner is skipped as a recipient to avoid replying to
 * a failed owner alert with another failing owner alert.
 */
async function reportDmFailure(
	client: Client,
	payload: CapitalPersonalAlertPayload,
	failure: { dmClosed: boolean; error: string },
): Promise<void> {
	const ownerId = process.env.DISCORD_USER_ID?.trim();
	if (!ownerId || ownerId === payload.recipientDiscordId) return;

	const recipient =
		payload.recipientName?.trim() ||
		payload.investorName?.trim() ||
		payload.investorId ||
		payload.recipientDiscordId;
	const reason = failure.dmClosed
		? "Their Discord direct messages are closed. Ask them to allow DMs from the bot, then try again."
		: `Discord rejected the DM: ${failure.error}`;

	await handleCapitalAlert(client, {
		kind: "dm_failure",
		book: payload.book,
		title: `Could not DM ${recipient}`,
		body: `I couldn't deliver "${payload.title}" to ${recipient} (${payload.recipientDiscordId}). ${reason}`,
		fields: [
			{ name: "Recipient", value: recipient, inline: true },
			{
				name: "Discord ID",
				value: payload.recipientDiscordId,
				inline: true,
			},
			{ name: "Alert", value: payload.title, inline: false },
			{
				name: "Reason",
				value: failure.dmClosed ? "Direct messages closed" : failure.error,
				inline: false,
			},
		],
		link: "https://stocks.blasted-labs.tech/desk",
	});
}
