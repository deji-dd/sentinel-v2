import { describe, expect, test } from "bun:test";

import { returnVsFundPts } from "../src/lib/stock-benchmark";

describe("returnVsFundPts", () => {
	test("compares a block's full-block Est. yield with the fund CAGR", () => {
		expect(returnVsFundPts(24, 15)).toBe(9);
		expect(returnVsFundPts(12, 15)).toBe(-3);
		expect(returnVsFundPts(15, 15)).toBe(0);
	});

	test("returns null when either side is unavailable", () => {
		expect(returnVsFundPts(null, 15)).toBeNull();
		expect(returnVsFundPts(24, null)).toBeNull();
		expect(returnVsFundPts(24, undefined)).toBeNull();
		expect(returnVsFundPts(Number.NaN, 15)).toBeNull();
		expect(returnVsFundPts(24, Number.POSITIVE_INFINITY)).toBeNull();
	});

	test("keeps a zero Est. yield as a real number", () => {
		expect(returnVsFundPts(0, 15)).toBe(-15);
	});
});
