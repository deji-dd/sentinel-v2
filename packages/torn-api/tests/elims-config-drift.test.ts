import { describe, expect, test } from "bun:test";

import {
	defaultElimsGuildConfig,
	parseElimsGuildConfigData,
} from "@sentinel/database";
import {
	ELIMS_GUILD_CONFIG_DEFAULTS,
	parseElimsGuildConfig,
} from "@sentinel/schemas";

/**
 * Drift guard for the two elims guild-config parsers.
 *
 * The guild-config blob is parsed twice over by design:
 * `parseElimsGuildConfig` (valibot, @sentinel/schemas) and
 * `parseElimsGuildConfigData` (hand-guarded, @sentinel/database — that
 * package deliberately does not depend on @sentinel/schemas at runtime,
 * and @sentinel/schemas must not depend back on the database). This
 * package depends on both, so the parity contract lives here: for every
 * payload below the two parsers must agree exactly, defaults included.
 * When a field is added/changed in one parser, this test fails until
 * the other (and its defaults) is updated to match.
 */

/**
 * Strict structural parity, including the exact key set of every
 * object. Plain `toEqual` is not enough here: it ignores properties
 * whose value is `undefined`, so an optional field added (as
 * `undefined`) to only one parser — or dropped by only one — would
 * drift silently. Key presence is observable (`in`, `Object.keys`,
 * round-trip writes), so it is part of the contract being pinned.
 */
function expectExactParity(
	actual: unknown,
	expected: unknown,
	path = "value",
): void {
	const actualIsArray = Array.isArray(actual);
	const expectedIsArray = Array.isArray(expected);
	if (actualIsArray || expectedIsArray) {
		expect(actualIsArray).toBe(true);
		expect(expectedIsArray).toBe(true);
		const actualArray = actual as unknown[];
		const expectedArray = expected as unknown[];
		expect(actualArray.length).toBe(expectedArray.length);
		actualArray.forEach((item, index) => {
			expectExactParity(item, expectedArray[index], `${path}[${index}]`);
		});
		return;
	}
	const actualIsRecord = typeof actual === "object" && actual !== null;
	const expectedIsRecord = typeof expected === "object" && expected !== null;
	if (actualIsRecord || expectedIsRecord) {
		expect(actualIsRecord).toBe(true);
		expect(expectedIsRecord).toBe(true);
		const actualRecord = actual as Record<string, unknown>;
		const expectedRecord = expected as Record<string, unknown>;
		expect(Object.keys(actualRecord).sort()).toEqual(
			Object.keys(expectedRecord).sort(),
		);
		for (const key of Object.keys(actualRecord)) {
			expectExactParity(
				actualRecord[key],
				expectedRecord[key],
				`${path}.${key}`,
			);
		}
		return;
	}
	expect(Object.is(actual, expected)).toBe(true);
}
describe("elims guild-config parsers agree (drift guard)", () => {
	test("defaults are identical copies", () => {
		expectExactParity(defaultElimsGuildConfig(), ELIMS_GUILD_CONFIG_DEFAULTS);
	});

	const payloads: Array<[string, unknown]> = [
		["empty object", {}],
		[
			"full config with unknown keys",
			{
				guildId: "123",
				guildName: "Elims",
				guildIcon: null,
				adminRoleIds: ["role-1"],
				keyDonationChannelId: "chan-1",
				teamRoleId: "role-2",
				autoSyncTeamStats: true,
				configuredAt: "2026-01-01T00:00:00.000Z",
				configuredBy: { discordId: "42", username: "owner" },
				updatedAt: "2026-01-02T00:00:00.000Z",
				someFutureField: { nested: true },
			},
		],
		["partial config", { guildId: "123" }],
		[
			"explicit undefined core fields fall back to defaults",
			{
				guildId: undefined,
				guildName: undefined,
				guildIcon: undefined,
				adminRoleIds: undefined,
				configuredAt: undefined,
				configuredBy: undefined,
				updatedAt: undefined,
			},
		],
		// Pins explicit-undefined optional keys: both parsers must
		// preserve (or both drop) those keys exactly — `toEqual` would
		// not notice if only one did.
		[
			"explicit undefined optional fields",
			{
				keyDonationChannelId: undefined,
				liveDataChannelId: undefined,
				teamRoleId: undefined,
				autoSyncTeamStats: undefined,
			},
		],
		["mistyped guildId", { guildId: 123 }],
		["mistyped adminRoleIds", { adminRoleIds: "role-1" }],
		["mistyped adminRoleIds entry", { adminRoleIds: ["ok", 7] }],
		["partial configuredBy", { configuredBy: { discordId: "1" } }],
		["mistyped autoSyncTeamStats", { autoSyncTeamStats: "yes" }],
		["double-encoded JSON string", '{"guildId":"1"}'],
		["array payload", [{ guildId: "1" }]],
		["null payload", null],
		["string payload", "elims:guild_config"],
	];

	for (const [label, payload] of payloads) {
		test(`agree on ${label}`, () => {
			expectExactParity(
				parseElimsGuildConfigData(payload),
				parseElimsGuildConfig(payload),
			);
		});
	}

	test("parsed defaults do not alias the shared defaults object", () => {
		const fromSchemas = parseElimsGuildConfig({});
		expect(fromSchemas?.adminRoleIds).not.toBe(
			ELIMS_GUILD_CONFIG_DEFAULTS.adminRoleIds,
		);
		expect(fromSchemas?.configuredBy).not.toBe(
			ELIMS_GUILD_CONFIG_DEFAULTS.configuredBy,
		);

		const defaults = defaultElimsGuildConfig();
		const fromDatabase = parseElimsGuildConfigData({});
		expect(fromDatabase?.adminRoleIds).not.toBe(defaults.adminRoleIds);
		expect(fromDatabase?.configuredBy).not.toBe(defaults.configuredBy);
	});
});
