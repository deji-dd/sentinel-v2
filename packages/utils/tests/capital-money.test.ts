import { describe, expect, test } from "bun:test";

import {
	addMoney,
	cagrFromParPct,
	floorMoney,
	formatMoney,
	formatNavPerUnit,
	formatScaledDecimal,
	formatUnits,
	formatUsdWithCommas,
	maxDrawdownPct,
	moneyFromPriceShares,
	mulBps,
	mulPct,
	navFromValueUnits,
	navReturnFromParPct,
	parseDecimal,
	parseMoney,
	parseUnits,
	sharpeFromValues,
	unitsForAmount,
	valueOfUnits,
} from "../src/capital-money";

describe("capital money", () => {
	test("parses and formats decimal strings without float drift", () => {
		expect(formatMoney(parseMoney("1.2300"))).toBe("1.23");
		expect(formatMoney(parseMoney("0.1"))).toBe("0.1");
		expect(formatMoney(parseMoney("-12.5"))).toBe("-12.5");
		expect(formatUnits(parseUnits("123.456789"))).toBe("123.456789");
	});

	test("rounds half-up on the last retained digit", () => {
		expect(formatMoney(parseMoney("1.2345678901235"))).toBe("1.234567890124");
		expect(formatMoney(parseMoney("-1.2345678901235"))).toBe("-1.234567890124");
	});

	test("floors money to whole dollars without losing the remainder", () => {
		expect(formatMoney(floorMoney(parseMoney("123.99")))).toBe("123");
		expect(formatMoney(floorMoney(parseMoney("123")))).toBe("123");
		expect(formatMoney(floorMoney(parseMoney("0.99")))).toBe("0");
		expect(formatMoney(floorMoney(parseMoney("-0.01")))).toBe("-1");
	});

	test("formats the unit price at the six-decimal display standard", () => {
		expect(formatNavPerUnit(parseMoney("1.00561422874"))).toBe("1.005614");
		expect(formatNavPerUnit(parseMoney("1"))).toBe("1.000000");
	});

	test("formats alert dollars with commas and two decimals", () => {
		expect(formatUsdWithCommas(parseMoney("1234567.891"))).toBe(
			"$1,234,567.89",
		);
		expect(formatUsdWithCommas(parseMoney("1000000"))).toBe("$1,000,000.00");
		expect(formatUsdWithCommas(parseMoney("-1234.5"))).toBe("-$1,234.50");
		expect(formatUsdWithCommas(parseMoney("-0.001"))).toBe("$0.00");
	});

	test("supports fund-scale values", () => {
		const aum = parseMoney("150000000000");
		expect(formatMoney(aum)).toBe("150000000000");
		expect(formatMoney(addMoney(aum, parseMoney("0.5")))).toBe(
			"150000000000.5",
		);
	});

	test("values a share notional and a unit balance", () => {
		const notional = moneyFromPriceShares("1167.56", 3);
		expect(formatMoney(notional)).toBe("3502.68");

		const oneDollar = parseMoney("1");
		const units = unitsForAmount(oneDollar, oneDollar);
		expect(units).toBe(1_000_000n);
		expect(formatMoney(valueOfUnits(oneDollar, units))).toBe("1");
	});

	test("derives the unit price", () => {
		const nav = navFromValueUnits(parseMoney("150.1"), 1_000_000n);
		expect(formatMoney(nav)).toBe("150.1");
	});

	test("measures return from the $1 par value, not the first snapshot", () => {
		expect(navReturnFromParPct(parseMoney("1"))).toBe(0);
		expect(navReturnFromParPct(parseMoney("0.9998"))).toBeCloseTo(-0.02, 10);
		expect(navReturnFromParPct(parseMoney("1.05"))).toBeCloseTo(5, 10);
	});

	test("compounds the annualized return from par", () => {
		// 10% over one year and 21% over two years are both 10% CAGR.
		expect(cagrFromParPct(parseMoney("1.1"), 365)).toBeCloseTo(10, 6);
		expect(cagrFromParPct(parseMoney("1.21"), 730)).toBeCloseTo(10, 6);
		expect(cagrFromParPct(parseMoney("1"), 100)).toBe(0);
		// Below a day there is nothing to annualize.
		expect(cagrFromParPct(parseMoney("1.1"), 0)).toBeNull();
	});

	test("measures the worst peak-to-trough drawdown", () => {
		// Peak 1.3, trough 0.91: a 30% fall.
		expect(maxDrawdownPct([1, 1.2, 1.08, 1.3, 0.91])).toBeCloseTo(30, 6);
		expect(maxDrawdownPct([1, 1.1])).toBe(0);
		expect(maxDrawdownPct([])).toBeNull();
		// A bad zero/negative row is skipped rather than read as a total loss.
		expect(maxDrawdownPct([1, 0, -1, 0.8])).toBeCloseTo(20, 6);
	});

	test("annualizes the Sharpe ratio of a value series", () => {
		// A steadily rising series has positive mean and non-zero variance.
		expect(sharpeFromValues([1, 1.02, 1.01, 1.05, 1.04])).toBeGreaterThan(0);
		// A flat series has no volatility, so no ratio.
		expect(sharpeFromValues([1, 1, 1])).toBeNull();
		expect(sharpeFromValues([1])).toBeNull();
		// More noise for the same drift lowers the ratio.
		const smooth = sharpeFromValues([1, 1.01, 1.02, 1.03, 1.04]);
		const noisy = sharpeFromValues([1, 1.03, 0.99, 1.05, 1.02]);
		expect(smooth ?? 0).toBeGreaterThan(noisy ?? 0);
	});

	test("applies basis points", () => {
		expect(formatMoney(mulBps(parseMoney("100"), 2500))).toBe("25");
		expect(formatMoney(mulBps(parseMoney("100"), 500))).toBe("5");
	});

	test("does not truncate fractional basis points", () => {
		// 12.5 bps of 100 is 0.125 — truncating to 12 bps would give 0.12.
		expect(formatMoney(mulBps(parseMoney("100"), 12.5))).toBe("0.125");
		expect(formatMoney(mulPct(parseMoney("100"), 0.125))).toBe("0.125");
		expect(formatMoney(mulBps(parseMoney("1"), 0.00001))).toBe("0");
	});

	test("treats empty values as zero but rejects malformed money", () => {
		expect(parseMoney("")).toBe(0n);
		expect(parseMoney("   ")).toBe(0n);
		expect(() => parseMoney("1,234.56")).toThrow("Invalid decimal value");
		expect(() => parseMoney("N/A")).toThrow("Invalid decimal value");
		expect(() => parseMoney("1e21")).toThrow("Unsupported decimal notation");
		expect(() => parseMoney(Number.NaN)).toThrow("Invalid decimal value");
	});

	test("rejects unknown decimal scales", () => {
		expect(() => parseDecimal("1", 100n)).toThrow("Unsupported decimal scale");
		expect(() => formatScaledDecimal(1n, 100n)).toThrow(
			"Unsupported decimal scale",
		);
	});
});
