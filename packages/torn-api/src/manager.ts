import type {
	OperationPathParams,
	OperationQueryParams,
	OperationResponse,
	PathOperation,
	paths,
} from "@sentinel/schemas";

import {
	allianceApiKeys,
	and,
	apiKeys,
	db,
	elimsApiKeys,
	eq,
	guildApiKeys,
	isNull,
	or,
	subversiveApiKeys,
} from "../../database";
import { Logger, TtlCache, TtlMemo, withRetry } from "../../utils";
import { TornApiClient } from "./client";
import {
	decryptApiKey,
	getApiKeyHashPepper,
	getEncryptionKey,
	tryDecryptApiKey,
} from "./crypto";
import {
	isKeyUnavailable,
	KeyHealthManager,
	sharedKeyHealthState,
} from "./key-health-manager";
import { notifyKeyInvalidated } from "./key-pool-invalidation";
import { KeyedRoundRobinPicker, RoundRobinPicker } from "./round-robin";
import { type ManagedApiKey, TornError } from "./types";
import { UserRateLimiter } from "./user-rate-limiter";

const logger = new Logger("TornApiManager");

/**
 * Resolve a stored key for pool use, fail-closed per entry: legacy
 * plaintext values pass through, decryptable ciphertext is decrypted,
 * and ciphertext that cannot be decrypted (empty/wrong `ENCRYPTION_KEY`,
 * corrupt payload) yields `null` so the caller excludes that entry
 * instead of aborting the whole pool — or, as before, handing the
 * ciphertext itself out as if it were the plaintext key.
 */
/** Throws the caller's abort reason when its deadline has already fired. */
function throwIfCallerAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw (
			signal.reason ??
			new DOMException("The operation was aborted.", "AbortError")
		);
	}
}

function resolveStoredApiKey(
	stored: string,
	masterKey: string,
	context: string,
): string | null {
	const apiKey = tryDecryptApiKey(stored, masterKey);
	if (!apiKey) {
		logger.warn(
			`Skipping undecryptable stored API key (${context}); check ENCRYPTION_KEY configuration.`,
		);
	}
	return apiKey;
}

const systemKeyPicker = new RoundRobinPicker();
const guildKeyPicker = new KeyedRoundRobinPicker<string>();

/**
 * TTL for the memoised decrypted system key pool.
 *
 * Every implicit-key `get`/`getRaw` resolves the pool, and polling workers call
 * those in bursts (the territory engine issues 11 requests per cycle), so an
 * uncached pool meant a full SELECT plus an AES-GCM decrypt per key on every
 * request — twice per request, because `getNextSystemKey` resolved it again.
 *
 * Kept well under the API-key disable cooldown so a revoked key stops being
 * handed out promptly; the health filter is applied *after* the cache read, so
 * per-key disable state stays live regardless.
 */
const SYSTEM_KEY_POOL_TTL_MS = 30_000;

const systemKeyPoolCache = new TtlMemo<ManagedApiKey[]>({
	ttlMs: SYSTEM_KEY_POOL_TTL_MS,
});

/** Drops the memoised system key pool (test seam, and for key-mutation paths). */
export function clearSystemKeyPoolCache(): void {
	systemKeyPoolCache.clear();
}

/**
 * Fetches all active system API keys in the database (keyType = 'system').
 * Isolates personal keys so they are never consumed by general background tasks.
 *
 * Results are memoised for `SYSTEM_KEY_POOL_TTL_MS` to keep key resolution off
 * the hot path of every API call.
 */
export async function getSystemKeyPool(): Promise<ManagedApiKey[]> {
	return systemKeyPoolCache.getOrLoad(async () => {
		const masterKey = getEncryptionKey();
		const keysInDb = await db.query.apiKeys.findMany({
			where: and(eq(apiKeys.isValid, true), eq(apiKeys.keyType, "system")),
		});

		if (keysInDb.length > 0) {
			const pool = keysInDb.flatMap((k) => {
				const apiKey = resolveStoredApiKey(
					k.apiKeyEncrypted,
					masterKey,
					`system key for user ${k.userId}`,
				);
				return apiKey ? [{ apiKey, userId: k.userId, keyType: k.keyType }] : [];
			});
			if (pool.length === 0) {
				throw new Error(
					"No usable system API keys available in database (all stored keys were undecryptable).",
				);
			}
			return pool;
		}

		throw new Error("No valid system API keys available in database.");
	});
}

/**
 * Fetches active system keys that are not currently in temporary disable cooldown.
 * If all keys are in cooldown, falls back to the full system key pool.
 */
export async function getActiveSystemKeyPool(): Promise<ManagedApiKey[]> {
	const pool = await getSystemKeyPool();
	const active = pool.filter((k) => !isKeyUnavailable(k.apiKey));
	return active.length > 0 ? active : pool;
}

/**
 * Gets the next system API key in a fair, persistent round-robin order across system requests.
 * Unlike the raw pool this honours the shared temporary-disable state:
 * a key in cooldown (marked via any manager/path) is skipped while any
 * other key is available, mirroring getActiveSystemKeyPool's fallback of
 * returning the full pool only when every key is cooling down.
 */
export async function getNextSystemKey(): Promise<ManagedApiKey> {
	const keys = await getSystemKeyPool();
	const available = keys.filter((k) => !isKeyUnavailable(k.apiKey));
	const key = systemKeyPicker.next(available.length > 0 ? available : keys);
	if (!key) {
		throw new Error("No API keys available in key pool.");
	}
	return key;
}

