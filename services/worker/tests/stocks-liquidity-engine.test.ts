/**
 * Engine-level liquidity check: an approved redemption larger than the book's
 * cash must make the engine queue a sell order, not just quote a warning.
 *
 * The engine reaches Torn through the shared client, so this test mocks
 * `/torn/stocks` and the per-stock detail call. Everything else (candles,
 * positions, withdrawal rows, order creation) is the real code on the isolated
 * test database.
 */
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";

import {
	and,
	applyCapitalFill,
	capitalDepositStateId,
	capitalInvestments,
	capitalMarketCandles,
	capitalMarketLatest,
	capitalOrders,
	capitalPositions,
	capitalWithdrawalRequests,
	db,
	eq,
	resetCapitalPaperBook,
	setWorkerInitFlag,
	tornStocks,
	updateCapitalConfig,
	withCapitalTransaction,
	WORKER_STATE_IDS,
	workerState,
} from "@sentinel/database";
import * as tornApiModule from "@sentinel/torn-api";
import { formatMoney, moneyFromPriceShares } from "@sentinel/utils";

import {
	clearSlowCandleCache,
	runCapitalEngineCycle,
} from "../src/handlers/stocks/engine.handler";
import { removeSystemApiKey, seedSystemApiKey } from "./helpers/system-api-key";

const STOCK_ID = 9_300_001;
let marketPrice = 100;
let detailHistory: Array<{ timestamp: number; price: number }> = [];
let getSpy: ReturnType<typeof spyOn>;

async function seedCandles(): Promise<void> {
	await db
		.delete(capitalMarketCandles)
		.where(eq(capitalMarketCandles.stockId, STOCK_ID));
	const now = Date.now();
	const rows: Array<typeof capitalMarketCandles.$inferInsert> = [];
	for (let i = 60; i >= 0; i -= 1) {
		const ts = now - i * 86_400_000;
		rows.push({
			stockId: STOCK_ID,
			intervalMinutes: 1_440,
			bucketStart: new Date(ts),
			open: "100",
			high: "101",
			low: "99",
			close: String(100 + Math.sin(i / 4)),
			samples: 1,
			updatedAt: new Date(),
		});
	}
	for (let i = 120; i >= 0; i -= 1) {
		const ts = now - i * 3_600_000;
		rows.push({
			stockId: STOCK_ID,
			intervalMinutes: 60,
			bucketStart: new Date(ts),
			open: "100",
			high: "101",
			low: "99",
			close: String(100 + Math.sin(i / 6)),
			samples: 1,
			updatedAt: new Date(),
		});
	}
	await db.insert(capitalMarketCandles).values(rows);
}

/**
 * 70 days at 100, 19 days at 110, last close 108: the 20-day mean is ~110 and
 * the 50-day mean ~104, so the stock is deeply oversold while the market
 * regime stays on. The live quote is mocked separately at 103 for top-ups.
 */
async function seedTopUpCandles(): Promise<void> {
	const DAY = 86_400_000;
	const now = Date.now();
	const closes: number[] = [];
	for (let i = 0; i < 70; i += 1) closes.push(100);
	for (let i = 0; i < 19; i += 1) closes.push(110);
	closes.push(108);
	await db
		.delete(capitalMarketCandles)
		.where(eq(capitalMarketCandles.stockId, STOCK_ID));
	await db.insert(capitalMarketCandles).values(
		closes.map((close, index) => ({
			stockId: STOCK_ID,
			intervalMinutes: 1_440,
			bucketStart: new Date(now - (closes.length - 1 - index) * DAY),
			open: String(close),
			high: String(close),
			low: String(close),
			close: String(close),
			shares: 1_000_000_000,
			samples: 1,
			updatedAt: new Date(),
		})),
	);
}

async function resetTopUpBook(): Promise<void> {
	await seedTopUpCandles();
	clearSlowCandleCache();
	await resetCapitalPaperBook("1000000000", null);
	marketPrice = 103;
	await withCapitalTransaction("paper", async (tx) => {
		const notional = moneyFromPriceShares(100, 500_000);
		await applyCapitalFill(tx, {
			book: "paper",
			stockId: STOCK_ID,
			side: "buy",
			shares: 500_000,
			price: "100",
			notional: formatMoney(notional),
			fees: "0",
			cashDelta: formatMoney(-notional),
			totalCost: formatMoney(notional),
			source: "paper",
			entry: { price: "100", stopPrice: "95", targetPrice: "120" },
			occurredAt: new Date(Date.now() - 5 * 86_400_000),
		});
	});
}

