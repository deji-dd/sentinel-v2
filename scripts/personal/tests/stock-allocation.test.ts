import { describe, expect, test } from "bun:test";

import {
	bestBbOption,
	fundComparison,
	nextBbBlocks,
	rankStockAllocations,
} from "../src/lib/stock-allocation";
import type { CapitalPublicOverview, StockBlock } from "../src/types";

function block(
	stockId: number,
	increment: number,
	overrides: Partial<StockBlock> = {},
): StockBlock {
	return {
		stockId,
		name: `Stock ${stockId}`,
		acronym: `S${stockId}`,
		increment,
		shares: 1_000_000,
		blockShares: 1_000_000,
		price: 1,
		cost: 1_000_000,
		frequencyDays: 31,
		payoutValue: 50_000,
		payoutLabel: "$50,000",
		annualIncome: 588_709,
		dividendYieldPct: 58.8,
		sharesHeld: 0,
		progressPct: 0,
		sharesRemaining: 1_000_000,
		costRemaining: 1_000_000,
		nextToBuyYieldPct: 58.8,
		held: false,
		capped: false,
		passive: false,
		benefit: {
			kind: "cash",
			description: "$50,000",
			passive: false,
			frequencyDays: 31,
			requirementShares: 1_000_000,
			increments: 1,
			source: "catalog",
			maxIncrements: null,
			valuation: {
				kind: "cash",
				priced: true,
				valuePerCycle: 50_000,
				cashPerCycle: 50_000,
			},
		},
		...overrides,
	};
}

function fund(overrides: {
	cagrPct?: number | null;
	daysRunning?: number | null;
}): CapitalPublicOverview {
	const now = new Date().toISOString();
	return {
		success: true,
		summary: {
			book: "live",
			displayName: "Blasted Stocks",
			asOfIso: now,
			inceptionIso: now,
			daysRunning:
				overrides.daysRunning === undefined ? 45 : overrides.daysRunning,
			aum: "0",
			positionsValue: "0",
			navPerUnit: "1.000000",
			unitsOutstanding: "0",
			investedCapital: "0",
			cash: "0",
			totalReturnPct: 0,
			sinceInceptionReturnPct: 0,
			cagrSinceInceptionPct:
				overrides.cagrPct === undefined ? 10 : overrides.cagrPct,
			maxDrawdownPct: 0.5,
			sharpeSinceInception: 3,
			calmarSinceInception: 20,
			cumulativePayouts: "0",
			cumulativeFees: "0",
			investorCount: 1,
			openIssueCount: 0,
		},
		flags: {
			showAum: false,
			showTrades: true,
			showHoldings: false,
			showFees: false,
			showDollarFigures: false,
			positionDelayHours: 24,
		},
		performance: [],
		holdings: [],
		closedPositions: [],
		investors: [],
		trades: [],
		tradesTotal: 0,
		feeSchedule: [],
		warnings: [],
	};
}

describe("nextBbBlocks", () => {
	test("picks the lowest unheld increment regardless of input order", () => {
		const blocks = [
			block(1, 3),
			block(2, 2),
			block(1, 1, { held: true }),
			block(2, 1),
			block(1, 2),
		];

		const next = nextBbBlocks(blocks);
		expect(next.map((row) => `${row.stockId}:${row.increment}`).sort()).toEqual(
			["1:2", "2:1"],
		);
	});

	test("leaves the input array untouched", () => {
		const blocks = [block(1, 2), block(1, 1)];
		const copy = [...blocks];
		nextBbBlocks(blocks);
		expect(blocks).toEqual(copy);
	});
});

describe("fundComparison", () => {
	test("flags a track record shorter than the shared threshold", () => {
		expect(fundComparison(fund({ daysRunning: 29 })).shortTrackRecord).toBe(
			true,
		);
		expect(fundComparison(fund({ daysRunning: 30 })).shortTrackRecord).toBe(
			false,
		);
	});

	test("does not invent a short-record warning when the age is unknown", () => {
		const comparison = fundComparison(fund({ daysRunning: null }));
		expect(comparison.shortTrackRecord).toBe(false);
		expect(comparison.daysRunning).toBeNull();
	});
});

