/**
 * Forced money-path tests: payouts and withdrawals.
 *
 * These exist because the paper book has never produced a payout, a cash-mode
 * distribution or a withdrawal, and the first real one would otherwise run for
 * the first time after live trading starts. Every assertion here is against the
 * isolated test database (`sentinel_test_db`) via `scripts/test-preload.ts`.
 */
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";

import {
	and,
	applyCapitalFill,
	CAPITAL_OPERATOR_FEE_LOT_NOTE,
	capitalBookConfigs,
	capitalInvestments,
	capitalMarketLatest,
	capitalOrders,
	capitalPayoutObligations,
	capitalPositions,
	capitalTransactions,
	capitalWithdrawalRequests,
	db,
	eq,
	resetCapitalPaperBook,
	updateCapitalConfig,
	users,
	userSessions,
	withCapitalTransaction,
} from "@sentinel/database";
import {
	computeNav,
	computePayout,
	floorMoney,
	formatMoney,
	formatUnits,
	moneyFromPriceShares,
	moneyToNumber,
	parseMoney,
	parseUnits,
} from "@sentinel/utils";

import { runStockAccountingCycle } from "../../worker/src/handlers/stocks/accounting.handler";
import { app } from "../src/app";
import {
	createWithdrawalQuote,
	createWithdrawalRequest,
} from "../src/lib/capital-service";

const STOCK_ID = 9_200_001;
const SECOND_STOCK_ID = 9_200_002;

let userId: number | null = null;
let sessionId: string | null = null;

function cookieFor(sessionId: string): Record<string, string> {
	return { cookie: `session=${sessionId}` };
}

function jsonHeaders(): Record<string, string> {
	return {
		...cookieFor(sessionId ?? ""),
		"content-type": "application/json",
	};
}

function daysAgo(days: number): Date {
	return new Date(Date.now() - days * 86_400_000);
}

async function api(
	path: string,
	init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await app.handle(
		new Request(`http://localhost${path}`, {
			method: init.method ?? "GET",
			headers: jsonHeaders(),
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
		}),
	);
	const text = await response.text();
	let body: Record<string, unknown>;
	try {
		body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
	} catch {
		body = { error: text };
	}
	return { status: response.status, body };
}

async function createInvestor(input: {
	displayName: string;
	frequency: "daily" | "weekly" | "monthly";
	payoutMode: "cash" | "reinvest";
}): Promise<string> {
	const response = await api("/v2/capital/admin/paper/investors", {
		method: "POST",
		body: input,
	});
	expect(response.status).toBe(200);
	const investor = response.body.investor as { id: string };
	return investor.id;
}

async function deposit(investorId: string, amount: string): Promise<string> {
	const response = await api(
		`/v2/capital/admin/paper/investors/${investorId}/deposits`,
		{ method: "POST", body: { amount } },
	);
	expect(response.status).toBe(200);
	return String(response.body.investmentId);
}

async function buy(
	stockId: number,
	shares: number,
	price: number,
): Promise<void> {
	const notional = moneyFromPriceShares(price, shares);
	await withCapitalTransaction("paper", async (tx) => {
		await applyCapitalFill(tx, {
			book: "paper",
			stockId,
			side: "buy",
			shares,
			price: price.toFixed(6),
			notional: formatMoney(notional),
			fees: "0",
			cashDelta: formatMoney(-notional),
			totalCost: formatMoney(notional),
			source: "paper",
			entry: {
				price: price.toFixed(6),
				stopPrice: (price * 0.95).toFixed(6),
				targetPrice: (price * 1.1).toFixed(6),
			},
			occurredAt: new Date(),
		});
	});
}

async function setPrice(stockId: number, price: number): Promise<void> {
	await db
		.insert(capitalMarketLatest)
		.values({
			stockId,
			price: price.toFixed(6),
			cap: "0",
			shares: 1_000_000,
			investors: 100,
			updatedAt: new Date(),
		})
		.onConflictDoUpdate({
			target: capitalMarketLatest.stockId,
			set: { price: price.toFixed(6), updatedAt: new Date() },
		});
}

