/**
 * Environment configuration for @sentinel/api
 */

export const env = {
	PORT: process.env.PORT ? Number(process.env.PORT) : 3002,
	NODE_ENV: process.env.NODE_ENV ?? "development",

	// Torn API-key crypto (see docs/encryption-keys.md): ENCRYPTION_KEY is
	// the ≥32-char master key for encrypting stored API keys and signing
	// Subversive Target Finder session tokens; API_KEY_HASH_PEPPER is the
	// pepper behind enrolment apiKeyHash values. Both are deliberately
	// NOT snapshot fields here: nothing in this service read them off
	// this object, and boot fails fast via assertCryptoEnvConfigured()
	// (@sentinel/torn-api), which re-reads process.env at call time —
	// a snapshot taken at import would be a second, staler copy of two
	// secrets for no reader. (This comment is their declaration.)
	ALLOWED_ORIGINS: [
		"https://dashboard.blasted-labs.tech",
		"https://sentinel.blasted-labs.tech",
		"https://api.blasted-labs.tech",
		"https://tt-selector.blasted-labs.tech",
		"https://stocks.blasted-labs.tech",
		"https://elims.blasted-labs.tech",
		"https://api.elims.blasted-labs.tech",
		"https://subversive.blasted-labs.tech",
		"https://www.torn.com",
		"https://api.ayodeji.name.ng",
		"http://localhost:3000",
		"http://localhost:5173",
		"http://localhost:5175",
		"http://localhost:5176",
		"http://localhost:5177",
		"http://localhost:5178",
		"http://127.0.0.1:3000",
	],
	// NOTE: there is deliberately no SESSION_SECRET here. Nothing in the
	// API signs sessions with a shared secret (auth is the DB-backed
	// session token + *_TOKEN credentials), so the previous entry — a
	// hardcoded dev fallback no code path read — was dead config that
	// implied a protection that did not exist. An ambient SESSION_SECRET
	// in the environment is simply ignored.

	// Discord OAuth2
	DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID ?? "",
	DISCORD_CLIENT_SECRET: process.env.DISCORD_CLIENT_SECRET ?? "",
	DISCORD_REDIRECT_URI:
		process.env.DISCORD_REDIRECT_URI ??
		(process.env.NODE_ENV === "production"
			? "https://api.blasted-labs.tech/v2/auth/discord/callback"
			: "http://localhost:3000/v2/auth/discord/callback"),

	DISCORD_TOKEN: process.env.DISCORD_TOKEN ?? "",
	DISCORD_USER_ID: process.env.DISCORD_USER_ID ?? "",
	/** The owner's Torn character id, used to link the live operator investor. */
	OWNER_TORN_ID: (() => {
		const explicit = Number(process.env.OWNER_TORN_ID);
		if (Number.isInteger(explicit) && explicit > 0) return explicit;
		const firstSuperadmin = (process.env.CHAT_SUPERADMINS ?? "")
			.split(",")[0]
			?.trim();
		const fallback = Number(firstSuperadmin);
		return Number.isInteger(fallback) && fallback > 0 ? fallback : null;
	})(),

	// Server Types (Inferred from Environment)
	ALLIANCE_GUILD_ID:
		process.env.ALLIANCE_GUILD_ID ||
		process.env.DISCORD_ALLIANCE_GUILD_ID ||
		null,
	FACTION_GUILD_ID:
		process.env.FACTION_GUILD_ID ||
		process.env.DISCORD_FACTION_GUILD_ID ||
		null,
	ELIMS_GUILD_ID:
		process.env.ELIMS_GUILD_ID || process.env.DISCORD_ELIMS_GUILD_ID || null,
	OWNER_GUILD_ID:
		process.env.OWNER_GUILD_ID || process.env.DISCORD_OWNER_GUILD_ID || null,
	MERC_GUILD_ID:
		process.env.MERC_GUILD_ID ||
		process.env.DISCORD_MERC_GUILD_ID ||
		process.env.MERCENARY_GUILD_ID ||
		process.env.DISCORD_MERCENARY_GUILD_ID ||
		null,

	// Subversive chat
	CHAT_SUPERADMINS: process.env.CHAT_SUPERADMINS ?? "",
	SUPERADMINS: process.env.SUPERADMINS ?? "",

	/**
	 * Mounts the Bull Board queue-admin dashboard at `/admin/queues`.
	 * Disabled by default: when unset/false the routes are not registered
	 * at all (no behaviour change). When enabled, every request requires
	 * auth — an admin/owner Sentinel session, or HTTP Basic/Bearer with
	 * QUEUE_ADMIN_USERNAME/QUEUE_ADMIN_TOKEN (the credential for the
	 * board's own subdomain, where the dashboard session cookie for
	 * *.blasted-labs.tech is never sent). See routes/queue-admin.ts.
	 */
	QUEUE_ADMIN_ENABLED: process.env.QUEUE_ADMIN_ENABLED === "true",
	/**
	 * Host the board is served on (e.g. "bull.ayodeji.name.ng"). When set,
	 * board routes answer 404 on every other host regardless of auth. The
	 * host's reverse proxy (host-level, not in this repo) must route that
	 * name to this service. Empty = any host (local dev).
	 */
	QUEUE_ADMIN_HOST: process.env.QUEUE_ADMIN_HOST ?? "",
	/** Username for token auth on the board's own subdomain. */
	QUEUE_ADMIN_USERNAME: process.env.QUEUE_ADMIN_USERNAME ?? "admin",
	/**
	 * Shared secret for token auth (Basic password / Bearer value). Empty
	 * disables token auth, leaving admin sessions as the only credential.
	 */
	QUEUE_ADMIN_TOKEN: process.env.QUEUE_ADMIN_TOKEN ?? "",
};