const ALLIANCE_KEY_POOL_TTL_MS = 30_000;
const allianceKeyPoolCache = new TtlMemo<ManagedApiKey[]>({
	ttlMs: ALLIANCE_KEY_POOL_TTL_MS,
});
const allianceKeyPicker = new RoundRobinPicker();

/** Drops the memoised Alliance key pool (test seam, and for key-mutation paths). */
export function clearAllianceKeyPoolCache(): void {
	allianceKeyPoolCache.clear();
}

const ALLIANCE_NAME_HEAL_INTERVAL_MS = 60_000;
const ALLIANCE_NAME_HEAL_LIMIT = 10;
let isHealingAllianceNames = false;
let lastAllianceNameHealAt = 0;

function isPlaceholderKeyName(name: string | null, tornId: number): boolean {
	const trimmed = name?.trim();
	return !trimmed || trimmed === `Player ${tornId}`;
}

/**
 * Self-healing for imported system keys, which were stored without a Torn
 * display name. Resolves placeholder names through the live Torn API and
 * writes them back so the pool and the dashboard show real players.
 */
export async function healAllianceKeyNames(options?: {
	force?: boolean;
}): Promise<number> {
	if (isHealingAllianceNames && !options?.force) return 0;
	if (
		!options?.force &&
		Date.now() - lastAllianceNameHealAt < ALLIANCE_NAME_HEAL_INTERVAL_MS
	) {
		return 0;
	}
	isHealingAllianceNames = true;
	lastAllianceNameHealAt = Date.now();

	try {
		const rows = await db
			.select({
				id: allianceApiKeys.id,
				tornId: allianceApiKeys.tornId,
				tornName: allianceApiKeys.tornName,
				apiKeyEncrypted: allianceApiKeys.apiKeyEncrypted,
			})
			.from(allianceApiKeys)
			.where(eq(allianceApiKeys.isValid, true))
			.limit(ALLIANCE_NAME_HEAL_LIMIT);

		const placeholders = rows.filter((row) =>
			isPlaceholderKeyName(row.tornName, row.tornId),
		);
		if (placeholders.length === 0) return 0;

		const masterKey = getEncryptionKey();
		const results = await Promise.allSettled(
			placeholders.map(async (row) => {
				const apiKey = resolveStoredApiKey(
					row.apiKeyEncrypted,
					masterKey,
					`alliance key for user ${row.tornId}`,
				);
				if (!apiKey) return false;
				const profile = await new TornApiClient({ timeout: 5_000 }).getRaw<{
					name?: string;
				}>("user/", {
					apiKey,
					queryParams: { selections: "profile" },
					// Opportunistic background heal over many rows: fail
					// fast per key and let the next heal pass retry.
					maxAttempts: 1,
				});
				const name =
					typeof profile?.name === "string" ? profile.name.trim() : "";
				if (!name || isPlaceholderKeyName(name, row.tornId)) return false;

				await db
					.update(allianceApiKeys)
					.set({ tornName: name, updatedAt: new Date() })
					.where(eq(allianceApiKeys.id, row.id));
				return true;
			}),
		);

		const healed = results.filter(
			(result) => result.status === "fulfilled" && result.value === true,
		).length;
		if (healed > 0) clearAllianceKeyPoolCache();
		return healed;
	} finally {
		isHealingAllianceNames = false;
	}
}

/**
 * Fetches all active keys in the Alliance pool. Null-guild rows are the system
 * keys imported when the pool was created and are visible to every guild.
 */
export async function getAllianceKeyPool(
	guildId?: string,
): Promise<ManagedApiKey[]> {
	// Only the guild-less pool is memoised (see the set below).
	if (guildId === undefined) {
		const cached = allianceKeyPoolCache.get();
		if (cached) return cached;
	}

	// Generation guard: a clear landing mid-load (key disabled while we
	// were selecting) must not let this load resurrect the dead key.
	const generation = allianceKeyPoolCache.captureGeneration();
	const masterKey = getEncryptionKey();
	const rows = await db
		.select()
		.from(allianceApiKeys)
		.where(
			and(
				eq(allianceApiKeys.isValid, true),
				guildId
					? or(
							isNull(allianceApiKeys.guildId),
							eq(allianceApiKeys.guildId, guildId),
						)
					: undefined,
			),
		)
		.orderBy(allianceApiKeys.lastUsedAt);

	const pool = rows.flatMap((k) => {
		const apiKey = resolveStoredApiKey(
			k.apiKeyEncrypted,
			masterKey,
			`alliance key for user ${k.tornId}`,
		);
		return apiKey
			? [{ apiKey, userId: k.tornId, keyType: "alliance" as const }]
			: [];
	});

	// Transitional fallback: on a database where the backfill has not produced
	// any Alliance keys yet, keep the system pool as the source of truth so
	// territory activity can still boot. This also keeps tests that seed only
	// system keys working.
	if (pool.length === 0) {
		return getSystemKeyPool();
	}

	// Imported rows may still lack a display name. Heal them in the background
	// so workers and the dashboard converge on real Torn names.
	if (
		guildId === undefined &&
		rows.some((row) => isPlaceholderKeyName(row.tornName, row.tornId))
	) {
		void healAllianceKeyNames().catch(() => {});
	}

	if (guildId === undefined) {
		allianceKeyPoolCache.setIfGenerationCurrent(generation, pool);
	}
	return pool;
}

