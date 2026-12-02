import {
	db,
	getWorkerState,
	inArray,
	mercContracts,
	upsertWorkerState,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import {
	getPersonalKey,
	tornApi,
	TornApiClient,
	TornError,
} from "@sentinel/torn-api";
import { isSubversiveFamilyFaction, Logger } from "@sentinel/utils";

import { ATTACK_FEED_CADENCE_MS } from "../../lib/attack-feed-cadence";
import { schedulerEvents } from "../../lib/events";
import { startEventDrivenRunner } from "../../lib/scheduler";
import type { WorkerStarter } from "../registry";
import type { FactionAttackEvent } from "./faction-attack-feed-worker";

const logger = new Logger("Scheduler", "PersonalAttackFeed");

const PAGE_LIMIT = 100;
/** Pages read per cycle while walking history, matching the faction feed. */
const BACKFILL_PAGES_PER_CYCLE = 5;
/** Bound on a live catch-up so one cycle cannot monopolise the key budget. */
const MAX_PAGES_PER_CYCLE = 20;
/**
 * History window for the owner's own attack log. Wider than the faction feed's
 * peacetime window because a personal feed may be the only coverage a mercenary
 * has while they are between factions.
 */
const PERSONAL_BACKFILL_SECONDS = 7 * 24 * 60 * 60;
/** How long the owner's faction is trusted before it is checked again. */
const PROFILE_CACHE_TTL_MS = 5 * 60_000;
const IDLE_CADENCE_MS = ATTACK_FEED_CADENCE_MS.idle;
const ACTIVE_CADENCE_MS = ATTACK_FEED_CADENCE_MS.contract;
/** Stable rate-limit bucket when the key has no owner id (env fallback). */
const PERSONAL_RATE_LIMIT_KEY = "personal-attack-feed";

interface RawPersonalAttackFaction {
	id?: number;
	name?: string;
	faction?: { id?: number; name?: string } | null;
	faction_id?: number | null;
}

interface RawPersonalAttack {
	id: number;
	code?: string;
	started?: number;
	ended?: number;
	timestamp_started?: number;
	timestamp_ended?: number;
	attacker?: RawPersonalAttackFaction | null;
	defender: RawPersonalAttackFaction;
	result?: string;
	is_ranked_war?: boolean;
	finishing_hit_effects?: { name?: string; value?: number }[];
}

interface PersonalAttacksResponse {
	attacks?: RawPersonalAttack[];
}

interface PersonalProfile {
	player_id?: number;
	faction?: { faction_id?: number; faction_name?: string } | null;
}

export interface PersonalAttackWatermark {
	lastAttackId: number;
	lastAttackTimestamp: number;
	backfillCursor: number | null;
	ownerTornId: number;
	updatedAt: string;
}

interface CachedProfile {
	apiKey: string;
	tornId: number;
	factionId: number | null;
	checkedAt: number;
}

let cachedProfile: CachedProfile | null = null;

/** Test seam: drops the cached owner profile. */
export function clearPersonalAttackFeedCache(): void {
	cachedProfile = null;
}

/**
 * Whether the personal feed should run for this owner.
 *
 * A member of a family faction is already covered by that faction's master-key
 * attack feed. Running the personal feed as well would only duplicate the same
 * attacks, so the exception is explicitly scoped to owners who are between
 * family factions. `null` is eligible: a factionless mercenary is exactly the
 * case this worker exists to cover.
 */
export function shouldTrackPersonalAttacks(
	factionId: number | null | undefined,
): boolean {
	return !isSubversiveFamilyFaction(factionId ?? null);
}

/**
 * Normalises one `/user/attacks` record into the shared attack event shape.
 *
 * Only the owner's own outgoing attacks are returned. Torn's response can
 * include incoming attacks, and an attack by someone else must never be
 * credited to the owner's mercenary work.
 */
export function normalisePersonalAttack(
	attack: RawPersonalAttack,
	ownerTornId: number,
	ownerFactionId: number | null,
): FactionAttackEvent | null {
	if (typeof attack?.id !== "number" || attack.id <= 0) return null;
	if (typeof attack.defender?.id !== "number") return null;

	const attacker = attack.attacker;
	if (!attacker || attacker.id !== ownerTornId) return null;

	return {
		attackId: attack.id,
		factionId: ownerFactionId ?? 0,
		direction: "outgoing",
		attackerId: attacker.id,
		attackerName: attacker.name ?? null,
		attackerFactionId:
			attacker.faction?.id ?? attacker.faction_id ?? ownerFactionId,
		attackerFactionName: attacker.faction?.name ?? null,
		defenderId: attack.defender.id,
		defenderName: attack.defender.name ?? null,
		defenderFactionId:
			attack.defender.faction?.id ?? attack.defender.faction_id ?? null,
		defenderFactionName: attack.defender.faction?.name ?? null,
		result: attack.result ?? null,
		attackCode: attack.code ?? null,
		isRankedWar: attack.is_ranked_war === true,
		isStricken: Boolean(
			attack.finishing_hit_effects?.some(
				(effect) => effect.name?.toLowerCase() === "stricken",
			),
		),
		startedAt: attack.started ?? attack.timestamp_started ?? null,
		endedAt: attack.ended ?? attack.timestamp_ended ?? null,
		source: "personal",
	};
}

/** Reads the persisted cursor for the personal feed. */
export async function getPersonalAttackWatermark(
	ownerTornId: number,
): Promise<PersonalAttackWatermark | null> {
	try {
		const row = await getWorkerState(WORKER_STATE_IDS.personalAttackFeed);
		if (!row) return null;

		const details = row.details;
		if (!details || typeof details !== "object") return null;
		const data = details as {
			lastAttackId?: unknown;
			ownerTornId?: unknown;
			backfillCursor?: unknown;
		};

		if (
			typeof data.ownerTornId === "number" &&
			data.ownerTornId !== ownerTornId
		) {
			// The configured personal key changed owners. Start a fresh window
			// rather than applying the old owner's watermark to new attacks.
			return null;
		}
		if (typeof data.lastAttackId !== "number") return null;

		return {
			lastAttackId: data.lastAttackId,
			lastAttackTimestamp: row.cursor ?? 0,
			backfillCursor:
				typeof data.backfillCursor === "number" ? data.backfillCursor : null,
			ownerTornId,
			updatedAt: row.updatedAt.toISOString(),
		};
	} catch (err) {
		logger.warn(
			`Failed loading personal attack watermark: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

async function savePersonalAttackWatermark(
	ownerTornId: number,
	updates: {
		lastAttackId?: number;
		lastAttackTimestamp?: number;
		backfillCursor?: number | null;
	},
): Promise<void> {
	const current = await getPersonalAttackWatermark(ownerTornId);
	const watermark = {
		lastAttackId: updates.lastAttackId ?? current?.lastAttackId ?? 0,
		lastAttackTimestamp:
			updates.lastAttackTimestamp ?? current?.lastAttackTimestamp ?? 0,
		backfillCursor:
			updates.backfillCursor === undefined
				? (current?.backfillCursor ?? null)
				: updates.backfillCursor,
	};

	try {
		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.personalAttackFeed,
			cursor: watermark.lastAttackTimestamp,
			lastRunAt: new Date(),
			details: {
				lastAttackId: watermark.lastAttackId,
				ownerTornId,
				backfillCursor: watermark.backfillCursor,
			},
		});
	} catch (err) {
		logger.warn(
			`Failed saving personal attack watermark: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

async function hasActiveMercContract(): Promise<boolean> {
	try {
		const rows = await db
			.select({ id: mercContracts.id, status: mercContracts.status })
			.from(mercContracts)
			.where(inArray(mercContracts.status, ["active", "upcoming"]))
			.limit(20);

		return rows.some((row) => row.status === "active");
	} catch (err) {
		logger.warn(
			`Failed checking for an active merc contract: ${err instanceof Error ? err.message : String(err)}`,
		);
		// Fall back to polling: a transient DB error must not silently stop the
		// exception from recording hits.
		return true;
	}
}

async function resolveOwnerProfile(
	client: TornApiClient,
	apiKey: string,
	knownTornId: number,
): Promise<{ tornId: number; factionId: number | null } | null> {
	const now = Date.now();
	if (
		cachedProfile &&
		cachedProfile.apiKey === apiKey &&
		now - cachedProfile.checkedAt < PROFILE_CACHE_TTL_MS
	) {
		return { tornId: cachedProfile.tornId, factionId: cachedProfile.factionId };
	}

	try {
		const profile = await client.getRaw<PersonalProfile>("user/", {
			apiKey,
			rateLimitKey: knownTornId || PERSONAL_RATE_LIMIT_KEY,
			queryParams: { selections: "profile" },
		});

		const tornId =
			typeof profile?.player_id === "number" ? profile.player_id : knownTornId;
		if (!tornId) return null;

		const factionId =
			typeof profile?.faction?.faction_id === "number"
				? profile.faction.faction_id
				: null;

		cachedProfile = { apiKey, tornId, factionId, checkedAt: now };
		return { tornId, factionId };
	} catch (err) {
		logger.warn(
			`Personal attack feed could not read the key owner's profile: ${
				err instanceof TornError
					? `Torn error ${err.code} (${err.message})`
					: err instanceof Error
						? err.message
						: String(err)
			}`,
		);
		return null;
	}
}

/** Reads the owner's own outgoing attacks into the shared event shape. */
export async function ingestPersonalAttacks(
	client: TornApiClient,
	apiKey: string,
	ownerTornId: number,
	ownerFactionId: number | null,
): Promise<FactionAttackEvent[]> {
	const watermark = await getPersonalAttackWatermark(ownerTornId);
	const nowSec = Math.floor(Date.now() / 1000);
	const historyFloor = nowSec - PERSONAL_BACKFILL_SECONDS;

	const isBackfilling = (watermark?.backfillCursor ?? null) !== null;
	let cursor: number | null = watermark?.backfillCursor ?? null;
	const pageBudget = isBackfilling
		? BACKFILL_PAGES_PER_CYCLE
		: MAX_PAGES_PER_CYCLE;

	const events: FactionAttackEvent[] = [];
	const seenAttackIds = new Set<number>();
	let page = 0;
	let reachedStopPoint = false;
	let exhausted = false;

	while (page < pageBudget && !reachedStopPoint) {
		const queryParams: Record<string, unknown> = {
			filters: "outgoing",
			sort: "DESC",
			limit: PAGE_LIMIT,
		};
		if (typeof cursor === "number" && cursor > 0) {
			queryParams.to = cursor;
		}

		const response = (await client.get("/user/attacks", {
			apiKey,
			rateLimitKey: ownerTornId || PERSONAL_RATE_LIMIT_KEY,
			queryParams,
			maxAttempts: 1,
		})) as PersonalAttacksResponse;

		const attacks = response.attacks ?? [];
		if (attacks.length === 0) {
			exhausted = true;
			break;
		}

		for (const attack of attacks) {
			if (seenAttackIds.has(attack.id)) continue;
			seenAttackIds.add(attack.id);
			const event = normalisePersonalAttack(
				attack,
				ownerTornId,
				ownerFactionId,
			);
			if (event) events.push(event);
		}

		if (attacks.length < PAGE_LIMIT) {
			exhausted = true;
			break;
		}

		const oldest = attacks[attacks.length - 1];
		const nextCursor =
			oldest?.ended ??
			oldest?.started ??
			oldest?.timestamp_ended ??
			oldest?.timestamp_started ??
			null;
		if (nextCursor === null) {
			exhausted = true;
			break;
		}

		// While walking history, the watermark is deliberately ignored: the whole
		// point of the backfill is to read attacks *below* it that were never seen
		// because the personal exception was not running at the time.
		if (
			!isBackfilling &&
			watermark &&
			nextCursor < watermark.lastAttackTimestamp
		) {
			reachedStopPoint = true;
			break;
		}

		if (nextCursor <= historyFloor) {
			exhausted = true;
			break;
		}

		// A full page can end on the timestamp it was queried with. Step one second
		// back so the next request cannot return the identical page forever.
		if (cursor !== null && nextCursor >= cursor) {
			cursor = cursor - 1;
		} else {
			cursor = nextCursor;
		}
		page++;
	}

	const caughtUp = reachedStopPoint || exhausted;

	let highestAttackId = watermark?.lastAttackId ?? 0;
	let highestTimestamp = watermark?.lastAttackTimestamp ?? 0;
	for (const event of events) {
		if (event.attackId > highestAttackId) highestAttackId = event.attackId;
		const resolvedAt = event.endedAt ?? event.startedAt ?? 0;
		if (resolvedAt > highestTimestamp) highestTimestamp = resolvedAt;
	}

	const watermarkChanged =
		highestAttackId > (watermark?.lastAttackId ?? 0) ||
		highestTimestamp > (watermark?.lastAttackTimestamp ?? 0);
	const wasBackfilling = isBackfilling;
	const cursorChanged = caughtUp
		? wasBackfilling
		: (watermark?.backfillCursor ?? null) !== cursor;

	if (watermarkChanged || cursorChanged) {
		await savePersonalAttackWatermark(ownerTornId, {
			lastAttackId: highestAttackId,
			lastAttackTimestamp: highestTimestamp,
			backfillCursor: caughtUp ? null : cursor,
		});
	}

	return events;
}

/**
 * One personal-feed cycle.
 *
 * The feed is silent unless a merc contract is currently creditable, so being
 * between factions costs no Torn calls once the owner's profile has been
 * cached. Hits are emitted through the same `faction_attacks_ingested` event as
 * the faction feed, which is what gives them to the merc validator; the
 * validator's per-contract attack-id uniqueness makes a duplicate from both
 * feeds a no-op.
 */
export async function runPersonalAttackFeedCycle(): Promise<number> {
	if (!(await hasActiveMercContract())) {
		return Date.now() + IDLE_CADENCE_MS;
	}

	const personalKey = await getPersonalKey();
	if (!personalKey) {
		logger.debug(
			"No personal API key configured; skipping personal attack feed.",
		);
		return Date.now() + IDLE_CADENCE_MS;
	}

	const client = new TornApiClient({ rateLimitTracker: tornApi.rateLimiter });
	const owner = await resolveOwnerProfile(
		client,
		personalKey.apiKey,
		personalKey.userId,
	);
	if (!owner) {
		return Date.now() + IDLE_CADENCE_MS;
	}

	if (!shouldTrackPersonalAttacks(owner.factionId)) {
		// The family faction feed already sees this owner's attacks. Skipping here
		// is the "no double record while I am in the faction" half of the rule;
		// the validator's unique (contract, attack) index is the other half.
		cachedProfile = {
			apiKey: personalKey.apiKey,
			tornId: owner.tornId,
			factionId: owner.factionId,
			checkedAt: Date.now(),
		};
		return Date.now() + IDLE_CADENCE_MS;
	}

	const events = await ingestPersonalAttacks(
		client,
		personalKey.apiKey,
		owner.tornId,
		owner.factionId,
	);

	if (events.length === 0) {
		return Date.now() + ACTIVE_CADENCE_MS;
	}

	logger.info(
		`Personal attack feed: ${events.length} outgoing attack(s) for ${owner.tornId}${owner.factionId ? ` (faction ${owner.factionId})` : " (factionless)"}.`,
	);
	schedulerEvents.emit("faction_attacks_ingested", events);

	return Date.now() + ACTIVE_CADENCE_MS;
}

export const startPersonalAttackFeedWorker: WorkerStarter = (options) => {
	startEventDrivenRunner({
		worker: WORKER_STATE_IDS.personalAttackFeed,
		defaultCadenceSeconds: IDLE_CADENCE_MS / 1000,
		initialDelayMs: options?.initialDelayMs ?? 7_500,
		handler: runPersonalAttackFeedCycle,
	});
};
