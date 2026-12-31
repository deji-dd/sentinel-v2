import { describe, expect, it } from "bun:test";

import { parseTornTerritoryColors } from "./torn-territory-colors";

describe("parseTornTerritoryColors", () => {
	it("maps territory labels to their Torn fill colour", () => {
		const colors = parseTornTerritoryColors(
			[
				"<svg>",
				'<path class="shape territory war" fill="#E48C1B" aria-label="ABC"></path>',
				'<path class="shape territory" fill="#0492c2" aria-label="DEF"></path>',
				'<path class="shape highlightBank" fill="#FFCC00" aria-label="Bank"></path>',
				'<path class="shape territory radio-active" fill="url(#hazard_stripes_4)" aria-label="GHI"></path>',
				"</svg>",
			].join(""),
		);

		expect(colors).toEqual({ ABC: "#e48c1b", DEF: "#0492c2" });
	});
});
