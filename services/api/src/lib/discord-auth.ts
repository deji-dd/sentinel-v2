import { TtlMemo } from "@sentinel/utils";

import { env } from "../config/env";

const DISCORD_API = "https://discord.com/api/v10";

interface DiscordGuildSummary {
	id: string;
	name: string;
	icon: string | null;
	owner: boolean;
	permissions: string;
}

/**
 * Helper to fetch Discord REST API v10 endpoints with error catching.
 */
export async function fetchDiscordApi<T>(
	endpoint: string,
	authorization: string,
): Promise<T | null> {
	try {
		// Bounded: without a timeout one hung Discord fetch would pin
		// `inFlightBotGuildsPromise` forever, and every auth check
		// joining it would never reach the stale fallback in
		// `getBotGuilds`. On timeout the fetch rejects and the catch
		// below serves `null`, exactly like any other Discord failure.
		const res = await fetch(`${DISCORD_API}${endpoint}`, {
			headers: { Authorization: authorization },
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) return null;
		return (await res.json()) as T;
	} catch {
		return null;
	}
}

// In-memory cache for Discord bot guilds (60s TTL). `peek` preserves the
// stale-on-error fallback below: a failed/empty refresh serves the last
// good list rather than flickering to "bot in no guilds".
// `now` is looked up dynamically (rather than capturing `Date.now`)
// so tests can drive expiry by mocking `Date.now`.
const botGuildsCache = new TtlMemo<DiscordGuildSummary[]>({
	ttlMs: 60_000,
	now: () => Date.now(),
});
let inFlightBotGuildsPromise: Promise<DiscordGuildSummary[] | null> | null =
	null;
// Mirrors the last successful list independently of the TTL cache: `get()`
// prunes the expired entry, so a caller arriving mid-refresh (after the
// first caller's `get()` pruned it) can no longer `peek` it. Keeping the
// last good list here makes the stale-on-error fallback hold for every
// concurrent caller, not just the one that happened to peek first.
let lastGoodBotGuilds: DiscordGuildSummary[] | undefined;
/** When `lastGoodBotGuilds` was last fetched successfully (epoch ms). */
let lastGoodBotGuildsAt = 0;
/**
 * The last-good fallback is only trusted for this long after the
 * successful fetch that produced it. Without an age bound, a bot removed
 * from a guild during a long Discord outage would keep passing
 * `verifyUserSharesGuildWithBot` for that guild indefinitely.
 */
const LAST_GOOD_BOT_GUILDS_MAX_AGE_MS = 60 * 60 * 1000; // ~1 hour

/**
 * Test seam: drops the cached guild list, the last-good fallback and any
 * in-flight refresh. Without this the module singletons leak across tests
 * (order-coupled: a test could only pass if an earlier test had primed —
 * or not primed — the cache), and the concurrent mid-refresh case could
 * not be set up from a known-empty state.
 */
export function resetBotGuildsCacheForTests(): void {
	botGuildsCache.clear();
	lastGoodBotGuilds = undefined;
	lastGoodBotGuildsAt = 0;
	inFlightBotGuildsPromise = null;
}

export async function getBotGuilds(
	botToken: string,
	forceFresh = false,
): Promise<DiscordGuildSummary[]> {
	// Capture the stale value BEFORE `get()` below: an expired entry is
	// deleted by `get()`, so peeking only after a failed refresh (the
	// pre-fix order) always found an empty cache once the 60s TTL passed
	// and a transient Discord failure returned [] — denying logins via
	// `verifyUserSharesGuildWithBot`.
	//
	// The fallback is age-bound: only a last-good list fetched within
	// {@link LAST_GOOD_BOT_GUILDS_MAX_AGE_MS} may be served stale. An
	// expired last-good (bot removed from a guild during a long outage)
	// is dropped, not refreshed — re-stamping on use would extend its
	// life indefinitely.
	if (
		lastGoodBotGuildsAt > 0 &&
		Date.now() - lastGoodBotGuildsAt > LAST_GOOD_BOT_GUILDS_MAX_AGE_MS
	) {
		lastGoodBotGuilds = undefined;
		lastGoodBotGuildsAt = 0;
	}
	const staleCandidate = botGuildsCache.peek() ?? lastGoodBotGuilds;
	const stale =
		lastGoodBotGuildsAt > 0 &&
		Date.now() - lastGoodBotGuildsAt <= LAST_GOOD_BOT_GUILDS_MAX_AGE_MS
			? staleCandidate
			: undefined;
	if (stale) lastGoodBotGuilds = stale;

	if (!forceFresh) {
		const fresh = botGuildsCache.get();
		if (fresh) return fresh;
	}

	if (inFlightBotGuildsPromise) {
		// Join the refresh already in flight instead of starting a second
		// one: a failed/empty shared result falls back to *this* caller's
		// stale snapshot (captured above, before the owner's `get()` pruned
		// the expired entry — `lastGoodBotGuilds` covers the case where the
		// prune already happened). Falling through to a fresh fetch here
		// doubled the Discord call for every concurrent waiter and let its
		// `finally` clobber the shared in-flight pointer.
		const res = await inFlightBotGuildsPromise;
		if (res && res.length > 0) return res;
		return stale ?? res ?? [];
	}

	const pending = fetchDiscordApi<DiscordGuildSummary[]>(
		"/users/@me/guilds",
		`Bot ${botToken}`,
	);
	inFlightBotGuildsPromise = pending;

	try {
		const guilds = await pending;
		if (guilds && Array.isArray(guilds) && guilds.length > 0) {
			botGuildsCache.set(guilds);
			lastGoodBotGuilds = guilds;
			lastGoodBotGuildsAt = Date.now();
			return guilds;
		}
		if (stale) {
			return stale;
		}
		return guilds ?? [];
	} finally {
		// Only clear the pointer still referring to this refresh: a caller
		// that arrives after it settles owns the next one.
		if (inFlightBotGuildsPromise === pending) {
			inFlightBotGuildsPromise = null;
		}
	}
}

/**
 * Checks whether the user shares at least one Discord server where Sentinel is installed.
 * Bot owners and administrators automatically pass this validation.
 */
export async function verifyUserSharesGuildWithBot(
	userAccessToken: string,
	discordUserId?: string,
): Promise<boolean> {
	// If owner discord ID is set and matches the user, bypass
	if (
		discordUserId &&
		env.DISCORD_USER_ID &&
		discordUserId === env.DISCORD_USER_ID
	) {
		return true;
	}

	const botToken = env.DISCORD_TOKEN;
	// If in local development or bot token is missing, permit access
	if (!botToken || env.NODE_ENV === "development") {
		return true;
	}

	const [userGuilds, botGuilds] = await Promise.all([
		fetchDiscordApi<DiscordGuildSummary[]>(
			"/users/@me/guilds",
			`Bearer ${userAccessToken}`,
		),
		getBotGuilds(botToken),
	]);

	if (!userGuilds || !botGuilds) {
		return false;
	}

	const botGuildIds = new Set(botGuilds.map((g) => g.id));
	const hasMutualGuild = userGuilds.some((g) => botGuildIds.has(g.id));

	return hasMutualGuild;
}
