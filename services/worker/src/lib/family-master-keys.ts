import { createHash } from "node:crypto";

import {
	db,
	eq,
	getMercGuildId,
	guildApiKeys,
	inArray,
	mercMasterKeys,
} from "@sentinel/database";
import {
	decryptApiKey,
	getEncryptionKey,
	getSubversiveUserKeys,
	markSubversiveKeyDisabled,
	tornApi,
	TornApiClient,
	TornError,
} from "@sentinel/torn-api";
import {
	CooldownMap,
	isSubversiveFamilyFaction,
	Logger,
	SUBVERSIVE_FAMILY_FACTION_IDS,
	TtlCache,
	TtlMemo,
} from "@sentinel/utils";

const logger = new Logger("Worker", "FamilyMasterKeys");

/** Decrypted master key for one Subversive family faction. */
export interface FamilyMasterApiKey {
	/** Torn faction id the key belongs to (2013 / 27312). */
	factionId: number;
	/** Database row id of the underlying `guild_api_keys` record. */
	keyId: string;
	/** Torn user id that owns the key. */
	tornId: number;
	/** Decrypted 16-character Torn API key. */
	apiKey: string;
}

const CACHE_TTL_MS = 60_000;
/**
 * How long a key found through the Subversive userscript pool is trusted before
 * the registered (owner) key is tried again. This is the "until I'm back"
 * window: once it lapses, the feed gives the original key another chance and
 * only falls back to the pool again if it still fails.
 */
const POOL_KEY_TTL_MS = 5 * 60_000;
/** Candidates that failed a probe are skipped for this long. */
const FAILED_PROBE_COOLDOWN_MS = 5 * 60_000;
/** Torn codes that mean "this key cannot read this faction's attacks". */
const ATTACK_KEY_ERROR_CODES = new Set([
	2, // incorrect key
	3, // wrong key type
	10, // owner in federal jail
	13, // key temporarily disabled / no permission
	16, // access level too low (e.g. key no longer belongs to the faction)
	18, // key paused
]);

const keysCache = new TtlMemo<FamilyMasterApiKey[]>({ ttlMs: CACHE_TTL_MS });

/**
 * Working pool key currently standing in for a faction's registered key.
 * Entries lapse after {@link POOL_KEY_TTL_MS} (the cache's TTL): the
 * registered key then gets its retry (see `resolveAttackKeyForFaction`).
 */
const poolKeyOverrides = new TtlCache<number, FamilyMasterApiKey>({
	ttlMs: POOL_KEY_TTL_MS,
});
/** Registered key ids already reported as unusable, keyed by faction. */
const failedRegisteredKeyIds = new Map<number, string>();
/** Key fingerprints that failed a capability probe, with a cooldown deadline. */
const failedProbeCooldowns = new CooldownMap<string>();

/** Test seam: drops all cached keys and failover state. */
export function clearFamilyMasterKeyCache(): void {
	keysCache.clear();
	poolKeyOverrides.clear();
	failedRegisteredKeyIds.clear();
	failedProbeCooldowns.clear();
}

/**
 * Stable identifier for a master key, used to key per-faction progress state
 * (watermarks) without ever persisting the secret itself.
 *
 * The watermark is per faction rather than per (faction, direction) because the
 * feed reads both directions in a single unfiltered `/faction/attacks` call.
 */
export function familyMasterKeyStateId(factionId: number): string {
	return `faction_attacks:watermark:${factionId}`;
}

/** Stable identifier for a master key, used as a fallback when factionId is unknown. */
export function masterKeyFingerprint(apiKey: string): string {
	return createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
}

