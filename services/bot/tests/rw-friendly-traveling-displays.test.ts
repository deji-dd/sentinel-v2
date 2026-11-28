import { describe, expect, it } from "bun:test";

import type {
	RwFriendlyTravelingBuckets,
	RwFriendlyTravelLine,
	TravelDestination,
} from "@sentinel/schemas";

import {
	buildFriendlyTravelingDestinationEmbed,
	buildFriendlyTravelingEmbed,
	buildFriendlyTravelingSelectRow,
} from "../src/lib/rw-traveling-displays";

const FACTION_NAME = "Subversive Alliance";
const FACTION_ID = 2013;

function line(
	overrides: Partial<RwFriendlyTravelLine> & { id: number },
): RwFriendlyTravelLine {
	return {
		name: `Player${overrides.id}`,
		lastSeenAt: 1_800_000_000,
		hospitalUntil: null,
		kind: "traveling",
		...overrides,
	};
}

function bucket(
	destination: TravelDestination,
	players: Array<Partial<RwFriendlyTravelLine> & { id: number }>,
): RwFriendlyTravelingBuckets[number] {
	return { destination, players: players.map(line) };
}

describe("buildFriendlyTravelingEmbed", () => {
	it("titles the embed with our faction and lists one bold field per destination", () => {
		const json = buildFriendlyTravelingEmbed(FACTION_NAME, [
			bucket("Japan", [{ id: 1 }, { id: 2 }]),
			bucket("Torn", [{ id: 3, kind: "abroad" }]),
		]).toJSON();

		expect(json.title).toBe(
			`${FACTION_NAME} • Our players traveling or abroad`,
		);
		expect(json.fields).toEqual([
			{
				name: "**Japan**",
				value: "2 people flying here",
				inline: true,
			},
			{
				name: "**Returning to Torn**",
				value: "1 person already there",
				inline: true,
			},
		]);
	});

	it("keeps a titled empty state when nobody is away", () => {
		const json = buildFriendlyTravelingEmbed(FACTION_NAME, []).toJSON();

		expect(json.title).toContain("traveling or abroad");
		expect(json.description).toBe("Nobody is currently flying or abroad");
		expect(json.fields ?? []).toHaveLength(0);
	});

	it("counts inbound and landed members separately", () => {
		const json = buildFriendlyTravelingEmbed(FACTION_NAME, [
			bucket("Japan", [
				{ id: 1 },
				{ id: 2, kind: "hospitalAbroad", hospitalUntil: 1_800_003_600 },
				{ id: 3, kind: "abroad" },
			]),
		]).toJSON();

		expect(json.fields?.[0]?.value).toBe(
			"1 person flying here • 2 people already there",
		);
	});
});

describe("buildFriendlyTravelingSelectRow", () => {
	it("uses its own custom id so it cannot answer the opponent menu", () => {
		const row = buildFriendlyTravelingSelectRow(FACTION_ID, [
			bucket("Japan", [{ id: 1 }]),
		]);
		const json = row?.toJSON() as {
			components: Array<{
				custom_id: string;
				placeholder: string;
				options: Array<{
					label: string;
					value: string;
					description: string;
				}>;
			}>;
		};

		expect(json.components[0]?.custom_id).toBe(
			`rw_friendly_traveling_select:${FACTION_ID}`,
		);
		expect(json.components[0]?.options).toEqual([
			{
				label: "Japan",
				value: "Japan",
				description: "1 person flying here",
			},
		]);
	});

	it("is absent when nobody is away", () => {
		expect(buildFriendlyTravelingSelectRow(FACTION_ID, [])).toBeNull();
	});
});

describe("buildFriendlyTravelingDestinationEmbed", () => {
	it("titles a mixed bucket 'in or traveling to' and shows last-seen and timers", () => {
		const json = buildFriendlyTravelingDestinationEmbed(FACTION_NAME, "Japan", [
			line({ id: 1, lastSeenAt: 1_800_000_000 }),
			line({
				id: 2,
				kind: "hospitalAbroad",
				hospitalUntil: 1_800_003_600,
			}),
		])?.toJSON();

		expect(json?.title).toBe(`${FACTION_NAME} • In or traveling to Japan`);
		expect(json?.description).toContain(
			"[Player1 [1]](https://www.torn.com/profiles.php?XID=1) • Last seen <t:1800000000:R>",
		);
		expect(json?.description).toContain(
			"[Player2 [2]](https://www.torn.com/profiles.php?XID=2) • In hospital • Out <t:1800003600:R>",
		);
		expect(json?.description).toContain("**Flying here**");
		expect(json?.description).toContain("**Already there**");
	});

	it("uses the raw destination in the title, not the 'Returning to Torn' label", () => {
		const json = buildFriendlyTravelingDestinationEmbed(FACTION_NAME, "Torn", [
			line({ id: 1 }),
		])?.toJSON();

		expect(json?.title).toBe(`${FACTION_NAME} • Traveling to Torn`);
	});

	it("returns null for an empty destination", () => {
		expect(
			buildFriendlyTravelingDestinationEmbed(FACTION_NAME, "Japan", []),
		).toBeNull();
	});
});
