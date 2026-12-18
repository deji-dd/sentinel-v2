import { closeDatabase } from "@sentinel/database";
import {
	BOT_BACKGROUND_EVENT_QUEUE_NAME,
	BOT_EVENT_QUEUE_NAME,
	BOT_RPC_QUEUE_NAME,
	closeAllQueues,
	createHealthServer,
	getBotBackgroundEventQueue,
	getBotEventQueue,
	getRpcQueue,
	getRpcStats,
	raceWithTimeout,
} from "@sentinel/queue";
import { captureException, flushSentry, initSentry } from "@sentinel/sentry";
import { assertCryptoEnvConfigured, tornApi } from "@sentinel/torn-api";
import { isOilRigEnabled } from "@sentinel/utils";
import {
	Client,
	Events,
	GatewayIntentBits,
	type Interaction,
	Partials,
	Status,
} from "discord.js";

import { buildCommandsCollection } from "./src/commands";
import { guildCreateEvent } from "./src/events/guild-create";
import { guildMemberAddEvent } from "./src/events/guild-member-add";
import { interactionCreateEvent } from "./src/events/interaction-create";
import { readyEvent } from "./src/events/ready";
import {
	startBotBackgroundEventWorker,
	startBotEventWorker,
} from "./src/lib/bot-event-worker";
import { startBotRpcWorker } from "./src/lib/bot-rpc-worker";
import { isDirectorUser } from "./src/lib/director-auth";
import { handleArmoryStorageChatMessage } from "./src/lib/elims-armory-storage";
import { logger } from "./src/lib/logger";
import {
	handleOilDmCommand,
	parseOilDmCommand,
} from "./src/lib/oil-dm-commands";
import { handleReactionRoleAdd } from "./src/lib/reaction-roles";
import { deployCommands } from "./src/scripts/deploy-commands";

