import {
	applyCapitalFill,
	capitalFills,
	capitalOrders,
	capitalReconciliationIssues,
	db,
	eq,
	getCapitalConfig,
	recordCapitalAlertDelivery,
	resolveCapitalIssue,
	withCapitalTransaction,
} from "@sentinel/database";
import type {
	CapitalAlertPayload,
	CapitalAlertReplacePayload,
	CapitalBook,
} from "@sentinel/schemas";
import { tornStockUrl } from "@sentinel/schemas";
import {
	formatMoney,
	moneyFromPriceShares,
	mulBps,
	parseMoney,
} from "@sentinel/utils";
import {
	ActionRowBuilder,
	AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	type Client,
	type Interaction,
	MessageFlags,
} from "discord.js";

import { generateCapitalMonthlyReportPng } from "./capital-monthly-report";
import { generateCapitalNavChartPng } from "./capital-nav-chart";
import { CAPITAL_EMBED_COLORS } from "./capital-theme";
import { generateCapitalTradeChartPng } from "./capital-trade-chart";
import { isDirectorUser } from "./director-auth";
import { isDmClosedError } from "./dm-errors";
import { createBaseEmbed } from "./embeds";
import { logger } from "./logger";

const STOCKS_URL = "https://stocks.blasted-labs.tech";

/** Resolves alert links (some producers pass a relative path) for Discord. */
export function capitalAlertLink(link: string): string {
	return new URL(link, STOCKS_URL).toString();
}

/** A link button replaces the old hyperlinked embed title. */
export function capitalAlertLinkLabel(link: string): string {
	const path = new URL(link, STOCKS_URL).pathname;
	return path === "/portfolio" || path.startsWith("/portfolio/")
		? "Open portfolio"
		: "Open desk";
}

function alertColor(payload: CapitalAlertPayload): number {
	if (payload.book === "paper") return CAPITAL_EMBED_COLORS.warning;
	if (
		payload.kind === "risk" ||
		payload.kind === "key_failure" ||
		payload.kind === "dm_failure"
	) {
		return CAPITAL_EMBED_COLORS.danger;
	}
	if (payload.kind === "payout_due" || payload.kind === "payment") {
		return CAPITAL_EMBED_COLORS.success;
	}
	return CAPITAL_EMBED_COLORS.primary;
}

/**
 * One gate for every capital alert. A book can be muted from its desk without
 * stopping its engine: trading and accounting keep running, only the Discord
 * delivery is skipped. The desk's "test alert" (kind `test`) always goes
 * through, so the scheduler → bot path stays verifiable while muted.
 *
 * Cached briefly because alerts arrive in bursts (e.g. a paper cycle emits
 * several) and a DB read per alert would be wasteful. Fail open on error:
 * a config lookup problem must never silently swallow live alerts.
 */
const alertGateCache = new Map<CapitalBook, { enabled: boolean; at: number }>();
const ALERT_GATE_TTL_MS = 30_000;

export async function isCapitalAlertsEnabled(
	book: CapitalBook,
): Promise<boolean> {
	const cached = alertGateCache.get(book);
	if (cached && Date.now() - cached.at < ALERT_GATE_TTL_MS) {
		return cached.enabled;
	}
	try {
		const config = await getCapitalConfig(book);
		alertGateCache.set(book, { enabled: config.alertsEnabled, at: Date.now() });
		return config.alertsEnabled;
	} catch (error) {
		logger.warn(
			`Could not read ${book} alert setting; delivering alert: ${error instanceof Error ? error.message : String(error)}`,
		);
		return true;
	}
}

function buildDecisionRow(
	payload: CapitalAlertPayload,
): ActionRowBuilder<ButtonBuilder> | null {
	if (!payload.decision) return null;
	const row = new ActionRowBuilder<ButtonBuilder>();
	if (payload.decision.type === "unmatched_buy") {
		row.addComponents(
			new ButtonBuilder()
				.setCustomId(`capital_trade:${payload.decision.id}:personal`)
				.setLabel("Personal — ignore")
				.setStyle(ButtonStyle.Secondary),
			new ButtonBuilder()
				.setCustomId(`capital_trade:${payload.decision.id}:fund`)
				.setLabel("Record as error trade")
				.setStyle(ButtonStyle.Success),
		);
		return row;
	}

	row.addComponents(
		new ButtonBuilder()
			.setCustomId(`capital_payment:${payload.decision.id}:ignore`)
			.setLabel("Ignore")
			.setStyle(ButtonStyle.Secondary),
	);
	return row;
}