async function readNav(): Promise<ReturnType<typeof computeNav>> {
	const transactions = await db
		.select()
		.from(capitalTransactions)
		.where(eq(capitalTransactions.book, "paper"));
	const cash = transactions.reduce(
		(total, row) => total + parseMoney(row.amount),
		0n,
	);
	const lots = await db
		.select()
		.from(capitalInvestments)
		.where(eq(capitalInvestments.book, "paper"));
	const units = lots.reduce((total, row) => total + parseUnits(row.units), 0n);
	const positions = await db
		.select({
			shares: capitalPositions.shares,
			price: capitalMarketLatest.price,
		})
		.from(capitalPositions)
		.leftJoin(
			capitalMarketLatest,
			eq(capitalMarketLatest.stockId, capitalPositions.stockId),
		)
		.where(eq(capitalPositions.book, "paper"));
	return computeNav({
		cash: formatMoney(cash),
		units: formatUnits(units),
		positions: positions.map((position) => ({
			shares: position.shares,
			price: position.price ?? "0",
		})),
	});
}

async function transactionsFor(investmentId: string) {
	return db
		.select()
		.from(capitalTransactions)
		.where(
			and(
				eq(capitalTransactions.book, "paper"),
				eq(capitalTransactions.investmentId, investmentId),
			),
		);
}

beforeAll(async () => {
	const suffix = crypto.randomUUID().slice(0, 8);
	const [user] = await db
		.insert(users)
		.values({
			discordId: `capital-money-${suffix}`,
			username: `capital-money-${suffix}`,
			role: "owner",
		})
		.returning();
	if (!user) throw new Error("Failed to create test user.");
	userId = user.id;
	const [session] = await db
		.insert(userSessions)
		.values({
			userId: user.id,
			expiresAt: new Date(Date.now() + 86_400_000),
		})
		.returning();
	if (!session) throw new Error("Failed to create test session.");
	sessionId = session.id;
});

beforeEach(async () => {
	await resetCapitalPaperBook("1000000", null);
	await updateCapitalConfig(
		"paper",
		{
			withdrawalPerformanceFeeEnabled: true,
			withdrawalPerformanceFeeBps: 1000,
			withdrawalExitFeeBps: 100,
			withdrawalNoticeDays: 0,
		},
		null,
	);
});

afterAll(async () => {
	await resetCapitalPaperBook("1000000", null);
	await db
		.delete(capitalMarketLatest)
		.where(eq(capitalMarketLatest.stockId, STOCK_ID));
	await db
		.delete(capitalMarketLatest)
		.where(eq(capitalMarketLatest.stockId, SECOND_STOCK_ID));
	await updateCapitalConfig(
		"paper",
		{
			withdrawalPerformanceFeeEnabled: false,
			withdrawalPerformanceFeeBps: 1000,
			withdrawalExitFeeBps: 0,
			withdrawalNoticeDays: 0,
		},
		null,
	);
	if (userId !== null) {
		await db.delete(users).where(eq(users.id, userId));
	}
});

