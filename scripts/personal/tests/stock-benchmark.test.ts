import { describe, expect, test } from "bun:test";

import {
	buildFundDecisions,
	effectiveAnnualYieldPct,
	effectiveYieldEdgePts,
	fundHurdleFrom,
	simpleYieldForEffectivePct,
	THIN_EDGE_PTS,
} from "../src/lib/stock-benchmark";
import type {
	BlastedStocksFund,
	StockBlock,
	StockPortfolioResponse,
} from "../src/types";

const FUND: BlastedStocksFund = {
	success: true,
	cagrPct: 28.602139767039027,
	daysRunning: 15,
	feeSchedule: [
		{ frequency: "daily", feeBps: 2500 },
		{ frequency: "weekly", feeBps: 1500 },
		{ frequency: "monthly", feeBps: 500 },
	],
	withdrawalPerformanceFeeBps: 1000,
	withdrawalExitFeeBps: 0,
};

function block(input: {
	stockId: number;
	acronym: string;
	held: boolean;
	cost: number;
	annualIncome: number;
	frequencyDays: number;
	kind?: StockBlock["benefit"]["valuation"]["kind"];
	nextToBuyYieldPct?: number | null;
}): StockBlock {
	const simple = (input.annualIncome / input.cost) * 100;
	return {
		stockId: input.stockId,
		name: input.acronym,
		acronym: input.acronym,
		increment: input.held ? 1 : 2,
		shares: 1,
		blockShares: 1,
		price: 1,
		cost: input.cost,
		frequencyDays: input.frequencyDays,
		payoutValue: input.annualIncome / (365 / input.frequencyDays),
		payoutLabel: "test payout",
		annualIncome: input.annualIncome,
		dividendYieldPct: simple,
		sharesHeld: 0,
		progressPct: 0,
		sharesRemaining: 1,
		costRemaining: input.cost,
		nextToBuyYieldPct: input.nextToBuyYieldPct ?? null,
		held: input.held,
		capped: false,
		passive: false,
		benefit: {
			kind: input.kind ?? "cash",
			passive: false,
			frequencyDays: input.frequencyDays,
			requirementShares: 1,
			description: "test",
			increments: input.held ? 1 : 0,
			source: "catalog",
			valuation: {
				kind: input.kind ?? "cash",
				valuePerCycle: 0,
				priced: true,
			},
			maxIncrements: null,
		},
	} as StockBlock;
}

function portfolio(
	blocks: StockBlock[],
	marketValue: number,
): StockPortfolioResponse {
	return {
		success: true,
		asOfIso: "",
		positionAsOfIso: null,
		pricesAsOfIso: null,
		pointsPrice: 0,
		totals: { marketValue } as StockPortfolioResponse["totals"],
		holdings: [],
		blocks,
		warnings: [],
	};
}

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
	test("nets the gross CAGR with the cheapest scheduled payout fee", () => {
		const hurdle = fundHurdleFrom(FUND);
		expect(hurdle).not.toBeNull();
		expect(hurdle?.feeFrequency).toBe("monthly");
		expect(hurdle?.feeBps).toBe(500);
		expect(hurdle?.netCagrPct).toBeCloseTo(27.0105613, 6);
		expect(hurdle?.daysRunning).toBe(15);
	});

	test("returns null when the CAGR or fee schedule is unavailable", () => {
		expect(fundHurdleFrom(null)).toBeNull();
		expect(fundHurdleFrom({ ...FUND, cagrPct: null })).toBeNull();
		expect(fundHurdleFrom({ ...FUND, feeSchedule: [] })).toBeNull();
	});

	test("a positive edge means the BB effective yield clears the net fund hurdle", () => {
		const hurdle = fundHurdleFrom(FUND);
		expect(hurdle).not.toBeNull();
		if (!hurdle) return;
		expect(effectiveYieldEdgePts(26.608347, 31, hurdle)).toBeCloseTo(3.09, 2);
		expect(effectiveYieldEdgePts(20, 7, hurdle)).toBeCloseTo(-4.92, 2);
		expect(effectiveYieldEdgePts(null, 7, hurdle)).toBeNull();
	});
});

