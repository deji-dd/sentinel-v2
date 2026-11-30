import {
	getGuildModules,
	isElimsGuildAsync,
	isSubversiveGuildAsync,
	isTargetGuild,
} from "@sentinel/database";
import { Logger } from "@sentinel/utils";
import {
	type Collection,
	Events,
	type Interaction,
	MessageFlags,
} from "discord.js";

import type { BotCommand } from "../commands/index";
import {
	handleMercReceiptSelect,
	MERC_RECEIPT_SELECT_ID,
} from "../commands/receipt";
import {
	handleShopliftingAlertClearCancel,
	handleShopliftingAlertClearConfirm,
	handleShopliftingAlertConditionSelect,
	handleShopliftingAlertRemoveSelect,
	handleShopliftingAlertShopSelect,
	SHOPLIFTING_ALERT_CLEAR_CANCEL_ID,
	SHOPLIFTING_ALERT_CLEAR_CONFIRM_ID,
	SHOPLIFTING_ALERT_CONDITION_SELECT_ID,
	SHOPLIFTING_ALERT_REMOVE_SELECT_ID,
	SHOPLIFTING_ALERT_SHOP_SELECT_ID,
} from "../commands/shoplifting-alerts";
import {
	handleStockAlertClearCancel,
	handleStockAlertClearConfirm,
	handleStockAlertModalSubmit,
	handleStockAlertPageButton,
	handleStockAlertRemoveSelect,
	handleStockAlertStockSelect,
	STOCK_ALERT_CLEAR_CANCEL_ID,
	STOCK_ALERT_CLEAR_CONFIRM_ID,
	STOCK_ALERT_MODAL_ID,
	STOCK_ALERT_REMOVE_SELECT_ID,
	STOCK_ALERT_STOCK_PAGE_ID,
	STOCK_ALERT_STOCK_SELECT_ID,
} from "../commands/stock-alerts";
import {
	handleTeamBreakdownSelect,
	TEAM_BREAKDOWN_SELECT_ID,
} from "../commands/team-breakdown";
import {
	handleAllianceKeyDonationButton,
	handleAllianceKeyDonationModalSubmit,
} from "../lib/alliance-key-donation";
import {
	handleCapitalPaymentButton,
	handleCapitalTradeButton,
} from "../lib/capital-alert-distributor";
import {
	handleDibsBoardCancelButton,
	handleDibsBoardRequestButton,
	handleDibsClaimButton,
	handleDibsReleaseButton,
} from "../lib/dibs-alert-distributor";
import { handleArmoryStockPageButton } from "../lib/elims-armory-storage";
import {
	handleItemGrantingButton,
	handleItemGrantRejectModalSubmit,
	handleItemRequestButton,
	handleItemRequestCategorySelect,
	handleItemRequestItemSelect,
	handleItemRequestModalSubmit,
	handleItemVerifySendButton,
	handleItemVerifySendModalSubmit,
} from "../lib/elims-item-requests";
import {
	handleKeyDonationButton,
	handleKeyDonationModalSubmit,
} from "../lib/elims-key-donation";
import {
	handleStockHolderAssignButton,
	handleStockHolderModalSubmit,
	handleStockHolderReclaimButton,
	handleStockHolderReclaimModalSubmit,
	handleStockHolderReclaimSelect,
	handleStockHolderUserSelect,
} from "../lib/elims-stock-holders";
import { createErrorEmbed } from "../lib/embeds";
import { handleFactionDirectoryButton } from "../lib/faction-map-channel";
import { handleFactionMonitoringButton } from "../lib/faction-monitoring-channel";
import {
	handleGiveawayCategorySelect,
	handleGiveawayCreateInitButton,
	handleGiveawayEntryButton,
	handleGiveawayItemPageButton,
	handleGiveawayItemSelect,
	handleGiveawayModalSubmit,
} from "../lib/giveaways";
import {
	handleMercClaimButton,
	handleMercReleaseButton,
} from "../lib/merc-alert-distributor";
import {
	handleArchiveChannelButtonClick,
	handleContractCreationButtonClick,
} from "../lib/merc-contract-creation";
import { handleRwFriendlyButton } from "../lib/rw-friendly-displays";
import { handleRwDisplaysButton } from "../lib/rw-primary-displays";
import {
	handleRwFriendlyTravelingSelect,
	handleRwTravelingSelect,
} from "../lib/rw-traveling-displays";

