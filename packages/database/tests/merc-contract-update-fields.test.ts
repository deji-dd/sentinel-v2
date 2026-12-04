import { describe, expect, it } from "bun:test";

import { resolveMercContractUpdateFields } from "../src/lib/guilds";
import { createDefaultMercRule } from "../src/lib/merc-rules";

const existingRule = createDefaultMercRule({
	id: "existing-rule",
	mode: "hospitalize",
	statuses: { online: true, idle: false, offline: false },
	levelRange: [10, 40],
	hitPrice: 1_000_000,
	strickenMode: "none",
	strickenHitPrice: null,
});

describe("resolveMercContractUpdateFields", () => {
	it("lets explicitly edited base fields win over an unchanged rule set", () => {
		const resolved = resolveMercContractUpdateFields(
			{
				rules: [existingRule],
				mode: "mug",
				terms: {
					statuses: { online: false, idle: false, offline: true },
					idleDurationMinutes: null,
					offlineDurationMinutes: 30,
					strickenMode: "none",
					levelRange: [1, 100],
				},
			},
			"hospitalize",
		);

		expect(resolved.mode).toBe("mug");
		expect(resolved.terms?.statuses).toEqual({
			online: false,
			idle: false,
			offline: true,
		});
		expect(resolved.terms?.offlineDurationMinutes).toBe(30);
	});

	it("mirrors the first rule when only rules are supplied", () => {
		const rule = createDefaultMercRule({
			id: "new-primary",
			mode: "mug",
			statuses: { online: false, idle: false, offline: true },
			levelRange: [50, 70],
			hitPrice: 2_500_000,
			strickenMode: "preferred",
			strickenHitPrice: 3_000_000,
		});
		const resolved = resolveMercContractUpdateFields(
			{ rules: [rule] },
			"hospitalize",
		);

		expect(resolved.mode).toBe("mug");
		expect(resolved.terms?.statuses.offline).toBe(true);
		expect(resolved.terms?.levelRange).toEqual([50, 70]);
		expect(resolved.hitPrice).toBe(2_500_000);
		expect(resolved.strickenHitPrice).toBe(3_000_000);
	});

	it("honors an explicit null stricken price instead of the rule price", () => {
		const resolved = resolveMercContractUpdateFields(
			{ rules: [existingRule], strickenHitPrice: null },
			"hospitalize",
		);
		expect(resolved.strickenHitPrice).toBeNull();
	});

	it("falls back to the existing mode when neither rules nor mode change", () => {
		const resolved = resolveMercContractUpdateFields({}, "assist");
		expect(resolved.mode).toBe("assist");
		expect(resolved.rules).toBeNull();
		expect(resolved.terms).toBeUndefined();
	});
});
