import { describe, expect, it } from "bun:test";

import {
	getMapColor,
	getSwatchTextColor,
	MAP_COLOR_PALETTE,
	muteMapColor,
	pickNextPaletteColor,
	upgradeLegacyPaletteColor,
} from "./map-palette";

describe("map palette", () => {
	it("mirrors Torn's 13-colour faction palette", () => {
		const values = MAP_COLOR_PALETTE.map((entry) => entry.value);
		expect(values).toEqual([
			"#0049ff",
			"#f472b6",
			"#00b32a",
			"#ffff00",
			"#00bfbf",
			"#ff00d0",
			"#8000c9",
			"#88ff00",
			"#bd7400",
			"#0084ff",
			"#4f46e5",
			"#e66429",
			"#ef4444",
		]);
	});

	it("can still mute loud colours for the optional planning mode", () => {
		expect(muteMapColor("#ef4444")).toBe("#c46f6f");
		expect(muteMapColor("#3B82F6")).toBe("#6d8ec4");
		expect(muteMapColor(MAP_COLOR_PALETTE[0].value)).toBe("#4a69b5");
		expect(muteMapColor("#7f9fc4")).toBe("#7f9fc4");
		expect(muteMapColor("not-a-colour")).toBe("not-a-colour");
	});

	it("can show the original colour or the muted rendering", () => {
		expect(getMapColor("#ef4444", false)).toBe("#ef4444");
		expect(getMapColor("#ef4444", true)).toBe("#c46f6f");
	});

	it("upgrades legacy palette entries to their nearest Torn hue", () => {
		expect(upgradeLegacyPaletteColor("#7f9fc4")).toBe("#0084ff");
		expect(upgradeLegacyPaletteColor("#b4aa9a")).toBe("#bd7400");
		expect(upgradeLegacyPaletteColor("#123456")).toBe("#123456");
		expect(getMapColor("#7f9fc4", false)).toBe("#0084ff");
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
