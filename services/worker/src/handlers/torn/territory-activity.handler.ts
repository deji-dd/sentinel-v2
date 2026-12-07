import {
	db,
	getWorkerState,
	isNull,
	setWorkerInitFlag,
	sql,
	territoryStates,
	warLedgers,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type { TornSchema } from "@sentinel/schemas";
import { getActiveAllianceKeyPool, tornApi } from "@sentinel/torn-api";
import { Logger } from "@sentinel/utils";

import { trackFactions } from "../../lib/faction-tracker";

const logger = new Logger("Worker", "TerritoryActivity");

/** Ranked-war lifecycle actions delivered to the bot as territory alerts. */
type WarAction =
	"assault_start" | "assault_succeed" | "assault_fail" | "peace_treaty";

/** Territory/racket actions delivered to the bot as territory alerts. */
type TerritoryAction =
	| "tt_claim"
	| "tt_drop"
	| "racket_spawn"
	| "racket_despawn"
	| "racket_level_up"
	| "racket_level_down";

/** One ranked-war transition, as rendered by the bot's territory alerts. */
type WarPayload = {
	id: string;
	tt: string;
	assaultingFaction: number;
	defendingFaction: number;
	victorFaction: number | null;
	startTime: Date | number;
	endTime: Date | number | null;
};

/** One territory/racket state snapshot, as rendered by the bot. */
type TerritoryPayload = {
	id: string;
	factionId: number | null;
	racket: unknown | null;
	isWarring: boolean;
};

/** A territory alert enqueued for the bot (`bot-events` queue). */
type TerritoryAlertMessage =
	| { action: WarAction; data: WarPayload }
	| { action: TerritoryAction; data: TerritoryPayload };

function dispatchToBot(payload: TerritoryAlertMessage): void {
	void enqueueBotEvent(payload.action, payload.data).catch((err) =>
		logger.warn("Could not enqueue territory notification:", err),
	);
}

/**
 * `worker_state` ids for the two first-run flags.
 *
 * These replace the `war_ledger_init_state` and `tt_init_state` rows in the
 * legacy `system_states` blob — two whole rows whose only purpose was to hold
 * one boolean each.
 */
const WAR_LEDGER_INIT_STATE_ID = WORKER_STATE_IDS.warLedgerInit;
const TT_INIT_STATE_ID = WORKER_STATE_IDS.territoryInit;

let dbStatesCache: Map<string, CompactTerritoryState> | null = null;
let dbActiveWarsCache: Map<string, WarPayload> | null = null;

/**
 * Memoised once-true initialisation flags.
 *
 * These are read every cycle purely to decide whether to wipe and rebuild on
 * first boot. Once a flag reads true it stays true for the process lifetime (the
 * schema-reset path requires a restart), so re-reading it on every ~1-5s cycle
 * was two permanent no-op queries. A false value is deliberately not cached, so
 * the very first cycle still performs its fresh sync.
 */
let warsInitialized = false;
let territoriesInitialized = false;

/**
 * Upper bound on territory-ownership pages (500 rows each). Narrowed at runtime
 * to the last page that actually returned rows.
 */
const MAX_OWNERSHIP_PAGES = 9;
let ownershipPageCount = MAX_OWNERSHIP_PAGES;
type CompactTerritoryState = {
	id: string;
	factionId: number | null;
	racket: ApiRacket | null;
	racketChangedAt: number | null;
	racketLevel: number | null;
	isWarring: boolean;
};

type ApiOwnership = TornSchema<"FactionTerritoryOwnership">;
type ApiRacket = TornSchema<"TornRacket"> & { territory?: string };
type ApiFactionRacketsResponse = { rackets?: ApiRacket[] };

type ApiTerritoryWarV1 = {
	territorywars?: Record<
		string,
		{
			territory_war_id: number;
			assaulting_faction: number;
			defending_faction: number;
			started: number;
			score: number;
			required_score: number;
			ended?: number;
		}
	>;
};

/**
 * Floor for the dynamic territory cadence, in seconds. Even with a large
 * donated key pool the loop never polls faster than this: at the prod pool
 * size the raw 30 req/min/key formula produced a ~3.2s loop (11 requests
 * every ~3s ≈ the full per-key budget with zero headroom for retries or
 * other alliance-pool consumers), and territory changes do not need
 * sub-5s detection.
 */
export const MIN_TERRITORY_CADENCE_SECONDS = 5;

/**
 * Calculates safe polling cadence in seconds based on available Alliance key
 * pool size. Never faster than {@link MIN_TERRITORY_CADENCE_SECONDS} — with a
 * large donated pool the raw 30 req/min/key formula can otherwise produce
 * sub-second loops that waste the key budget on overlapping cycles.
 */
export function calculateOptimalCadence(
	keyCount: number,
	requestsPerLoop: number,
): number {
	const maxRequestsPerMinute = Math.max(1, keyCount) * 30;
	const maxLoopsPerMinute = Math.floor(maxRequestsPerMinute / requestsPerLoop);
	const cadence = 60 / Math.max(1, maxLoopsPerMinute);
	return Math.max(MIN_TERRITORY_CADENCE_SECONDS, Number(cadence.toFixed(2)));
}

/**
 * Core state reconciliation engine for territory ownership, rackets, and warfare.
 */
export async function executeActivityEngine(): Promise<number> {
	const finishLog = logger.time();

	try {
		// Check worker initialization state flags. Skipped entirely once both
		// flags have been observed true, so the steady-state loop costs zero
		// queries for this.
		if (!warsInitialized || !territoriesInitialized) {
			if (!warsInitialized) {
				const warInitState = await getWorkerState(WAR_LEDGER_INIT_STATE_ID);
				warsInitialized = Boolean(warInitState?.init);
			}
			if (!territoriesInitialized) {
				const stateInitState = await getWorkerState(TT_INIT_STATE_ID);
				territoriesInitialized = Boolean(stateInitState?.init);
			}
		}

		const isWarsInit = warsInitialized;
		const isStatesInit = territoriesInitialized;

		if (!isWarsInit) {
			logger.info(
				"War Ledger not initialized. Clearing table for fresh sync...",
			);
			await db.delete(warLedgers);
			dbActiveWarsCache = null;
		}

		if (!isStatesInit) {
			logger.info(
				"Territory States not initialized. Clearing table for fresh sync...",
			);
			await db.delete(territoryStates);
			dbStatesCache = null;
		}

		const offsets = Array.from(
			{ length: ownershipPageCount },
			(_, i) => i * 500,
		);

		// Execute parallel fetches across endpoints using the Alliance key pool.
		//
		// `allSettled` rather than `all`: with 11 concurrent requests a single
		// rate-limited or transiently failing endpoint used to reject the whole
		// batch and kill the cycle (observed in production as repeated Torn 119
		// failures followed by a backoff), taking the high-frequency territory
		// monitor down with it.
		//
		// Partial results are only safe because each phase below is gated on the
		// completeness of *its own* inputs. Treating a missing response as "empty"
		// would be far worse than failing: an absent wars payload looks like every
		// war ended (firing peace-treaty/success events), an absent rackets payload
		// looks like every racket despawned, and a missing ownership page looks
		// like territory was lost.
		const settled = await Promise.allSettled([
			tornApi.get("/faction/rackets", {
				pool: "alliance",
			}) as Promise<ApiFactionRacketsResponse>,
			// Default retries retained deliberately (unlike the fail-fast
			// enrolment/probe sites): this is one parallel leg of a
			// scheduled cycle, and a transient failure here gates the
			// whole wars phase off for the cycle.
			tornApi.getRaw<ApiTerritoryWarV1>("/torn", {
				pool: "alliance",
				queryParams: { selections: "territorywars" },
			}),
			...offsets.map(
				(offset) =>
					tornApi.get("/faction/territoryownership", {
						pool: "alliance",
						queryParams: { limit: 500, offset },
					}) as Promise<TornSchema<"FactionTerritoriesOwnershipResponse">>,
			),
		]);

		const [racketsSettled, warsSettled, ...ownershipSettled] = settled;
		const racketsRes =
			racketsSettled?.status === "fulfilled" ? racketsSettled.value : null;
		const warfareRes =
			warsSettled?.status === "fulfilled" ? warsSettled.value : null;
		const ownershipResPages = ownershipSettled.map((page) =>
			page.status === "fulfilled" ? page.value : null,
		);

		const isRacketsOk = racketsRes !== null;
		const isWarsOk = warfareRes !== null;
		const isOwnershipOk = ownershipResPages.every((page) => page !== null);

		if (!isRacketsOk && !isWarsOk && !isOwnershipOk) {
			// Nothing usable: surface it so the runner retries with backoff.
			const firstFailure = settled.find((s) => s.status === "rejected");
			throw firstFailure?.status === "rejected"
				? firstFailure.reason
				: new Error("All territory-activity upstream requests failed.");
		}

		if (!isOwnershipOk || !isWarsOk || !isRacketsOk) {
			const failed = [
				isRacketsOk ? null : "rackets",
				isWarsOk ? null : "territorywars",
				isOwnershipOk ? null : "territoryownership",
			]
				.filter(Boolean)
				.join(", ");
			logger.warn(
				`Partial territory cycle: ${failed} unavailable; skipping the affected reconciliation phases this cycle.`,
			);
		}

		// Shrink the page window to what actually returned data, so a deployment
		// whose territory count is below the hardcoded maximum stops fetching and
		// parsing empty tail pages every cycle. Self-correcting: if any requested
		// page comes back exactly full, the window is restored to the maximum so a
		// growing territory set is never truncated. Only narrowed on a fully
		// successful sweep, so a transient failure cannot shrink the window.
		if (isOwnershipOk) {
			let lastNonEmptyPage = 0;
			const maxPageIndex = ownershipResPages.length - 1;
			for (let p = 0; p < ownershipResPages.length; p++) {
				const pageList = ownershipResPages[p]?.territoryOwnership;
				if (pageList && pageList.length > 0) lastNonEmptyPage = p;
			}
			const lastPage = ownershipResPages[maxPageIndex]?.territoryOwnership;
			const lastPageWasFull = (lastPage?.length ?? 0) >= 500;
			ownershipPageCount = lastPageWasFull
				? MAX_OWNERSHIP_PAGES
				: Math.max(1, lastNonEmptyPage + 1);
		}

		const apiRackets = racketsRes?.rackets || [];
		const apiWarsMap = warfareRes?.territorywars || {};

		const apiRacketsMap = new Map<string, ApiRacket>();
		for (let i = 0; i < apiRackets.length; i++) {
			const r = apiRackets[i];
			if (r) {
				apiRacketsMap.set(r.territory || r.name, r);
			}
		}

		const apiOwnershipMap = new Map<string, ApiOwnership>();
		const factionIdsToTrack: number[] = [];

		for (let p = 0; p < ownershipResPages.length; p++) {
			const pageList = ownershipResPages[p]?.territoryOwnership;
			if (pageList) {
				for (let i = 0; i < pageList.length; i++) {
					const item = pageList[i];
					if (item) {
						apiOwnershipMap.set(item.id, item);
						const facId = item.owned_by;
						if (facId) {
							factionIdsToTrack.push(facId);
						}
					}
				}
			}
		}

		for (const w of Object.values(apiWarsMap)) {
			if (w.assaulting_faction) {
				factionIdsToTrack.push(w.assaulting_faction);
			}
			if (w.defending_faction) {
				factionIdsToTrack.push(w.defending_faction);
			}
		}

		if (factionIdsToTrack.length > 0) {
			trackFactions(factionIdsToTrack).catch((err: unknown) => {
				logger.error("Background faction tracking error:", err);
			});
		}

		// Query active database records if not cached
		if (!dbStatesCache) {
			const dbStatesList = await db.query.territoryStates.findMany();
			dbStatesCache = new Map(
				dbStatesList.map((s) => {
					const racket = s.racket as unknown as ApiRacket | null;
					return [
						s.id,
						{
							id: s.id,
							factionId: s.factionId,
							racket: racket,
							racketChangedAt: racket?.changed_at ?? null,
							racketLevel: racket?.level ?? null,
							isWarring: s.isWarring,
						},
					];
				}),
			);
		}
		const dbStates = dbStatesCache;

		if (!dbActiveWarsCache) {
			const dbActiveWarsList = await db.query.warLedgers.findMany({
				where: isNull(warLedgers.endTime),
			});
			dbActiveWarsCache = new Map(
				dbActiveWarsList.map((w) => [
					w.tt,
					{
						id: w.id,
						tt: w.tt,
						assaultingFaction: w.assaultingFaction,
						defendingFaction: w.defendingFaction,
						victorFaction: w.victorFaction,
						startTime: w.startTime,
						endTime: w.endTime,
					},
				]),
			);
		}
		const dbActiveWars = dbActiveWarsCache;

		const warUpserts: WarPayload[] = [];
		const stateUpserts: TerritoryPayload[] = [];

		// ==========================================
		// PHASE 1: WAR RESOLUTION
		// ==========================================
		//
		// Runs only with a complete wars payload: an empty/partial map would make
		// every tracked war look ended, emitting false peace-treaty and
		// assault-success/fail events. When the wars fetch failed we leave the
		// existing war ledger untouched and resolve it on the next cycle.
		const activeApiWarIds = new Set(Object.keys(apiWarsMap));
		const now = Date.now();

		if (isWarsOk) {
			// Resolve ENDED Wars
			for (const [tt, dbWar] of dbActiveWars) {
				if (!activeApiWarIds.has(tt)) {
					const currentOwner = apiOwnershipMap.get(tt)?.owned_by;

					const startTimeMs =
						dbWar.startTime instanceof Date
							? dbWar.startTime.getTime()
							: Number(dbWar.startTime);

					const updatedWar: WarPayload = {
						id: dbWar.id,
						tt: dbWar.tt,
						assaultingFaction: dbWar.assaultingFaction,
						defendingFaction: dbWar.defendingFaction,
						victorFaction: currentOwner ?? null,
						startTime: dbWar.startTime,
						endTime: new Date(now),
					};

					warUpserts.push(updatedWar);

					const isTruce =
						now - startTimeMs < 72 * 3600000 &&
						currentOwner === dbWar.defendingFaction;

					if (isTruce) {
						dispatchToBot({ action: "peace_treaty", data: updatedWar });
					} else if (currentOwner === dbWar.assaultingFaction) {
						if (isWarsInit)
							dispatchToBot({ action: "assault_succeed", data: updatedWar });
					} else {
						if (isWarsInit)
							dispatchToBot({ action: "assault_fail", data: updatedWar });
					}
				}
			}

			// Register NEW Wars
			for (const [tt, war] of Object.entries(apiWarsMap)) {
				if (!dbActiveWars.has(tt)) {
					const data: WarPayload = {
						id: war.territory_war_id.toString(),
						tt,
						assaultingFaction: war.assaulting_faction,
						defendingFaction: war.defending_faction,
						victorFaction: null,
						startTime: new Date(war.started * 1000),
						endTime: null,
					};

					warUpserts.push(data);
					if (isWarsInit) dispatchToBot({ action: "assault_start", data });
				}
			}
		}

		// ==========================================
		// PHASE 2: OWNERSHIP & RACKETS
		// ==========================================
		//
		// Gated on a fully successful ownership sweep (and a usable rackets
		// payload for the racket half). Missing pages would look like lost
		// territory and emit a burst of false tt_drop/racket_despawn events, so a
		// partial sweep is skipped entirely rather than applied.
		const activeWarTerritories = new Set(Object.keys(apiWarsMap));

		if (isOwnershipOk) {
			for (const [ttId, tt] of apiOwnershipMap) {
				const oldState = dbStates.get(ttId);
				const newFaction = tt.owned_by ?? null;
				const racket = apiRacketsMap.get(ttId) ?? null;
				const isWarring = activeWarTerritories.has(ttId);

				const newState: TerritoryPayload = {
					id: ttId,
					factionId: newFaction,
					racket: racket,
					isWarring,
				};

				let hasChanged = !oldState;

				if (oldState) {
					if (oldState.factionId !== newState.factionId) {
						hasChanged = true;
						if (!isWarring) {
							if (oldState.factionId && isStatesInit) {
								dispatchToBot({
									action: "tt_drop",
									data: {
										id: oldState.id,
										factionId: oldState.factionId,
										racket: null,
										isWarring: oldState.isWarring,
									},
								});
							}
							if (newState.factionId && isStatesInit) {
								dispatchToBot({ action: "tt_claim", data: newState });
							}
						}
					}

					const oldRacketChangedAt = oldState.racketChangedAt;
					const newRacketChangedAt = racket?.changed_at ?? null;

					if (oldRacketChangedAt !== newRacketChangedAt) {
						hasChanged = true;

						const oldRacketLevel = oldState.racketLevel;
						const newRacketLevel = racket?.level ?? null;

						if (
							oldRacketLevel === null &&
							newRacketLevel !== null &&
							isStatesInit
						) {
							dispatchToBot({ action: "racket_spawn", data: newState });
						} else if (
							oldRacketLevel !== null &&
							newRacketLevel === null &&
							isStatesInit
						) {
							dispatchToBot({
								action: "racket_despawn",
								data: {
									id: oldState.id,
									factionId: oldState.factionId,
									racket: oldState.racket,
									isWarring: oldState.isWarring,
								},
							});
						} else if (oldRacketLevel !== null && newRacketLevel !== null) {
							if (oldRacketLevel > newRacketLevel && isStatesInit) {
								dispatchToBot({ action: "racket_level_down", data: newState });
							} else if (oldRacketLevel < newRacketLevel && isStatesInit) {
								dispatchToBot({ action: "racket_level_up", data: newState });
							}
						}
					}

					if (oldState.isWarring !== newState.isWarring) {
						hasChanged = true;
					}
				}

				if (hasChanged) {
					stateUpserts.push(newState);
				}
			}
		}

		// Persist changes with multi-row upserts (one statement per chunk;
		// ids are territory keys from a Map, so already unique per chunk).
		if (stateUpserts.length > 0) {
			const chunkSize = 50;
			for (let i = 0; i < stateUpserts.length; i += chunkSize) {
				const chunk = stateUpserts.slice(i, i + chunkSize);
				const nowDb = new Date();
				await db
					.insert(territoryStates)
					.values(
						chunk.map((item) => ({
							id: item.id,
							factionId: item.factionId,
							racket: item.racket,
							isWarring: item.isWarring,
							createdAt: nowDb,
							updatedAt: nowDb,
						})),
					)
					.onConflictDoUpdate({
						target: territoryStates.id,
						set: {
							factionId: sql`excluded.faction_id`,
							racket: sql`excluded.racket`,
							isWarring: sql`excluded.is_warring`,
							updatedAt: nowDb,
						},
					});
				for (const item of chunk) {
					const itemRacket = item.racket as unknown as ApiRacket | null;
					dbStatesCache?.set(item.id, {
						id: item.id,
						factionId: item.factionId,
						racket: itemRacket,
						racketChangedAt: itemRacket?.changed_at ?? null,
						racketLevel: itemRacket?.level ?? null,
						isWarring: item.isWarring,
					});
				}
			}
		}

		if (warUpserts.length > 0) {
			const chunkSize = 50;
			for (let i = 0; i < warUpserts.length; i += chunkSize) {
				const chunk = warUpserts.slice(i, i + chunkSize);
				const nowDb = new Date();
				const toDate = (value: WarPayload["startTime"]) =>
					value instanceof Date ? value : new Date(value);

				await db
					.insert(warLedgers)
					.values(
						chunk.map((item) => ({
							id: item.id,
							tt: item.tt,
							assaultingFaction: item.assaultingFaction,
							defendingFaction: item.defendingFaction,
							victorFaction: item.victorFaction,
							startTime: toDate(item.startTime),
							endTime: item.endTime ? toDate(item.endTime) : null,
							createdAt: nowDb,
							updatedAt: nowDb,
						})),
					)
					.onConflictDoUpdate({
						target: warLedgers.id,
						set: {
							tt: sql`excluded.tt`,
							assaultingFaction: sql`excluded.assaulting_faction`,
							defendingFaction: sql`excluded.defending_faction`,
							victorFaction: sql`excluded.victor_faction`,
							startTime: sql`excluded.start_time`,
							endTime: sql`excluded.end_time`,
							updatedAt: nowDb,
						},
					});

				for (const item of chunk) {
					if (item.endTime) {
						dbActiveWarsCache?.delete(item.tt);
					} else {
						dbActiveWarsCache?.set(item.tt, {
							id: item.id,
							tt: item.tt,
							assaultingFaction: item.assaultingFaction,
							defendingFaction: item.defendingFaction,
							victorFaction: item.victorFaction,
							startTime: item.startTime,
							endTime: item.endTime,
						});
					}
				}
			}
		}

		// Record that the initial passes have completed. These are pure boolean
		// flags, so they touch only the `init` column and leave the rest of the
		// row (should one ever be added) alone.
		if (!isWarsInit) {
			await setWorkerInitFlag(WAR_LEDGER_INIT_STATE_ID, true);
		}

		if (!isStatesInit) {
			await setWorkerInitFlag(TT_INIT_STATE_ID, true);
		}

		finishLog();

		const totalRequestsPerLoop = 11;
		const availableKeys = (await getActiveAllianceKeyPool()).length;
		const nextCadence = calculateOptimalCadence(
			availableKeys,
			totalRequestsPerLoop,
		);
		logger.info(
			`Optimal cadence calculated: ${nextCadence}s (${availableKeys} key(s), ${totalRequestsPerLoop} reqs/loop). Next run in ${nextCadence}s.`,
		);
		return Date.now() + nextCadence * 1000;
	} catch (error) {
		logger.error("Failed to execute territory activity engine:", error);
		dbStatesCache = null;
		dbActiveWarsCache = null;
		throw error;
	}
}
