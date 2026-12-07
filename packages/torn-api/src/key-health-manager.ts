import {
	allianceApiKeys,
	and,
	apiKeys,
	db,
	elimsApiKeys,
	eq,
	guildApiKeys,
	subversiveApiKeys,
	subversiveTargetFinderUsers,
} from "../../database";
import { CooldownMap, Logger } from "../../utils";
import { hashApiKey } from "./crypto";
import { notifyKeyInvalidated } from "./key-pool-invalidation";

const logger = new Logger("KeyHealthManager");
const INVALIDATION_THRESHOLD = 3;
export const TEMP_DISABLE_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const TEMPORARY_DISABLE_ERROR_CODES = new Set([10, 13, 18]);

/**
 * The mutable health state behind a {@link KeyHealthManager}: temporary-
 * disable expiries and the consecutive-failure counts that drive the
 * backoff progression and the code-2 invalidation threshold.
 */
export interface KeyHealthManagerState {
	tempDisabledKeys: CooldownMap<string>;
	tempDisableCounts: Map<string, number>;
	invalidCounts: Map<string, number>;
	/** Epoch ms of the last temporary-disable mark per key (dedupe window). */
	lastTempMarkAt: Map<string, number>;
	/** Epoch ms of the last code-2 strike per key (pool attribution). */
	lastInvalidAt: Map<string, number>;
}

/** A fresh, isolated {@link KeyHealthManagerState} (unit-test construction). */
export function createKeyHealthManagerState(): KeyHealthManagerState {
	return {
		tempDisabledKeys: new CooldownMap<string>(),
		tempDisableCounts: new Map<string, number>(),
		invalidCounts: new Map<string, number>(),
		lastTempMarkAt: new Map<string, number>(),
		lastInvalidAt: new Map<string, number>(),
	};
}

/**
 * Window inside which a repeat temporary-disable mark for the same key
 * is treated as a duplicate report of the same failure (the managed
 * client's `onInvalidKey` plus a pool catch block both fire for one
 * Torn response, microseconds to milliseconds apart) rather than a
 * distinct failure. Marks outside the window are distinct failures and
 * escalate the backoff even if a cooldown is still running.
 */
export const TEMP_MARK_DEDUPE_WINDOW_MS = 2_000;

/**
 * Process-wide health state shared by the managed client
 * (`tornApi.keyHealthManager`) and the Subversive key pool
 * (`subversiveKeyHealthManager`). A temporary disable is a property of
 * the Torn key, not of the client instance that observed it: with
 * separate maps a key disabled through one path (e.g. a pool-key-request
 * code-13) was still handed out by selectors consulting the other
 * manager. Sharing one state makes every mark and every successful use
 * visible to every selector in the process.
 */
export const sharedKeyHealthState = createKeyHealthManagerState();

/**
 * The one availability predicate every key selector must use: true while
 * the key is in temporary-disable cooldown in the shared state. Ad-hoc
 * `new KeyHealthManager()` instances (tests) keep isolated state and are
 * not consulted here.
 */
export function isKeyUnavailable(apiKey: string): boolean {
	return sharedKeyHealthState.tempDisabledKeys.isActive(apiKey);
}

/**
 * KeyHealthManager tracks invalidation counts and temporary cooldowns for active API keys in-memory.
 * - Error Code 2 ("Incorrect key"): Marks isValid = false in SQLite after 3 consecutive failures.
 * - Error Code 13 ("Key temporarily disabled") and codes 10/18: Suppressed in-memory for 5 minutes without touching SQLite.
 *
 * Instances constructed with {@link sharedKeyHealthState} (the managed
 * client and the Subversive pool) share one cooldown/count state, so a
 * key temp-disabled via any path is unavailable to every selector —
 * see {@link isKeyUnavailable}. Direct construction without a state
 * argument stays isolated, which is what unit tests use.
 */
