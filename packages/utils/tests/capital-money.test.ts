import { describe, expect, test } from "bun:test";

import {
	addMoney,
	formatMoney,
	formatScaledDecimal,
	formatUnits,
	moneyFromPriceShares,
	mulBps,
	mulPct,
	navFromValueUnits,
	navReturnFromParPct,
	parseDecimal,
	parseMoney,
	parseUnits,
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
		expect(formatMoney(parseMoney("1.23455"))).toBe("1.2346");
		expect(formatMoney(parseMoney("-1.23455"))).toBe("-1.2346");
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

	test("derives NAV per unit", () => {
		const nav = navFromValueUnits(parseMoney("150.1"), 1_000_000n);
		expect(formatMoney(nav)).toBe("150.1");
	});

	test("measures return from the $1 par value, not the first snapshot", () => {
		expect(navReturnFromParPct(parseMoney("1"))).toBe(0);
		expect(navReturnFromParPct(parseMoney("0.9998"))).toBeCloseTo(-0.02, 10);
		expect(navReturnFromParPct(parseMoney("1.05"))).toBeCloseTo(5, 10);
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
