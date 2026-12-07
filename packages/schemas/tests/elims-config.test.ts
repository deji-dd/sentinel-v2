import { describe, expect, test } from "bun:test";

import {
	ELIMS_GUILD_CONFIG_DEFAULTS,
	parseElimsGuildConfig,
	parseElimsStatRolesConfig,
} from "../src/elims-config";

describe("parseElimsGuildConfig", () => {
	const fullConfig = {
		guildId: "123",
		guildName: "Elims",
		guildIcon: null,
		adminRoleIds: ["role-1"],
		teamRoleId: "role-2",
		autoSyncTeamStats: true,
		configuredAt: "2026-01-01T00:00:00.000Z",
		configuredBy: { discordId: "42", username: "owner" },
		updatedAt: "2026-01-01T00:00:00.000Z",
		// Unknown keys must survive for round-trip writes by other writers.
		futureField: { nested: true },
	};

	test("parses a complete config and preserves unknown keys", () => {
		const parsed = parseElimsGuildConfig(fullConfig);
		expect(parsed?.guildId).toBe("123");
		expect(parsed?.futureField).toEqual({ nested: true });
	});

	test("parses partial configs (fields checked when present)", () => {
		expect(parseElimsGuildConfig({ guildId: "123" })?.guildId).toBe("123");
		expect(parseElimsGuildConfig({})).not.toBeNull();
	});

	test("rejects mistyped known fields", () => {
		expect(parseElimsGuildConfig({ guildId: 123 })).toBeNull();
		expect(parseElimsGuildConfig({ adminRoleIds: "role-1" })).toBeNull();
		expect(parseElimsGuildConfig({ autoSyncTeamStats: "yes" })).toBeNull();
		expect(
			parseElimsGuildConfig({ configuredBy: { discordId: 42 } }),
		).toBeNull();
	});

	// Regression: pushing into a parsed-empty config's adminRoleIds must
	// not corrupt the shared ELIMS_GUILD_CONFIG_DEFAULTS process-wide.
	test("parsed configs do not alias the shared defaults' adminRoleIds", () => {
		const first = parseElimsGuildConfig({});
		first?.adminRoleIds.push("injected-role");
		const second = parseElimsGuildConfig({});
		expect(second?.adminRoleIds).toEqual([]);
	});

	// The exported defaults are a process-wide shared constant every
	// parse spreads from: mutating them must be impossible, not just
	// unwise, or one bad caller corrupts all later parses.
	test("exported defaults are frozen and cannot be corrupted", () => {
		expect(Object.isFrozen(ELIMS_GUILD_CONFIG_DEFAULTS)).toBe(true);
		expect(Object.isFrozen(ELIMS_GUILD_CONFIG_DEFAULTS.adminRoleIds)).toBe(
			true,
		);
		expect(Object.isFrozen(ELIMS_GUILD_CONFIG_DEFAULTS.configuredBy)).toBe(
			true,
		);
		expect(() => {
			ELIMS_GUILD_CONFIG_DEFAULTS.adminRoleIds.push("injected-role");
		}).toThrow();
		expect(parseElimsGuildConfig({})?.adminRoleIds).toEqual([]);
	});

	test("rejects non-object and double-encoded payloads", () => {
		expect(parseElimsGuildConfig(null)).toBeNull();
		expect(parseElimsGuildConfig(undefined)).toBeNull();
		expect(parseElimsGuildConfig(JSON.stringify(fullConfig))).toBeNull();
		expect(parseElimsGuildConfig([fullConfig])).toBeNull();
		expect(parseElimsGuildConfig("elims:guild_config")).toBeNull();
	});
});

describe("parseElimsStatRolesConfig", () => {
	test("parses mappings and preserves unknown keys", () => {
		const parsed = parseElimsStatRolesConfig({
			mappings: { "role-a": "role-b" },
			other: 1,
		});
		expect(parsed?.mappings).toEqual({ "role-a": "role-b" });
		expect(parsed?.other).toBe(1);
	});

	test("rejects mistyped mappings and non-objects", () => {
		expect(parseElimsStatRolesConfig({ mappings: { a: 1 } })).toBeNull();
		expect(parseElimsStatRolesConfig({ mappings: [] })).toBeNull();
		expect(parseElimsStatRolesConfig(null)).toBeNull();
	});
});