async function main(): Promise<void> {
	// Error reporting over the Sentry protocol (GlitchTip-compatible);
	// completely inert unless SENTRY_DSN is set.
	initSentry("bot");

	// Fail at boot, not silently at runtime, when the crypto env is
	// missing: key-donation enrolment encrypts/hashes stored keys, and a
	// missing ENCRYPTION_KEY/API_KEY_HASH_PEPPER previously degraded to
	// empty-key ciphertext pools nobody could decrypt.
	try {
		assertCryptoEnvConfigured();
	} catch (err) {
		logger.error("Refusing to start with invalid crypto configuration:", err);
		process.exit(1);
	}

	const token = process.env.DISCORD_TOKEN;
	if (!token) {
		logger.warn(
			"No DISCORD_TOKEN found in environment variables. Discord bot is idle.",
		);
		return;
	}

	// Auto-deploy commands in production or if AUTO_DEPLOY_COMMANDS is explicitly enabled
	const shouldAutoDeploy =
		process.env.NODE_ENV === "production" ||
		process.env.AUTO_DEPLOY_COMMANDS === "true";

	if (shouldAutoDeploy) {
		logger.info("Auto-deploying slash commands on bot startup...");
		await deployCommands();
	}

	const client = new Client({
		intents: [
			GatewayIntentBits.Guilds,
			GatewayIntentBits.GuildMessages,
			GatewayIntentBits.GuildMembers,
			GatewayIntentBits.GuildMessageReactions,
			GatewayIntentBits.MessageContent,
			GatewayIntentBits.DirectMessages,
		],
		partials: [
			Partials.Message,
			Partials.Channel,
			Partials.Reaction,
			Partials.User,
			Partials.GuildMember,
		],
	});

	const commands = buildCommandsCollection();

	client.once(Events.ClientReady, (readyClient) =>
		readyEvent.execute(readyClient),
	);
	client.on(Events.InteractionCreate, (interaction: Interaction) =>
		interactionCreateEvent.execute(interaction, commands),
	);
	client.on(Events.GuildCreate, (guild) => guildCreateEvent.execute(guild));
	client.on(Events.GuildMemberAdd, (member) =>
		guildMemberAddEvent.execute(member),
	);
	client.on(Events.MessageReactionAdd, (reaction, user) =>
		handleReactionRoleAdd(reaction, user),
	);
	client.on(Events.MessageCreate, async (message) => {
		void handleArmoryStorageChatMessage(message);

		// On-demand oil-rig reports are DM-only and restricted to the director.
		// The trigger words are parsed outside this file so the accepted names can
		// be tested without booting the gateway client.
		//
		// The company was sold, so the DM handler is dormant unless the oil-rig
		// feature is explicitly re-enabled.
		if (
			isOilRigEnabled() &&
			!message.guild &&
			isDirectorUser(message.author.id)
		) {
			const command = parseOilDmCommand(message.content);
			if (command) {
				await handleOilDmCommand(message, command);
			}
		}
	});

	// Start lightweight internal healthcheck server (bot-events failures are retained, last 100, so they stay visible here).
	const healthPort = Number(process.env.BOT_HEALTH_PORT) || 3000;
	const isDiscordReady = () =>
		client.isReady() && client.ws.status === Status.Ready;
	const healthServer = createHealthServer({
		port: healthPort,
		service: "sentinel-bot",
		queues: {
			[BOT_EVENT_QUEUE_NAME]: getBotEventQueue(),
			[BOT_BACKGROUND_EVENT_QUEUE_NAME]: getBotBackgroundEventQueue(),
			[BOT_RPC_QUEUE_NAME]: getRpcQueue(),
		},
		degraded: () => !isDiscordReady(),
		payload: () => ({
			ping: client.ws.ping,
			discordReady: isDiscordReady(),
			// Per-process Torn limiter instrumentation (waits/breaches).
			tornRateLimit: tornApi.getRateLimitStats(),
			// RPC client counters (requests/retries/timeouts) for this
			// process's outbound bot/worker RPC calls.
			rpc: getRpcStats(),
		}),
	});
	logger.info(`Healthcheck server listening on port ${healthPort}`);

	// Consumers start only after `client.login()` resolves below. They used
	// to start before login, so a restart could hand a queued ranked-war
	// display update to the bot before its Discord client could fetch a
	// channel; the failed fetch was then mistaken for a deleted channel and
	// nulled the saved channel selection.
	let botEventWorker: ReturnType<typeof startBotEventWorker> | null = null;
	let botBackgroundEventWorker: ReturnType<
		typeof startBotBackgroundEventWorker
	> | null = null;
	let botRpcWorker: ReturnType<typeof startBotRpcWorker> | null = null;

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) {
			// Second signal: exit now rather than ignoring it until SIGKILL.
			logger.warn("Second shutdown signal received; exiting immediately.");
			process.exit(1);
		}
		shuttingDown = true;
		logger.info(`Received ${signal}. Shutting down Discord bot client...`);
		healthServer.stop();
		// Disconnect the gateway first so no new Discord events arrive
		// while consumers are closing underneath the handlers.
		client.destroy();

		// A Redis outage must not turn a redeploy's SIGTERM into a hang: cap
		// each shutdown step so the container can always exit and be replaced.
		// The steps are sequenced, each with its own cap: consumers and
		// producer queues first, then `closeDatabase()` (sql.end()) last, on
		// its own — array order inside `Promise.allSettled` does not sequence
		// anything, so including the DB close in the batch ran it concurrently
		// with the consumer closes and could cut their in-flight DB writes
		// off mid-flight (mirrors the worker's shutdown).
		try {
			await raceWithTimeout(
				Promise.allSettled([
					botEventWorker?.close(),
					botBackgroundEventWorker?.close(),
					botRpcWorker?.close(),
					closeAllQueues(),
				]),
				5_000,
			);
		} catch (err) {
			logger.warn("Failed to close queue workers cleanly:", err);
		}

		try {
			await raceWithTimeout(closeDatabase(), 5_000);
		} catch (err) {
			logger.warn("Failed to close database cleanly:", err);
		}

		await flushSentry();
		process.exit(0);
	};

	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("unhandledRejection", (reason) => {
		logger.error("Unhandled Promise Rejection in Discord Bot:", reason);
		captureException(reason);
	});
	process.on("uncaughtException", (error) => {
		logger.error("Uncaught Exception in Discord Bot:", error);
		captureException(error);
	});

	try {
		logger.info("Connecting Discord Bot V2 client...");
		await client.login(token);
	} catch (error) {
		logger.error("Failed to connect Discord Bot V2:", error);
		return;
	}

	// The Discord client is logged in and ready now, so channel fetches made
	// while draining the event queue can no longer fail on an uninitialised
	// REST client.
	botEventWorker = startBotEventWorker(client);
	botBackgroundEventWorker = startBotBackgroundEventWorker(client);
	botRpcWorker = startBotRpcWorker(client);
	logger.info("Bot event, background-event and RPC workers started.");
}

main();