beforeAll(async () => {
	await seedSystemApiKey();
	await setWorkerInitFlag(WORKER_STATE_IDS.capitalEngine, true);
	await db
		.insert(tornStocks)
		.values({
			id: String(STOCK_ID),
			name: "Liquidity Test Stock",
			acronym: "LTS",
			bonus: { requirement: 0, passive: false },
			createdAt: new Date(),
			updatedAt: new Date(),
		})
		.onConflictDoNothing();

	getSpy = spyOn(tornApiModule.tornApi, "get").mockImplementation((async (
		path: string,
	) => {
		if (path === "/torn/stocks") {
			return {
				stocks: [
					{
						id: STOCK_ID,
						name: "Liquidity Test Stock",
						acronym: "LTS",
						market: {
							price: marketPrice,
							cap: 1_000_000,
							shares: 15_000_000,
							investors: 1_000,
						},
					},
				],
			};
		}
		return {
			stocks: {
				chart: { history: detailHistory, performance: {} },
			},
		};
	}) as never);
});

async function seedWithdrawalBook(): Promise<void> {
	// 900 shares × 100 = 90,000, leaving 10,000 cash; the 90,000 position is
	// worth 90,000 at the mocked mark, so NAV is par.
	await withCapitalTransaction("paper", async (tx) => {
		const notional = moneyFromPriceShares(100, 900);
		await applyCapitalFill(tx, {
			book: "paper",
			stockId: STOCK_ID,
			side: "buy",
			shares: 900,
			price: "100",
			notional: formatMoney(notional),
			fees: "0",
			cashDelta: formatMoney(-notional),
			totalCost: formatMoney(notional),
			source: "paper",
			entry: {
				price: "100",
				stopPrice: "95",
				targetPrice: "110",
			},
			occurredAt: new Date(Date.now() - 5 * 86_400_000),
		});
	});

	const [lot] = await db
		.select()
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, "paper"),
				eq(capitalInvestments.status, "active"),
			),
		)
		.limit(1);
	if (!lot) throw new Error("No paper lot seeded.");

	await db.insert(capitalWithdrawalRequests).values({
		book: "paper",
		investmentId: lot.id,
		investorId: lot.investorId,
		requestedAmount: "50000",
		unitsToRedeem: "50000",
		grossValue: "50000",
		principalBasis: "50000",
		profitAmount: "0",
		lossAmount: "0",
		performanceFee: "0",
		exitFee: "0",
		netAmount: "50000",
		liquidityWarning: "Cash is short; the engine will queue sales.",
		status: "approved",
		referenceCode: "WDR-TEST",
		requestedAt: new Date(),
		quotedAt: new Date(),
		approvedAt: new Date(),
	});
}

beforeEach(async () => {
	await updateCapitalConfig(
		"paper",
		{
			engineEnabled: true,
			alertsEnabled: false,
			paperAutoFill: true,
			signalMode: "reversal",
		},
		null,
	);
	await db
		.delete(capitalWithdrawalRequests)
		.where(eq(capitalWithdrawalRequests.book, "paper"));
	await db
		.delete(workerState)
		.where(eq(workerState.workerId, capitalDepositStateId("paper")));
	await resetCapitalPaperBook("100000", null);
	marketPrice = 100;
	detailHistory = [];
	await seedCandles();
	clearSlowCandleCache();
});

afterAll(async () => {
	getSpy.mockRestore();
	await removeSystemApiKey();
	await resetCapitalPaperBook("1000000", null);
	await db
		.delete(capitalMarketCandles)
		.where(eq(capitalMarketCandles.stockId, STOCK_ID));
	await db
		.delete(capitalMarketLatest)
		.where(eq(capitalMarketLatest.stockId, STOCK_ID));
	await db.delete(tornStocks).where(eq(tornStocks.id, String(STOCK_ID)));
	await updateCapitalConfig(
		"paper",
		{ engineEnabled: true, alertsEnabled: true },
		null,
	);
});

