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
} from "@sentinel/database";
import * as tornApiModule from "@sentinel/torn-api";
import { formatMoney, moneyFromPriceShares } from "@sentinel/utils";

import { runCapitalEngineCycle } from "../src/handlers/stocks/engine.handler";
import { removeSystemApiKey, seedSystemApiKey } from "./helpers/system-api-key";

const STOCK_ID = 9_300_001;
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
							price: 100,
							cap: 1_000_000,
							shares: 15_000_000,
							investors: 1_000,
						},
					},
				],
			};
		}
		return { stocks: {} };
	}) as never);
});

beforeEach(async () => {
	await updateCapitalConfig(
		"paper",
		{ engineEnabled: true, alertsEnabled: false },
		null,
	);
	await resetCapitalPaperBook("100000", null);
	await seedCandles();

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