export class KeyHealthManager {
	private invalidCounts: Map<string, number>;
	// All five fields alias the maps of the state passed to the
	// constructor. With the process-wide `sharedKeyHealthState` (the
	// managed client and the Subversive pool) that means the failure
	// counts are shared across manager instances too, not just the
	// temporary-disable expiries; a directly constructed manager with
	// its own state keeps its own of all five.
	private tempDisabledKeys: CooldownMap<string>;
	private tempDisableCounts: Map<string, number>;
	private lastTempMarkAt: Map<string, number>;
	private lastInvalidAt: Map<string, number>;
	private pepper: string;
	private tempCooldownMs: number;

	constructor(
		pepper: string,
		tempCooldownMs = TEMP_DISABLE_COOLDOWN_MS,
		state: KeyHealthManagerState = createKeyHealthManagerState(),
	) {
		this.pepper = pepper;
		this.tempCooldownMs = tempCooldownMs;
		this.invalidCounts = state.invalidCounts;
		this.tempDisabledKeys = state.tempDisabledKeys;
		this.tempDisableCounts = state.tempDisableCounts;
		this.lastTempMarkAt = state.lastTempMarkAt;
		this.lastInvalidAt = state.lastInvalidAt;
	}

	/**
	 * Checks if a key is currently in temporary disable cooldown.
	 * Lazily removes expired entries.
	 */
	isKeyTemporarilyDisabled(apiKey: string): boolean {
		return this.tempDisabledKeys.isActive(apiKey);
	}

	/**
	 * Returns the consecutive temporary disable count for an API key.
	 */
	getTemporaryDisableCount(apiKey: string): number {
		return this.tempDisableCounts.get(apiKey) ?? 0;
	}

	/** Consecutive incorrect-key (code 2) strikes recorded for an API key. */
	getInvalidCount(apiKey: string): number {
		return this.invalidCounts.get(apiKey) ?? 0;
	}

	/**
	 * Epoch ms when this manager last recorded a code-2 strike for the
	 * key (null if none this process). Pool catch blocks use it to tell
	 * "the managed client already counted this failure" apart from "run
	 * bypassed the managed client" by *time* (strike landed during this
	 * run) rather than by comparing strike counters, which concurrent
	 * strikes/successes/resets between snapshot and catch can flip.
	 */
	getLastInvalidAt(apiKey: string): number | null {
		return this.lastInvalidAt.get(apiKey) ?? null;
	}

	/**
	 * Marks an API key as temporarily disabled in-memory with increasing backoff.
	 * Cooldown progression: 1x, 2x, 5x, 15x, 30x, 60x base cooldown.
	 *
	 * Duplicate reports of one failure are deduped: the health state is
	 * shared process-wide, so one Torn response can legitimately be
	 * reported twice (once by the managed client's `onInvalidKey`, once
	 * by a pool catch block re-marking the same key). A repeat mark
	 * within {@link TEMP_MARK_DEDUPE_WINDOW_MS} of the previous *counted*
	 * mark returns the remaining cooldown without incrementing the
	 * count. The window is anchored at the counted mark (deduped marks
	 * don't refresh it), so a duplicate report arriving just past the
	 * window escalates spuriously while genuinely distinct failures
	 * inside the window collapse into one strike — an accepted
	 * trade-off of time-based attribution without per-request tokens.
	 * A later mark is a *distinct* failure (routine under pool
	 * concurrency): it increments the count and escalates the backoff
	 * even while a cooldown is live, extending — never shortening —
	 * the remaining time. The previous behaviour (any repeat mark
	 * inside the live cooldown was a no-op) meant concurrent distinct
	 * failures never escalated the progression at all.
	 */
	markTemporarilyDisabled(apiKey: string, durationMs?: number): number {
		const now = Date.now();
		const remainingMs = this.tempDisabledKeys.remainingMs(apiKey);
		const lastMarkAt = this.lastTempMarkAt.get(apiKey) ?? 0;
		if (remainingMs > 0 && now - lastMarkAt < TEMP_MARK_DEDUPE_WINDOW_MS) {
			return remainingMs;
		}

		const count = (this.tempDisableCounts.get(apiKey) ?? 0) + 1;
		this.tempDisableCounts.set(apiKey, count);
		this.lastTempMarkAt.set(apiKey, now);

		const multipliers = [1, 2, 5, 15, 30, 60];
		const mult = multipliers[Math.min(count - 1, multipliers.length - 1)] ?? 60;
		const baseMs = durationMs ?? this.tempCooldownMs;
		const computedMs = baseMs * mult;

		const effectiveMs = Math.max(remainingMs, computedMs);
		this.tempDisabledKeys.set(apiKey, effectiveMs);
		return effectiveMs;
	}