describe("rankStockAllocations", () => {
	test("ranks the best next BB from each stock against the fund CAGR", () => {
		const blocks = [
			block(1, 1, {
				acronym: "AAA",
				nextToBuyYieldPct: 15,
				costRemaining: 5_000,
			}),
			block(1, 2, { acronym: "AAA", nextToBuyYieldPct: 99 }),
			block(2, 1, { acronym: "BBB", nextToBuyYieldPct: 8 }),
			block(3, 1, { acronym: "PPP", passive: true, nextToBuyYieldPct: 80 }),
			block(4, 1, { acronym: "CCC", capped: true, nextToBuyYieldPct: 90 }),
			block(5, 1, { acronym: "UUU", nextToBuyYieldPct: null }),
		];

		const ranked = rankStockAllocations(blocks, fund({ cagrPct: 10 }));
		expect(ranked.map((row) => [row.kind, row.acronym, row.rank])).toEqual([
			["bb", "AAA", 1],
			["fund", "FUND", 2],
			["bb", "BBB", 3],
		]);

		const top = ranked[0];
		expect(top?.returnVsFundPts).toBeCloseTo(5);
		expect(top?.beatsFund).toBe(true);
		expect(top?.costToComplete).toBe(5_000);
		expect(top?.block?.increment).toBe(1);

		const fundRow = ranked[1];
		expect(fundRow?.returnVsFundPts).toBeNull();
		expect(fundRow?.beatsFund).toBeNull();
		expect(fundRow?.costToComplete).toBeNull();

		const belowFund = ranked[2];
		expect(belowFund?.returnVsFundPts).toBeCloseTo(-2);
		expect(belowFund?.beatsFund).toBe(false);
	});

	test("keeps the fund row unranked when its CAGR is unavailable", () => {
		const ranked = rankStockAllocations(
			[block(1, 1, { acronym: "AAA", nextToBuyYieldPct: 12 })],
			fund({ cagrPct: null, daysRunning: 10 }),
		);
		expect(ranked.map((row) => [row.acronym, row.rank])).toEqual([
			["AAA", 1],
			["FUND", null],
		]);
		expect(ranked[0]?.returnVsFundPts).toBeNull();
		expect(ranked[1]?.shortTrackRecord).toBe(true);
	});

	test("still shows the fund row, unranked, when its overview failed to load", () => {
		const ranked = rankStockAllocations(
			[block(1, 1, { acronym: "AAA", nextToBuyYieldPct: 12 })],
			null,
		);
		const fundRow = ranked.find((row) => row.kind === "fund");
		expect(fundRow?.annualReturnPct).toBeNull();
		expect(fundRow?.rank).toBeNull();
		expect(bestBbOption(ranked)?.acronym).toBe("AAA");
	});

	test("breaks a return tie deterministically with the fund first", () => {
		const ranked = rankStockAllocations(
			[block(1, 1, { acronym: "AAA", nextToBuyYieldPct: 10 })],
			fund({ cagrPct: 10 }),
		);
		expect(ranked.map((row) => row.acronym)).toEqual(["FUND", "AAA"]);
		expect(ranked[1]?.returnVsFundPts).toBe(0);
		expect(ranked[1]?.beatsFund).toBe(false);
	});

	test("bestBbOption ignores the fund and returns the top eligible block", () => {
		const ranked = rankStockAllocations(
			[
				block(1, 1, { acronym: "AAA", nextToBuyYieldPct: 9 }),
				block(2, 1, { acronym: "BBB", nextToBuyYieldPct: 14 }),
			],
			fund({ cagrPct: 20 }),
		);
		expect(ranked[0]?.acronym).toBe("FUND");
		expect(bestBbOption(ranked)?.acronym).toBe("BBB");
		expect(bestBbOption(ranked)?.rank).toBe(2);
	});
});