/** Alliance keys that are not in a temporary health cooldown. */
export async function getActiveAllianceKeyPool(
	guildId?: string,
): Promise<ManagedApiKey[]> {
	const pool = await getAllianceKeyPool(guildId);
	const active = pool.filter((k) => !isKeyUnavailable(k.apiKey));
	return active.length > 0 ? active : pool;
}

/** Gets the next Alliance key in fair round-robin order. */
export async function getNextAllianceKey(
	excludeKeys?: Set<string>,
	resolvedPool?: ManagedApiKey[],
): Promise<ManagedApiKey | null> {
	const pool = resolvedPool ?? (await getAllianceKeyPool());
	if (pool.length === 0) return null;

	let candidates = pool.filter(
		(k) => !isKeyUnavailable(k.apiKey) && !excludeKeys?.has(k.apiKey),
	);
	if (candidates.length === 0) {
		candidates = pool.filter((k) => !excludeKeys?.has(k.apiKey));
	}
	if (candidates.length === 0) candidates = pool;

	const key = allianceKeyPicker.next(candidates);
	if (!key) return null;
	return key;
}

/**
 * TTL for the memoised decrypted per-guild key pool.
 *
 * `getNextGuildKey` calls this on every failover attempt, and the elims
 * user-resolver calls it an extra time just to test whether the pool is empty —
 * so a single key resolution could issue three selects against three tables plus
 * a decrypt per key, repeated up to four times.
 *
 * The rows are ordered by `lastUsedAt` for least-recently-used selection, so the
 * TTL is kept short: within the window that ordering is slightly stale, but
 * round-robin selection still spreads load via the per-guild index.
 */
const GUILD_KEY_POOL_TTL_MS = 30_000;
const guildKeyPoolCache = new TtlCache<string, ManagedApiKey[]>({
	ttlMs: GUILD_KEY_POOL_TTL_MS,
});

/** Drops memoised guild key pools (test seam, and for key-mutation paths). */
export function clearGuildKeyPoolCache(guildId?: string): void {
	if (guildId === undefined) {
		guildKeyPoolCache.clear();
		return;
	}
	guildKeyPoolCache.delete(guildId);
}

/**
 * Fetches all active tournament guild API keys in the database for a specific guild (`elimsApiKeys` table).
 */
export async function getGuildKeyPool(
	guildId: string,
): Promise<ManagedApiKey[]> {
	const cached = guildKeyPoolCache.get(guildId);
	if (cached) {
		// The health filter is applied on every read, cache included: a key
		// temporarily disabled since the pool was memoised must not be handed
		// out by this free function (direct callers bypass the Managed
		// client's selection-time filter).
		return cached.filter((k) => !isKeyUnavailable(k.apiKey));
	}

	// Generation guard (see getAllianceKeyPool): don't store the result
	// if a key invalidation cleared the cache while the selects ran.
	const generation = guildKeyPoolCache.captureGeneration(guildId);
	const masterKey = getEncryptionKey();
	const [guildKeys, elimsKeys, subversiveKeys] = await Promise.all([
		db
			.select()
			.from(guildApiKeys)
			.where(
				and(eq(guildApiKeys.guildId, guildId), eq(guildApiKeys.isValid, true)),
			)
			.orderBy(guildApiKeys.lastUsedAt),
		db
			.select()
			.from(elimsApiKeys)
			.where(
				and(
					eq(elimsApiKeys.guildId, guildId),
					eq(elimsApiKeys.isValid, true),
					eq(elimsApiKeys.isExcluded, false),
				),
			)
			.orderBy(elimsApiKeys.lastUsedAt),
		db
			.select()
			.from(subversiveApiKeys)
			.where(
				and(
					eq(subversiveApiKeys.guildId, guildId),
					eq(subversiveApiKeys.isValid, true),
				),
			)
			.orderBy(subversiveApiKeys.lastUsedAt),
	]);

	const allKeys = [...guildKeys, ...elimsKeys, ...subversiveKeys];

	if (allKeys.length > 0) {
		const result: ManagedApiKey[] = [];
		const seenKeys = new Set<string>();

		for (const k of allKeys) {
			const rawKey = resolveStoredApiKey(
				k.apiKeyEncrypted,
				masterKey,
				`guild key for user ${k.tornId}`,
			);
			if (!rawKey) continue;

			if (!seenKeys.has(rawKey) && !isKeyUnavailable(rawKey)) {
				seenKeys.add(rawKey);
				result.push({
					apiKey: rawKey,
					userId: k.tornId,
					keyType: "guild",
				});
			}
		}

		guildKeyPoolCache.setIfGenerationCurrent(generation, guildId, result);
		return result;
	}

	guildKeyPoolCache.setIfGenerationCurrent(generation, guildId, []);
	return [];
}

/**
 * Fetches active guild keys that are not currently in temporary disable cooldown.
 */
export async function getActiveGuildKeyPool(
	guildId: string,
): Promise<ManagedApiKey[]> {
	const pool = await getGuildKeyPool(guildId);
	const active = pool.filter((k) => !isKeyUnavailable(k.apiKey));
	return active.length > 0 ? active : pool;
}

/**
 * Gets the next available tournament guild key using fair round-robin and key health filtering.
 */