const logger = new Logger("Bot", "InteractionCreate");

export const interactionCreateEvent = {
	name: Events.InteractionCreate,
	async execute(
		interaction: Interaction,
		commands: Collection<string, BotCommand>,
	): Promise<void> {
		if (interaction.guildId && !isTargetGuild(interaction.guildId)) {
			if (interaction.isRepliable()) {
				await interaction
					.reply({
						embeds: [
							createErrorEmbed(
								"Unauthorized Server",
								"This bot is private and restricted to authorized target servers.",
							),
						],
						flags: MessageFlags.Ephemeral,
					})
					.catch(() => {});
			}
			return;
		}

		try {
			if (interaction.isButton()) {
				if (interaction.customId === "elims_request_open") {
					await handleItemRequestButton(interaction);
				} else if (
					interaction.customId.startsWith("elims_armory_stock_page:")
				) {
					await handleArmoryStockPageButton(interaction);
				} else if (interaction.customId.startsWith("elims_grant_")) {
					await handleItemGrantingButton(interaction);
				} else if (interaction.customId.startsWith("elims_verify_send:")) {
					await handleItemVerifySendButton(interaction);
				} else if (interaction.customId.startsWith("faction_dir_page:")) {
					await handleFactionDirectoryButton(interaction);
				} else if (
					interaction.customId.startsWith("monitoring_revives_page:")
				) {
					await handleFactionMonitoringButton(interaction);
				} else if (interaction.customId.startsWith("rw_displays_page:")) {
					await handleRwDisplaysButton(interaction);
				} else if (interaction.customId.startsWith("rw_friendly_page:")) {
					await handleRwFriendlyButton(interaction);
				} else if (interaction.customId === "giveaway_create_init") {
					await handleGiveawayCreateInitButton(interaction);
				} else if (interaction.customId.startsWith("giveaway_item_page:")) {
					await handleGiveawayItemPageButton(interaction);
				} else if (interaction.customId.startsWith("giveaway_entry:")) {
					await handleGiveawayEntryButton(interaction);
				} else if (interaction.customId === "alliance_donate_key_button") {
					await handleAllianceKeyDonationButton(interaction);
				} else if (interaction.customId === "elims_donate_key_button") {
					await handleKeyDonationButton(interaction);
				} else if (interaction.customId.startsWith("elims_holder_assign:")) {
					await handleStockHolderAssignButton(interaction);
				} else if (interaction.customId.startsWith("elims_holder_reclaim:")) {
					await handleStockHolderReclaimButton(interaction);
				} else if (interaction.customId.startsWith("dibs_claim:")) {
					await handleDibsClaimButton(interaction);
				} else if (interaction.customId.startsWith("dibs_release:")) {
					await handleDibsReleaseButton(interaction);
				} else if (interaction.customId.startsWith("dibs_board_request:")) {
					await handleDibsBoardRequestButton(interaction);
				} else if (interaction.customId.startsWith("dibs_board_cancel:")) {
					await handleDibsBoardCancelButton(interaction);
				} else if (interaction.customId.startsWith("merc_claim:")) {
					await handleMercClaimButton(interaction);
				} else if (interaction.customId.startsWith("merc_release:")) {
					await handleMercReleaseButton(interaction);
				} else if (interaction.customId === "merc_create_contract_btn") {
					await handleContractCreationButtonClick(interaction);
				} else if (interaction.customId.startsWith("merc_archive_channel:")) {
					await handleArchiveChannelButtonClick(interaction);
				} else if (interaction.customId.startsWith("capital_trade:")) {
					await handleCapitalTradeButton(interaction);
				} else if (interaction.customId.startsWith("capital_payment:")) {
					await handleCapitalPaymentButton(interaction);
				} else if (interaction.customId === STOCK_ALERT_CLEAR_CONFIRM_ID) {
					await handleStockAlertClearConfirm(interaction);
				} else if (interaction.customId === STOCK_ALERT_CLEAR_CANCEL_ID) {
					await handleStockAlertClearCancel(interaction);
				} else if (
					interaction.customId === SHOPLIFTING_ALERT_CLEAR_CONFIRM_ID
				) {
					await handleShopliftingAlertClearConfirm(interaction);
				} else if (interaction.customId === SHOPLIFTING_ALERT_CLEAR_CANCEL_ID) {
					await handleShopliftingAlertClearCancel(interaction);
				} else if (
					interaction.customId.startsWith(`${STOCK_ALERT_STOCK_PAGE_ID}:`)
				) {
					await handleStockAlertPageButton(interaction);
				}
				return;
			}

			if (interaction.isUserSelectMenu()) {
				if (interaction.customId.startsWith("elims_holder_user_select:")) {
					await handleStockHolderUserSelect(interaction);
				}
				return;
			}

			if (interaction.isStringSelectMenu()) {
				if (interaction.customId.startsWith("elims_category_select")) {
					await handleItemRequestCategorySelect(interaction);
				} else if (interaction.customId.startsWith("elims_item_select")) {
					await handleItemRequestItemSelect(interaction);
				} else if (interaction.customId === "giveaway_category_select") {
					await handleGiveawayCategorySelect(interaction);
				} else if (interaction.customId.startsWith("giveaway_item_select:")) {
					await handleGiveawayItemSelect(interaction);
				} else if (
					interaction.customId.startsWith("elims_holder_reclaim_select:")
				) {
					await handleStockHolderReclaimSelect(interaction);
				} else if (interaction.customId === TEAM_BREAKDOWN_SELECT_ID) {
					await handleTeamBreakdownSelect(interaction);
				} else if (interaction.customId === MERC_RECEIPT_SELECT_ID) {
					await handleMercReceiptSelect(interaction);
				} else if (interaction.customId.startsWith("rw_traveling_select:")) {
					await handleRwTravelingSelect(interaction);
				} else if (
					interaction.customId.startsWith("rw_friendly_traveling_select:")
				) {
					await handleRwFriendlyTravelingSelect(interaction);
				} else if (interaction.customId === STOCK_ALERT_STOCK_SELECT_ID) {
					await handleStockAlertStockSelect(interaction);
				} else if (interaction.customId === STOCK_ALERT_REMOVE_SELECT_ID) {
					await handleStockAlertRemoveSelect(interaction);
				} else if (interaction.customId === SHOPLIFTING_ALERT_SHOP_SELECT_ID) {
					await handleShopliftingAlertShopSelect(interaction);
				} else if (
					interaction.customId === SHOPLIFTING_ALERT_REMOVE_SELECT_ID
				) {
					await handleShopliftingAlertRemoveSelect(interaction);
				} else if (
					interaction.customId.startsWith(
						`${SHOPLIFTING_ALERT_CONDITION_SELECT_ID}:`,
					)
				) {
					await handleShopliftingAlertConditionSelect(interaction);
				}
				return;
			}

			if (interaction.isModalSubmit()) {
				if (interaction.customId.startsWith("elims_request_modal:")) {
					await handleItemRequestModalSubmit(interaction);
				} else if (
					interaction.customId.startsWith("elims_grant_reject_modal:")
				) {
					await handleItemGrantRejectModalSubmit(interaction);
				} else if (
					interaction.customId.startsWith("elims_verify_send_modal:")
				) {
					await handleItemVerifySendModalSubmit(interaction);
				} else if (interaction.customId.startsWith("giveaway_config_modal:")) {
					await handleGiveawayModalSubmit(interaction);
				} else if (interaction.customId === "alliance_donate_key_modal") {
					await handleAllianceKeyDonationModalSubmit(interaction);
				} else if (interaction.customId === "elims_donate_key_modal") {
					await handleKeyDonationModalSubmit(interaction);
				} else if (
					interaction.customId.startsWith("elims_holder_assign_modal:")
				) {
					await handleStockHolderModalSubmit(interaction);
				} else if (
					interaction.customId.startsWith("elims_holder_reclaim_modal:")
				) {
					await handleStockHolderReclaimModalSubmit(interaction);
				} else if (
					interaction.customId.startsWith(`${STOCK_ALERT_MODAL_ID}:`)
				) {
					await handleStockAlertModalSubmit(interaction);
				}
				return;
			}
		} catch (error) {
			logger.error(
				`Error handling component/modal interaction ${interaction.id}:`,
				error,
			);
			if (interaction.isRepliable()) {
				const errorEmbed = createErrorEmbed(
					"Interaction Failed",
					"An error occurred while processing this action.",
				);
				if (interaction.replied || interaction.deferred) {
					await interaction
						.followUp({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral })
						.catch(() => {});
				} else {
					await interaction
						.reply({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral })
						.catch(() => {});
				}
			}
			return;
		}

		if (!interaction.isChatInputCommand()) return;

		const isElims = await isElimsGuildAsync(interaction.guildId);
		const command = commands.get(interaction.commandName);
		if (!command) {
			logger.warn(`No command matching ${interaction.commandName} was found.`);
			return;
		}

		// Enforce strict separation: normal commands cannot run on Elims guilds, and Elims-only commands cannot run on normal guilds
		if (isElims && command.scope === "normal") {
			await interaction.reply({
				embeds: [
					createErrorEmbed(
						"Command Unavailable",
						"Normal faction bot commands are not available on the tournament server.",
					),
				],
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		if (!isElims && command.scope === "elims") {
			await interaction.reply({
				embeds: [
					createErrorEmbed(
						"Command Unavailable",
						"Elims tournament commands are not available on this server.",
					),
				],
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		// Faction-only commands: deployment already keeps them out of other guilds'
		// pickers, so reaching here means a stale registration left over from before
		// the guild changed type. Refusing is still worth it — the data these
		// commands touch is scoped to the faction guild.
		//
		// Checked asynchronously: the synchronous form answers from a cache that is
		// still cold on the first interaction after a restart, which would reject a
		// legitimate call in the faction guild.
		if (
			command.scope === "faction" &&
			!(await isSubversiveGuildAsync(interaction.guildId))
		) {
			await interaction.reply({
				embeds: [
					createErrorEmbed(
						"Command Unavailable",
						"This command is only available in the faction server.",
					),
				],
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		if (interaction.guildId && !isElims && command.module) {
			const modules = await getGuildModules(interaction.guildId);
			const isModuleDisabled =
				(command.module === "verification" && !modules.verification) ||
				(command.module === "territory" && !modules.territory) ||
				(command.module === "reaction_roles" && !modules.reactionRoles) ||
				(command.module === "monitoring" && !modules.monitoring);

			if (isModuleDisabled) {
				const moduleLabel =
					command.module.charAt(0).toUpperCase() +
					command.module.slice(1).replace("_", " ");
				await interaction.reply({
					embeds: [
						createErrorEmbed(
							"Module Disabled",
							`The **${moduleLabel}** module is currently disabled for this server.`,
						),
					],
					flags: MessageFlags.Ephemeral,
				});
				return;
			}
		}

		try {
			await command.execute(interaction);
		} catch (error) {
			logger.error(
				`Error executing slash command ${interaction.commandName}:`,
				error,
			);

			const errorEmbed = createErrorEmbed(
				"Execution Error",
				"An error occurred while executing this command.",
			);

			if (interaction.replied || interaction.deferred) {
				await interaction
					.followUp({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral })
					.catch(() => {});
			} else {
				await interaction
					.reply({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral })
					.catch(() => {});
			}
		}
	},
} as const;