describe("withdrawal liquidity in the engine", () => {
	test("an approved redemption larger than cash queues a liquidity sale", async () => {
		await seedWithdrawalBook();
		const result = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(result.errors).toEqual([]);

		const orders = await db
			.select()
			.from(capitalOrders)
			.where(
				and(eq(capitalOrders.book, "paper"), eq(capitalOrders.side, "sell")),
			);
		const liquidity = orders.find((order) => order.exitReason === "liquidity");
		expect(liquidity).toBeDefined();
		expect(liquidity?.stockId).toBe(STOCK_ID);
		expect(liquidity?.recommendedShares).toBeGreaterThan(0);
		// Paper orders auto-fill; live would leave this as a recommendation for
		// the owner to execute. Either way the order row is the audit trail.
		expect(liquidity?.status).toBe("filled");

		const [position] = await db
			.select()
			.from(capitalPositions)
			.where(
				and(
					eq(capitalPositions.book, "paper"),
					eq(capitalPositions.stockId, STOCK_ID),
				),
			);
		expect(position?.shares).toBeLessThan(900);
		expect(position?.shares).toBe(900 - (liquidity?.recommendedShares ?? 0));
	});
});

describe("top-up lifecycle", () => {
	test("sizes by remaining risk, fills and keeps average-cost P/L correct", async () => {
		await resetTopUpBook();
		const first = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(first.errors).toEqual([]);

		const topUps = (
			await db
				.select()
				.from(capitalOrders)
				.where(
					and(
						eq(capitalOrders.book, "paper"),
						eq(capitalOrders.stockId, STOCK_ID),
						eq(capitalOrders.side, "buy"),
					),
				)
		).filter((order) => order.riskFlags.includes("top_up"));
		expect(topUps).toHaveLength(1);
		expect(topUps[0]?.status).toBe("filled");
		expect(topUps[0]?.filledShares).toBeGreaterThan(0);
		const factors = topUps[0]?.factorSnapshot as {
			topUp?: { targetWeightPct?: number };
		};
		expect(factors.topUp?.targetWeightPct).toBeGreaterThan(20);

		// A second cycle marks the post-fill book. The risk budget is spent, so
		// it must not add another top-up.
		const second = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(second.errors).toEqual([]);
		const [position] = await db
			.select()
			.from(capitalPositions)
			.where(
				and(
					eq(capitalPositions.book, "paper"),
					eq(capitalPositions.stockId, STOCK_ID),
				),
			);
		const topUpShares = topUps[0]?.filledShares ?? 0;
		expect(position?.shares).toBe(500_000 + topUpShares);
		const shares = position?.shares ?? 0;
		const costBasis = Number(position?.costBasis);
		const expectedPct = ((shares * 103 - costBasis) / costBasis) * 100;
		expect(Number(position?.unrealizedPnlPct)).toBeCloseTo(expectedPct, 3);
		expect(Number(position?.unrealizedPnl)).toBeCloseTo(
			shares * 103 - costBasis,
			2,
		);
		const topUpsAfter = (
			await db
				.select()
				.from(capitalOrders)
				.where(
					and(
						eq(capitalOrders.book, "paper"),
						eq(capitalOrders.stockId, STOCK_ID),
						eq(capitalOrders.side, "buy"),
					),
				)
		).filter((order) => order.riskFlags.includes("top_up"));
		expect(topUpsAfter).toHaveLength(1);
	});

	test("cancels an open top-up after the position reaches its target", async () => {
		await resetTopUpBook();
		await updateCapitalConfig("paper", { paperAutoFill: false }, null);
		const first = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(first.errors).toEqual([]);
		const [openTopUp] = await db
			.select()
			.from(capitalOrders)
			.where(
				and(
					eq(capitalOrders.book, "paper"),
					eq(capitalOrders.stockId, STOCK_ID),
					eq(capitalOrders.side, "buy"),
					eq(capitalOrders.status, "recommended"),
				),
			);
		expect(openTopUp).toBeDefined();

		// Simulate the order's target weight being reached while it is still
		// open (e.g. weighted by a deposit or mark move). The next revalidation
		// must cancel it rather than leave a stale top-up alert.
		await db
			.update(capitalPositions)
			.set({ shares: 5_000_000 })
			.where(
				and(
					eq(capitalPositions.book, "paper"),
					eq(capitalPositions.stockId, STOCK_ID),
				),
			);
		const second = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(second.errors).toEqual([]);

		const [after] = await db
			.select()
			.from(capitalOrders)
			.where(eq(capitalOrders.id, openTopUp?.id ?? ""));
		expect(after?.status).toBe("expired");
		const openBuys = await db
			.select()
			.from(capitalOrders)
			.where(
				and(
					eq(capitalOrders.book, "paper"),
					eq(capitalOrders.stockId, STOCK_ID),
					eq(capitalOrders.side, "buy"),
					eq(capitalOrders.status, "recommended"),
				),
			);
		expect(openBuys).toHaveLength(0);
	});

	test("cancels an open top-up when the exit evaluator starts selling", async () => {
		await resetTopUpBook();
		await updateCapitalConfig("paper", { paperAutoFill: false }, null);
		const first = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(first.errors).toEqual([]);

		const [openTopUp] = await db
			.select()
			.from(capitalOrders)
			.where(
				and(
					eq(capitalOrders.book, "paper"),
					eq(capitalOrders.stockId, STOCK_ID),
					eq(capitalOrders.side, "buy"),
					eq(capitalOrders.status, "recommended"),
				),
			);
		expect(openTopUp?.riskFlags).toContain("top_up");

		// Make the same position hit the 20-day time stop at a price inside the
		// top-up's ceiling. Without the exit guard both buy and sell would exist.
		await db
			.update(capitalPositions)
			.set({ openedAt: new Date(Date.now() - 25 * 86_400_000) })
			.where(
				and(
					eq(capitalPositions.book, "paper"),
					eq(capitalPositions.stockId, STOCK_ID),
				),
			);
		marketPrice = 103;
		const second = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "manual",
		});
		expect(second.errors).toEqual([]);

		const topUpAfter = await db
			.select()
			.from(capitalOrders)
			.where(eq(capitalOrders.id, openTopUp?.id ?? ""));
		expect(topUpAfter[0]?.status).toBe("expired");
		const openBuys = await db
			.select()
			.from(capitalOrders)
			.where(
				and(
					eq(capitalOrders.book, "paper"),
					eq(capitalOrders.stockId, STOCK_ID),
					eq(capitalOrders.side, "buy"),
					eq(capitalOrders.status, "recommended"),
				),
			);
		expect(openBuys).toHaveLength(0);
		const sells = await db
			.select()
			.from(capitalOrders)
			.where(
				and(
					eq(capitalOrders.book, "paper"),
					eq(capitalOrders.stockId, STOCK_ID),
					eq(capitalOrders.side, "sell"),
					eq(capitalOrders.status, "recommended"),
				),
			);
		expect(sells.length).toBeGreaterThanOrEqual(1);
	});

	test("restores a missed minute candle from Torn detail history after a restart", async () => {
		const minuteMs = 60_000;
		const nowBucket = Math.floor(Date.now() / minuteMs) * minuteMs;
		const missedAt = nowBucket - 10 * minuteMs;
		const rows: Array<typeof capitalMarketCandles.$inferInsert> = [];
		for (let at = nowBucket - 59 * minuteMs; at < nowBucket; at += minuteMs) {
			if (at === missedAt) continue;
			rows.push({
				stockId: STOCK_ID,
				intervalMinutes: 1,
				bucketStart: new Date(at),
				open: "100",
				high: "100",
				low: "100",
				close: "100",
				shares: 1_000,
				samples: 1,
				updatedAt: new Date(),
			});
		}
		await db.insert(capitalMarketCandles).values(rows);
		detailHistory = [{ timestamp: missedAt / 1000, price: 100 }];

		await runCapitalEngineCycle({ books: ["paper"], trigger: "manual" });

		const restored = await db
			.select()
			.from(capitalMarketCandles)
			.where(
				and(
					eq(capitalMarketCandles.stockId, STOCK_ID),
					eq(capitalMarketCandles.intervalMinutes, 1),
					eq(capitalMarketCandles.bucketStart, new Date(missedAt)),
				),
			);
		expect(restored).toHaveLength(1);
		expect(Number(restored[0]?.close)).toBe(100);
	});
});