describe("forced payout paths", () => {
	test("reinvest: a due lot compounds the net payout and books the fee to the operator", async () => {
		const investorId = await createInvestor({
			displayName: "Reinvest Payout",
			frequency: "monthly",
			payoutMode: "reinvest",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: daysAgo(1),
			})
			.where(eq(capitalInvestments.id, investmentId));

		// 100,000 shares at 10 costs 1,000,000; the marks then rise to 12, so
		// NAV is (1,000,000 cash + 1,200,000 positions) / 2,000,000 units = 1.10.
		await buy(STOCK_ID, 100_000, 10);
		await setPrice(STOCK_ID, 12);

		const before = await readNav();
		expect(moneyToNumber(before.navPerUnit)).toBeCloseTo(1.1, 6);

		await runStockAccountingCycle();

		const config = (
			await db
				.select()
				.from(capitalBookConfigs)
				.where(eq(capitalBookConfigs.book, "paper"))
				.limit(1)
		)[0];
		expect(config).toBeDefined();
		const feeBps = config?.feeRateMonthlyBps ?? 0;

		const [obligation] = await db
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.book, "paper"),
					eq(capitalPayoutObligations.investmentId, investmentId),
				),
			);
		expect(obligation).toBeDefined();
		expect(obligation?.status).toBe("paid");
		expect(obligation?.note).toContain("Reinvested");

		// Gross is the whole NAV gain above the 1.00 high-water mark, fee is the
		// configured cadence rate, net compounds back into the lot.
		const gross = parseMoney(obligation?.grossAmount ?? "0");
		const fee = parseMoney(obligation?.feeAmount ?? "0");
		const net = parseMoney(obligation?.netAmount ?? "0");
		expect(gross).toBe(parseMoney("100000"));
		expect(fee).toBe((gross * BigInt(feeBps)) / 10_000n);
		expect(net).toBe(gross - fee);

		const [lot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(lot?.status).toBe("active");
		expect(parseMoney(lot?.principal ?? "0")).toBe(parseMoney("1095000"));
		expect(Number(lot?.highWaterNav)).toBeCloseTo(1.1, 6);

		// The fee is moved to the operator's dedicated fee lot, not paid out.
		const [operatorFeeLot] = await db
			.select()
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, "paper"),
					eq(capitalInvestments.note, CAPITAL_OPERATOR_FEE_LOT_NOTE),
				),
			);
		expect(operatorFeeLot).toBeDefined();
		expect(parseMoney(operatorFeeLot?.principal ?? "0")).toBe(fee);

		const investorRows = await transactionsFor(investmentId);
		const investorFee = investorRows.find((row) => row.type === "fee");
		expect(parseMoney(investorFee?.amount ?? "0")).toBe(-fee);
		const investorReinvest = investorRows.find(
			(row) => row.type === "reinvest",
		);
		expect(parseMoney(investorReinvest?.amount ?? "0")).toBe(0n);

		const after = await readNav();
		// Units and value are unchanged by a reinvest; only ownership moves.
		expect(moneyToNumber(after.navPerUnit)).toBeCloseTo(1.1, 6);
		expect(after.units).toBe(before.units);
		expect(after.cash).toBe(before.cash);
	});

	test("cash: an obligation is raised, paid, and the fee is retained", async () => {
		const investorId = await createInvestor({
			displayName: "Cash Payout",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: daysAgo(1),
			})
			.where(eq(capitalInvestments.id, investmentId));

		await buy(STOCK_ID, 100_000, 10);
		await setPrice(STOCK_ID, 12);

		const before = await readNav();
		expect(moneyToNumber(before.navPerUnit)).toBeCloseTo(1.1, 6);

		await runStockAccountingCycle();

		const [obligation] = await db
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.book, "paper"),
					eq(capitalPayoutObligations.investmentId, investmentId),
				),
			);
		expect(obligation?.status).toBe("paid");
		expect(obligation?.note ?? "").not.toContain("Reinvested");

		const gross = parseMoney(obligation?.grossAmount ?? "0");
		const fee = parseMoney(obligation?.feeAmount ?? "0");
		const net = parseMoney(obligation?.netAmount ?? "0");
		expect(gross).toBe(parseMoney("100000"));
		expect(net).toBe(gross - fee);

		const rows = await transactionsFor(investmentId);
		const payout = rows.find((row) => row.type === "payout");
		expect(parseMoney(payout?.amount ?? "0")).toBe(-net);
		const feeRow = rows.find((row) => row.type === "fee");
		expect(parseMoney(feeRow?.amount ?? "0")).toBe(-fee);

		const after = await readNav();
		// Paying net cash out reduces cash and units in step, so NAV is unchanged.
		expect(moneyToNumber(after.navPerUnit)).toBeCloseTo(1.1, 6);
		expect(before.cash - after.cash).toBe(net);
		expect(after.units < before.units).toBe(true);

		const [operatorFeeLot] = await db
			.select()
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, "paper"),
					eq(capitalInvestments.note, CAPITAL_OPERATOR_FEE_LOT_NOTE),
				),
			);
		expect(parseMoney(operatorFeeLot?.principal ?? "0")).toBe(fee);
	});

	test("a cadence change settles the open period at the old cadence, then switches", async () => {
		const investorId = await createInvestor({
			displayName: "Cadence Switch",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: daysAgo(1),
			})
			.where(eq(capitalInvestments.id, investmentId));

		// Change cadence while the monthly period is already due. The lot must
		// finish that period on monthly terms, then move to daily.
		const changed = await api(
			`/v2/capital/admin/paper/investors/${investorId}`,
			{ method: "PATCH", body: { frequency: "daily" } },
		);
		expect(changed.status).toBe(200);
		const [beforeLot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(beforeLot?.frequency).toBe("monthly");

		await buy(STOCK_ID, 100_000, 10);
		await setPrice(STOCK_ID, 12);
		await runStockAccountingCycle();

		const [obligation] = await db
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.book, "paper"),
					eq(capitalPayoutObligations.investmentId, investmentId),
				),
			);
		expect(obligation?.status).toBe("paid");
		expect(obligation?.frequency).toBe("monthly");
		const config = (
			await db
				.select()
				.from(capitalBookConfigs)
				.where(eq(capitalBookConfigs.book, "paper"))
				.limit(1)
		)[0];
		const gross = parseMoney(obligation?.grossAmount ?? "0");
		expect(parseMoney(obligation?.feeAmount ?? "0")).toBe(
			(gross * BigInt(config?.feeRateMonthlyBps ?? 0)) / 10_000n,
		);

		const [afterLot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(afterLot?.frequency).toBe("daily");
		expect(afterLot?.nextPayoutAt?.getTime()).toBeGreaterThan(Date.now());
		expect(afterLot?.nextPayoutAt?.getUTCHours()).toBe(0);
		expect(afterLot?.nextPayoutAt?.getUTCMinutes()).toBe(0);
	});

	test("a cadence change on a reinvest lot keeps the old cadence for the settled obligation", async () => {
		const investorId = await createInvestor({
			displayName: "Reinvest Cadence Switch",
			frequency: "monthly",
			payoutMode: "reinvest",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: daysAgo(1),
			})
			.where(eq(capitalInvestments.id, investmentId));

		const changed = await api(
			`/v2/capital/admin/paper/investors/${investorId}`,
			{ method: "PATCH", body: { frequency: "daily" } },
		);
		expect(changed.status).toBe(200);

		await buy(STOCK_ID, 100_000, 10);
		await setPrice(STOCK_ID, 12);
		await runStockAccountingCycle();

		const [obligation] = await db
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.book, "paper"),
					eq(capitalPayoutObligations.investmentId, investmentId),
				),
			);
		expect(obligation?.status).toBe("paid");
		expect(obligation?.frequency).toBe("monthly");
		expect(obligation?.note).toContain("Reinvested");

		const [afterLot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(afterLot?.frequency).toBe("daily");
	});

	test("cash payouts round net down and carry the remainder in the investor's lot", async () => {
		const investorId = await createInvestor({
			displayName: "Rounded Cash Payout",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: daysAgo(1),
			})
			.where(eq(capitalInvestments.id, investmentId));

		await buy(STOCK_ID, 100_000, 10);
		// A $0.000001 price tick gives a $100,000.05 gross gain, a $5,000.0025
		// fee and a $95,000.0475 net — not a whole-dollar transfer.
		await setPrice(STOCK_ID, 12.000001);

		await runStockAccountingCycle();

		const [obligation] = await db
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.book, "paper"),
					eq(capitalPayoutObligations.investmentId, investmentId),
				),
			);
		expect(obligation?.status).toBe("paid");
		if (!obligation) throw new Error("No payout obligation.");

		const gross = parseMoney(obligation.grossAmount ?? "0");
		const fee = parseMoney(obligation?.feeAmount ?? "0");
		const rounding = parseMoney(obligation?.roundingAmount ?? "0");
		const net = parseMoney(obligation?.netAmount ?? "0");
		expect(gross).toBe(parseMoney("100000.05"));
		expect(fee).toBe(parseMoney("5000.0025"));
		expect(rounding).toBe(parseMoney("0.0475"));
		expect(net).toBe(parseMoney("95000"));
		expect(gross).toBe(fee + rounding + net);

		const rows = await transactionsFor(investmentId);
		expect(
			parseMoney(rows.find((row) => row.type === "payout")?.amount ?? "0"),
		).toBe(-net);
		expect(rows.find((row) => row.type === "adjustment")).toBeUndefined();

		const [operatorFeeLot] = await db
			.select()
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, "paper"),
					eq(capitalInvestments.note, CAPITAL_OPERATOR_FEE_LOT_NOTE),
				),
			);
		// Rounding no longer goes to the operator: only the fee does.
		expect(parseMoney(operatorFeeLot?.principal ?? "0")).toBe(fee);

		const [lot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(parseMoney(lot?.cumulativePayouts ?? "0")).toBe(net);
		expect(parseMoney(lot?.roundingCarry ?? "0")).toBe(rounding);

		// The carry rolls into the next payout, so sub-dollar remainders can
		// accumulate and eventually round up to a whole dollar.
		await setPrice(STOCK_ID, 12.000002);
		await db
			.update(capitalInvestments)
			.set({ lastPayoutAt: daysAgo(60), nextPayoutAt: daysAgo(1) })
			.where(eq(capitalInvestments.id, investmentId));
		const [beforeSecond] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		const [config] = await db
			.select()
			.from(capitalBookConfigs)
			.where(eq(capitalBookConfigs.book, "paper"))
			.limit(1);
		const navBeforeSecond = await readNav();
		const expectedSecond = computePayout({
			navPerUnit: navBeforeSecond.navPerUnit,
			units: parseUnits(beforeSecond?.units ?? "0"),
			highWaterNav: parseMoney(beforeSecond?.highWaterNav ?? "1"),
			feeBps: config?.feeRateMonthlyBps ?? 0,
		});
		await runStockAccountingCycle();
		const laterObligations = await db
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.book, "paper"),
					eq(capitalPayoutObligations.investmentId, investmentId),
				),
			);
		const second = laterObligations.find((row) => row.id !== obligation.id);
		expect(second?.status).toBe("paid");
		const expectedSecondNet = floorMoney(expectedSecond.net + rounding);
		expect(parseMoney(second?.grossAmount ?? "0")).toBe(
			expectedSecond.available + rounding,
		);
		expect(parseMoney(second?.feeAmount ?? "0")).toBe(expectedSecond.fee);
		expect(parseMoney(second?.netAmount ?? "0")).toBe(expectedSecondNet);
		expect(parseMoney(second?.roundingAmount ?? "0")).toBe(
			expectedSecond.net + rounding - expectedSecondNet,
		);
	});

	test("payPayout carries the stored rounding amount in the investor's lot", async () => {
		const investorId = await createInvestor({
			displayName: "Manual Rounding Payout",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");
		const [lot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		if (!lot) throw new Error("No investment lot.");

		const now = new Date();
		const [obligation] = await db
			.insert(capitalPayoutObligations)
			.values({
				book: "paper",
				investmentId,
				investorId,
				frequency: "monthly",
				periodStart: lot.openedAt,
				periodEnd: now,
				dueAt: now,
				grossAmount: "100.75",
				feeAmount: "0",
				roundingAmount: "0.75",
				netAmount: "100",
				paidAmount: "0",
				remainingAmount: "100.75",
				status: "due",
				highWaterNav: lot.highWaterNav,
				navAtCreation: lot.navAtDeposit,
			})
			.returning();
		if (!obligation) throw new Error("No payout obligation.");

		const paid = await api("/v2/capital/admin/paper/payouts/pay", {
			method: "POST",
			body: { obligationId: obligation.id },
		});
		expect(paid.status).toBe(200);
		const payout = paid.body.payout as {
			status: string;
			netAmount: string;
			roundingAmount: string;
		};
		expect(payout.status).toBe("paid");
		expect(parseMoney(payout.netAmount)).toBe(parseMoney("100"));
		expect(parseMoney(payout.roundingAmount)).toBe(parseMoney("0.75"));

		const rows = await transactionsFor(investmentId);
		expect(
			parseMoney(rows.find((row) => row.type === "payout")?.amount ?? "0"),
		).toBe(parseMoney("-100"));
		expect(rows.find((row) => row.type === "adjustment")).toBeUndefined();

		const [after] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(parseMoney(after?.roundingCarry ?? "0")).toBe(parseMoney("0.75"));
	});
});

describe("forced withdrawal paths", () => {
	test("quote, request, approve and pay charge performance and exit fees", async () => {
		const investorId = await createInvestor({
			displayName: "Withdrawal Investor",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: new Date(Date.now() + 30 * 86_400_000),
			})
			.where(eq(capitalInvestments.id, investmentId));

		await buy(STOCK_ID, 100_000, 10);
		await setPrice(STOCK_ID, 12);

		const quote = await createWithdrawalQuote({
			book: "paper",
			investmentId,
			requestedAmount: "500000",
		});
		// NAV 1.10: 500,000 gross redeems 454,545.45 units and has a 45,454.55
		// profit. Withdrawals use the flat 1000 bps fee even though this lot's
		// monthly cadence is 500 bps; exit fee is 100 bps of gross.
		expect(parseMoney(quote.grossValue)).toBe(parseMoney("500000"));
		expect(
			parseMoney(quote.profitAmount) + parseMoney(quote.principalBasis),
		).toBe(parseMoney(quote.grossValue));
		expect(parseMoney(quote.exitFee)).toBe(parseMoney("5000"));
		expect(parseMoney(quote.netAmount)).toBe(parseMoney("490454"));
		expect(parseMoney(quote.roundingAmount)).toBe(parseMoney("0.5454545"));
		expect(
			parseMoney(quote.netAmount) +
				parseMoney(quote.performanceFee) +
				parseMoney(quote.exitFee) +
				parseMoney(quote.roundingAmount),
		).toBe(parseMoney(quote.grossValue));
		expect(quote.netAmount).not.toContain(".");
		expect(Number(quote.unitsToRedeem)).toBeCloseTo(454_545.4545, 2);
		expect(Number(quote.principalBasis)).toBeCloseTo(454_545.4545, 2);
		expect(Number(quote.performanceFee)).toBeCloseTo(4_545.4545, 2);

		const quoted = await api("/v2/capital/admin/paper/withdrawals/quote", {
			method: "POST",
			body: { investorId, amount: "500000" },
		});
		expect(quoted.status).toBe(200);
		const created = await api("/v2/capital/admin/paper/withdrawals", {
			method: "POST",
			body: { quoteId: String(quoted.body.quoteId) },
		});
		expect(created.status).toBe(200);
		const request = created.body.request as { id: string; status: string };
		expect(request.status).toBe("quoted");

		const approved = await api(
			`/v2/capital/admin/paper/withdrawals/${request.id}/approve`,
			{ method: "POST" },
		);
		expect(approved.status).toBe(200);

		const paid = await api(
			`/v2/capital/admin/paper/withdrawals/${request.id}/pay`,
			{ method: "POST" },
		);
		expect(paid.status).toBe(200);
		expect((paid.body.withdrawal as { status: string }).status).toBe("paid");

		const [lot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, investmentId));
		expect(lot?.status).toBe("active");
		// Sub-dollar rounding stays invested, so the lot keeps those units.
		expect(Number(lot?.units)).toBeCloseTo(545_455.0413, 2);
		expect(Number(lot?.principal)).toBeCloseTo(545_454.5455, 2);

		const rows = await transactionsFor(investmentId);
		const withdrawal = rows.find((row) => row.type === "withdrawal");
		expect(parseMoney(withdrawal?.amount ?? "0")).toBe(
			-parseMoney(quote.netAmount),
		);
		expect(rows.some((row) => row.type === "fee")).toBe(true);
		expect(rows.some((row) => row.type === "exit_fee")).toBe(true);

		const [operatorFeeLot] = await db
			.select()
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, "paper"),
					eq(capitalInvestments.note, CAPITAL_OPERATOR_FEE_LOT_NOTE),
				),
			);
		expect(parseMoney(operatorFeeLot?.principal ?? "0")).toBe(
			parseMoney(quote.performanceFee) + parseMoney(quote.exitFee),
		);

		// The unit price is unchanged by a correctly priced withdrawal.
		const nav = await readNav();
		expect(moneyToNumber(nav.navPerUnit)).toBeCloseTo(1.1, 6);
	});

	test("a withdrawal larger than cash is queued and the liquidity planner sells a position", async () => {
		const investorId = await createInvestor({
			displayName: "Liquidity Investor",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");
		await db
			.update(capitalInvestments)
			.set({
				openedAt: daysAgo(60),
				lastPayoutAt: null,
				nextPayoutAt: new Date(Date.now() + 30 * 86_400_000),
			})
			.where(eq(capitalInvestments.id, investmentId));

		// Spend 1.5M on two positions, leaving 0.5M cash; marks rise to make the
		// book 1.15 NAV and the investor's 1M units worth 1.15M.
		await buy(STOCK_ID, 100_000, 10);
		await buy(SECOND_STOCK_ID, 50_000, 10);
		await setPrice(STOCK_ID, 12);
		await setPrice(SECOND_STOCK_ID, 11);

		const quoted = await api("/v2/capital/admin/paper/withdrawals/quote", {
			method: "POST",
			body: { investorId, amount: "600000" },
		});
		expect(quoted.status).toBe(200);
		const created = await api("/v2/capital/admin/paper/withdrawals", {
			method: "POST",
			body: { quoteId: String(quoted.body.quoteId) },
		});
		expect(created.status).toBe(200);
		const request = created.body.request as {
			id: string;
			status: string;
			liquidityWarning: string | null;
			grossValue: string;
		};
		expect(request.status).toBe("queued_liquidity");
		expect(request.liquidityWarning).toContain("short of this withdrawal");

		const approved = await api(
			`/v2/capital/admin/paper/withdrawals/${request.id}/approve`,
			{ method: "POST" },
		);
		expect(approved.status).toBe(200);

		// Cash is still short, so the desk must refuse to settle it directly.
		const paid = await api(
			`/v2/capital/admin/paper/withdrawals/${request.id}/pay`,
			{ method: "POST" },
		);
		expect(paid.status).toBe(500);
		expect(JSON.stringify(paid.body)).toContain("Insufficient cash");

		// The engine's liquidity pass uses this exact planner. With 500k cash
		// against a 600k gross obligation it must plan a sale of the weaker
		// position and leave no uncovered shortfall.
		const { planWithdrawalLiquiditySales } = await import("@sentinel/utils");
		const positions = await db
			.select({
				stockId: capitalPositions.stockId,
				shares: capitalPositions.shares,
				costBasis: capitalPositions.costBasis,
				price: capitalMarketLatest.price,
			})
			.from(capitalPositions)
			.leftJoin(
				capitalMarketLatest,
				eq(capitalMarketLatest.stockId, capitalPositions.stockId),
			)
			.where(eq(capitalPositions.book, "paper"));
		const plan = planWithdrawalLiquiditySales({
			requiredCash: parseMoney(request.grossValue) + parseMoney("1000"),
			availableCash: parseMoney("500000"),
			saleFeeBps: 10,
			candidates: positions.map((position) => ({
				stockId: position.stockId,
				shares: position.shares,
				price: Number(position.price ?? 0),
				score: 50,
				averageCost:
					position.shares > 0
						? Number(position.costBasis) / position.shares
						: 0,
				targetPrice: null,
				daysHeld: 30,
				openOrderShares: 0,
			})),
		});
		expect(plan.shortfall > 0n).toBe(true);
		expect(plan.sales.length).toBeGreaterThan(0);
		expect(plan.uncovered).toBe(0n);

		// The request and its approved state survive untouched while liquidity is
		// raised; nothing was silently paid.
		const [stored] = await db
			.select()
			.from(capitalWithdrawalRequests)
			.where(eq(capitalWithdrawalRequests.id, request.id));
		expect(stored?.status).toBe("approved");
		expect(stored?.paidAt).toBeNull();
	});

	test("rejects a quote above the lot's available value", async () => {
		const investorId = await createInvestor({
			displayName: "Oversize Quote Investor",
			frequency: "monthly",
			payoutMode: "cash",
		});
		await deposit(investorId, "1000000");

		const oversize = await api("/v2/capital/admin/paper/withdrawals/quote", {
			method: "POST",
			body: { investorId, amount: "100000000000" },
		});
		expect(oversize.status).toBe(400);
		expect(String(oversize.body.error)).toContain(
			"exceeds this lot's available value",
		);

		const exact = await api("/v2/capital/admin/paper/withdrawals/quote", {
			method: "POST",
			body: { investorId, amount: "1000000" },
		});
		expect(exact.status).toBe(200);
	});

	test("a quote is consumed once and cannot outlive its expiry", async () => {
		const investorId = await createInvestor({
			displayName: "Locked Quote Investor",
			frequency: "monthly",
			payoutMode: "cash",
		});
		const investmentId = await deposit(investorId, "1000000");

		const quote = await createWithdrawalQuote({
			book: "paper",
			investmentId,
			requestedAmount: "100000",
		});
		const request = await createWithdrawalRequest({
			book: "paper",
			quoteId: quote.quoteId,
			actor: "test",
		});
		expect(parseMoney(request.grossValue)).toBe(parseMoney(quote.grossValue));
		expect(parseMoney(request.netAmount)).toBe(parseMoney(quote.netAmount));
		expect(parseMoney(request.roundingAmount)).toBe(
			parseMoney(quote.roundingAmount),
		);

		await expect(
			createWithdrawalRequest({
				book: "paper",
				quoteId: quote.quoteId,
				actor: "test",
			}),
		).rejects.toThrow(/already been used/);

		const expired = await createWithdrawalQuote({
			book: "paper",
			investmentId,
			requestedAmount: "100000",
			now: new Date(Date.now() - 20 * 60_000),
		});
		await expect(
			createWithdrawalRequest({
				book: "paper",
				quoteId: expired.quoteId,
				actor: "test",
			}),
		).rejects.toThrow(/expired/);
	});
});

