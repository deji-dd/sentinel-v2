import * as v from "valibot";

/**
 * Runtime parsing for the legacy `elims:guild_config` JSON blob in
 * `system_states.data`.
 *
 * The blob is written by the API setup/update routes as a complete
 * payload (see `ElimsConfigData` in the API) but historically read back
 * through `as unknown as` casts at dozens of sites, so a mistyped or
 * double-encoded field silently became `undefined` deep in a consumer.
 * These parsers are the valibot boundary for the blob: known fields are
 * type-checked when present, unknown keys are preserved (loose object —
 * bot/API writers round-trip fields this schema does not name), and
 * non-object payloads (including the double-encoded JSON-string shape)
 * parse to `null` so callers apply their existing "not configured"
 * defaults explicitly instead of reading fields off a string.
 *
 * The elims power flag is deliberately NOT part of this blob any more —
 * it is the typed `system_states.workers_stopped` column.
 */
export interface ElimsGuildConfigData {
	guildId: string;
	guildName: string;
	guildIcon: string | null;
	adminRoleIds: string[];
	keyDonationChannelId?: string | null;
	keyDonationEmbedMessageId?: string | null;
	liveDataChannelId?: string | null;
	liveDataEmbedMessageId?: string | null;
	teamRoleId?: string | null;
	autoSyncTeamStats?: boolean;
	configuredAt: string;
	configuredBy: {
		discordId: string;
		username: string;
	};
	updatedAt: string;
	[key: string]: unknown;
}

const elimsGuildConfigSchema = v.looseObject({
	guildId: v.optional(v.string()),
	guildName: v.optional(v.string()),
	guildIcon: v.optional(v.nullable(v.string())),
	adminRoleIds: v.optional(v.array(v.string())),
	keyDonationChannelId: v.optional(v.nullable(v.string())),
	keyDonationEmbedMessageId: v.optional(v.nullable(v.string())),
	liveDataChannelId: v.optional(v.nullable(v.string())),
	liveDataEmbedMessageId: v.optional(v.nullable(v.string())),
	teamRoleId: v.optional(v.nullable(v.string())),
	autoSyncTeamStats: v.optional(v.boolean()),
	configuredAt: v.optional(v.string()),
	configuredBy: v.optional(
		v.looseObject({
			discordId: v.string(),
			username: v.string(),
		}),
	),
	updatedAt: v.optional(v.string()),
});

/**
 * Core-field defaults for {@link parseElimsGuildConfig}: an empty-or-partial
 * record parses to a complete (but unconfigured, `guildId: ""`) config
 * instead of being cast to the fully-required interface with its required
 * fields possibly absent.
 */
const elimsGuildConfigDefaults: ElimsGuildConfigData = {
	guildId: "",
	guildName: "",
	guildIcon: null,
	adminRoleIds: [],
	configuredAt: "",
	configuredBy: { discordId: "", username: "" },
	updatedAt: "",
};
// Deep-frozen: this is a process-wide shared constant and
// `parseElimsGuildConfig` spreads it into every result — a caller
// pushing into its `adminRoleIds` (or assigning a field) must not be
// able to corrupt the defaults every later parse starts from. Parsers
// already copy the array/object per result; this freezes the source.
Object.freeze(elimsGuildConfigDefaults.adminRoleIds);
Object.freeze(elimsGuildConfigDefaults.configuredBy);
export const ELIMS_GUILD_CONFIG_DEFAULTS: Readonly<ElimsGuildConfigData> =
	Object.freeze(elimsGuildConfigDefaults);

/**
 * Parse a `system_states.data` payload as an elims guild config.
 * Returns `null` for non-object payloads and for records whose known
 * fields have the wrong types. Otherwise the validated record is spread
 * over {@link ELIMS_GUILD_CONFIG_DEFAULTS} (unknown keys preserved for
 * round-trip writes), so the returned object genuinely satisfies the
 * fully-required core fields instead of trusting the writer to have
 * supplied them: `{}` parses to the unconfigured defaults.
 *
 * This mirrors the hand-guarded parser in `@sentinel/database`
 * (`parseElimsGuildConfigData`) field-for-field — that package
 * deliberately does not depend on this one at runtime — so the two are
 * pinned together by the parity test in
 * `packages/torn-api/tests/elims-config-drift.test.ts`; update both (and
 * the defaults) together when fields change.
 */
export function parseElimsGuildConfig(
	data: unknown,
): ElimsGuildConfigData | null {
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return null;
	}
	const result = v.safeParse(elimsGuildConfigSchema, data);
	if (!result.success) return null;
	const merged = {
		...ELIMS_GUILD_CONFIG_DEFAULTS,
		...result.output,
		// Fresh copies AFTER the spreads: spreading the defaults would
		// otherwise alias the shared `ELIMS_GUILD_CONFIG_DEFAULTS`
		// array/object, so a caller pushing into a parsed-empty config's
		// `adminRoleIds` would corrupt the defaults process-wide — and
		// a parsed present value would alias the caller's input array.
		adminRoleIds: [...(result.output.adminRoleIds ?? [])],
		configuredBy: {
			...ELIMS_GUILD_CONFIG_DEFAULTS.configuredBy,
			...result.output.configuredBy,
		},
	};
	// An explicit `undefined` scalar field passes the optional-field
	// guards but must not overwrite its default with undefined (JS
	// callers routinely spread partially-built writer objects);
	// adminRoleIds/configuredBy already fall back above.
	for (const key of [
		"guildId",
		"guildName",
		"guildIcon",
		"configuredAt",
		"updatedAt",
	] as const) {
		if (merged[key] === undefined) {
			(merged as Record<string, unknown>)[key] =
				ELIMS_GUILD_CONFIG_DEFAULTS[key];
		}
	}
	return merged;
}

/** `elims:stat_roles` blob: bracket-role mappings by stat role id. */
export interface ElimsStatRolesConfig {
	mappings?: Record<string, string>;
	[key: string]: unknown;
}

const elimsStatRolesSchema = v.looseObject({
	mappings: v.optional(v.record(v.string(), v.string())),
});

export function parseElimsStatRolesConfig(
	data: unknown,
): ElimsStatRolesConfig | null {
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return null;
	}
	// Valibot's record accepts arrays (as `{}`-shaped objects); a mappings
	// array is a mistyped blob, not an empty mapping set.
	if (
		"mappings" in data &&
		Array.isArray((data as { mappings?: unknown }).mappings)
	) {
		return null;
	}
	const result = v.safeParse(elimsStatRolesSchema, data);
	if (!result.success) return null;
	return data as ElimsStatRolesConfig;
}