async function sendToDestination(
	client: Client,
	_payload: CapitalAlertPayload,
	embed: ReturnType<typeof createBaseEmbed>,
	components: ActionRowBuilder<ButtonBuilder>[],
	files: AttachmentBuilder[] = [],
): Promise<{ channelId: string | null; messageId: string | null }> {
	// Capital alerts are owner DMs by design. There is no per-book channel
	// setting: a channel shared by live and paper used to double-notify.
	const ownerId = process.env.DISCORD_USER_ID?.trim();
	if (!ownerId) {
		logger.warn("DISCORD_USER_ID is not set; capital alert was not delivered.");
		return { channelId: null, messageId: null };
	}
	const owner = await client.users.fetch(ownerId).catch(() => null);
	if (!owner) {
		logger.warn(`Could not fetch capital alert DM recipient ${ownerId}.`);
		return { channelId: null, messageId: null };
	}
	try {
		const message = await owner.send({ embeds: [embed], components, files });
		// Record the owner's DM result so the desk can explain a closed DM and
		// clear the warning on the next successful alert. The test-alert path
		// uses this too, which makes `/desk` → bot → DM verifiable end to end.
		await recordCapitalAlertDelivery(ownerId, {
			ok: true,
			dmClosed: false,
		}).catch((error) => {
			logger.error("Could not record capital DM delivery result:", error);
		});
		return { channelId: message.channelId, messageId: message.id };
	} catch (error) {
		const dmClosed = isDmClosedError(error);
		await recordCapitalAlertDelivery(ownerId, {
			ok: false,
			dmClosed,
		}).catch((dbError) => {
			logger.error("Could not record capital DM delivery result:", dbError);
		});
		throw error;
	}
}

/**
 * Builds and sends one capital alert DM, then records where it landed:
 * decision-issue alerts on their issue row, order alerts on the order (so a
 * later fill can replace the original message).
 */