export async function getNextGuildKey(
	guildId: string,
	excludeKeys?: Set<string>,
): Promise<ManagedApiKey | null> {
	return tornApi.getNextGuildKey(guildId, excludeKeys);
}

const subversiveKeyPicker = new KeyedRoundRobinPicker<string>();

const SUBVERSIVE_KEY_POOL_TTL_MS = 30_000;
const subversiveKeyPoolCache = new TtlCache<string, ManagedApiKey[]>({
	ttlMs: SUBVERSIVE_KEY_POOL_TTL_MS,
});

/** Drops memoised Subversive key pools (test seam, and for key-mutation paths). */
export function clearSubversiveKeyPoolCache(guildId?: string): void {
	if (guildId === undefined) {
		subversiveKeyPoolCache.clear();
		return;
	}
	subversiveKeyPoolCache.delete(guildId);
}

/**
 * Fetches all active Subversive guild API keys in the database for a specific guild (`subversiveApiKeys` table).
 */
export async function getSubversiveKeyPool(
	guildId: string,
): Promise<ManagedApiKey[]> {
	// Memoised like the other pools: failover selection calls this on every
	// attempt, and each call used to cost 2 SELECTs + an AES decrypt per key.
	// The health filter runs per read (below), so the cache never serves a
	// key that has since been temporarily disabled.
	const cached = subversiveKeyPoolCache.get(guildId);
	if (cached) {
		return cached.filter((k) => !isKeyUnavailable(k.apiKey));
	}

	// Generation guard (see getAllianceKeyPool).
	const generation = subversiveKeyPoolCache.captureGeneration(guildId);
	const masterKey = getEncryptionKey();
	const [subversiveKeys, guildKeys] = await Promise.all([
		db
			.select()
			.from(subversiveApiKeys)
			.where(
				and(
					eq(subversiveApiKeys.guildId, guildId),
					eq(subversiveApiKeys.isValid, true),
				),
			)
			.orderBy(subversiveApiKeys.lastUsedAt),
		db
			.select()
			.from(guildApiKeys)
			.where(
				and(eq(guildApiKeys.guildId, guildId), eq(guildApiKeys.isValid, true)),
			)
			.orderBy(guildApiKeys.lastUsedAt),
	]);

	const keysInDb = [...subversiveKeys, ...guildKeys];

	if (keysInDb.length > 0) {
		const result: ManagedApiKey[] = [];
		const seenKeys = new Set<string>();

		for (const k of keysInDb) {
			const rawKey = resolveStoredApiKey(
				k.apiKeyEncrypted,
				masterKey,
				`subversive key for user ${k.tornId}`,
			);
			if (!rawKey) continue;

			if (!seenKeys.has(rawKey)) {
				seenKeys.add(rawKey);
				result.push({
					apiKey: rawKey,
					userId: k.tornId,
					keyType: "guild",
				});
			}
		}

		subversiveKeyPoolCache.setIfGenerationCurrent(generation, guildId, result);
		// Health filter at the free-function level (like getElimsKeyPool):
		// a temporarily disabled key is never handed out, whether the
		// caller selects via getNextSubversiveKey or reads the pool
		// directly and picks a key itself.
		return result.filter((k) => !isKeyUnavailable(k.apiKey));
	}

	subversiveKeyPoolCache.setIfGenerationCurrent(generation, guildId, []);
	return [];
}

/**
 * Gets the next available Subversive guild key using round-robin and key health filtering.
 */
export async function getNextSubversiveKey(
	guildId: string,
	excludeKeys?: Set<string>,
): Promise<ManagedApiKey | null> {
	const pool = await getSubversiveKeyPool(guildId);
	if (pool.length === 0) return null;

	let candidates = pool.filter(
		(k) => !isKeyUnavailable(k.apiKey) && !excludeKeys?.has(k.apiKey),
	);

	if (candidates.length === 0 && excludeKeys && excludeKeys.size > 0) {
		candidates = pool.filter((k) => !excludeKeys.has(k.apiKey));
	}

	if (candidates.length === 0) {
		candidates = pool;
	}

	const key = subversiveKeyPicker.next(guildId, candidates);
	if (!key) return null;

	return key;
}

/**
 * Fetches all available active tournament keys (all valid elimsApiKeys across guilds or for a specific guild,
 * combined with valid system keys from apiKeys).
 */
const ELIMS_KEY_POOL_TTL_MS = 30_000;
const ELIMS_ALL_GUILDS_KEY = "__all_guilds__";
const elimsKeyPoolCache = new TtlCache<string, ManagedApiKey[]>({
	ttlMs: ELIMS_KEY_POOL_TTL_MS,
});

/** Drops memoised elims key pools (test seam, and for key-mutation paths). */
export function clearElimsKeyPoolCache(guildId?: string): void {
	if (guildId === undefined) {
		elimsKeyPoolCache.clear();
		return;
	}
	elimsKeyPoolCache.delete(guildId);
}

