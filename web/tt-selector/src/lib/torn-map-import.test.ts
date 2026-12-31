import { describe, expect, it } from "bun:test";

import { buildLiveTornMap } from "./torn-map-import";

describe("buildLiveTornMap", () => {
	it("uses faction names as layer labels and faction ids as keys", () => {
		const map = buildLiveTornMap({
			factions: [
				{ id: 101, name: "Alpha Alliance", territoryIds: ["AAA", "AAB"] },
				{ id: 102, name: "Bravo Corp", territoryIds: ["BBC"] },
			],
		});

		expect(map.name).toBe("Torn Map (Live)");
		expect(map.labels.map((l) => l.text)).toEqual([
			"Alpha Alliance",
			"Bravo Corp",
		]);
		expect(map.labels.map((l) => l.id)).toEqual([
			"faction-live-101",
			"faction-live-102",
		]);
		expect(map.labels.map((l) => l.territories)).toEqual([
			["AAA", "AAB"],
			["BBC"],
		]);
		expect(map.assignments).toEqual({
			AAA: "faction-live-101",
			AAB: "faction-live-101",
			BBC: "faction-live-102",
		});
	});

	it("leaves unclaimed territories out of every layer and assignment", () => {
		const map = buildLiveTornMap(
			{
				factions: [{ id: 101, name: "Alpha", territoryIds: ["AAA"] }],
			},
			"Imported",
		);

		expect(map.name).toBe("Imported");
		expect(Object.keys(map.assignments)).toEqual(["AAA"]);
		expect(map.assignments["ZZZ"]).toBeUndefined();
		expect(map.labels[0]?.territories).not.toContain("ZZZ");
	});

	it("keeps duplicate faction names separate by id and merges duplicate ids", () => {
		const map = buildLiveTornMap({
			factions: [
				{ id: 101, name: "Alpha", territoryIds: ["AAA", "AAB"] },
				{ id: 102, name: "Alpha", territoryIds: ["AAC"] },
				{ id: 101, name: "Alpha", territoryIds: ["AAB", "AAD"] },
				{ id: 103, name: "Bravo", territoryIds: ["AAA", "BBC"] },
			],
		});

		expect(map.labels).toHaveLength(3);
		expect(map.labels.map((l) => l.text)).toEqual(["Alpha", "Alpha", "Bravo"]);
		expect(map.labels[0]?.id).toBe("faction-live-101");
		expect(map.labels[0]?.territories).toEqual(["AAA", "AAB", "AAD"]);
		expect(map.labels[1]?.id).toBe("faction-live-102");
		expect(map.labels[1]?.territories).toEqual(["AAC"]);
		expect(map.labels[2]?.territories).toEqual(["BBC"]);
		expect(new Set(Object.values(map.assignments)).size).toBe(3);
	});

	it("falls back to the faction id when a name is missing", () => {
		const map = buildLiveTornMap({
			factions: [{ id: 101, name: "", territoryIds: ["AAA"] }],
		});
		expect(map.labels[0]?.text).toBe("Faction #101");
	});

	it("handles an empty or malformed snapshot without producing layers", () => {
		expect(buildLiveTornMap({ factions: [] }).labels).toEqual([]);
		expect(buildLiveTornMap({} as never).labels).toEqual([]);
		expect(
			buildLiveTornMap({
				factions: [{ name: "No Id", territoryIds: ["AAA"] } as never],
			}).labels,
		).toEqual([]);
	});

	it("uses the faction's real Torn colour when the map SVG is available", () => {
		const map = buildLiveTornMap(
			{
				factions: [
					{ id: 101, name: "Alpha", territoryIds: ["AAA", "AAB", "AAC"] },
					{ id: 102, name: "Bravo", territoryIds: ["BBC"] },
				],
			},
			undefined,
			{ AAA: "#e74c3c", AAB: "#e74c3c", AAC: "#0492c2", BBC: "#0492c2" },
		);

		expect(map.labels[0]?.color).toBe("#e74c3c");
		expect(map.labels[1]?.color).toBe("#0492c2");
	});

	it("falls back to a palette colour when no Torn colour is known", () => {
		const map = buildLiveTornMap({
			factions: [{ id: 101, name: "Alpha", territoryIds: ["AAA"] }],
		});

		expect(map.labels[0]?.color).toBe("#e74c3c");
	});
});
