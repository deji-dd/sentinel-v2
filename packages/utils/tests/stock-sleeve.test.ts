import { describe, expect, test } from "bun:test";

import type { StockEvent, StockHoldingInput } from "../src/stock-portfolio";
import { separatePersonalStockSleeve } from "../src/stock-sleeve";

function holding(stockId: number, shares: number): StockHoldingInput {
	return { stockId, shares, transactions: [], bonus: {}, updatedAt: null };
}

function buy(
	stockId: number,
	logId: string,
	shares: number,
	timestamp = 1,
): StockEvent {
	return {
		kind: "buy",
		stockId,
		timestamp,
		logId,
		shares,
		worth: shares * 10,
		price: 10,
	};
}

function sell(
	stockId: number,
	logId: string,
	shares: number,
	timestamp = 2,
): StockEvent {
	return {
		kind: "sell",
		stockId,
		timestamp,
		logId,
		shares,
		worth: shares * 10,
		price: 10,
		fees: 0,
		profit: 0,
	};
}

describe("separatePersonalStockSleeve", () => {
	test("subtracts fund shares and drops positions the fund fully holds", () => {
		const result = separatePersonalStockSleeve({
			positions: [holding(1, 100), holding(2, 50)],
			events: [],
			recordedDividendValues: new Map(),
			fundPositions: [
				{ stockId: 1, shares: 40 },
				{ stockId: 2, shares: 50 },
			],
			fundSourceLogIds: new Set(),
		});

		expect(
			result.positions.map((position) => [position.stockId, position.shares]),
		).toEqual([[1, 60]]);
	});

	test("drops the stock fills the fund book matched", () => {
		const result = separatePersonalStockSleeve({
			positions: [holding(1, 100)],
			events: [
				buy(1, "personal-buy", 60),
				buy(1, "fund-buy", 40),
				sell(1, "fund-sell", 40),
			],
			recordedDividendValues: new Map(),
			fundPositions: [{ stockId: 1, shares: 60 }],
			fundSourceLogIds: new Set(["fund-buy", "fund-sell"]),
		});

		expect(result.events.map((event) => event.logId)).toEqual(["personal-buy"]);
	});

	test("rescales split totals and dividends to the personal share fraction", () => {
		const result = separatePersonalStockSleeve({
			positions: [holding(1, 200)],
			events: [
				buy(1, "personal-buy", 60, 1),
				buy(1, "fund-buy", 40, 1),
				{
					kind: "split",
					stockId: 1,
					timestamp: 2,
					logId: "split",
					shares: 200,
				},
				{
					kind: "dividend",
					stockId: 1,
					timestamp: 3,
					logId: "dividend",
					payment: { kind: "cash", amount: 200 },
				},
			],
			recordedDividendValues: new Map([["dividend", 500]]),
			fundPositions: [{ stockId: 1, shares: 80 }],
			fundSourceLogIds: new Set(["fund-buy"]),
		});

		const split = result.events.find((event) => event.kind === "split");
		expect(split && split.kind === "split" ? split.shares : null).toBe(120);
		const dividend = result.events.find((event) => event.kind === "dividend");
		expect(dividend?.payment).toEqual({ kind: "cash", amount: 120 });
		expect(result.recordedDividendValues.get("dividend")).toBe(300);
	});

	test("leaves a personal-only stock untouched", () => {
		const events = [buy(1, "personal-buy", 60)];
		const result = separatePersonalStockSleeve({
			positions: [holding(1, 60)],
			events,
			recordedDividendValues: new Map(),
			fundPositions: [],
			fundSourceLogIds: new Set(),
		});
		expect(result.positions[0]?.shares).toBe(60);
		expect(result.events).toEqual(events);
	});
});