	/**
	 * Called when Torn API returns an error response. Resolves `true`
	 * only when the key was persistently disabled in the DB just now
	 * (error code 2 at the invalidation threshold) — the signal for
	 * callers to drop memoised key pools. Temporary disables (codes
	 * 10/13/18) and sub-threshold code-2 counts change no persisted pool
	 * state: pool readers filter temporarily-disabled keys per read, so
	 * clearing every pool cache on each would only thrash reloads.
	 */
	async handleInvalidKey(apiKey: string, errorCode: number): Promise<boolean> {
		if (TEMPORARY_DISABLE_ERROR_CODES.has(errorCode)) {
			const countBefore = this.getTemporaryDisableCount(apiKey);
			const cooldownMs = this.markTemporarilyDisabled(apiKey);
			const count = this.getTemporaryDisableCount(apiKey);
			const durationStr =
				cooldownMs >= 60_000
					? `${Math.round(cooldownMs / 60_000)}m`
					: `${cooldownMs}ms`;
			if (count === countBefore) {
				// Deduped duplicate report (see TEMP_MARK_DEDUPE_WINDOW_MS):
				// nothing changed, so don't claim an escalation.
				logger.debug(
					`API Key ending in '...${apiKey.slice(-4)}' already cooling down for ${durationStr} (duplicate Error Code ${errorCode} report ignored).`,
				);
			} else {
				logger.warn(
					`API Key ending in '...${apiKey.slice(-4)}' is temporarily disabled by Torn (Error Code ${errorCode}). Increasing cooldown to ${durationStr} (failure #${count}).`,
				);
			}
			return false;
		}

		if (errorCode !== 2) return false;

		const currentCount = (this.invalidCounts.get(apiKey) ?? 0) + 1;
		this.invalidCounts.set(apiKey, currentCount);
		this.lastInvalidAt.set(apiKey, Date.now());

		logger.warn(
			`API Key ending in '...${apiKey.slice(-4)}' received Error Code 2 (${currentCount}/${INVALIDATION_THRESHOLD}).`,
		);

		if (currentCount >= INVALIDATION_THRESHOLD) {
			// `disableKey` reports whether any row actually updated and,
			// once its table attempts have run, resets this counter — so
			// `true` (the "drop the memoised pools" signal) is returned
			// only when a persistent disable really landed, and the next
			// code-2 starts a fresh count instead of re-running every
			// table UPDATE on each subsequent failure.
			return this.disableKey(apiKey);
		}
		return false;
	}

	/**
	 * Called when a key completes a successful request.
	 */
	async recordSuccessfulUse(apiKey: string): Promise<void> {
		if (this.invalidCounts.has(apiKey)) {
			this.invalidCounts.delete(apiKey);
		}
		// NOTE: `lastInvalidAt` is intentionally NOT cleared here. Pool
		// code-2 attribution compares it against the run's start time;
		// deleting it on a concurrent same-key success would make a
		// bypassed run re-count a strike the managed client already
		// recorded for the same failure.
		this.tempDisabledKeys.delete(apiKey);
		if (this.tempDisableCounts.has(apiKey)) {
			this.tempDisableCounts.delete(apiKey);
		}
		this.lastTempMarkAt.delete(apiKey);
	}