async function loadFamilyMasterApiKeys(): Promise<FamilyMasterApiKey[]> {
	const guildId = await getMercGuildId();
	if (!guildId) {
		logger.warn(
			"No mercenary guild configured; no family master keys resolved.",
		);
		return [];
	}

	const encryptionKey = getEncryptionKey();
	if (!encryptionKey) {
		logger.error(
			"ENCRYPTION_KEY is not set; cannot decrypt family master keys.",
		);
		return [];
	}

	const keys: FamilyMasterApiKey[] = [];

	try {
		// One row per family master key. This used to read a single JSON object
		// keyed by faction id from `system_states` and had to tolerate missing
		// `factionId` fields by falling back to the map key; with rows, the
		// faction id is a column and the only filtering left is the family check.
		const masterKeyRows = await db
			.select({
				factionId: mercMasterKeys.factionId,
				keyId: mercMasterKeys.keyId,
			})
			.from(mercMasterKeys)
			.where(eq(mercMasterKeys.guildId, guildId));

		const entries = masterKeyRows.filter((entry) =>
			isSubversiveFamilyFaction(entry.factionId),
		);

		if (entries.length === 0) {
			logger.warn(
				`No Subversive family master keys registered for merc guild ${guildId}.`,
			);
		}

		const rows = await db
			.select()
			.from(guildApiKeys)
			.where(
				inArray(
					guildApiKeys.id,
					entries.map((e) => e.keyId),
				),
			);

		for (const row of rows) {
			const entry = entries.find((e) => e.keyId === row.id);
			if (!entry || !row.apiKeyEncrypted) continue;
			try {
				keys.push({
					factionId: entry.factionId,
					keyId: row.id,
					tornId: row.tornId,
					apiKey: decryptApiKey(row.apiKeyEncrypted, encryptionKey),
				});
			} catch (err) {
				logger.warn(`Failed decrypting family master key ${row.id}:`, err);
			}
		}
	} catch (err) {
		logger.warn(`Failed reading family master keys for guild ${guildId}:`, err);
	}

	// Fall back to the environment key so a single-family deployment still works.
	if (keys.length === 0 && process.env.TORN_API_KEY) {
		logger.warn(
			"Falling back to TORN_API_KEY environment key for faction attack ingestion.",
		);
		keys.push({
			factionId: SUBVERSIVE_FAMILY_FACTION_IDS[0] as number,
			keyId: `env:${masterKeyFingerprint(process.env.TORN_API_KEY)}`,
			tornId: 0,
			apiKey: process.env.TORN_API_KEY,
		});
	}

	return keys;
}

/**
 * Checks whether a Subversive userscript key can read a given faction's attack
 * logs. Two calls are needed: the profile establishes *which* faction the key
 * belongs to (a key from 27312 must not be used for 2013), and the attacks call
 * establishes that its access level actually includes `/faction/attacks`.
 */
async function probePoolKeyForFaction(
	client: TornApiClient,
	candidate: { apiKey: string; userId: number },
	factionId: number,
): Promise<FamilyMasterApiKey | null> {
	const fingerprint = masterKeyFingerprint(candidate.apiKey);
	if (failedProbeCooldowns.isActive(fingerprint)) return null;

	const rateLimitKey = candidate.userId || fingerprint;
	try {
		const profile = await client.getRaw<{
			faction?: { faction_id?: number };
		}>("user/", {
			apiKey: candidate.apiKey,
			rateLimitKey,
			queryParams: { selections: "profile" },
			// Fail fast like the `/faction/attacks` probe below: this runs
			// per candidate in a probe loop, where default retries would
			// multiply quota spend and sleep 5s x attempt per dead key.
			maxAttempts: 1,
		});

		if (profile?.faction?.faction_id !== factionId) {
			failedProbeCooldowns.set(fingerprint, FAILED_PROBE_COOLDOWN_MS);
			return null;
		}

		await client.get("/faction/attacks", {
			apiKey: candidate.apiKey,
			rateLimitKey,
			queryParams: { sort: "DESC", limit: 1 },
			maxAttempts: 1,
		});

		return {
			factionId,
			keyId: `subversive:${fingerprint}`,
			tornId: candidate.userId,
			apiKey: candidate.apiKey,
		};
	} catch {
		failedProbeCooldowns.set(fingerprint, FAILED_PROBE_COOLDOWN_MS);
		return null;
	}
}

/**
 * Searches the Subversive userscript key pool for a key that can read this
 * faction's attacks. Pool keys are contributed by any family member at any
 * access level, so each one is probed rather than assumed capable.
 */
async function findPoolKeyForFaction(
	factionId: number,
): Promise<FamilyMasterApiKey | null> {
	const poolKeys = await getSubversiveUserKeys();
	if (poolKeys.length === 0) return null;

	// Bare client so each candidate can use its own key, but sharing the managed
	// client's limiter keeps this opportunistic scan within the same budget.
	const client = new TornApiClient({ rateLimitTracker: tornApi.rateLimiter });
	for (const candidate of poolKeys) {
		const key = await probePoolKeyForFaction(client, candidate, factionId);
		if (key) return key;
	}
	return null;
}

