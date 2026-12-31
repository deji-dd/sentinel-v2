import { describe, expect, it } from "bun:test";

import { canClaimTerritory } from "./territory-neighbors";

const territories = {
	A: { neighbors: ["B"] },
	B: { neighbors: ["A", "C"] },
	C: { neighbors: ["B"] },
	D: { neighbors: ["E"] },
	E: { neighbors: ["D"] },
};

describe("canClaimTerritory", () => {
	it("allows any first territory", () => {
		expect(canClaimTerritory("D", [], territories)).toBe(true);
	});

	it("allows a direct neighbour of an owned territory", () => {
		expect(canClaimTerritory("C", ["A", "B"], territories)).toBe(true);
	});

	it("blocks a territory across the map from the layer's network", () => {
		expect(canClaimTerritory("D", ["A", "B"], territories)).toBe(false);
	});

	it("allows re-claiming a territory the layer already owns", () => {
		expect(canClaimTerritory("A", ["A", "B"], territories)).toBe(true);
	});

	it("works with one-sided neighbour data and missing metadata", () => {
		expect(
			canClaimTerritory("B", ["A"], {
				A: { neighbors: [] },
				B: { neighbors: ["A"] },
			}),
		).toBe(true);
		expect(canClaimTerritory("B", ["A"], null)).toBe(false);
		expect(canClaimTerritory("A", ["B"], {})).toBe(false);
	});
});
