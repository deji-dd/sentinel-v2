import { describe, expect, it } from "bun:test";

import {
	getMapColor,
	getSwatchTextColor,
	MAP_COLOR_PALETTE,
	pickNextPaletteColor,
	upgradeLegacyPaletteColor,
} from "./map-palette";

describe("map palette", () => {
	it("uses Torn's real city-map territory colours", () => {
		const values = MAP_COLOR_PALETTE.map((entry) => entry.value);
		expect(values).toEqual([
			"#e74c3c",
			"#e48c1b",
			"#0492c2",
			"#f699cd",
			"#34912d",
			"#99cc00",
			"#33cccc",
			"#333333",
			"#808080",
			"#999999",
		]);
	});

	it("renders the Torn colour with no muted variant", () => {
		expect(getMapColor("#ef4444")).toBe("#e74c3c");
		expect(getMapColor("#e74c3c")).toBe("#e74c3c");
	});

	it("upgrades legacy palette entries to their nearest Torn colour", () => {
		expect(upgradeLegacyPaletteColor("#7f9fc4")).toBe("#0492c2");
		expect(upgradeLegacyPaletteColor("#b4aa9a")).toBe("#e48c1b");
		expect(upgradeLegacyPaletteColor("#0049ff")).toBe("#0492c2");
		expect(upgradeLegacyPaletteColor("#123456")).toBe("#123456");
	});

	it("chooses readable swatch ink", () => {
		expect(getSwatchTextColor("#c9b17d")).toBe("#0b0e17");
		expect(getSwatchTextColor("#3d4f6d")).toBe("#ffffff");
	});

	it("picks the first unused palette colour, then cycles", () => {
		expect(pickNextPaletteColor([{ color: MAP_COLOR_PALETTE[0].value }])).toBe(
			MAP_COLOR_PALETTE[1].value,
		);
		expect(pickNextPaletteColor([{ color: "#123456" }])).toBe(
			MAP_COLOR_PALETTE[0].value,
		);
		expect(
			pickNextPaletteColor(
				MAP_COLOR_PALETTE.map((entry) => ({ color: entry.value })),
			),
		).toBe(MAP_COLOR_PALETTE[0].value);
	});
});
