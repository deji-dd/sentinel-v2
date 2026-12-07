import { eq } from "drizzle-orm";

import { db } from "../../index";
import type { ElimsItemRequestConfig } from "../schema/elims-requests";
import { systemStates } from "../schema/system";
import { ELIMS_GUILD_CONFIG_STATE_ID } from "./elims-power";

/**
 * Centralised parsing accessors for the two elims `system_states` blobs:
 * `elims:guild_config` and `elims:item_requests_config`.
 *
 * These blobs were historically read through unchecked
 * `as unknown as …` casts at ~45 sites across the API and bot, so a
 * mistyped or double-encoded payload silently surfaced as `undefined`
 * deep in a consumer. All readers/writers now go through the getters
 * and savers below: known fields are type-checked when present, missing
 * core fields fall back to defaults (so the returned shape genuinely
 * satisfies its interface), and unknown keys are preserved for
 * round-trip writes.
 *
 * The field guards mirror the valibot schema in `@sentinel/schemas`
 * (`parseElimsGuildConfig`) by hand: this package deliberately does not
 * depend on `@sentinel/schemas` at runtime (see `schema/stock-alerts.ts`),
 * so the guild-config type here is a structural mirror of
 * `ElimsGuildConfigData` there. The two parsers must not drift: their
 * equivalence (defaults included) is pinned by the parity test in
 * `packages/torn-api/tests/elims-config-drift.test.ts` — the one package
 * that depends on both — so update them together when fields change.
 *
 * Staging note: the getters/savers are the only surface consumers use,
 * so migrating either blob to a typed table (as dibs/merc configs were)
 * later is an implementation swap behind this API — with one caveat:
 * both blobs tolerate unknown keys today, so a typed-table cutover must
 * first confirm no writer round-trips unnamed fields (or carry an
 * overflow jsonb column).
 */

/** Structural mirror of `ElimsGuildConfigData` in `@sentinel/schemas`. */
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

export const ELIMS_ITEM_REQUESTS_CONFIG_ID = "elims:item_requests_config";

/** An unconfigured guild config: every core field at its empty default. */
export function defaultElimsGuildConfig(): ElimsGuildConfigData {
	return {
		guildId: "",
		guildName: "",
		guildIcon: null,
		adminRoleIds: [],
		configuredAt: "",
		configuredBy: { discordId: "", username: "" },
		updatedAt: "",
	};
}