export async function getElimsKeyPool(
	guildId?: string,
): Promise<ManagedApiKey[]> {
	// Memoised like the other pools: team-tracker/member-stats call this per
	// cycle and each call used to cost 2 SELECTs + an AES decrypt per key.
	// The temporary-disable filter runs per read, so cached pools never
	// serve a key disabled since the memo was taken.
	const cacheKey = guildId ?? ELIMS_ALL_GUILDS_KEY;
	const cached = elimsKeyPoolCache.get(cacheKey);
	if (cached) {
		return cached.filter((k) => !isKeyUnavailable(k.apiKey));
	}

	// Generation guard (see getAllianceKeyPool).
	const generation = elimsKeyPoolCache.captureGeneration(cacheKey);
	const masterKey = getEncryptionKey();
	const seenKeys = new Set<string>();
	const pool: ManagedApiKey[] = [];

	const whereCondition = guildId
		? and(
				eq(elimsApiKeys.guildId, guildId),
				eq(elimsApiKeys.isValid, true),
				eq(elimsApiKeys.isExcluded, false),
			)
		: and(eq(elimsApiKeys.isValid, true), eq(elimsApiKeys.isExcluded, false));

	const guildKeys = await db
		.select()
		.from(elimsApiKeys)
		.where(whereCondition)
		.orderBy(elimsApiKeys.lastUsedAt);

	for (const k of guildKeys) {
		const rawKey = resolveStoredApiKey(
			k.apiKeyEncrypted,
			masterKey,
			`elims key for user ${k.tornId}`,
		);
		if (!rawKey) continue;

		if (!seenKeys.has(rawKey)) {
			seenKeys.add(rawKey);
			pool.push({
				apiKey: rawKey,
				userId: k.tornId,
				keyType: "guild",
			});
		}
	}

	try {
		const systemKeys = await db.query.apiKeys.findMany({
			where: and(eq(apiKeys.isValid, true), eq(apiKeys.keyType, "system")),
		});

		for (const k of systemKeys) {
			const rawKey = resolveStoredApiKey(
				k.apiKeyEncrypted,
				masterKey,
				`system key for user ${k.userId}`,
			);
			if (!rawKey) continue;

			if (!seenKeys.has(rawKey)) {
				seenKeys.add(rawKey);
				pool.push({
					apiKey: rawKey,
					userId: k.userId,
					keyType: "system",
				});
			}
		}
	} catch {}

	elimsKeyPoolCache.setIfGenerationCurrent(generation, cacheKey, pool);
	return pool.filter((k) => !isKeyUnavailable(k.apiKey));
}

/**
 * Returns the personal API key record for the repository owner.
 * Checks the database first for an active key marked as 'personal',
 * and falls back to process.env.TORN_API_KEY. A key in temporary
 * disable cooldown (see {@link isKeyUnavailable}) is never returned:
 * `null` is yielded instead so callers can skip this cycle or fall
 * back to another pool.
 */
export async function getPersonalKey(): Promise<ManagedApiKey | null> {
	const masterKey = getEncryptionKey();

	// 1. Check database for registered personal key
	try {
		const personalKey = await db.query.apiKeys.findFirst({
			where: and(eq(apiKeys.keyType, "personal"), eq(apiKeys.isValid, true)),
		});

		if (personalKey) {
			const apiKey = resolveStoredApiKey(
				personalKey.apiKeyEncrypted,
				masterKey,
				`personal key for user ${personalKey.userId}`,
			);
			// Honour the shared temporary-disable state like every other
			// selector: a code-13-cooled personal key must not be handed
			// out to the direct callers of this getter. Falls through to
			// the env fallback (itself checked below), and callers that
			// only need *a* key (getPersonal/getPersonalRaw) then fall
			// back to the system pool.
			if (apiKey && !isKeyUnavailable(apiKey)) {
				return {
					apiKey,
					userId: personalKey.userId,
					keyType: personalKey.keyType,
				};
			}
			// Undecryptable or temporarily disabled stored key: fall
			// through to the env fallback rather than handing out
			// ciphertext as a key, or a key Torn has cooled down.
		}
	} catch {
		// Fall through to environment variable fallback if database is offline/unreachable
	}

	// 2. Fall back to environment variable (subject to the same
	// temporary-disable check as the DB key above).
	const envKey = process.env.TORN_API_KEY;
	if (envKey && !isKeyUnavailable(envKey)) {
		return { apiKey: envKey, userId: 0, keyType: "personal" };
	}

	return null;
}

/**
 * Configuration options for ManagedTornApiClient
 */
export type ManagedTornApiConfig = {
	maxRequestsPerWindow?: number;
	pepper?: string;
	encryptionKey?: string;
	tempCooldownMs?: number;
	/** Label for the managed limiter's instrumentation snapshot/logs. */
	rateLimitLabel?: string;
};

/** Torn error codes that indict the key, not the request: fail over to the next key. */
const KEY_FAILOVER_ERROR_CODES = new Set([2, 10, 13, 18]);

/**
 * Managed Torn API Client for Worker v2 & Sentinel V2 applications.
 * Integrates per-user rate-limiting, key health tracking, and TornApiClient.
 * (The former per-user cooldown manager was dead code — its only setter
 * had no callers, so every wait was a no-op — and has been removed.)
 */
export class ManagedTornApiClient {
	readonly rateLimiter: UserRateLimiter;
	readonly keyHealthManager: KeyHealthManager;
	readonly client: TornApiClient;
	private encryptionKey: string;

