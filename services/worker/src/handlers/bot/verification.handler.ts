import { and, db, eq, guildConfigs, isTargetGuild } from "@sentinel/database";
import { enqueueBotEvent, requestFromBot } from "@sentinel/queue";
import {
	type GuildMemberVerificationInput,
	isGuildMemberVerificationInputs,
} from "@sentinel/schemas";
import { Logger } from "@sentinel/utils";

import { runBulkGuildVerification } from "../../lib/verification";

const logger = new Logger("Worker", "Verification");

/**
 * Point at which a cycle stops starting new guild sweeps.
 *
 * Guilds left over are picked up by the next hourly run. Stopping cleanly is
 * strictly better than being killed mid-sweep: `lastVerifyCronAt` is only
 * updated after the roster arrives, so an abandoned guild simply retries, while
 * a killed cycle also discards the progress broadcasting for the running guild.
 */
const VERIFICATION_CYCLE_BUDGET_MS = 12 * 60_000;

/**
 * Periodically checks for guilds with `verifyCron` enabled and triggers verification runs.
 *
 * Execution budget for one hourly verification cycle: each due guild costs a
 * blocking RPC round trip to the bot (10s timeout with 2 retries, so ~34.5s
 * worst case) followed by a full member sweep, and guilds are processed
 * sequentially.
 */
export async function runVerificationCycle(): Promise<void> {
	const finishLog = logger.time();
	const cycleStartedAtMs = Date.now();

	try {
		const guilds = await db.query.guildConfigs.findMany({
			where: and(
				eq(guildConfigs.verifyCron, true),
				eq(guildConfigs.moduleVerification, true),
			),
		});

		const activeGuilds = guilds.filter((guild) => isTargetGuild(guild.guildId));

		if (activeGuilds.length === 0) {
			logger.info(
				"No target guilds currently have scheduled verification cron enabled.",
			);
			finishLog();
			return;
		}

		const now = new Date();

		for (const guild of activeGuilds) {
			if (Date.now() - cycleStartedAtMs >= VERIFICATION_CYCLE_BUDGET_MS) {
				logger.warn(
					`Verification cycle budget (${VERIFICATION_CYCLE_BUDGET_MS}ms) reached; remaining guilds deferred to the next hourly run.`,
				);
				break;
			}

			const intervalHours = guild.verifyCronInterval || 24;
			const intervalMs = intervalHours * 60 * 60 * 1000;
			const lastRun = guild.lastVerifyCronAt?.getTime() || 0;
			const elapsedMs = now.getTime() - lastRun;

			if (elapsedMs >= intervalMs) {
				logger.info(
					`[Guild ${guild.guildId}] Scheduled verification due (Interval: ${intervalHours}h). Requesting member roster from bot...`,
				);

				// Request live guild members (with current Discord role IDs & nickname) from bot over RPC
				const roster = await requestFromBot<GuildMemberVerificationInput[]>(
					"guild_members_request",
					{ guildId: guild.guildId },
					{ timeoutMs: 10_000, retries: 2 },
				);
				// The bot RPC worker wraps the roster as `{ members }`.
				const rawMembers = Array.isArray(roster)
					? roster
					: (roster as unknown as { members?: unknown } | null)?.members;
				const liveMembers: GuildMemberVerificationInput[] | null =
					isGuildMemberVerificationInputs(rawMembers) ? rawMembers : null;

				// If the bot process is offline or unreachable, terminate early without falsely updating lastVerifyCronAt
				if (!liveMembers) {
					logger.warn(
						`[Guild ${guild.guildId}] Bot is unreachable via RPC after retries. Aborting scheduled verification sweep early as Discord roles cannot be updated. Will retry next cycle.`,
					);
					continue;
				}

				await db
					.update(guildConfigs)
					.set({
						lastVerifyCronAt: now,
						updatedAt: now,
					})
					.where(eq(guildConfigs.guildId, guild.guildId));

				const requestId = `cron-${guild.guildId}-${Date.now()}`;

				logger.info(
					`[Guild ${guild.guildId}] Starting scheduled verification sweep with ${liveMembers.length} live members...`,
				);

				const stats = await runBulkGuildVerification(
					guild.guildId,
					"cron",
					(progress) => {
						// Stream progress to the bot over the notifications queue for
						// live audit log updates. `requestId` travels inside the payload
						// rather than as the notification correlation ID: every progress
						// event in a run shares it, and BullMQ would dedupe them into
						// one job. `enqueueBotEvent` generates a unique correlation
						// ID per event instead.
						void enqueueBotEvent("bulk_verification_progress", {
							requestId,
							...progress,
						}).catch((error) => {
							logger.warn(
								`[Guild ${guild.guildId}] Failed to enqueue verification progress notification:`,
								error,
							);
						});

						if (progress.total === 0) return;
						const pct = Math.min(
							100,
							Math.round((progress.processed / progress.total) * 100),
						);
						const barLen = 12;
						const filled = Math.min(barLen, Math.round((pct / 100) * barLen));
						const bar = `[${"█".repeat(filled)}${"░".repeat(barLen - filled)}]`;

						if (
							progress.status === "running" &&
							(progress.processed % 10 === 0 ||
								progress.processed === progress.total)
						) {
							logger.info(
								`[Guild ${guild.guildId}] ${bar} ${pct}% (${progress.processed}/${progress.total}) • ${progress.updated} updated • ${progress.errors} errors`,
							);
						}
					},
					liveMembers,
				);

				logger.info(
					`[Guild ${guild.guildId}] Scheduled verification completed: ${stats.processed} processed, ${stats.updated} updated, ${stats.errors} errors.`,
				);
			} else {
				const remainingHours = (
					(intervalMs - elapsedMs) /
					(60 * 60 * 1000)
				).toFixed(1);
				logger.info(
					`[Guild ${guild.guildId}] Verification cron not due yet. Next run in ~${remainingHours}h (Interval: ${intervalHours}h).`,
				);
			}
		}

		finishLog();
	} catch (error) {
		logger.error("Error running background verification worker:", error);
		// Propagate so the queued job reports the failure to the scheduler runner.
		throw error;
	}
}