/** An unconfigured item-requests config (no channels, roles, or items). */
export function defaultElimsItemRequestConfig(): ElimsItemRequestConfig {
	return {
		requestChannelId: null,
		grantingChannelId: null,
		requesterRoleIds: [],
		managerRoleIds: [],
		allowedItems: [],
		updatedAt: "",
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return (
		isRecord(value) && Object.values(value).every((v) => typeof v === "string")
	);
}

/** `undefined` (absent) or string|null — the shape of every channel/id field. */
function isNullableStringField(value: unknown): boolean {
	return value === undefined || value === null || typeof value === "string";
}

/**
 * Parse an unknown `system_states.data` payload as a guild config:
 * `null` for non-object payloads (including double-encoded JSON strings)
 * and for records whose known fields have the wrong types; otherwise the
 * validated record over {@link defaultElimsGuildConfig} (unknown keys
 * preserved).
 */
export function parseElimsGuildConfigData(
	data: unknown,
): ElimsGuildConfigData | null {
	if (!isRecord(data)) return null;

	for (const field of [
		"guildId",
		"guildName",
		"configuredAt",
		"updatedAt",
	] as const) {
		if (data[field] !== undefined && typeof data[field] !== "string") {
			return null;
		}
	}
	for (const field of [
		"guildIcon",
		"keyDonationChannelId",
		"keyDonationEmbedMessageId",
		"liveDataChannelId",
		"liveDataEmbedMessageId",
		"teamRoleId",
	] as const) {
		if (!isNullableStringField(data[field])) return null;
	}
	if (data.adminRoleIds !== undefined && !isStringArray(data.adminRoleIds)) {
		return null;
	}
	if (
		data.autoSyncTeamStats !== undefined &&
		typeof data.autoSyncTeamStats !== "boolean"
	) {
		return null;
	}
	if (data.configuredBy !== undefined) {
		const by = data.configuredBy;
		if (
			!isRecord(by) ||
			typeof by.discordId !== "string" ||
			typeof by.username !== "string"
		) {
			return null;
		}
	}

	const defaults = defaultElimsGuildConfig();
	const parsed: ElimsGuildConfigData = { ...defaults, ...data };
	// Mirror the schemas parser exactly (see the parity test in
	// packages/torn-api/tests/elims-config-drift.test.ts): an explicit
	// `undefined` core field falls back to its default instead of
	// overwriting it, and the array/object core fields are fresh copies
	// so neither the defaults nor the caller's input is aliased.
	for (const key of Object.keys(defaults) as Array<
		keyof ElimsGuildConfigData
	>) {
		if (parsed[key] === undefined) {
			(parsed as Record<string, unknown>)[key] = defaults[key];
		}
	}
	if (Array.isArray(parsed.adminRoleIds)) {
		parsed.adminRoleIds = [...parsed.adminRoleIds];
	}
	if (isRecord(parsed.configuredBy)) {
		parsed.configuredBy = { ...parsed.configuredBy };
	}
	return parsed;
}

/**
 * Parse an unknown payload as an item-requests config: `null` for
 * non-object payloads and mistyped known fields; otherwise the validated
 * record over {@link defaultElimsItemRequestConfig} (unknown keys ride
 * along untyped so round-trip writes do not drop them).
 */
export function parseElimsItemRequestConfigData(
	data: unknown,
): ElimsItemRequestConfig | null {
	if (!isRecord(data)) return null;

	for (const field of [
		"requestChannelId",
		"grantingChannelId",
		"storageChannelId",
		"storageEmbedMessageId",
		"stockHoldersChannelId",
		"embedMessageId",
	] as const) {
		if (!isNullableStringField(data[field])) return null;
	}
	if (data.updatedAt !== undefined && typeof data.updatedAt !== "string") {
		return null;
	}
	for (const field of ["requesterRoleIds", "managerRoleIds"] as const) {
		if (data[field] !== undefined && !isStringArray(data[field])) {
			return null;
		}
	}
	if (
		data.blacklistedUserIds !== undefined &&
		!isStringArray(data.blacklistedUserIds)
	) {
		return null;
	}
	if (
		data.stockHolderMessageIds !== undefined &&
		!isStringRecord(data.stockHolderMessageIds)
	) {
		return null;
	}
	if (data.allowedItems !== undefined) {
		if (!Array.isArray(data.allowedItems)) return null;
		for (const item of data.allowedItems) {
			if (!isRecord(item)) return null;
			if (
				typeof item.id !== "string" ||
				typeof item.name !== "string" ||
				typeof item.category !== "string"
			) {
				return null;
			}
			if (
				item.marketPrice !== undefined &&
				typeof item.marketPrice !== "number"
			) {
				return null;
			}
			if (item.image !== undefined && typeof item.image !== "string") {
				return null;
			}
			if (
				item.maxRequestable !== undefined &&
				typeof item.maxRequestable !== "number"
			) {
				return null;
			}
			if (item.disabled !== undefined && typeof item.disabled !== "boolean") {
				return null;
			}
		}
	}

	return { ...defaultElimsItemRequestConfig(), ...data };
}

async function readConfigRow(id: string): Promise<{
	data: unknown;
	init: boolean;
} | null> {
	const [row] = await db
		.select({ data: systemStates.data, init: systemStates.init })
		.from(systemStates)
		.where(eq(systemStates.id, id))
		.limit(1);
	return row ?? null;
}

async function upsertConfigRow(id: string, data: unknown): Promise<void> {
	const now = new Date();
	// `init: true` mirrors the previous inline writers: several API
	// handlers treat init=false/missing as "elims not initialized yet" and
	// refuse to overwrite, so a saved config row must stay initialized.
	await db
		.insert(systemStates)
		.values({ id, init: true, data, createdAt: now, updatedAt: now })
		.onConflictDoUpdate({
			target: systemStates.id,
			set: { init: true, data, updatedAt: now },
		});
}

/**
 * The configured elims guild config, or `null` when no row exists, the
 * row is not initialized (`init=false` — e.g. a pre-setup row provisioned
 * with a guildId payload by `ensureTargetGuildConfigs`), or the stored
 * payload does not parse (callers' existing "not configured" branches
 * keep working unchanged). The `init` gate mirrors `getElimsGuildId`
 * so "configured" means the same thing through both getters.
 */
export async function getElimsGuildConfig(): Promise<ElimsGuildConfigData | null> {
	const row = await readConfigRow(ELIMS_GUILD_CONFIG_STATE_ID);
	if (!row?.init) return null;
	return parseElimsGuildConfigData(row.data);
}

/** Upsert the whole guild config blob (creating the row if absent). */
export async function saveElimsGuildConfig(
	config: ElimsGuildConfigData,
): Promise<void> {
	await upsertConfigRow(ELIMS_GUILD_CONFIG_STATE_ID, config);
}

/**
 * The configured item-requests config, or `null` when no row exists or
 * the stored payload does not parse.
 */
export async function getElimsItemRequestsConfig(): Promise<ElimsItemRequestConfig | null> {
	const row = await readConfigRow(ELIMS_ITEM_REQUESTS_CONFIG_ID);
	return parseElimsItemRequestConfigData(row?.data);
}

/** Upsert the whole item-requests config blob (creating the row if absent). */
export async function saveElimsItemRequestsConfig(
	config: ElimsItemRequestConfig,
): Promise<void> {
	await upsertConfigRow(ELIMS_ITEM_REQUESTS_CONFIG_ID, config);
}
