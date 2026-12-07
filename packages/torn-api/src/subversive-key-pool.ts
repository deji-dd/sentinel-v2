import { db, eq, subversiveTargetFinderUsers } from "@sentinel/database";

import { Logger } from "../../utils";
import {
	getApiKeyHashPepper,
	getEncryptionKey,
	tryDecryptApiKey,
} from "./crypto";
import {
	isKeyUnavailable,
	KeyHealthManager,
	sharedKeyHealthState,
} from "./key-health-manager";
import { getActiveSystemKeyPool } from "./manager";
import { RoundRobinPicker } from "./round-robin";
import { type ManagedApiKey } from "./types";

const logger = new Logger("SubversiveKeyPool");

// The pepper is an API-key *hash* pepper (see KeyHealthManager.disableKey,
// which re-reads API_KEY_HASH_PEPPER at lookup time), not the encryption
// master key: the previous hardcoded literal here ("subversive-key-pepper",
// or ENCRYPTION_KEY when set) made invalid-key lookups compute hashes no
// enrolment path ever stored, so dead keys silently survived in the DB.
//
// The manager shares the process-wide key-health state with the managed
// client (`tornApi.keyHealthManager`): a key temp-disabled here is
// unavailable to tornApi selectors and vice versa (see
// sharedKeyHealthState / isKeyUnavailable). It previously owned a private
// cooldown map, so the two paths disagreed about the same key.
export const subversiveKeyHealthManager = new KeyHealthManager(
	getApiKeyHashPepper(),
	undefined,
	sharedKeyHealthState,
);

/**
 * How recently a managed-client code-2 strike for the same key must
 * have been recorded for a second report here to count as a duplicate
 * of that same failure. Managed-client strikes land synchronously
 * inside the failing call, so a handler re-marking in its catch block
 * sees a strike from milliseconds ago; a raw-client failure (the
 * callers this helper is the sole marker for) has no recent strike.
 */
const DUPLICATE_STRIKE_WINDOW_MS = 5_000;

/**
 * Code-aware key-failure marker shared by every pool consumer.
 *
 * Codes 10/13/18 temp-disable with escalating backoff. Code 2 is an
 * incorrect key: it must NEVER temp-disable (cooling the key down makes
 * selectors skip it, delaying the 3-strike persistent disable in
 * `handleInvalidKey`) — it records a strike on the shared counter
 * instead, fire-and-forget from this synchronous helper (the increment
 * itself is synchronous; only the eventual DB disable is async), and
 * returns 0 (the "no cooldown in force" convention pool callers log
 * against).
 *
 * Callers whose request already went through the managed client have
 * had this failure counted there (`onInvalidKey`): for code 2 this
 * helper checks the shared state's last-strike timestamp and skips
 * when a strike landed within {@link DUPLICATE_STRIKE_WINDOW_MS}, so
 * handler catch blocks re-marking after `tornApi.get` don't double
 * count (the pool's own attribution in pool-key-request is the more
 * precise variant of the same guard). Raw-fetch callers (API enrolment
 * routes, family-master-keys) never touched the managed client, see
 * no recent strike, and are counted here as the sole marker. Two
 * genuinely distinct code-2s inside the window on the same key
 * collapse into one strike — accepted, same trade-off as the
 * temporary-disable dedupe window.
 */
export function markSubversiveKeyDisabled(
	apiKey: string,
	errorCode = 13,
): number {
	if (errorCode === 2) {
		const lastInvalidAt = subversiveKeyHealthManager.getLastInvalidAt(apiKey);
		if (
			lastInvalidAt !== null &&
			Date.now() - lastInvalidAt < DUPLICATE_STRIKE_WINDOW_MS
		) {
			return 0;
		}
		void subversiveKeyHealthManager
			.handleInvalidKey(apiKey, 2)
			.catch((err) =>
				logger.error("Failed to record incorrect-key strike:", err),
			);
		return 0;
	}
	return subversiveKeyHealthManager.markTemporarilyDisabled(apiKey);
}