	constructor(config: ManagedTornApiConfig = {}) {
		this.rateLimiter = new UserRateLimiter(
			config.maxRequestsPerWindow ?? 50,
			60_000,
			{ label: config.rateLimitLabel ?? "tornApi" },
		);
		const pepper = config.pepper ?? getApiKeyHashPepper();
		this.encryptionKey = config.encryptionKey ?? getEncryptionKey();

		// Shared process-wide state (see sharedKeyHealthState): cooldowns
		// observed by this client are visible to the Subversive pool's
		// selectors and vice versa, and to {@link isKeyUnavailable}.
		this.keyHealthManager = new KeyHealthManager(
			pepper,
			config.tempCooldownMs,
			sharedKeyHealthState,
		);

		this.client = new TornApiClient({
			// This manager enforces limits itself (its client carries no
			// tracker), so upstream code-5 breaches are forwarded to the
			// limiter's instrumentation under the per-call rateLimitKey the
			// `get`/`getRaw` paths below pass (the owning user id).
			onRateLimitBreach: (rateLimitKey) => {
				this.rateLimiter.recordRateLimitBreach(rateLimitKey);
			},
			onInvalidKey: async (apiKey, errorCode) => {
				const persisted = await this.keyHealthManager.handleInvalidKey(
					apiKey,
					errorCode,
				);
				// Only a persistent DB disable makes the memoised pools
				// stale. Temporary disables (codes 10/13/18) and
				// sub-threshold code-2 counts are already excluded per
				// read by every pool's health filter, so clearing all
				// five caches on each would only thrash reloads.
				if (!persisted) return;
				clearSystemKeyPoolCache();
				clearAllianceKeyPoolCache();
				clearGuildKeyPoolCache();
				clearSubversiveKeyPoolCache();
				clearElimsKeyPoolCache();
				// Consumer-side memoised pools this package cannot reach
				// (the worker's `poolCache`) clear themselves via the
				// invalidation bus. `disableKey` also publishes when a
				// persistent disable lands; publishing twice is harmless.
				notifyKeyInvalidated();
			},
		});
	}

	/**
	 * Snapshot of this process's rate-limiter instrumentation (waits, wait
	 * durations, and upstream code-5 breaches per user). Services surface
	 * this on their `/health` endpoint as `tornRateLimit` so the per-process
	 * windows can be compared across processes; breaches are the trigger
	 * for revisiting a central (Redis-backed) limiter.
	 */
	getRateLimitStats() {
		return this.rateLimiter.getStats();
	}

	/**
	 * Selects the next available system key, filtering out keys currently in temporary disable cooldown.
	 * If all system keys are temporarily disabled, falls back to available keys with a warning.
	 *
	 * @param excludeKeys - Keys already tried for this request.
	 * @param resolvedPool - Pool the caller already resolved, to avoid a second lookup.
	 */
	async getNextSystemKey(
		excludeKeys?: Set<string>,
		resolvedPool?: ManagedApiKey[],
	): Promise<ManagedApiKey> {
		const pool = resolvedPool ?? (await getSystemKeyPool());
		let candidates = pool.filter(
			(k) => !isKeyUnavailable(k.apiKey) && !excludeKeys?.has(k.apiKey),
		);

		if (candidates.length === 0) {
			candidates = pool.filter((k) => !excludeKeys?.has(k.apiKey));
		}

		if (candidates.length === 0) {
			candidates = pool;
		}

		const key = systemKeyPicker.next(candidates);
		if (!key) {
			throw new Error("No API keys available in key pool.");
		}
		return key;
	}

	/**
	 * Selects the next available Alliance key, filtering out keys in cooldown.
	 */
	async getNextAllianceKey(
		excludeKeys?: Set<string>,
		resolvedPool?: ManagedApiKey[],
	): Promise<ManagedApiKey | null> {
		return getNextAllianceKey(excludeKeys, resolvedPool);
	}

	/**
	 * Selects the next available key for a guild, filtering out keys currently in temporary disable cooldown.
	 */
	async getNextGuildKey(
		guildId: string,
		excludeKeys?: Set<string>,
	): Promise<ManagedApiKey | null> {
		const pool = await getGuildKeyPool(guildId);
		if (pool.length === 0) return null;

		let candidates = pool.filter(
			(k) => !isKeyUnavailable(k.apiKey) && !excludeKeys?.has(k.apiKey),
		);

		if (candidates.length === 0 && excludeKeys && excludeKeys.size > 0) {
			candidates = pool.filter((k) => !excludeKeys.has(k.apiKey));
		}

		if (candidates.length === 0) {
			candidates = pool;
		}

		const key = guildKeyPicker.next(guildId, candidates);
		if (!key) return null;

		return key;
	}

