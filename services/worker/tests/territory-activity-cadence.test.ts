import { describe, expect, it } from "bun:test";

import { calculateOptimalCadence } from "../src/handlers/torn/territory-activity.handler";

describe("territory activity dynamic cadence", () => {
	it("keeps the 30 req/min/key pacing for small key pools", () => {
		expect(calculateOptimalCadence(1, 11)).toBe(30);
		expect(calculateOptimalCadence(3, 11)).toBe(7.5);
	});

	it("clamps the minimum cadence to five seconds with an abundance of keys", () => {
		expect(calculateOptimalCadence(30, 11)).toBe(5);
		expect(calculateOptimalCadence(1000, 11)).toBe(5);
		// Prod-shaped pool: raw formula gives ~3.16s at 7 keys — floored to 5s.
		expect(calculateOptimalCadence(7, 11)).toBe(5);
	});
});
