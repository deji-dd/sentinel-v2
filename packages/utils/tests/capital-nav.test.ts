import { describe, expect, test } from "bun:test";

import {
	formatMoney,
	formatUnits,
	parseMoney,
	parseUnits,
} from "../src/capital-money";
import {
	computeDeposit,
	computeInvestorMetrics,
	computeNav,
	computePayout,
	computeWithdrawal,
	computeXirr,
	xirrCashFlows,
} from "../src/capital-nav";

describe("capital NAV", () => {
	test("marks cash and positions to market", () => {
		const nav = computeNav({
			cash: "150000000000",
			units: "1000000000",
			positions: [{ shares: 1_000_000, price: "100" }],
		});
		expect(formatMoney(nav.positionsValue)).toBe("100000000");
		expect(formatMoney(nav.totalValue)).toBe("150100000000");
		expect(formatMoney(nav.navPerUnit)).toBe("150.1");
	});

	test("issues units at NAV", () => {
		const deposit = computeDeposit(parseMoney("1000"), parseMoney("2"));
		expect(formatUnits(deposit.unitsIssued)).toBe("500");
		expect(formatMoney(deposit.highWaterNav)).toBe("2");
	});

	test("pays the NAV gain above the high-water mark", () => {
		const payout = computePayout({
			navPerUnit: parseMoney("1.1"),
			units: 1_000_000n,
			highWaterNav: parseMoney("1"),
			feeBps: 2500,
		});
		expect(formatMoney(payout.available)).toBe("0.1");
		expect(formatMoney(payout.fee)).toBe("0.025");
		expect(formatMoney(payout.net)).toBe("0.075");
		expect(formatMoney(payout.settledHighWaterNav)).toBe("1.1");
		expect(payout.shouldPay).toBe(true);
	});

	test("does not pay or advance the HWM below it", () => {
		const payout = computePayout({
			navPerUnit: parseMoney("0.9"),
			units: 1_000_000n,
			highWaterNav: parseMoney("1"),
			feeBps: 2500,
		});
		expect(payout.shouldPay).toBe(false);
		expect(formatMoney(payout.available)).toBe("0");
		expect(formatMoney(payout.settledHighWaterNav)).toBe("1");
	});

	test("quotes a profitable withdrawal with performance and exit fees", () => {
		const quote = computeWithdrawal({
			navPerUnit: parseMoney("1.2"),
			units: 1_000_000_000_000n,
			principal: parseMoney("1000000"),
			requestedAmount: null,
			performanceFeeEnabled: true,
			feeBps: 2500,
			exitFeeBps: 50,
		});
		expect(formatMoney(quote.grossValue)).toBe("1200000");
		expect(formatMoney(quote.principalBasis)).toBe("1000000");
		expect(formatMoney(quote.profit)).toBe("200000");
		expect(formatMoney(quote.loss)).toBe("0");
		expect(formatMoney(quote.performanceFee)).toBe("50000");
		expect(formatMoney(quote.exitFee)).toBe("6000");
		expect(formatMoney(quote.net)).toBe("1144000");
	});

	test("rounds the cash net down to whole dollars and keeps the remainder", () => {
		const quote = computeWithdrawal({
			navPerUnit: parseMoney("1.1"),
			units: 1_000_000_000_000n,
			principal: parseMoney("1000000"),
			requestedAmount: "500000",
			performanceFeeEnabled: true,
			feeBps: 500,
			exitFeeBps: 100,
		});
		expect(formatMoney(quote.grossValue)).toBe("500000");
		expect(formatMoney(quote.performanceFee)).toBe("2272.72727275");
		expect(formatMoney(quote.exitFee)).toBe("5000");
		expect(formatMoney(quote.rounding)).toBe("0.27272725");
		expect(formatMoney(quote.net)).toBe("492727");
		expect(
			quote.net + quote.performanceFee + quote.exitFee + quote.rounding,
		).toBe(quote.grossValue);
	});

	test("waives the performance fee on a loss", () => {
		const quote = computeWithdrawal({
			navPerUnit: parseMoney("0.9"),
			units: 1_000_000_000_000n,
			principal: parseMoney("1000000"),
			requestedAmount: null,
			performanceFeeEnabled: true,
			feeBps: 2500,
			exitFeeBps: 0,
		});
		expect(formatMoney(quote.grossValue)).toBe("900000");
		expect(formatMoney(quote.loss)).toBe("100000");
		expect(formatMoney(quote.performanceFee)).toBe("0");
		expect(formatMoney(quote.net)).toBe("900000");
	});

	test("computes the simple annualization and investor value", () => {
		const metrics = computeInvestorMetrics({
			principal: parseMoney("1000000"),
			units: 1_000_000_000_000n,
			navPerUnit: parseMoney("1.1"),
			cumulativePayouts: parseMoney("50000"),
			cumulativeFees: parseMoney("12500"),
			openedAt: new Date("2025-01-01T00:00:00Z"),
			now: new Date("2026-01-01T00:00:00Z"),
			cashFlows: [
				{ at: new Date("2025-01-01T00:00:00Z"), amount: -1_000_000 },
				{ at: new Date("2025-07-01T00:00:00Z"), amount: 50_000 },
				{ at: new Date("2026-01-01T00:00:00Z"), amount: 1_100_000 },
			],
		});
		expect(formatMoney(metrics.currentValue)).toBe("1100000");
		expect(formatMoney(metrics.totalProfit)).toBe("150000");
		expect(metrics.daysInvested).toBe(365);
		expect(metrics.simpleAnnualizedPct).toBeCloseTo(15, 2);
		expect(metrics.xirrPct).not.toBeNull();
	});

	test("allocates lot values by ownership share so investors reconcile to NAV", () => {
		const fundValue = parseMoney("19304783168.53");
		const fundUnits = parseUnits("19198090692.124105");
		const operatorUnits = parseUnits("1000000000");
		const factionUnits = (fundUnits - operatorUnits) as typeof fundUnits;
		const common = {
			navPerUnit: parseMoney("1.005557"),
			fundValue,
			fundUnits,
			cumulativePayouts: parseMoney("0"),
			cumulativeFees: parseMoney("0"),
			openedAt: new Date("2026-12-07T17:14:04Z"),
			now: new Date("2026-12-18T01:07:00Z"),
		};
		const operator = computeInvestorMetrics({
			...common,
			principal: parseMoney("1000000000"),
			units: operatorUnits,
		});
		const faction = computeInvestorMetrics({
			...common,
			principal: parseMoney("18300000000"),
			units: factionUnits,
		});
		expect(operator.currentValue + faction.currentValue).toBe(fundValue);
		expect(operator.totalProfit + faction.totalProfit).toBe(
			fundValue - parseMoney("19300000000"),
		);
	});

	test("XIRR solves a simple one-year 10% return", () => {
		const xirr = computeXirr([
			{ at: new Date("2025-01-01T00:00:00Z"), amount: -1000 },
			{ at: new Date("2026-01-01T00:00:00Z"), amount: 1100 },
		]);
		expect(xirr).not.toBeNull();
		expect(xirr ?? 0).toBeCloseTo(10, 1);
	});

	test("builds XIRR flows from external ledger rows only", () => {
		const openedAt = new Date("2025-01-01T00:00:00Z");
		const paidAt = new Date("2025-06-01T00:00:00Z");
		const now = new Date("2026-01-01T00:00:00Z");
		const flows = xirrCashFlows({
			rows: [
				// A deposit is money in, so it is negative for the investor.
				{ type: "deposit", amount: parseMoney("1000"), occurredAt: openedAt },
				// A cash payout is money out, so it is positive.
				{ type: "payout", amount: parseMoney("-100"), occurredAt: paidAt },
				// Reinvestments and fees are internal transfers.
				{ type: "reinvest", amount: 0n, occurredAt: paidAt },
				{ type: "fee", amount: parseMoney("-10"), occurredAt: paidAt },
			],
			terminalValue: parseMoney("1100"),
			now,
		});
		expect(flows).toHaveLength(3);
		expect(flows[0]).toEqual({ at: openedAt, amount: -1000 });
		expect(flows[1]).toEqual({ at: paidAt, amount: 100 });
		expect(flows[2]).toEqual({ at: now, amount: 1100 });
	});
});