async function deliverCapitalAlert(
	client: Client,
	payload: CapitalAlertPayload,
): Promise<{ channelId: string | null; messageId: string | null }> {
	const embed = createBaseEmbed(
		payload.title,
		payload.body,
		alertColor(payload),
	);
	for (const field of payload.fields ?? []) {
		embed.addFields({
			name: field.name,
			value: field.value,
			inline: field.inline,
		});
	}
	const components: ActionRowBuilder<ButtonBuilder>[] = [];
	const decisionRow = buildDecisionRow(payload);
	if (decisionRow) components.push(decisionRow);
	if (payload.link) {
		components.push(
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setLabel(capitalAlertLinkLabel(payload.link))
					.setStyle(ButtonStyle.Link)
					.setURL(capitalAlertLink(payload.link)),
			),
		);
	}
	if (payload.stockId) {
		components.push(
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setLabel("Open stock in Torn")
					.setStyle(ButtonStyle.Link)
					.setURL(tornStockUrl(payload.stockId)),
			),
		);
	}

	// A chart is an enhancement, never a delivery precondition: if the native
	// renderer or the candle query fails, the owner still gets the full embed.
	const files: AttachmentBuilder[] = [];
	if (!files.length && payload.monthlyReport) {
		try {
			const { png, fileName } = generateCapitalMonthlyReportPng(
				payload.monthlyReport,
			);
			files.push(new AttachmentBuilder(Buffer.from(png), { name: fileName }));
			embed.setImage(`attachment://${fileName}`);
		} catch (error) {
			logger.warn(
				`Could not generate monthly report for '${payload.title}': ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (payload.trade && payload.stockId) {
		try {
			const png = await generateCapitalTradeChartPng({
				stockId: payload.stockId,
				title: payload.title,
				trade: payload.trade,
			});
			if (png) {
				files.push(new AttachmentBuilder(png, { name: "trade-chart.png" }));
				embed.setImage("attachment://trade-chart.png");
			}
		} catch (error) {
			logger.warn(
				`Could not generate trade chart for '${payload.title}': ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (!files.length && payload.chart) {
		try {
			const png = await generateCapitalNavChartPng(payload.chart);
			if (png) {
				files.push(
					new AttachmentBuilder(png, { name: "unit-price-chart.png" }),
				);
				embed.setImage("attachment://unit-price-chart.png");
			}
		} catch (error) {
			logger.warn(
				`Could not generate unit-price chart for '${payload.title}': ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const sent = await sendToDestination(
		client,
		payload,
		embed,
		components,
		files,
	);
	if (payload.decision && payload.decision.id) {
		await db
			.update(capitalReconciliationIssues)
			.set({
				discordChannelId: sent.channelId,
				discordMessageId: sent.messageId,
				updatedAt: new Date(),
			})
			.where(eq(capitalReconciliationIssues.id, payload.decision.id));
	}
	if (payload.orderId) {
		await db
			.update(capitalOrders)
			.set({
				discordChannelId: sent.channelId,
				discordMessageId: sent.messageId,
				updatedAt: new Date(),
			})
			.where(eq(capitalOrders.id, payload.orderId));
	}
	return sent;
}

/** Delivers one live capital alert (live only). */
export async function handleCapitalAlert(
	client: Client,
	payload: CapitalAlertPayload,
): Promise<void> {
	if (
		payload.kind !== "test" &&
		!(await isCapitalAlertsEnabled(payload.book))
	) {
		logger.info(`Suppressed muted ${payload.book} alert: ${payload.title}`);
		return;
	}
	try {
		await deliverCapitalAlert(client, payload);
	} catch (error) {
		logger.error(
			`Failed to deliver capital ${payload.book} alert '${payload.title}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function deleteCapitalAlertMessage(
	client: Client,
	channelId: string,
	messageId: string,
): Promise<void> {
	try {
		const channel = await client.channels.fetch(channelId).catch(() => null);
		if (!channel?.isSendable()) return;
		await channel.messages.delete(messageId).catch(() => null);
	} catch (error) {
		logger.warn(
			`Could not delete replaced capital alert message ${messageId}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Deletes the original alert message and sends its replacement (used when a
 * live order fills: the stale open recommendation goes away and the filled
 * alert takes its place). A failed delete never blocks the replacement.
 */
export async function handleCapitalAlertReplace(
	client: Client,
	replacement: CapitalAlertReplacePayload,
): Promise<void> {
	const payload = replacement.alert;
	if (
		payload.kind !== "test" &&
		!(await isCapitalAlertsEnabled(payload.book))
	) {
		logger.info(`Suppressed muted ${payload.book} alert: ${payload.title}`);
		return;
	}
	if (replacement.channelId && replacement.messageId) {
		await deleteCapitalAlertMessage(
			client,
			replacement.channelId,
			replacement.messageId,
		);
	}
	try {
		await deliverCapitalAlert(client, payload);
	} catch (error) {
		logger.error(
			`Failed to deliver capital ${payload.book} alert '${payload.title}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Handles a Personal/Record decision for an unmatched stock trade.
 *
 * Recording uses the original Torn log id as the ledger's idempotency key.
 * Selecting Personal resolves the issue without touching the book.
 */
export async function handleCapitalTradeButton(
	interaction: Interaction,
): Promise<void> {
	if (!interaction.isButton()) return;
	if (!isDirectorUser(interaction.user.id)) {
		await interaction.reply({
			content: "Only the fund owner can resolve this trade.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}
	const parts = interaction.customId.split(":");
	const issueId = parts[1];
	const action = parts[2];
	if (!issueId || (action !== "personal" && action !== "fund")) return;

	const [issue] = await db
		.select()
		.from(capitalReconciliationIssues)
		.where(eq(capitalReconciliationIssues.id, issueId))
		.limit(1);
	if (!issue) {
		await interaction.reply({
			content: "That issue no longer exists.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}
	if (issue.status !== "open") {
		await interaction.reply({
			content: "That issue has already been resolved.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (action === "personal") {
		await resolveCapitalIssue(
			issue.id,
			"ignored",
			interaction.user.id,
			"Marked personal from the Discord decision.",
		);
		await interaction.update({ components: [] }).catch(() => {});
		await interaction
			.followUp({
				content: "Marked personal; the fund book was not changed.",
				flags: MessageFlags.Ephemeral,
			})
			.catch(() => {});
		return;
	}

	const details = issue.details;
	const stockId = Number(details.stockId ?? issue.stockId);
	const shares = Number(details.shares);
	const price = Number(details.price);
	const side = details.side === "sell" ? "sell" : "buy";
	const logId = typeof details.logId === "string" ? details.logId : null;
	// The issue carries the original Torn log timestamp: book the fill when the
	// trade happened, not when the owner clicked "record as fund trade". Issues
	// created before that field existed fall back to the decision time.
	const rawTimestamp = Number(details.timestamp);
	const occurredAt =
		Number.isFinite(rawTimestamp) && rawTimestamp > 0
			? new Date(rawTimestamp * 1000)
			: new Date();
	if (
		!Number.isInteger(stockId) ||
		stockId <= 0 ||
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(price) ||
		price <= 0
	) {
		await interaction.reply({
			content:
				"The issue is missing the trade details; open the desk to resolve it.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const notional = moneyFromPriceShares(price.toFixed(6), shares);
	const fees = side === "sell" ? mulBps(notional, 10) : parseMoney("0");
	const cashDelta = side === "buy" ? -(notional + fees) : notional - fees;

	try {
		await withCapitalTransaction("live", async (tx) => {
			await applyCapitalFill(tx, {
				book: "live",
				stockId,
				side,
				shares,
				price: price.toFixed(6),
				notional: formatMoney(notional),
				fees: formatMoney(fees),
				cashDelta: formatMoney(cashDelta),
				totalCost: formatMoney(notional + fees),
				source: "decision",
				unplanned: true,
				occurredAt,
			});
			await tx.insert(capitalFills).values({
				book: "live",
				stockId,
				side,
				shares,
				price: price.toFixed(6),
				notional: formatMoney(notional),
				fees: formatMoney(fees),
				source: "decision",
				sourceLogId: logId,
				occurredAt,
				decisionIssueId: issue.id,
			});
		});
		await resolveCapitalIssue(
			issue.id,
			"resolved",
			interaction.user.id,
			"Recorded as a fund trade from the Discord decision.",
		);
		await interaction.update({ components: [] }).catch(() => {});
		await interaction
			.followUp({
				content: `Recorded as a fund error ${side} of ${shares.toLocaleString()} shares. The engine will manage it with a tighter stop.`,
				flags: MessageFlags.Ephemeral,
			})
			.catch(() => {});
	} catch (error) {
		logger.error("Failed to record capital decision fill:", error);
		await interaction.reply({
			content: "Recording failed; open the desk to resolve it manually.",
			flags: MessageFlags.Ephemeral,
		});
	}
}

/** Handles the Ignore button on an unmatched payment issue. */
export async function handleCapitalPaymentButton(
	interaction: Interaction,
): Promise<void> {
	if (!interaction.isButton()) return;
	if (!isDirectorUser(interaction.user.id)) {
		await interaction.reply({
			content: "Only the fund owner can resolve this payment.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}
	const parts = interaction.customId.split(":");
	const issueId = parts[1];
	const action = parts[2];
	if (!issueId || action !== "ignore") return;

	await resolveCapitalIssue(
		issueId,
		"ignored",
		interaction.user.id,
		"Ignored from the Discord decision.",
	);
	await interaction.update({ components: [] }).catch(() => {});
	await interaction
		.followUp({
			content: "Ignored. Nothing was added to the ledger.",
			flags: MessageFlags.Ephemeral,
		})
		.catch(() => {});
}
