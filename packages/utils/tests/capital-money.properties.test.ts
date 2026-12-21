import { describe, test } from "bun:test";

import * as fc from "fast-check";

import {
	absMoney,
	formatMoney,
	MONEY_SCALE,
	mulBps,
	navFromValueUnits,
	parseMoney,
	unitsForAmount,
	valueOfUnits,
} from "../src/capital-money";
import {
	capPayoutToCash,
	computeDeposit,
	computeNav,
	computePayout,
	computeWithdrawal,
} from "../src/capital-nav";

/**
 * Invariants that must hold for every input, not just the hand-picked examples
 * in `capital-money.test.ts`. All generators produce *scaled integers* (or
 * their decimal-string form) so the tests exercise the real ledger units.
 */
const scaledMoney = () => fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n });
const positiveMoney = () => fc.bigInt({ min: 1n, max: 10n ** 15n });
/** Units are kept to one whole unit so NAV rounding stays within one cent. */
const smallUnits = () => fc.bigInt({ min: 1n, max: 1_000_000n });

describe("money arithmetic invariants", () => {
	test("parse(format(m)) === m for any scaled amount", () => {
		fc.assert(
			fc.property(
				scaledMoney(),
				(amount) => parseMoney(formatMoney(amount)) === amount,
			),
		);
	});

	test("position value is additive across lots (within one rounding step)", () => {
		fc.assert(
			fc.property(scaledMoney(), smallUnits(), smallUnits(), (nav, a, b) => {
				const split = valueOfUnits(nav, a) + valueOfUnits(nav, b);
				const together = valueOfUnits(nav, a + b);
				return absMoney(split - together) <= 1n;
			}),
		);
	});

	test("issuing units at a NAV and marking them back returns the cash", () => {
		fc.assert(
			fc.property(
				positiveMoney(),
				fc.bigInt({ min: 1n, max: 1_000_000n }),
				(amount, nav) => {
					const units = unitsForAmount(amount, nav);
					return absMoney(valueOfUnits(nav, units) - amount) <= 1n;
				},
			),
		);
	});

	test("NAV derived from value and units reproduces that value", () => {
		fc.assert(
			fc.property(
				fc.bigInt({ min: 0n, max: 10n ** 15n }),
				smallUnits(),
				(value, units) => {
					const nav = navFromValueUnits(value, units);
					return absMoney(valueOfUnits(nav, units) - value) <= 1n;
				},
			),
		);
	});

	test("basis points never exceed the amount and 100% is the identity", () => {
		fc.assert(
			fc.property(
				fc.bigInt({ min: 0n, max: 10n ** 12n }),
				fc.integer({ min: 0, max: 10_000 }),
				(amount, bps) => {
					const fee = mulBps(amount, bps);
					return (
						fee >= 0n && fee <= amount && (bps !== 10_000 || fee === amount)
					);
				},
			),
		);
	});

	test("fractional basis points are exact, not truncated", () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 100_000 }), (hundredths) => {
				// $10,000 × (hundredths/100) bps = hundredths/100 dollars.
				const fee = mulBps(parseMoney("10000"), hundredths / 100);
				return fee === BigInt(hundredths) * (MONEY_SCALE / 100n);
			}),
		);
	});
});

describe("ledger computation invariants", () => {
	test("a zero-price position cannot change NAV", () => {
		fc.assert(
			fc.property(
				scaledMoney(),
				smallUnits(),
				fc.integer({ min: 1, max: 1_000 }),
				(cash, units, shares) => {
					// computeNav takes decimal strings, not raw scaled integers.
					const baseline = computeNav({
						cash: cash.toString(),
						units: units.toString(),
						positions: [],
					});
					const marked = computeNav({
						cash: cash.toString(),
						units: units.toString(),
						positions: [{ shares, price: "0" }],
					});
					return baseline.navPerUnit === marked.navPerUnit;
				},
			),
		);
	});

	test("a deposit issues units worth the deposited cash", () => {
		fc.assert(
			fc.property(
				positiveMoney(),
				fc.bigInt({ min: 1n, max: 1_000_000n }),
				(amount, nav) => {
					const deposit = computeDeposit(amount, nav);
					return (
						deposit.unitsIssued >= 0n &&
						absMoney(
							valueOfUnits(deposit.navPerUnit, deposit.unitsIssued) - amount,
						) <= 1n
					);
				},
			),
		);
	});

	test("a payout splits exactly into fee and net and never redeems more units than owned", () => {
		fc.assert(
			fc.property(
				positiveMoney(),
				smallUnits(),
				positiveMoney(),
				fc.integer({ min: 0, max: 5_000 }),
				(navPerUnit, units, highWaterNav, feeBps) => {
					const payout = computePayout({
						navPerUnit,
						units,
						highWaterNav,
						feeBps,
					});
					return (
						payout.available >= 0n &&
						payout.fee >= 0n &&
						payout.net >= 0n &&
						payout.net + payout.fee === payout.available &&
						payout.unitsRedeemed >= 0n &&
						payout.unitsRedeemed <= units &&
						payout.profitPerUnit >= 0n &&
						payout.shouldPay === payout.available > 0n
					);
				},
			),
		);
	});

	test("a withdrawal stays within the lot's value and never goes negative", () => {
		fc.assert(
			fc.property(
				positiveMoney(),
				smallUnits(),
				positiveMoney(),
				fc.boolean(),
				fc.integer({ min: 0, max: 5_000 }),
				fc.integer({ min: 0, max: 500 }),
				(
					navPerUnit,
					units,
					principal,
					performanceFeeEnabled,
					feeBps,
					exitFeeBps,
				) => {
					const quote = computeWithdrawal({
						navPerUnit,
						units,
						principal,
						performanceFeeEnabled,
						feeBps,
						exitFeeBps,
					});
					const fullValue = valueOfUnits(navPerUnit, units);
					return (
						quote.unitsToRedeem >= 0n &&
						quote.unitsToRedeem <= units &&
						quote.grossValue >= 0n &&
						quote.grossValue <= fullValue &&
						quote.performanceFee >= 0n &&
						quote.exitFee >= 0n &&
						quote.rounding >= 0n &&
						quote.net >= 0n &&
						quote.net <= quote.grossValue &&
						quote.net +
							quote.performanceFee +
							quote.exitFee +
							quote.rounding ===
							quote.grossValue &&
						quote.net % 1_000_000_000_000n === 0n &&
						(performanceFeeEnabled || quote.performanceFee === 0n)
					);
				},
			),
		);
	});

	test("capping a payout to cash conserves the gross amount", () => {
		fc.assert(
			fc.property(
				fc.bigInt({ min: 0n, max: 10n ** 12n }),
				fc.bigInt({ min: 0n, max: 10n ** 12n }),
				(gross, freeCash) => {
					const { payable, shortfall } = capPayoutToCash(gross, freeCash);
					return (
						payable >= 0n &&
						shortfall >= 0n &&
						payable <= freeCash &&
						payable + shortfall === gross
					);
				},
			),
		);
	});
});
