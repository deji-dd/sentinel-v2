import {
	db,
	desc,
	eq,
	getWorkerState,
	gte,
	inArray,
	type NewSubversiveRecruitmentCandidate,
	SUBVERSIVE_RECRUITMENT_CONFIG_ID,
	subversiveRankedWars,
	subversiveRecruitmentCandidates,
	subversiveRecruitmentConfigs,
	upsertWorkerState,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import { consumeWorkerForceRun, enqueueBotEvent } from "@sentinel/queue";
import type {
	FactionMembersResponse,
	FactionRankedWarDetails,
	FactionRankedWarReportResponse,
	FactionWarfareRankedResponse,
	SubversiveRecruitmentAlertPayload,
} from "@sentinel/schemas";
import {
	getNextSubversiveUserKey,
	getPlayerStats,
	type ManagedApiKey,
	markSubversiveKeyDisabled,
	recordSubversiveKeySuccess,
	tornApi,
	TornError,
} from "@sentinel/torn-api";
import { Logger } from "@sentinel/utils";

import { mapWithPool } from "../../lib/pool-key-request";
import {
	detectTermedWar,
	type RankedWarFactionReport,
} from "./termed-war-detector";

const logger = new Logger("Worker", "Recruitment");

const WORKER_ID = "subversive:recruitment";

/**
 * Legacy `system_states` key this config used to live under.
 *
 * Re-exported so existing importers keep working; the schema module is now the
 * single source of truth for the value.
 */
export { SUBVERSIVE_RECRUITMENT_CONFIG_ID };
/** Canonical id from the shared registry; the API clears this same row. */
export const SUBVERSIVE_RECRUITMENT_STATE_ID =
	WORKER_STATE_IDS.subversiveRecruitment;

export const MAX_RANKED_WAR_DURATION_SECONDS = 123 * 3600; // 123 hours theoretical max duration
export const MAX_RECRUITMENT_PAGES = 10;
export const RECRUITMENT_PAGE_LIMIT = 100;

// A player can fight several family factions in ranked wars, so candidates are
// de-duplicated against everyone already surfaced in this window.
export const CANDIDATE_DEDUPE_WINDOW_DAYS = 3;

function parseNextLinkParams(
	nextLink: string,
): Record<string, string | number> {
	const params: Record<string, string | number> = {
		limit: RECRUITMENT_PAGE_LIMIT,
		sort: "DESC",
	};
	try {
		const url = new URL(nextLink, "https://api.torn.com");
		for (const [key, val] of url.searchParams.entries()) {
			if (key === "key" || key === "comment" || key === "timestamp") continue;
			const num = Number(val);
			params[key] = !Number.isNaN(num) && String(num) === val ? num : val;
		}
	} catch {
		const toMatch = nextLink.match(/[?&]to=(\d+)/);
		const toVal = toMatch?.[1];
		if (toVal) {
			params.to = Number.parseInt(toVal, 10);
		}
	}
	return params;
}

function handleKeyError(key: ManagedApiKey, err: unknown): void {
	if (
		(err instanceof TornError &&
			(err.code === 2 ||
				err.code === 10 ||
				err.code === 13 ||
				err.code === 18)) ||
		String(err).includes("Key temporarily disabled")
	) {
		markSubversiveKeyDisabled(
			key.apiKey,
			err instanceof TornError ? err.code : 13,
		);
	}
}

export interface SubversiveRecruitmentConfig {
	minStats: number;
	minAttacks: number;
	minAttackPercentage: number;
	notificationChannelId: string | null;
	notificationsEnabled: boolean;
	termedClusterPercentage: number;
	autoScanEnabled: boolean;
	excludedFactionIds: number[];
}

export const DEFAULT_RECRUITMENT_CONFIG: SubversiveRecruitmentConfig = {
	minStats: 100_000_000, // 100M estimated BS
	minAttacks: 25,
	minAttackPercentage: 8.0, // 8% of faction attacks
	notificationChannelId: null,
	notificationsEnabled: false,
	termedClusterPercentage: 60,
	autoScanEnabled: false,
	excludedFactionIds: [],
};

// In-memory cache of evaluated war IDs to prevent redundant DB calls
const evaluatedWarIds = new Set<number>();
let isCacheHydrated = false;

async function hydrateEvaluatedWarsCache(): Promise<void> {
	if (isCacheHydrated) return;
	try {
		const wars = await db
			.select({ id: subversiveRankedWars.id })
			.from(subversiveRankedWars)
			.orderBy(desc(subversiveRankedWars.id))
			.limit(1000);

		for (const war of wars) {
			evaluatedWarIds.add(war.id);
		}
		isCacheHydrated = true;
		logger.debug(
			`Hydrated in-memory evaluated wars cache with ${wars.length} war IDs.`,
		);
	} catch (err) {
		logger.error("Failed to hydrate evaluated wars cache:", err);
	}
}

/**
 * Resets the in-memory cache of evaluated ranked war IDs so the worker can re-evaluate wars.
 */
export function resetRecruitmentCache(): void {
	evaluatedWarIds.clear();
	isCacheHydrated = false;
	logger.info("Cleared in-memory evaluated wars cache for recruitment worker.");
}

export async function getRecruitmentConfig(): Promise<SubversiveRecruitmentConfig> {
	try {
		const [config] = await db
			.select()
			.from(subversiveRecruitmentConfigs)
			.where(
				eq(subversiveRecruitmentConfigs.id, SUBVERSIVE_RECRUITMENT_CONFIG_ID),
			);

		// Every column is NOT NULL with a schema default, so a row is always a
		// complete config — the old blob needed defaults merged over it because a
		// partial JSON object was representable.
		if (config) {
			return {
				minStats: config.minStats,
				minAttacks: config.minAttacks,
				minAttackPercentage: config.minAttackPercentage,
				notificationChannelId: config.notificationChannelId,
				notificationsEnabled: config.notificationsEnabled,
				termedClusterPercentage: config.termedClusterPercentage,
				autoScanEnabled: config.autoScanEnabled,
				excludedFactionIds: config.excludedFactionIds,
			};
		}
	} catch (err) {
		logger.error("Failed to load recruitment config from database:", err);
	}
	return DEFAULT_RECRUITMENT_CONFIG;
}

const ZERO_RECRUITMENT_RESULT = {
	scannedWars: 0,
	completedWars: 0,
	termedWars: 0,
	forfeitedWars: 0,
	candidatesFound: 0,
};

/**
 * In-flight guard: BullMQ-scheduled cycles can overlap in principle
 * (next iteration is created at pickup), and the runner's cooperative
 * timeout can also orphan a still-running scan. A second concurrent
 * cycle would double-scan and could double-surface candidates, so
 * overlapping invocations skip immediately.
 */
let recruitmentScanInFlight = false;

/**
 * Runs a single cycle of the ranked war recruitment analyzer.
 */
export async function runRecruitmentCycle(options?: {
	force?: boolean;
}): Promise<{
	scannedWars: number;
	completedWars: number;
	termedWars: number;
	forfeitedWars: number;
	candidatesFound: number;
}> {
	if (recruitmentScanInFlight) {
		logger.warn(
			"Recruitment cycle already in flight; skipping overlapping cycle.",
		);
		return { ...ZERO_RECRUITMENT_RESULT };
	}
	recruitmentScanInFlight = true;
	try {
		return await runRecruitmentCycleInner(options);
	} finally {
		recruitmentScanInFlight = false;
	}
}

async function runRecruitmentCycleInner(options?: {
	force?: boolean;
}): Promise<{
	scannedWars: number;
	completedWars: number;
	termedWars: number;
	forfeitedWars: number;
	candidatesFound: number;
}> {
	await hydrateEvaluatedWarsCache();
	const config = await getRecruitmentConfig();

	if (!config.autoScanEnabled && !options?.force) {
		// Consume-and-clear: the scheduler-event worker arms the Redis
		// force-run flag; GETDEL here atomically reads and clears it,
		// so one force-run cannot leak into later cycles (a leaked
		// flag would permanently un-pause scanning). A force-run
		// arriving mid-scan re-arms it for the next cycle.
		const forced = await consumeWorkerForceRun(WORKER_ID);
		if (!forced) {
			logger.info(
				"Automated recruitment scanning is paused in settings. Skipping cycle.",
			);
			return { ...ZERO_RECRUITMENT_RESULT };
		}
	}

	// Determine if this is initial run.
	//
	// `init` is the load-bearing first-run gate: while it is false the scan looks
	// back to the start of today UTC rather than to the last watermark, so losing
	// it replays a wider window. It is a typed column on `worker_state` for that
	// reason.
	const stateEntry = await getWorkerState(SUBVERSIVE_RECRUITMENT_STATE_ID);

	const isInitialRun = !stateEntry?.init;
	const nowSec = Math.floor(Date.now() / 1000);
	const startOfCurrentDayUtc = Math.floor(
		new Date().setUTCHours(0, 0, 0, 0) / 1000,
	);

	// On initial run, look back to the start of today UTC.
	// On subsequent runs, look back to lastScanTimestamp (with a 1-hour grace window) or up to 7 days.
	const minCompletedTimestamp = isInitialRun
		? startOfCurrentDayUtc
		: stateEntry?.cursor
			? Math.max(stateEntry.cursor - 3600, nowSec - 7 * 86400)
			: startOfCurrentDayUtc;

	const startCutoffTimestamp =
		minCompletedTimestamp > 0
			? minCompletedTimestamp - MAX_RANKED_WAR_DURATION_SECONDS
			: 0;

	if (isInitialRun) {
		logger.info(
			`Initial recruitment run detected: filtering completed wars from start of today UTC (${new Date(startOfCurrentDayUtc * 1000).toISOString()}).`,
		);
	}

	const getApiKey = async (): Promise<ManagedApiKey | null> => {
		try {
			return await getNextSubversiveUserKey();
		} catch {
			return null;
		}
	};

	const initialKey = await getApiKey();
	if (!initialKey) {
		logger.warn(
			"No active Torn API keys available in the Subversive script key pool. Skipping recruitment scan.",
		);
		return {
			scannedWars: 0,
			completedWars: 0,
			termedWars: 0,
			forfeitedWars: 0,
			candidatesFound: 0,
		};
	}

	// 0. Hydrate recently surfaced candidates so the same player is not alerted twice
	//when they attacked more than one family faction
	const recentCandidateIds = new Set<number>();
	try {
		const recentRows = await db
			.select({ playerId: subversiveRecruitmentCandidates.playerId })
			.from(subversiveRecruitmentCandidates)
			.where(
				gte(
					subversiveRecruitmentCandidates.createdAt,
					new Date(
						Date.now() - CANDIDATE_DEDUPE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
					),
				),
			);
		for (const row of recentRows) recentCandidateIds.add(row.playerId);
	} catch (err) {
		logger.warn("Failed to hydrate recent candidate dedupe set:", err);
	}

	// 1. Fetch recent ranked wars across multiple pages using the Subversive script key pool
	const allWarsToEvaluate: FactionRankedWarDetails[] = [];
	const seenWarIds = new Set<number>();
	let totalScannedWars = 0;
	let currentQueryParams: Record<string, string | number> = {
		limit: RECRUITMENT_PAGE_LIMIT,
		sort: "DESC",
	};

	for (let page = 1; page <= MAX_RECRUITMENT_PAGES; page++) {
		const pageKey = (await getApiKey()) ?? initialKey;
		let warResponse: FactionWarfareRankedResponse;
		try {
			warResponse = (await tornApi.get("/faction/warfareranked", {
				apiKey: pageKey.apiKey,
				userId: pageKey.userId,
				queryParams: currentQueryParams as unknown as {
					limit?: number;
					sort?: "ASC" | "DESC";
					from?: number;
					to?: number;
				},
			})) as FactionWarfareRankedResponse;
			recordSubversiveKeySuccess(pageKey.apiKey);
		} catch (err) {
			handleKeyError(pageKey, err);
			logger.error(
				`Failed to fetch /faction/warfareranked page ${page} from Torn API:`,
				err,
			);
			break;
		}

		const rawWars: FactionRankedWarDetails[] = warResponse.warfareranked ?? [];
		if (rawWars.length === 0) {
			break;
		}

		totalScannedWars += rawWars.length;

		// Filter for finished wars that haven't been evaluated yet
		for (const w of rawWars) {
			if (!w.end || w.end === 0) continue; // Ongoing or scheduled
			if (minCompletedTimestamp > 0 && w.end < minCompletedTimestamp) continue;
			if (evaluatedWarIds.has(w.id)) continue;
			if (!seenWarIds.has(w.id)) {
				seenWarIds.add(w.id);
				allWarsToEvaluate.push(w);
			}
		}

		// Calculate oldest start timestamp on this page
		let oldestStartOnPage = 0;
		for (const w of rawWars) {
			if (w.start && w.start > 0) {
				if (oldestStartOnPage === 0 || w.start < oldestStartOnPage) {
					oldestStartOnPage = w.start;
				}
			}
		}

		// Stopping condition: if the oldest war on this page started before startCutoffTimestamp,
		// then because max ranked war duration is 123 hours, NO wars on subsequent pages could have completed >= minCompletedTimestamp.
		if (
			startCutoffTimestamp > 0 &&
			oldestStartOnPage > 0 &&
			oldestStartOnPage < startCutoffTimestamp
		) {
			logger.debug(
				`Page ${page} reached start timestamp cutoff (${oldestStartOnPage} < ${startCutoffTimestamp}). Stopping pagination.`,
			);
			break;
		}

		const nextLink = warResponse._metadata?.links?.next;
		if (!nextLink || rawWars.length === 0) {
			break;
		}

		currentQueryParams = parseNextLinkParams(nextLink);
	}

	if (totalScannedWars === 0) {
		logger.info("No ranked wars returned from API.");
		return {
			scannedWars: 0,
			completedWars: 0,
			termedWars: 0,
			forfeitedWars: 0,
			candidatesFound: 0,
		};
	}

	logger.info(
		`Pagination complete across ${totalScannedWars} raw wars scanned. Evaluating ${allWarsToEvaluate.length} newly completed ranked wars...`,
	);

	let completedWars = 0;
	let termedWars = 0;
	let forfeitedWars = 0;
	let totalCandidatesFound = 0;

	const excludedFactionSet = new Set(config.excludedFactionIds ?? []);

	// Resolve which wars are already stored in one query instead of one SELECT
	// per war inside the loop (up to MAX_RECRUITMENT_PAGES x page limit reads).
	const existingWarRows = await db
		.select({ id: subversiveRankedWars.id })
		.from(subversiveRankedWars)
		.where(
			inArray(
				subversiveRankedWars.id,
				allWarsToEvaluate.map((war) => war.id),
			),
		);
	const alreadyStoredWarIds = new Set(existingWarRows.map((row) => row.id));

	for (const war of allWarsToEvaluate) {
		// Double-check the snapshot in case of multiple replicas
		if (alreadyStoredWarIds.has(war.id)) {
			evaluatedWarIds.add(war.id);
			continue;
		}

		completedWars++;

		// 2. Fetch detailed war report
		let warReport: FactionRankedWarReportResponse["rankedwarreport"] | null =
			null;
		const reportKey = (await getApiKey()) ?? initialKey;
		try {
			const reportResponse = (await tornApi.get(
				"/faction/{rankedWarId}/rankedwarreport",
				{
					apiKey: reportKey.apiKey,
					userId: reportKey.userId,
					pathParams: { rankedWarId: war.id },
				},
			)) as FactionRankedWarReportResponse;
			recordSubversiveKeySuccess(reportKey.apiKey);
			warReport = reportResponse.rankedwarreport;
		} catch (err) {
			handleKeyError(reportKey, err);
			logger.error(`Failed to fetch report for war #${war.id}:`, err);
			await db
				.insert(subversiveRankedWars)
				.values({
					id: war.id,
					start: war.start ? new Date(war.start * 1000) : null,
					end: war.end ? new Date(war.end * 1000) : null,
					target: war.target ?? 0,
					winnerFactionId: war.winner ?? null,
					forfeit: false,
					isTermed: false,
					status: "error",
					candidateCount: 0,
					evaluatedAt: new Date(),
				})
				.onConflictDoNothing();
			evaluatedWarIds.add(war.id);
			continue;
		}

		if (!warReport) continue;

		// 3. Check for forfeit
		if (warReport.forfeit) {
			forfeitedWars++;
			logger.info(`War #${war.id} dropped: Forfeited.`);
			await db
				.insert(subversiveRankedWars)
				.values({
					id: war.id,
					start: warReport.start ? new Date(warReport.start * 1000) : null,
					end: warReport.end ? new Date(warReport.end * 1000) : null,
					target: war.target ?? 0,
					winnerFactionId: warReport.winner ?? null,
					forfeit: true,
					isTermed: false,
					status: "dropped_forfeit",
					candidateCount: 0,
					evaluatedAt: new Date(),
				})
				.onConflictDoNothing();
			evaluatedWarIds.add(war.id);
			continue;
		}

		// 4. Check for termed war
		const factionReports: RankedWarFactionReport[] = warReport.factions.map(
			(f) => ({
				id: f.id,
				name: f.name,
				attacks: f.attacks,
				score: f.score,
				members: f.members.map((m) => ({
					id: m.id,
					name: m.name,
					level: m.level,
					attacks: m.attacks,
					score: m.score,
				})),
			}),
		);

		const termedCheck = detectTermedWar(factionReports, {
			clusterPercentageThreshold: config.termedClusterPercentage,
		});

		if (termedCheck.isTermed) {
			termedWars++;
			logger.info(`War #${war.id} dropped: Termed (${termedCheck.reason}).`);
			await db
				.insert(subversiveRankedWars)
				.values({
					id: war.id,
					start: warReport.start ? new Date(warReport.start * 1000) : null,
					end: warReport.end ? new Date(warReport.end * 1000) : null,
					target: war.target ?? 0,
					winnerFactionId: warReport.winner ?? null,
					forfeit: false,
					isTermed: true,
					termedReason: termedCheck.reason,
					status: "dropped_termed",
					candidateCount: 0,
					evaluatedAt: new Date(),
				})
				.onConflictDoNothing();
			evaluatedWarIds.add(war.id);
			continue;
		}

		// 5. War is competitive! Screen members for recruitment
		// Candidate rows reference the war row with a foreign key, so the war row
		// must be written before them. Buffer both kinds of write and apply them
		// together after all screening (and external stats/roster calls) is done.
		const pendingCandidateInserts: NewSubversiveRecruitmentCandidate[] = [];
		const pendingAlerts: SubversiveRecruitmentAlertPayload[] = [];

		type ProspectiveCandidate = {
			playerId: number;
			playerName: string;
			playerLevel: number;
			factionId: number;
			factionName: string;
			attacks: number;
			factionTotalAttacks: number;
			attackPercentage: number;
			score: number;
		};

		const prospectiveCandidates: ProspectiveCandidate[] = [];

		for (const faction of warReport.factions) {
			if (excludedFactionSet.has(faction.id)) continue;
			const totalFactionAttacks = faction.attacks;
			if (totalFactionAttacks <= 0) continue;

			for (const member of faction.members) {
				if (member.attacks < config.minAttacks) continue;

				const attackPercentage = (member.attacks / totalFactionAttacks) * 100;
				if (attackPercentage < config.minAttackPercentage) continue;

				prospectiveCandidates.push({
					playerId: member.id,
					playerName: member.name,
					playerLevel: member.level,
					factionId: faction.id,
					factionName: faction.name,
					attacks: member.attacks,
					factionTotalAttacks: totalFactionAttacks,
					attackPercentage: Number(attackPercentage.toFixed(2)),
					score: member.score,
				});
			}
		}

		let qualifiedCandidatesCount = 0;

		if (prospectiveCandidates.length > 0) {
			const playerIds = prospectiveCandidates.map((c) => c.playerId);

			// Batch resolve battle stats via FFScouter cache
			let statsResults: Awaited<ReturnType<typeof getPlayerStats>> = [];
			try {
				statsResults = await getPlayerStats(playerIds);
			} catch (err) {
				logger.warn(
					`Failed to fetch FFScouter stats for war #${war.id} candidates:`,
					err,
				);
			}

			const statsMap = new Map(statsResults.map((s) => [s.player_id, s]));

			// Batch fetch faction rosters to determine days_in_faction and faction roles
			const daysInFactionMap = new Map<number, number>();
			const factionRoleMap = new Map<number, string>();
			const candidateFactionIds = [
				...new Set(prospectiveCandidates.map((c) => c.factionId)),
			];
			// Roster fan-out through the bounded pool mapper (per-key 4,
			// total cap 32) instead of an unbounded Promise.all whose size
			// grew with the candidate faction count. mapWithPool picks and
			// rotates keys, records successes, and reports per-faction
			// failures through onError; an empty pool throws, which the
			// surrounding catch below turns back into a per-cycle warning
			// (roster enrichment is best-effort, never cycle-fatal).
			try {
				await mapWithPool(
					candidateFactionIds,
					"Recruitment faction rosters",
					async (fid, memberKey) => {
						const factionRes = (await tornApi.get("/faction/{id}/members", {
							apiKey: memberKey.apiKey,
							userId: memberKey.userId,
							pathParams: { id: fid },
						})) as FactionMembersResponse;
						for (const member of factionRes.members ?? []) {
							daysInFactionMap.set(member.id, member.days_in_faction);
							if (member.position) {
								factionRoleMap.set(member.id, member.position);
							}
						}
					},
					{
						onError: (fid, err) => {
							logger.warn(
								`Failed to fetch member roster for faction ${String(fid)}:`,
								err,
							);
						},
					},
				);
			} catch (err) {
				logger.warn(
					"Failed to fetch faction rosters for recruitment candidates:",
					err,
				);
			}

			for (const candidate of prospectiveCandidates) {
				const statData = statsMap.get(candidate.playerId);
				const bsEstimate = statData?.bs_estimate ?? null;
				const fairFight = statData?.fair_fight ?? null;
				const daysInFaction = daysInFactionMap.get(candidate.playerId) ?? null;
				const factionRole = factionRoleMap.get(candidate.playerId) ?? null;

				// Filter by minimum stats if threshold is set (> 0)
				if (config.minStats > 0 && bsEstimate !== null) {
					if (bsEstimate < config.minStats) {
						continue; // Below target battle stats
					}
				}

				const normalizedRole = factionRole?.trim().toLowerCase();
				const isLeader =
					normalizedRole === "leader" ||
					normalizedRole === "co-leader" ||
					normalizedRole === "coleader";

				// Skip players already surfaced recently (e.g. same opponent that
				// attacked more than one family faction)
				if (recentCandidateIds.has(candidate.playerId)) {
					continue;
				}

				qualifiedCandidatesCount++;
				totalCandidatesFound++;
				recentCandidateIds.add(candidate.playerId);

				const candidateUuid = crypto.randomUUID();

				const shouldAlert =
					Boolean(
						config.notificationsEnabled && config.notificationChannelId,
					) && !isLeader;

				pendingCandidateInserts.push({
					id: candidateUuid,
					playerId: candidate.playerId,
					playerName: candidate.playerName,
					playerLevel: candidate.playerLevel,
					factionId: candidate.factionId,
					factionName: candidate.factionName,
					warId: war.id,
					attacks: candidate.attacks,
					factionTotalAttacks: candidate.factionTotalAttacks,
					attackPercentage: candidate.attackPercentage,
					score: candidate.score,
					estimatedStats: statData
						? {
								bsEstimate: statData.bs_estimate,
								fairFight: statData.fair_fight,
								source: statData.source,
								humanEstimate: statData.bs_estimate_human,
								lastUpdated: statData.last_updated,
								distribution: statData.distribution
									? (statData.distribution as unknown as Record<
											string,
											unknown
										>)
									: null,
							}
						: null,
					status: "new",
					notified: shouldAlert,
					notifiedAt: shouldAlert ? new Date() : null,
					createdAt: new Date(),
					updatedAt: new Date(),
				});

				if (shouldAlert && config.notificationChannelId) {
					pendingAlerts.push({
						candidateId: candidateUuid,
						playerId: candidate.playerId,
						playerName: candidate.playerName,
						playerLevel: candidate.playerLevel,
						factionId: candidate.factionId,
						factionName: candidate.factionName,
						warId: war.id,
						attacks: candidate.attacks,
						factionTotalAttacks: candidate.factionTotalAttacks,
						attackPercentage: candidate.attackPercentage,
						score: candidate.score,
						bsEstimate,
						fairFight,
						daysInFaction,
						factionRole,
						notificationChannelId: config.notificationChannelId,
					});
				}
			}
		}

		// Save the processed war record and its candidates atomically. The war
		// row MUST be inserted first: subversive_recruitment_candidates.war_id
		// has a foreign key to subversive_ranked_wars, and an FK violation is
		// not suppressed by ON CONFLICT DO NOTHING. Inserting candidates before
		// the parent row failed every competitive war once that FK landed.
		await db.transaction(async (tx) => {
			await tx
				.insert(subversiveRankedWars)
				.values({
					id: war.id,
					start: warReport.start ? new Date(warReport.start * 1000) : null,
					end: warReport.end ? new Date(warReport.end * 1000) : null,
					target: war.target ?? 0,
					winnerFactionId: warReport.winner ?? null,
					forfeit: false,
					isTermed: false,
					status: "processed",
					candidateCount: qualifiedCandidatesCount,
					evaluatedAt: new Date(),
				})
				.onConflictDoNothing();

			for (const candidateRow of pendingCandidateInserts) {
				await tx
					.insert(subversiveRecruitmentCandidates)
					.values(candidateRow)
					.onConflictDoNothing();
			}
		});
		// Only mark the war evaluated after both the war and its candidates
		// committed. Marking it before a failed write let the in-memory cache
		// skip the war for the rest of the process lifetime while the state
		// cursor eventually moved past it, losing the war's candidates.
		evaluatedWarIds.add(war.id);

		// Alerts only after the rows they reference are committed.
		for (const alert of pendingAlerts) {
			void enqueueBotEvent("subversive_recruitment_alert", alert).catch((err) =>
				logger.warn("Could not enqueue recruitment alert:", err),
			);
		}
	}

	// Update state. `init: true` is written explicitly, because it is what stops
	// the next scan from widening its window back to the start of the day.
	const scanTimestamp = Math.floor(Date.now() / 1000);
	await upsertWorkerState({
		workerId: SUBVERSIVE_RECRUITMENT_STATE_ID,
		init: true,
		cursor: scanTimestamp,
		lastRunAt: new Date(),
		details: {
			lastScanDate: new Date().toISOString(),
			evaluatedWarsCount: evaluatedWarIds.size,
		},
	});

	logger.info(
		`Recruitment cycle complete: ${completedWars} evaluated, ${termedWars} termed, ${forfeitedWars} forfeit, ${totalCandidatesFound} new candidate(s).`,
	);

	return {
		scannedWars: totalScannedWars,
		completedWars,
		termedWars,
		forfeitedWars,
		candidatesFound: totalCandidatesFound,
	};
}

export async function runSubversiveRecruitmentCycle(): Promise<void> {
	await runRecruitmentCycle();
}
