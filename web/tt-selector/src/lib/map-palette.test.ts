import { describe, expect, it } from "bun:test";

import {
	getMapColor,
	getSwatchTextColor,
	MAP_COLOR_PALETTE,
	muteMapColor,
	pickNextPaletteColor,
} from "./map-palette";

describe("map palette", () => {
	it("ships a sizeable set of unique, valid, low-chroma colours", () => {
		const values = MAP_COLOR_PALETTE.map((entry) => entry.value);
		expect(new Set(values).size).toBe(values.length);
		expect(values.length).toBeGreaterThanOrEqual(10);

		for (const value of values) {
			expect(value).toMatch(/^#[0-9a-f]{6}$/);
			const [red, green, blue] = [1, 3, 5].map((offset) =>
				Number.parseInt(value.slice(offset, offset + 2), 16),
			) as [number, number, number];
			const max = Math.max(red, green, blue);
			const min = Math.min(red, green, blue);
			const lightness = (max + min) / 510;
			const saturation =
				max === min ? 0 : (max - min) / (1 - Math.abs(2 * lightness - 1)) / 255;
			expect(saturation).toBeLessThanOrEqual(0.42);
		}
	});

	it("mutes loud legacy colours while leaving calm colours alone", () => {
		expect(muteMapColor("#ef4444")).toBe("#c46f6f");
		expect(muteMapColor("#3B82F6")).toBe("#6d8ec4");
		expect(muteMapColor(MAP_COLOR_PALETTE[0].value)).toBe(
			MAP_COLOR_PALETTE[0].value,
		);
		expect(muteMapColor("not-a-colour")).toBe("not-a-colour");
	});

	it("can show the original colour or the muted rendering", () => {
		expect(getMapColor("#ef4444", false)).toBe("#ef4444");
		expect(getMapColor("#ef4444", true)).toBe("#c46f6f");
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
