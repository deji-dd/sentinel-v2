import { afterAll, describe, expect, test } from "bun:test";

import { db, eq, systemStates } from "../index";
import {
	ELIMS_ITEM_REQUESTS_CONFIG_ID,
	getElimsGuildConfig,
	getElimsItemRequestsConfig,
	parseElimsGuildConfigData,
	parseElimsItemRequestConfigData,
	saveElimsGuildConfig,
	saveElimsItemRequestsConfig,
} from "../src/lib/elims-config";
import { ELIMS_GUILD_CONFIG_STATE_ID } from "../src/lib/elims-power";

describe("parseElimsGuildConfigData", () => {
	test("parses {} to the unconfigured defaults (never a bare cast)", () => {
		const parsed = parseElimsGuildConfigData({});
		expect(parsed).not.toBeNull();
		expect(parsed?.guildId).toBe("");
		expect(parsed?.guildName).toBe("");
		expect(parsed?.guildIcon).toBeNull();
		expect(parsed?.adminRoleIds).toEqual([]);
		expect(parsed?.configuredBy).toEqual({ discordId: "", username: "" });
	});

	test("preserves unknown keys and validated fields", () => {
		const parsed = parseElimsGuildConfigData({
			guildId: "123",
			keyDonationChannelId: "456",
			someFutureField: { nested: true },
		});
		expect(parsed?.guildId).toBe("123");
		expect(parsed?.keyDonationChannelId).toBe("456");
		expect(parsed?.someFutureField).toEqual({ nested: true });
	});

	test("rejects non-objects, double-encoded strings, and mistyped fields", () => {
		expect(parseElimsGuildConfigData(null)).toBeNull();
		expect(parseElimsGuildConfigData(undefined)).toBeNull();
		expect(parseElimsGuildConfigData([])).toBeNull();
		expect(parseElimsGuildConfigData('{"guildId":"1"}')).toBeNull();
		expect(parseElimsGuildConfigData({ guildId: 42 })).toBeNull();
		expect(parseElimsGuildConfigData({ adminRoleIds: "nope" })).toBeNull();
		expect(parseElimsGuildConfigData({ adminRoleIds: ["ok", 7] })).toBeNull();
		expect(
			parseElimsGuildConfigData({ configuredBy: { discordId: "1" } }),
		).toBeNull();
		expect(parseElimsGuildConfigData({ autoSyncTeamStats: "yes" })).toBeNull();
	});
});

describe("parseElimsItemRequestConfigData", () => {
	test("parses {} to the unconfigured defaults", () => {
		const parsed = parseElimsItemRequestConfigData({});
		expect(parsed?.requestChannelId).toBeNull();
		expect(parsed?.grantingChannelId).toBeNull();
		expect(parsed?.requesterRoleIds).toEqual([]);
		expect(parsed?.allowedItems).toEqual([]);
	});

	test("preserves unknown keys and validated items", () => {
		const parsed = parseElimsItemRequestConfigData({
			requestChannelId: "111",
			allowedItems: [{ id: "1", name: "Xanax", category: "Medical" }],
			futureField: 1,
		});
		expect(parsed?.requestChannelId).toBe("111");
		expect(parsed?.allowedItems).toHaveLength(1);
		expect((parsed as unknown as Record<string, unknown>).futureField).toBe(1);
	});

	test("rejects mistyped fields and items", () => {
		expect(parseElimsItemRequestConfigData("nope")).toBeNull();
		expect(parseElimsItemRequestConfigData({ requestChannelId: 5 })).toBeNull();
		expect(
			parseElimsItemRequestConfigData({
				allowedItems: [{ id: "1", name: "X" }],
			}),
		).toBeNull();
		expect(
			parseElimsItemRequestConfigData({
				allowedItems: [{ id: "1", name: "X", category: "C", marketPrice: "x" }],
			}),
		).toBeNull();
		expect(parseElimsItemRequestConfigData({ managerRoleIds: [1] })).toBeNull();
	});
});

describe("elims config getters/savers (system_states round-trip)", () => {
	afterAll(async () => {
		await db
			.delete(systemStates)
			.where(eq(systemStates.id, ELIMS_GUILD_CONFIG_STATE_ID));
		await db
			.delete(systemStates)
			.where(eq(systemStates.id, ELIMS_ITEM_REQUESTS_CONFIG_ID));
	});

	test("save then get round-trips both configs; missing rows read null", async () => {
		await db
			.delete(systemStates)
			.where(eq(systemStates.id, ELIMS_GUILD_CONFIG_STATE_ID));
		expect(await getElimsGuildConfig()).toBeNull();

		await saveElimsGuildConfig({
			guildId: "999",
			guildName: "Elims Guild",
			guildIcon: null,
			adminRoleIds: ["42"],
			configuredAt: "2026-01-01T00:00:00.000Z",
			configuredBy: { discordId: "7", username: "owner" },
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		const guild = await getElimsGuildConfig();
		expect(guild?.guildId).toBe("999");
		expect(guild?.configuredBy.username).toBe("owner");

		await saveElimsItemRequestsConfig({
			requestChannelId: "111",
			grantingChannelId: "222",
			requesterRoleIds: ["333"],
			managerRoleIds: ["444"],
			allowedItems: [{ id: "1", name: "Xanax", category: "Medical" }],
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		const items = await getElimsItemRequestsConfig();
		expect(items?.requestChannelId).toBe("111");
		expect(items?.allowedItems[0]?.name).toBe("Xanax");
	});

	// The init gate: a pre-setup row may carry a guildId payload, but the
	// tournament is not "configured" until setup flips `init` — the same
	// semantics getElimsGuildId applies. Without the gate this getter
	// reported a configured guild through a half-written row.
	test("getElimsGuildConfig returns null while init is false, even with a guildId payload", async () => {
		const data = { guildId: "999", guildName: "Elims Guild" };
		await db
			.insert(systemStates)
			.values({ id: ELIMS_GUILD_CONFIG_STATE_ID, init: false, data })
			.onConflictDoUpdate({
				target: systemStates.id,
				set: { init: false, data },
			});
		expect(await getElimsGuildConfig()).toBeNull();

		await db
			.update(systemStates)
			.set({ init: true })
			.where(eq(systemStates.id, ELIMS_GUILD_CONFIG_STATE_ID));
		expect((await getElimsGuildConfig())?.guildId).toBe("999");
	});
});