	/**
	 * Runs `run` against pool keys, failing over to the next key (up to 3
	 * keys) only when Torn indicts the key itself (codes 2/10/13/18). Every
	 * attempt selects a fresh key, passes the cooldown + rate-limit gates,
	 * and records a successful use — the shared spine of `get`/`getRaw`.
	 */
	private async runWithKeyFailover<T>(
		useAlliancePool: boolean,
		run: (decryptedKey: string, userId: number) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const pool = useAlliancePool
			? await getAllianceKeyPool()
			: await getSystemKeyPool();
		if (pool.length === 0) {
			throw new Error("No API keys available in alliance key pool.");
		}
		const maxAttempts = Math.min(pool.length, 3);
		const triedKeys = new Set<string>();

		return withRetry(
			async (attempt) => {
				const resolvedKey = useAlliancePool
					? await this.getNextAllianceKey(triedKeys, pool)
					: await this.getNextSystemKey(triedKeys, pool);
				const apiKey = resolvedKey?.apiKey;
				const userId = resolvedKey?.userId ?? 0;
				if (!apiKey) {
					throw new Error("No API key available in key pool.");
				}
				triedKeys.add(apiKey);

				throwIfCallerAborted(signal);
				throwIfCallerAborted(signal);
				await this.rateLimiter.waitIfNeeded(userId, signal);
				throwIfCallerAborted(signal);

				const decryptedKey =
					apiKey.length > 16
						? decryptApiKey(apiKey, this.encryptionKey)
						: apiKey;

				try {
					const result = await run(decryptedKey, userId);
					await this.keyHealthManager.recordSuccessfulUse(decryptedKey);
					return result;
				} catch (error) {
					if (
						attempt < maxAttempts &&
						error instanceof TornError &&
						KEY_FAILOVER_ERROR_CODES.has(error.code)
					) {
						logger.warn(
							`${useAlliancePool ? "Alliance" : "System"} key ending in '...${decryptedKey.slice(-4)}' failed with error code ${error.code}. Failing over to next key (attempt ${attempt}/${maxAttempts}).`,
						);
					}
					throw error;
				}
			},
			{
				retries: maxAttempts - 1,
				signal,
				initialDelayMs: 0,
				maxDelayMs: 0,
				shouldRetry: (error) =>
					error instanceof TornError &&
					KEY_FAILOVER_ERROR_CODES.has(error.code),
			},
		);
	}

	/**
	 * High-level managed GET request for OpenAPI v2 paths.
	 * Automatically selects the next key from the central system pool if apiKey is omitted.
	 * Enforces per-user rate limiting, cooldown checking, and key health tracking.
	 * Automatically fails over to another system key if a key error (e.g. code 13, 2, 10, 18) occurs.
	 */
	async get<P extends keyof paths>(
		path: P,
		options?: {
			userId?: number | string;
			apiKey?: string;
			/** Which implicit key pool to use when `apiKey` is omitted. */
			pool?: "system" | "alliance";
			pathParams?: OperationPathParams<PathOperation<P>>;
			queryParams?: OperationQueryParams<PathOperation<P>>;
			/** Per-call retry override; see `TornApiConfig.maxAttempts`. */
			maxAttempts?: number;
			/**
			 * Caller's deadline signal (e.g. a queued job's handler
			 * signal): aborting it stops the limiter/cooldown waits, the
			 * in-flight fetch and any failover retry instead of letting
			 * the request run past the caller's deadline.
			 */
			signal?: AbortSignal;
		},
	): Promise<OperationResponse<PathOperation<P>>> {
		const isSpecificKey = options?.apiKey !== undefined;

		if (isSpecificKey) {
			const apiKey = options.apiKey as string;
			const userId = options.userId ?? 0;

			throwIfCallerAborted(options.signal);
			throwIfCallerAborted(options.signal);
			await this.rateLimiter.waitIfNeeded(userId, options.signal);
			throwIfCallerAborted(options.signal);

			const decryptedKey =
				apiKey.length > 16 ? decryptApiKey(apiKey, this.encryptionKey) : apiKey;

			const result = await this.client.get(path, {
				apiKey: decryptedKey,
				rateLimitKey: userId,
				pathParams: options.pathParams,
				maxAttempts: options.maxAttempts,
				signal: options.signal,
				queryParams: {
					comment: "Sentinel",
					...options.queryParams,
				} as unknown as OperationQueryParams<PathOperation<P>>,
			});

			await this.keyHealthManager.recordSuccessfulUse(decryptedKey);
			return result;
		}

		return this.runWithKeyFailover(
			options?.pool === "alliance",
			(decryptedKey, userId) =>
				this.client.get(path, {
					apiKey: decryptedKey,
					rateLimitKey: userId,
					maxAttempts: options?.maxAttempts,
					signal: options?.signal,
					pathParams: options?.pathParams,
					queryParams: {
						comment: "Sentinel",
						...options?.queryParams,
					} as unknown as OperationQueryParams<PathOperation<P>>,
				}),
			options?.signal,
		);
	}

	/**
	 * Raw GET request for custom non-OpenAPI endpoints (or legacy v1 Torn endpoints).
	 * Automatically selects the next key from the central system pool if apiKey is omitted.
	 * Automatically fails over to another system key if a key error (e.g. code 13, 2, 10, 18) occurs.
	 */
	async getRaw<T = unknown>(
		endpoint: string,
		options?: {
			userId?: number | string;
			apiKey?: string;
			/** Which implicit key pool to use when `apiKey` is omitted. */
			pool?: "system" | "alliance";
			queryParams?: Record<string, string | number | boolean | undefined>;
			/** Per-call retry override; see `TornApiConfig.maxAttempts`. */
			maxAttempts?: number;
			/** See `ManagedTornApiClient.get` — caller's deadline signal. */
			signal?: AbortSignal;
		},
	): Promise<T> {
		const isSpecificKey = options?.apiKey !== undefined;

		if (isSpecificKey) {
			const apiKey = options.apiKey as string;
			const userId = options.userId ?? 0;

			throwIfCallerAborted(options.signal);
			throwIfCallerAborted(options.signal);
			await this.rateLimiter.waitIfNeeded(userId, options.signal);
			throwIfCallerAborted(options.signal);

			const decryptedKey =
				apiKey.length > 16 ? decryptApiKey(apiKey, this.encryptionKey) : apiKey;

			const result = await this.client.getRaw<T>(endpoint, {
				apiKey: decryptedKey,
				rateLimitKey: userId,
				maxAttempts: options.maxAttempts,
				signal: options.signal,
				queryParams: {
					comment: "Sentinel",
					...options.queryParams,
				},
			});

			await this.keyHealthManager.recordSuccessfulUse(decryptedKey);
			return result;
		}

		return this.runWithKeyFailover(
			options?.pool === "alliance",
			(decryptedKey, userId) =>
				this.client.getRaw<T>(endpoint, {
					apiKey: decryptedKey,
					rateLimitKey: userId,
					maxAttempts: options?.maxAttempts,
					signal: options?.signal,
					queryParams: {
						comment: "Sentinel",
						...options?.queryParams,
					},
				}),
			options?.signal,
		);
	}

