import { describe, expect, it } from "bun:test";

import {
	normalisePersonalAttack,
	shouldTrackPersonalAttacks,
} from "../src/handlers/subversive/personal-attack-feed.handler";

describe("Personal Attack Feed - Exception Scope", () => {
	it("covers a factionless owner", () => {
		expect(shouldTrackPersonalAttacks(null)).toBe(true);
		expect(shouldTrackPersonalAttacks(undefined)).toBe(true);
		expect(shouldTrackPersonalAttacks(0)).toBe(true);
	});

	it("covers an owner in any non-family faction", () => {
		expect(shouldTrackPersonalAttacks(9999)).toBe(true);
	});

	it("does not duplicate either family faction's master-key feed", () => {
		expect(shouldTrackPersonalAttacks(2013)).toBe(false);
		expect(shouldTrackPersonalAttacks(27312)).toBe(false);
	});
});

describe("Personal Attack Feed - Normalisation", () => {
	const owner = 4242;

	it("maps the owner's outgoing attack into the shared merc event shape", () => {
		const event = normalisePersonalAttack(
			{
				id: 9001,
				code: "abc123",
				started: 100,
				ended: 160,
				attacker: {
					id: owner,
					name: "Merc",
					faction: { id: 7777, name: "Between Factions" },
				},
				defender: {
					id: 33,
					name: "Target",
					faction: { id: 2013, name: "Subversive Alliance" },
				},
				result: "Hospitalized",
				is_ranked_war: true,
				finishing_hit_effects: [{ name: "stricken", value: 1 }],
			},
			owner,
			7777,
		);

		expect(event).not.toBeNull();
		expect(event?.attackId).toBe(9001);
		expect(event?.factionId).toBe(7777);
		expect(event?.direction).toBe("outgoing");
		expect(event?.source).toBe("personal");
		expect(event?.attackerId).toBe(owner);
		expect(event?.defenderFactionId).toBe(2013);
		expect(event?.isRankedWar).toBe(true);
		expect(event?.isStricken).toBe(true);
		expect(event?.startedAt).toBe(100);
		expect(event?.endedAt).toBe(160);
	});

	it("uses faction id 0 for a factionless owner", () => {
		const event = normalisePersonalAttack(
			{
				id: 9002,
				attacker: { id: owner, name: "Merc" },
				defender: { id: 33, name: "Target" },
			},
			owner,
			null,
		);

		expect(event?.factionId).toBe(0);
		expect(event?.attackerFactionId).toBeNull();
	});

	it("never credits another player's attack", () => {
		expect(
			normalisePersonalAttack(
				{
					id: 9003,
					attacker: { id: 1234, name: "Someone Else" },
					defender: { id: 33, name: "Target" },
				},
				owner,
				7777,
			),
		).toBeNull();
	});

	it("rejects records with no usable id or defender", () => {
		expect(
			normalisePersonalAttack(
				{ id: 0, attacker: { id: owner }, defender: { id: 33 } },
				owner,
				null,
			),
		).toBeNull();
		expect(
			normalisePersonalAttack(
				{ id: 9004, attacker: { id: owner } } as never,
				owner,
				null,
			),
		).toBeNull();
	});
});