export function recordSubversiveKeySuccess(apiKey: string): void {
	subversiveKeyHealthManager.recordSuccessfulUse(apiKey);
}

const subversiveUserKeyPicker = new RoundRobinPicker();

/**
 * Retrieves all active API keys strictly enrolled through the Subversive Target Finder userscript.
 */
export async function getSubversiveUserKeys(): Promise<ManagedApiKey[]> {
	const masterKey = getEncryptionKey();
	if (!masterKey) {
		logger.error("ENCRYPTION_KEY is not set in environment.");
		return [];
	}

	try {
		const activeUsers = await db
			.select({
				tornId: subversiveTargetFinderUsers.tornId,
				apiKeyEncrypted: subversiveTargetFinderUsers.apiKeyEncrypted,
			})
			.from(subversiveTargetFinderUsers)
			.where(eq(subversiveTargetFinderUsers.isActive, true));

		if (activeUsers.length === 0) {
			return [];
		}

		const keys: ManagedApiKey[] = [];
		for (const u of activeUsers) {
			try {
				// tryDecryptApiKey: legacy plaintext passes through,
				// undecryptable ciphertext is excluded (null) instead of
				// ever being handed out as if it were the key.
				const plainKey = tryDecryptApiKey(u.apiKeyEncrypted, masterKey);

				if (plainKey && plainKey.length === 16) {
					keys.push({
						apiKey: plainKey,
						userId: u.tornId,
						keyType: "custom",
					});
				}
			} catch (err) {
				logger.warn(
					`Failed to decrypt API key for user ${u.tornId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		return keys;
	} catch (error) {
		logger.error("Failed to fetch Subversive Target Finder keys:", error);
		return [];
	}
}

/**
 * Checks whether at least one active user or system key is available.
 */
export async function hasActiveSubversiveKeys(): Promise<boolean> {
	const userKeys = await getSubversiveUserKeys();
	const activeUsers = userKeys.filter((k) => !isKeyUnavailable(k.apiKey));
	if (activeUsers.length > 0) return true;
	try {
		const systemKeys = await getActiveSystemKeyPool();
		const activeSystem = systemKeys.filter((k) => !isKeyUnavailable(k.apiKey));
		return activeSystem.length > 0;
	} catch {
		return false;
	}
}

/**
 * Returns the next available key in round-robin sequence.
 * If <= 1 user key is enrolled, falls back to load balance with system keys
 * to keep individual request frequencies safely below rate limits.
 */
export async function getNextSubversiveUserKey(): Promise<ManagedApiKey | null> {
	const userKeys = await getSubversiveUserKeys();
	let pool = userKeys.filter((k) => !isKeyUnavailable(k.apiKey));

	// If only 1 user key (or none) is available, load balance with system keys
	if (pool.length <= 1) {
		try {
			const systemKeys = await getActiveSystemKeyPool();
			const activeSystemKeys = systemKeys.filter(
				(k) => !isKeyUnavailable(k.apiKey),
			);
			if (activeSystemKeys.length > 0) {
				pool = [...pool, ...activeSystemKeys];
			}
		} catch (err) {
			logger.warn(
				`Failed to load balance with system keys: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	if (pool.length === 0) return null;

	return subversiveUserKeyPicker.next(pool);
}

/**
 * Returns all active user and system keys available for parallel batch distribution.
 */
export async function getAvailableSubversiveKeyPool(): Promise<
	ManagedApiKey[]
> {
	const userKeys = await getSubversiveUserKeys();
	let pool = userKeys.filter((k) => !isKeyUnavailable(k.apiKey));

	if (pool.length <= 1) {
		try {
			const systemKeys = await getActiveSystemKeyPool();
			const activeSystemKeys = systemKeys.filter(
				(k) => !isKeyUnavailable(k.apiKey),
			);
			if (activeSystemKeys.length > 0) {
				pool = [...pool, ...activeSystemKeys];
			}
		} catch (err) {
			logger.warn(
				`Failed to load balance with system keys: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	return pool;
}