	/**
	 * Executes a GET request strictly using the personal key of the system owner.
	 * Falls back to central system key pool if no personal key is currently registered.
	 */
	async getPersonal<P extends keyof paths>(
		path: P,
		options?: {
			pathParams?: OperationPathParams<PathOperation<P>>;
			queryParams?: OperationQueryParams<PathOperation<P>>;
			signal?: AbortSignal;
		},
	): Promise<OperationResponse<PathOperation<P>>> {
		throwIfCallerAborted(options?.signal);
		const personalKey = (await getPersonalKey()) ?? (await getNextSystemKey());
		return this.get(path, {
			apiKey: personalKey.apiKey,
			userId: personalKey.userId,
			pathParams: options?.pathParams,
			queryParams: options?.queryParams,
			signal: options?.signal,
		});
	}

	/**
	 * Executes a raw GET request strictly using the personal key of the system owner.
	 * Falls back to central system key pool if no personal key is currently registered.
	 */
	async getPersonalRaw<T = unknown>(
		endpoint: string,
		options?: {
			queryParams?: Record<string, string | number | boolean | undefined>;
			/** Per-call retry override; see `TornApiConfig.maxAttempts`. */
			maxAttempts?: number;
			signal?: AbortSignal;
		},
	): Promise<T> {
		throwIfCallerAborted(options?.signal);
		const personalKey = (await getPersonalKey()) ?? (await getNextSystemKey());
		return this.getRaw<T>(endpoint, {
			apiKey: personalKey.apiKey,
			userId: personalKey.userId,
			maxAttempts: options?.maxAttempts,
			signal: options?.signal,
			queryParams: options?.queryParams,
		});
	}

	/**
	 * Distributes batch requests in parallel across available API keys using fair round-robin.
	 * Passes each request through per-user rate limiting.
	 */
	async executeBatch<P extends keyof paths, Item>(
		path: P,
		items: Item[],
		buildParams?: (item: Item) => {
			pathParams?: OperationPathParams<PathOperation<P>>;
			queryParams?: OperationQueryParams<PathOperation<P>>;
		},
		keys?: ManagedApiKey[],
		options?: { signal?: AbortSignal },
	): Promise<OperationResponse<PathOperation<P>>[]> {
		let keyPool = keys && keys.length > 0 ? keys : await getSystemKeyPool();
		if (keyPool.length === 0) {
			throw new Error("No API keys provided for batch execution.");
		}

		// Filter out temporarily disabled keys if active keys remain
		const activeKeys = keyPool.filter((k) => !isKeyUnavailable(k.apiKey));
		if (activeKeys.length > 0) {
			keyPool = activeKeys;
		}

		return Promise.all(
			items.map((item) => {
				const keyEntry = systemKeyPicker.next(keyPool);
				if (!keyEntry) {
					throw new Error("No API keys provided for batch execution.");
				}
				const params = buildParams ? buildParams(item) : {};
				return this.get(path, {
					apiKey: keyEntry.apiKey,
					userId: keyEntry.userId,
					pathParams: params.pathParams,
					queryParams: params.queryParams,
					signal: options?.signal,
				});
			}),
		);
	}

	/**
	 * Distributes batch requests in parallel across available API keys using fair round-robin.
	 * Uses Promise.allSettled so individual failures do not abort the entire batch.
	 */
	async executeBatchSettled<P extends keyof paths, Item>(
		path: P,
		items: Item[],
		buildParams?: (item: Item) => {
			pathParams?: OperationPathParams<PathOperation<P>>;
			queryParams?: OperationQueryParams<PathOperation<P>>;
		},
		keys?: ManagedApiKey[],
		options?: { signal?: AbortSignal },
	): Promise<PromiseSettledResult<OperationResponse<PathOperation<P>>>[]> {
		let keyPool = keys && keys.length > 0 ? keys : await getSystemKeyPool();
		if (keyPool.length === 0) {
			throw new Error("No API keys provided for batch execution.");
		}

		// Filter out temporarily disabled keys if active keys remain
		const activeKeys = keyPool.filter((k) => !isKeyUnavailable(k.apiKey));
		if (activeKeys.length > 0) {
			keyPool = activeKeys;
		}

		return Promise.allSettled(
			items.map((item) => {
				const keyEntry = systemKeyPicker.next(keyPool);
				if (!keyEntry) {
					throw new Error("No API keys provided for batch execution.");
				}
				const params = buildParams ? buildParams(item) : {};
				return this.get(path, {
					apiKey: keyEntry.apiKey,
					userId: keyEntry.userId,
					pathParams: params.pathParams,
					queryParams: params.queryParams,
					signal: options?.signal,
				});
			}),
		);
	}
}

export const tornApi = new ManagedTornApiClient();