describe("buildFundDecisions", () => {
	const heldWide = block({
		stockId: 1,
		acronym: "WIDE",
		held: true,
		cost: 1000,
		annualIncome: 300,
		frequencyDays: 365,
	});
	const heldThin = block({
		stockId: 2,
		acronym: "THIN",
		held: true,
		cost: 500,
		annualIncome: 150,
		frequencyDays: 365,
		kind: "item",
	});
	const heldSell = block({
		stockId: 3,
		acronym: "SELL",
		held: true,
		cost: 500,
		annualIncome: 100,
		frequencyDays: 7,
	});
	const nextBuy = block({
		stockId: 4,
		acronym: "BUY",
		held: false,
		cost: 1000,
		annualIncome: 250,
		frequencyDays: 7,
		nextToBuyYieldPct: 25,
	});
	const nextSkip = block({
		stockId: 5,
		acronym: "SKIP",
		held: false,
		cost: 1000,
		annualIncome: 100,
		frequencyDays: 365,
		nextToBuyYieldPct: 10,
	});
	const laterBlock = block({
		stockId: 6,
		acronym: "LATER",
		held: false,
		cost: 1000,
		annualIncome: 500,
		frequencyDays: 365,
		nextToBuyYieldPct: null,
	});
	const decisions = buildFundDecisions(
		portfolio(
			[heldWide, heldThin, heldSell, nextBuy, nextSkip, laterBlock],
			2000,
		),
		FUND,
	);

	test("builds one decision per held increment and per actionable next block", () => {
		expect(decisions).not.toBeNull();
		expect(decisions?.held.map((row) => row.acronym)).toEqual([
			"SELL",
			"WIDE",
			"THIN",
		]);
		expect(decisions?.next.map((row) => row.acronym)).toEqual(["BUY", "SKIP"]);
		expect(decisions?.held.find((row) => row.acronym === "SELL")?.verdict).toBe(
			"sell",
		);
		expect(decisions?.held.find((row) => row.acronym === "WIDE")?.verdict).toBe(
			"hold",
		);
		expect(decisions?.next.find((row) => row.acronym === "BUY")?.verdict).toBe(
			"buy",
		);
		expect(decisions?.next.find((row) => row.acronym === "SKIP")?.verdict).toBe(
			"skip",
		);
	});

	test("marks a 30% annual block against the 27.01% hurdle as thin", () => {
		const wide = decisions?.held.find((row) => row.acronym === "WIDE");
		expect(wide?.edgePts).toBeCloseTo(2.989, 2);
		expect(wide?.isThin).toBe(true);
		expect(THIN_EDGE_PTS).toBe(3);
	});

	test("compares the whole block cost, not the next-cheque yield", () => {
		const buy = decisions?.next.find((row) => row.acronym === "BUY");
		expect(buy?.capital).toBe(1000);
		expect(buy?.simpleYieldPct).toBe(25);
	});

	test("weights the sell-all test by block value and reports priced coverage", () => {
		const all = decisions?.liquidateAll;
		expect(all?.capital).toBe(2000);
		expect(all?.coveredCapital).toBe(2000);
		expect(all?.coveragePct).toBe(100);
		expect(all?.simpleYieldPct).toBeCloseTo((550 / 2000) * 100, 6);
		const expectedEffective =
			(effectiveAnnualYieldPct(30, 365)! * 1000 +
				effectiveAnnualYieldPct(30, 365)! * 500 +
				effectiveAnnualYieldPct(20, 7)! * 500) /
			2000;
		expect(all?.effectiveYieldPct).toBeCloseTo(expectedEffective, 6);
		expect(all?.verdict).toBe("hold");
	});

	test("flags the share of book value exposed to item-market marks", () => {
		expect(decisions?.itemValueSharePct).toBeCloseTo(25, 6);
		const thin = decisions?.held.find((row) => row.acronym === "THIN");
		expect(thin?.payoutFloorPct).toBeCloseTo(90.03, 1);
		expect(
			decisions?.held.find((row) => row.acronym === "WIDE")?.payoutFloorPct,
		).toBeNull();
	});

	test("returns null without a usable fund hurdle", () => {
		expect(
			buildFundDecisions(portfolio([heldWide], 1000), {
				...FUND,
				cagrPct: null,
			}),
		).toBeNull();
	});

	test("simpleYieldForEffectivePct inverts effectiveAnnualYieldPct", () => {
		const simple = simpleYieldForEffectivePct(27.0105613, 7);
		expect(simple).not.toBeNull();
		if (simple === null) return;
		expect(effectiveAnnualYieldPct(simple, 7)).toBeCloseTo(27.0105613, 6);
	});
});
