import { describe, expect, it } from "bun:test";

import { getRacketIconFile } from "./racket-icon";

describe("racket icon resolver", () => {
	it("maps Torn racket names and levels to their city-map icons", () => {
		expect(getRacketIconFile({ name: "Protection Racket II" })).toBe(
			"protection_racket_level_2.png",
		);
		expect(getRacketIconFile({ name: "Drug Lab V", level: 5 })).toBe(
			"drug_lab_level_5.png",
		);
		expect(getRacketIconFile({ name: "Truck Stop I", level: 1 })).toBe(
			"truck_stop_level_1.png",
		);
	});

	it("falls back to the level encoded in the racket name", () => {
		expect(getRacketIconFile({ name: "Money Launderer IV", level: null })).toBe(
			"money_launderer_level_4.png",
		);
	});

	it("returns null for unknown or malformed racket data", () => {
		expect(getRacketIconFile({ name: "Mystery Racket I" })).toBeNull();
		expect(getRacketIconFile({ name: "Drug Lab" })).toBeNull();
		expect(getRacketIconFile({ name: "Drug Lab VI", level: 6 })).toBeNull();
		expect(getRacketIconFile(null)).toBeNull();
	});
});
