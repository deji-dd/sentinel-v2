import {
	db,
	elimsApiKeys,
	elimsTeamPlayers,
	elimsTeams,
	eq,
} from "@sentinel/database";
import type {
	ResolvedElimsUser,
	UserCompetitionElimination,
} from "@sentinel/schemas";
import {
	getGuildKeyPool,
	getNextGuildKey,
	tornApi,
	TornError,
} from "@sentinel/torn-api";
import { Logger, withRetry } from "@sentinel/utils";

const logger = new Logger("Worker", "ElimsUserResolver");

/** Retryable sentinel: the response parsed but carried no profile id/name — try the next key (the old loop's silent `continue`). */
class MissingUserIdentityError extends Error {
	constructor() {
		super("Torn /user response carried no profile id/name");
	}
}

/** Non-retryable sentinel: the pool has no untried key left — stop and resolve to null. */
class NoGuildKeyAvailableError extends Error {
	constructor() {
		super("No untried guild API key remains");
	}
}

function isGuildKeyError(error: unknown): boolean {
	return (
		error instanceof TornError &&
		(error.code === 2 ||
			error.code === 10 ||
			error.code === 13 ||
			error.code === 18)
	);
}

/**
 * Resolves a Discord user's live Torn identity, competition stats, and networth
 * using the centralized ManagedTornApiClient key manager with tournament guild keys.
 * Automatically rotates, rate-limits, and fails over across available guild keys.
 */
export async function resolveElimsUser(
	discordId: string,
	guildId: string,
): Promise<ResolvedElimsUser | null> {
	const pool = await getGuildKeyPool(guildId);
	if (pool.length === 0) {
		logger.warn(`No valid guild API keys configured for guild ${guildId}.`);
		return null;
	}

	const maxAttempts = Math.min(pool.length, 3);
	const triedKeys = new Set<string>();

	try {
		return await withRetry(
			async () => {
				const candidate = await getNextGuildKey(guildId, triedKeys);
				if (!candidate) throw new NoGuildKeyAvailableError();

				triedKeys.add(candidate.apiKey);

				try {
					const res = (await tornApi.get("/user", {
						queryParams: {
							id: discordId,
							selections: ["profile", "competition", "personalstats"],
							cat: "popular",
						},
						apiKey: candidate.apiKey,
						userId: candidate.userId,
					})) as {
						profile?: { id?: number; name?: string; faction_id?: number };
						name?: string;
						score?: number;
						team?: string;
						attacks?: number;
						competition?: {
							name?: string;
							score?: number;
							team?: string;
							attacks?: number;
						};
						personalstats?: {
							networth?: { total?: number } | number;
							attacking?: {
								attacks?: {
									won?: number;
									lost?: number;
									stalemate?: number;
									assist?: number;
								};
							};
							attackswon?: number;
							attackslost?: number;
						};
					};

					const tornId = res?.profile?.id;
					const tornName = res?.profile?.name;

					if (!tornId || !tornName) {
						throw new MissingUserIdentityError();
					}

					const rawComp =
						res.competition ??
						(typeof res.score === "number" ? res : undefined);
					let competition: UserCompetitionElimination | null = null;
					if (
						rawComp &&
						(typeof rawComp.score === "number" ||
							typeof rawComp.attacks === "number")
					) {
						competition = {
							name: rawComp.name ?? "Elimination",
							score: rawComp.score ?? 0,
							team: rawComp.team ?? "Unknown",
							attacks: rawComp.attacks ?? 0,
						};
					}

					// If competition stats not present in main payload, query /user/{id}/competition directly
					if (!competition && tornId) {
						try {
							const compRes = (await tornApi.get("/user/{id}/competition", {
								pathParams: { id: tornId },
								apiKey: candidate.apiKey,
								userId: candidate.userId,
							})) as {
								competition?: {
									name?: string;
									score?: number;
									team?: string;
									attacks?: number;
								};
							};

							if (compRes?.competition) {
								competition = {
									name: compRes.competition.name ?? "Elimination",
									score: compRes.competition.score ?? 0,
									team: compRes.competition.team ?? "Unknown",
									attacks: compRes.competition.attacks ?? 0,
								};
							}
						} catch {
							// Fallback silently if user is not in an active competition
						}
					}

					// Fallback to local DB elimsTeamPlayers if API returned null
					if (!competition && tornId) {
						const dbPlayer = await db.query.elimsTeamPlayers.findFirst({
							where: eq(elimsTeamPlayers.id, tornId),
						});
						if (dbPlayer) {
							const dbTeam = await db.query.elimsTeams.findFirst({
								where: eq(elimsTeams.id, dbPlayer.teamId),
							});
							competition = {
								name: "Elimination",
								score: dbPlayer.score,
								team: dbTeam?.name ?? `Team ${dbPlayer.teamId}`,
								attacks: dbPlayer.attacks,
							};
						}
					}

					let networth: number | null = null;
					let attacksWon: number | null = null;

					if (res.personalstats) {
						if (typeof res.personalstats.networth === "number") {
							networth = res.personalstats.networth;
						} else if (
							typeof res.personalstats.networth === "object" &&
							res.personalstats.networth !== null &&
							typeof res.personalstats.networth.total === "number"
						) {
							networth = res.personalstats.networth.total;
						}

						if (typeof res.personalstats.attackswon === "number") {
							attacksWon = res.personalstats.attackswon;
						} else if (
							typeof res.personalstats.attacking === "object" &&
							res.personalstats.attacking !== null &&
							typeof res.personalstats.attacking.attacks?.won === "number"
						) {
							attacksWon = res.personalstats.attacking.attacks.won;
						}
					}

					// Update lastUsedAt timestamp for the used guild key
					await db
						.update(elimsApiKeys)
						.set({ lastUsedAt: new Date() })
						.where(eq(elimsApiKeys.tornId, candidate.userId))
						.catch(() => {});

					return {
						tornId,
						tornName,
						competition,
						networth,
						attacks: competition?.attacks ?? null,
						attacksWon,
					};
				} catch (err) {
					// Missing identity is the old silent `continue`: retry on
					// the next key without logging a failure.
					if (err instanceof MissingUserIdentityError) throw err;
					logger.warn(
						`Live Torn user lookup failed for ${discordId} with guild key ending in '...${candidate.apiKey.slice(-4)}':`,
						err,
					);
					throw err;
				}
			},
			{
				retries: maxAttempts - 1,
				initialDelayMs: 0,
				maxDelayMs: 0,
				shouldRetry: (error) =>
					error instanceof MissingUserIdentityError || isGuildKeyError(error),
			},
		);
	} catch {
		return null;
	}
}