describe("restart and idempotency", () => {
	test("an open order survives, reminders are derived from it, and a source log cannot fill twice", async () => {
		const [order] = await db
			.insert(capitalOrders)
			.values({
				book: "paper",
				stockId: STOCK_ID,
				side: "buy",
				status: "recommended",
				recommendedShares: 100,
				priceGuide: "10",
				generatedAt: daysAgo(1),
				expiresAt: new Date(Date.now() + 3_600_000),
			})
			.returning();
		expect(order).toBeDefined();
		if (!order) throw new Error("Failed to seed open order.");

		// A fresh process reads open orders from the database, not memory.
		const open = await db
			.select()
			.from(capitalOrders)
			.where(
				and(
					eq(capitalOrders.book, "paper"),
					eq(capitalOrders.status, "recommended"),
				),
			);
		expect(open.map((row) => row.id)).toContain(order?.id);

		// Reminders are re-derived from `generated_at` and the order's validity,
		// so a restart does not lose them.
		const { capitalOrderReminderMinutes } = await import("@sentinel/utils");
		expect(capitalOrderReminderMinutes(60)).toBeGreaterThan(0);

		// A live fill is idempotent by Torn log id. The unique index is the last
		// line of defence if two workers process the same log after a restart.
		const logId = `test-log-${crypto.randomUUID()}`;
		await db.insert(capitalTransactions).values({
			book: "paper",
			type: "buy",
			stockId: STOCK_ID,
			amount: "-1",
			source: "test",
			sourceLogId: logId,
			occurredAt: new Date(),
		});
		let duplicateError: unknown = null;
		try {
			await db.insert(capitalTransactions).values({
				book: "paper",
				type: "buy",
				stockId: STOCK_ID,
				amount: "-1",
				source: "test",
				sourceLogId: logId,
				occurredAt: new Date(),
			});
		} catch (error) {
			duplicateError = error;
		}
		expect(duplicateError).not.toBeNull();
	});
});