	/**
	 * Marks the key as invalid in the database, in every key table that
	 * pools select active rows from: system (`apiKeys.isValid`), elims
	 * (`elimsApiKeys.isValid`), alliance (`allianceApiKeys.isValid`),
	 * guild (`guildApiKeys.isValid`), subversive
	 * (`subversiveApiKeys.isValid`) and Subversive Target Finder users
	 * (`subversiveTargetFinderUsers.isActive` — served constantly via
	 * `getSubversiveUserKeys`, so omitting it left a code-2 key in
	 * rotation forever). The same plaintext key can be enrolled in more
	 * than one table (the guild and subversive pools merge tables), so
	 * every table is attempted rather than stopping at the first hit —
	 * otherwise the surviving row would be handed out again forever.
	 *
	 * Each table runs in its own try/catch: one failing UPDATE (a
	 * transient DB error, a missing column during a partial deploy)
	 * must not abort the remaining tables and leave their rows valid.
	 *
	 * Resolves `true` only when at least one still-valid row was
	 * updated — already-invalid rows (and keys enrolled in no table,
	 * e.g. an env-only key) do not count, so callers do not drop every
	 * memoised pool for a disable that changed nothing. Once every
	 * table attempt has run cleanly, the consecutive code-2 counter is
	 * reset: the threshold has been acted on, so the next disable needs
	 * a fresh run of failures rather than re-running all six UPDATEs
	 * (and clearing all pools) on every subsequent code-2. If any
	 * attempt threw, the counter stays at threshold so the next code-2
	 * retries the failed tables immediately. The early pepper/hash
	 * failures above likewise return `false` without resetting, so a
	 * fixed pepper disables on the next failure.
	 */
	private async disableKey(apiKey: string): Promise<boolean> {
		let keyHash: string;
		try {
			const pepper = process.env.API_KEY_HASH_PEPPER || this.pepper;
			if (!pepper) {
				// Without the pepper the stored apiKeyHash cannot be
				// recomputed; hashing with "" would silently match no row
				// and leave a dead key marked valid.
				logger.error(
					"API_KEY_HASH_PEPPER is not set; cannot look up the stored hash to disable an invalid API key.",
				);
				return false;
			}
			keyHash = hashApiKey(apiKey, pepper);
		} catch (err) {
			logger.error("Failed to hash invalid key for database disable:", err);
			return false;
		}

		const suffix = `disabled after ${INVALIDATION_THRESHOLD} consecutive Error Code 2 failures.`;
		const attempts: Array<{ table: string; run: () => Promise<boolean> }> = [
			{
				table: "apiKeys",
				run: async () => {
					const updated = await db
						.update(apiKeys)
						.set({ isValid: false, updatedAt: new Date() })
						.where(
							and(eq(apiKeys.apiKeyHash, keyHash), eq(apiKeys.isValid, true)),
						)
						.returning({ userId: apiKeys.userId });
					if (updated.length > 0) {
						const userId = updated[0]?.userId ?? "Unknown";
						logger.warn(`API Key for User ${userId} ${suffix}`);
					}
					return updated.length > 0;
				},
			},
			{
				table: "elimsApiKeys",
				run: async () => {
					const updated = await db
						.update(elimsApiKeys)
						.set({ isValid: false, updatedAt: new Date() })
						.where(
							and(
								eq(elimsApiKeys.apiKeyHash, keyHash),
								eq(elimsApiKeys.isValid, true),
							),
						)
						.returning({
							tornId: elimsApiKeys.tornId,
							guildId: elimsApiKeys.guildId,
						});
					if (updated.length > 0) {
						const tornId = updated[0]?.tornId ?? "Unknown";
						const guildId = updated[0]?.guildId ?? "Unknown";
						logger.warn(
							`Guild API Key for Torn User ${tornId} in guild ${guildId} ${suffix}`,
						);
					}
					return updated.length > 0;
				},
			},
			{
				table: "allianceApiKeys",
				run: async () => {
					const updated = await db
						.update(allianceApiKeys)
						.set({ isValid: false, updatedAt: new Date() })
						.where(
							and(
								eq(allianceApiKeys.apiKeyHash, keyHash),
								eq(allianceApiKeys.isValid, true),
							),
						)
						.returning({ tornId: allianceApiKeys.tornId });
					if (updated.length > 0) {
						const tornId = updated[0]?.tornId ?? "Unknown";
						logger.warn(`Alliance API Key for Torn User ${tornId} ${suffix}`);
					}
					return updated.length > 0;
				},
			},
			{
				table: "guildApiKeys",
				run: async () => {
					const updated = await db
						.update(guildApiKeys)
						.set({ isValid: false, updatedAt: new Date() })
						.where(
							and(
								eq(guildApiKeys.apiKeyHash, keyHash),
								eq(guildApiKeys.isValid, true),
							),
						)
						.returning({
							tornId: guildApiKeys.tornId,
							guildId: guildApiKeys.guildId,
						});
					if (updated.length > 0) {
						const tornId = updated[0]?.tornId ?? "Unknown";
						const guildId = updated[0]?.guildId ?? "Unknown";
						logger.warn(
							`Guild API Key for Torn User ${tornId} in guild ${guildId} ${suffix}`,
						);
					}
					return updated.length > 0;
				},
			},
			{
				table: "subversiveApiKeys",
				run: async () => {
					const updated = await db
						.update(subversiveApiKeys)
						.set({ isValid: false, updatedAt: new Date() })
						.where(
							and(
								eq(subversiveApiKeys.apiKeyHash, keyHash),
								eq(subversiveApiKeys.isValid, true),
							),
						)
						.returning({
							tornId: subversiveApiKeys.tornId,
							guildId: subversiveApiKeys.guildId,
						});
					if (updated.length > 0) {
						const tornId = updated[0]?.tornId ?? "Unknown";
						const guildId = updated[0]?.guildId ?? "Unknown";
						logger.warn(
							`Subversive API Key for Torn User ${tornId} in guild ${guildId} ${suffix}`,
						);
					}
					return updated.length > 0;
				},
			},
			{
				table: "subversiveTargetFinderUsers",
				run: async () => {
					const updated = await db
						.update(subversiveTargetFinderUsers)
						.set({ isActive: false, updatedAt: new Date() })
						.where(
							and(
								eq(subversiveTargetFinderUsers.apiKeyHash, keyHash),
								eq(subversiveTargetFinderUsers.isActive, true),
							),
						)
						.returning({ tornId: subversiveTargetFinderUsers.tornId });
					if (updated.length > 0) {
						const tornId = updated[0]?.tornId ?? "Unknown";
						logger.warn(
							`Subversive Target Finder API Key for Torn User ${tornId} ${suffix}`,
						);
					}
					return updated.length > 0;
				},
			},
		];

		let updatedAny = false;
		let attemptErrors = 0;
		for (const attempt of attempts) {
			try {
				if (await attempt.run()) updatedAny = true;
			} catch (err) {
				attemptErrors += 1;
				logger.error(
					`Failed to disable invalid key in ${attempt.table} table (continuing with remaining tables):`,
					err,
				);
			}
		}

		// Reset the counter only when every table attempt ran cleanly
		// (see the doc comment): if any UPDATE threw (DB outage at
		// threshold), the rows in the failed tables are still valid and
		// the key needs its next code-2 to retry the disable at once —
		// resetting would demand three fresh strikes while the dead key
		// stays in rotation. Tables that did update are guarded by
		// `isValid = true`, so the retry is a cheap no-match there.
		if (attemptErrors === 0) {
			this.invalidCounts.delete(apiKey);
		}

		if (!updatedAny) return false;

		// Consumer-side memoised pools (e.g. the worker's poolCache) cannot
		// be cleared from manager.ts; publishing here lets their owners
		// drop the dead key instead of serving it until their TTL expires.
		// Only publishing when a row actually changed keeps a no-match
		// disable from clearing every consumer pool pointlessly.
		notifyKeyInvalidated();
		return true;
	}
}
