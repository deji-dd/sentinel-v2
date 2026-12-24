import { describe, expect, test } from "bun:test";

import {
	effectiveAnnualYieldPct,
	fundHurdleFrom,
} from "../src/lib/stock-benchmark";
import type { BlastedStocksFund } from "../src/types";

const FUND: BlastedStocksFund = {
	success: true,
	cagrPct: 27.0105613,
	daysRunning: 15,
};

describe("effectiveAnnualYieldPct", () => {
	test("compounds a simple yield at its payout frequency", () => {
		expect(effectiveAnnualYieldPct(26, 7)).toBeCloseTo(29.6092447, 6);
		expect(effectiveAnnualYieldPct(24, 31)).toBeCloseTo(26.8184959, 6);
		expect(effectiveAnnualYieldPct(24, 365)).toBeCloseTo(24, 10);
	});

	test("is null when the payout frequency is unknown or the yield is not", () => {
		expect(effectiveAnnualYieldPct(null, 7)).toBeNull();
		expect(effectiveAnnualYieldPct(24, null)).toBeNull();
		expect(effectiveAnnualYieldPct(24, 0)).toBeNull();
		expect(effectiveAnnualYieldPct(Number.NaN, 7)).toBeNull();
	});
});

describe("fundHurdleFrom", () => {
	test("uses the operator's fee-free gross CAGR without a fee haircut", () => {
		const hurdle = fundHurdleFrom(FUND);
		expect(hurdle).not.toBeNull();
		expect(hurdle?.cagrPct).toBeCloseTo(27.0105613, 6);
	});

	test("returns null when the CAGR is unavailable", () => {
		expect(fundHurdleFrom(null)).toBeNull();
		expect(fundHurdleFrom({ ...FUND, cagrPct: null })).toBeNull();
	});

	test("a positive edge means the BB effective yield clears the fund CAGR", () => {
		const hurdle = fundHurdleFrom(FUND);
		expect(hurdle).not.toBeNull();
		if (!hurdle) return;
		const effective = effectiveAnnualYieldPct(26.608347, 31);
		expect(effective).not.toBeNull();
		if (effective === null) return;
		expect(effective - hurdle.cagrPct).toBeCloseTo(3.09, 2);
		expect(effectiveAnnualYieldPct(20, 7)! - hurdle.cagrPct).toBeCloseTo(
			-4.92,
			2,
		);
	});
});