/**
 * Picks the key to use for one faction. The registered master key is preferred;
 * a working pool key is only substituted after that key has been reported as
 * unusable, and is re-checked against the registered key after `POOL_KEY_TTL_MS`.
 */
async function resolveAttackKeyForFaction(
	baseKey: FamilyMasterApiKey | undefined,
	factionId: number,
): Promise<FamilyMasterApiKey | undefined> {
	// Failover exists to cover a registered key that stops working. A faction
	// with no registered key at all is simply unconfigured, not broken.
	if (!baseKey) return undefined;

	// Captured before `get` lazily drops an expired entry: an override
	// that existed but lapsed is the moment to let the owner's key try
	// again (how service resumes when they return to the faction, without
	// any manual cleanup). No override at all leaves the registered-key
	// failure recorded, so the pool scan below retries next cycle.
	const hadOverride = poolKeyOverrides.peek(factionId) !== undefined;
	const override = poolKeyOverrides.get(factionId);
	if (override) return override;
	if (hadOverride) {
		poolKeyOverrides.delete(factionId);
		failedRegisteredKeyIds.delete(factionId);
	}

	if (baseKey && failedRegisteredKeyIds.get(factionId) !== baseKey.keyId) {
		return baseKey;
	}

	const poolKey = await findPoolKeyForFaction(factionId);
	if (poolKey) {
		poolKeyOverrides.set(factionId, poolKey);
		logger.warn(
			`Faction ${factionId}: registered attack-log key is unavailable; using Subversive pool key ending ...${poolKey.apiKey.slice(-4)} (owner ${poolKey.tornId}) until it recovers.`,
		);
		return poolKey;
	}

	// No substitute yet: keep the registered key so the feed keeps reporting the
	// error, and retry the pool scan on the next cache refresh.
	return baseKey;
}

/**
 * Records a failed `/faction/attacks` call so the next cycle self-heals onto a
 * working key from the Subversive userscript pool.
 */
export function reportAttackKeyFailure(
	factionId: number,
	key: FamilyMasterApiKey,
	error: unknown,
): void {
	if (
		!(error instanceof TornError) ||
		!ATTACK_KEY_ERROR_CODES.has(error.code)
	) {
		return;
	}

	const isPoolKey = poolKeyOverrides.get(factionId)?.keyId === key.keyId;
	if (isPoolKey) {
		poolKeyOverrides.delete(factionId);
		failedProbeCooldowns.set(
			masterKeyFingerprint(key.apiKey),
			FAILED_PROBE_COOLDOWN_MS,
		);
		markSubversiveKeyDisabled(key.apiKey, error.code);
	} else {
		failedRegisteredKeyIds.set(factionId, key.keyId);
	}

	logger.warn(
		`Faction ${factionId}: attack-log key ending ...${key.apiKey.slice(-4)} failed with Torn error ${error.code} (${error.message}); will try another key next cycle.`,
	);

	// Force an immediate re-resolve on the next cycle instead of waiting out the
	// ordinary cache TTL.
	keysCache.clear();
}

/**
 * Resolves the Subversive family master API keys used for `/v2/faction/attacks`
 * ingestion. Shared by the attack feed, the merc hit validator and the retal
 * tracker so every consumer works from the same decrypted, faction-scoped set.
 *
 * Decrypted keys are cached briefly to avoid a database round-trip and an AES
 * decrypt on every 10s cycle.
 */
export async function getFamilyMasterApiKeys(
	options: { forceRefresh?: boolean } = {},
): Promise<FamilyMasterApiKey[]> {
	if (!options.forceRefresh) {
		const hit = keysCache.get();
		if (hit !== undefined) return hit;
	}

	const loadedKeys = await loadFamilyMasterApiKeys();
	const resolved = await Promise.all(
		SUBVERSIVE_FAMILY_FACTION_IDS.map((factionId) =>
			resolveAttackKeyForFaction(
				loadedKeys.find((key) => key.factionId === factionId),
				factionId,
			),
		),
	);

	const keys = resolved.filter((key): key is FamilyMasterApiKey =>
		Boolean(key),
	);
	keysCache.set(keys);
	return keys;
}

/**
 * Returns a faction id -> key map, which is the shape most consumers need.
 */
export async function getFamilyMasterApiKeyMap(
	options: { forceRefresh?: boolean } = {},
): Promise<Map<number, FamilyMasterApiKey>> {
	const keys = await getFamilyMasterApiKeys(options);
	return new Map(keys.map((key) => [key.factionId, key]));
}
