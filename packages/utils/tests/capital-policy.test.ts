import { describe, expect, test } from "bun:test";

import {
	advanceBuySoftInvalidation,
	advanceSellSoftInvalidation,
	BUY_SOFT_INVALID_CHECKS,
	CAPITAL_BASE_WEIGHT_PCT,
	CAPITAL_ENTRY_OPENS_AT_ISO,
	CAPITAL_ENTRY_OPENS_AT_LABEL,
	CAPITAL_MIN_INITIAL_DEPOSIT,
	CAPITAL_SIZING,
	capitalEntryGateError,
	capitalExitReasonLabel,
	capitalOrderReminderMinutes,
	confidenceMultiplier,
	dailyReturnPct,
	depositMinimumError,
	drawdownPctFromPeak,
	evaluateBuyOrderValidity,
	evaluateSellOrderValidity,
	isCapitalEntryOpen,
	isPriceOutlier,
	isStopCooldownActive,
	SELL_SOFT_INVALID_CHECKS,
	shouldRefreshBuyAlert,
} from "../src/capital-policy";

describe("capital policy", () => {
	test("per-name weight fits the equity budget without a position-count cap", () => {
		// The 26% per-name cap makes the book a roughly four-name
		// concentration; only exposure is capped, not the number of positions.
		expect(CAPITAL_SIZING.maxStockWeightPct).toBeLessThanOrEqual(
			CAPITAL_SIZING.maxEquityPct,
		);
		expect(
			CAPITAL_SIZING.maxEquityPct / CAPITAL_SIZING.maxStockWeightPct,
		).toBeCloseTo(100 / 26, 6);
		expect(CAPITAL_BASE_WEIGHT_PCT).toBeCloseTo(26 / 1.5, 6);
	});

	test("a new investor's first live deposit must be at least 1B", () => {
		expect(CAPITAL_MIN_INITIAL_DEPOSIT).toBe(1_000_000_000n);
		expect(
			depositMinimumError({
				amount: 999_999_999n,
				hasPriorLot: false,
				isOperator: false,
			}),
		).toContain("at least $1,000,000,000");
		expect(
			depositMinimumError({
				amount: 1_000_000_000n,
				hasPriorLot: false,
				isOperator: false,
			}),
		).toBeNull();
		// Once an investor has a lot, later deposits can be any positive amount.
		expect(
			depositMinimumError({
				amount: 1n,
				hasPriorLot: true,
				isOperator: false,
			}),
		).toBeNull();
		// The operator is not gated by the investor entry minimum.
		expect(
			depositMinimumError({
				amount: 1_000_000n,
				hasPriorLot: false,
				isOperator: true,
			}),
		).toBeNull();
	});

	test("new-investor entry opens 1 January 2027 at 00:00 UTC", () => {
		expect(CAPITAL_ENTRY_OPENS_AT_ISO).toBe("2027-01-01T00:00:00.000Z");
		expect(CAPITAL_ENTRY_OPENS_AT_LABEL).toBe("1 January 2027 at 00:00 UTC");
		expect(isCapitalEntryOpen(new Date("2026-12-31T23:59:59.999Z"))).toBe(
			false,
		);
		expect(isCapitalEntryOpen(new Date("2027-01-01T00:00:00.000Z"))).toBe(true);
		expect(
			capitalEntryGateError({
				now: new Date("2026-12-21T12:00:00.000Z"),
				hasPriorLot: false,
				isOperator: false,
			}),
		).toBe("New investor entry opens 1 January 2027 at 00:00 UTC.");
		// Existing investors and the operator are not held behind the entry date.
		expect(
			capitalEntryGateError({
				now: new Date("2026-12-21T12:00:00.000Z"),
				hasPriorLot: true,
				isOperator: false,
			}),
		).toBeNull();
		expect(
			capitalEntryGateError({
				now: new Date("2026-12-21T12:00:00.000Z"),
				hasPriorLot: false,
				isOperator: true,
			}),
		).toBeNull();
	});

	test("confidence multiplier is bounded to 0.5–1.5", () => {
		expect(confidenceMultiplier(0)).toBeCloseTo(0.5, 6);
		expect(confidenceMultiplier(65)).toBeCloseTo(1.15, 6);
		expect(confidenceMultiplier(100)).toBeCloseTo(1.5, 6);
		expect(confidenceMultiplier(150)).toBeCloseTo(1.5, 6);
		expect(confidenceMultiplier(Number.NaN)).toBeCloseTo(0.5, 6);
	});

	test("stop cooldown blocks a re-entry inside the window", () => {
		const now = new Date("2026-11-12T12:00:00Z");
		const twoDaysAgo = new Date("2026-11-10T12:00:00Z");
		const fourDaysAgo = new Date("2026-11-08T12:00:00Z");
		expect(isStopCooldownActive(twoDaysAgo, now, 3)).toBe(true);
		expect(isStopCooldownActive(fourDaysAgo, now, 3)).toBe(false);
		expect(isStopCooldownActive(null, now, 3)).toBe(false);
		expect(isStopCooldownActive(twoDaysAgo, now, 0)).toBe(false);
	});

	test("drawdown and daily return are flow-insensitive NAV-per-unit maths", () => {
		expect(drawdownPctFromPeak(0.95, 1)).toBeCloseTo(-5, 6);
		expect(drawdownPctFromPeak(1.1, 1)).toBeCloseTo(10, 6);
		expect(drawdownPctFromPeak(1, 0)).toBeNull();
		expect(dailyReturnPct(0.98, 1)).toBeCloseTo(-2, 6);
		expect(dailyReturnPct(1, 0)).toBeNull();
	});

	test("rejects obviously corrupt price prints", () => {
		expect(isPriceOutlier(100, 101)).toBe(false);
		expect(isPriceOutlier(100, 120)).toBe(false);
		expect(isPriceOutlier(100, 130)).toBe(true);
		expect(isPriceOutlier(100, 10)).toBe(true);
		expect(isPriceOutlier(0, 10)).toBe(true);
		expect(isPriceOutlier(100, Number.NaN)).toBe(true);
	});

	test("exit reasons render as human labels", () => {
		expect(capitalExitReasonLabel("stop")).toBe("Hard stop");
		expect(capitalExitReasonLabel("reversal")).toBe("Mean reversion");
		expect(capitalExitReasonLabel("something_new")).toBe("something_new");
		expect(capitalExitReasonLabel(null)).toBeNull();
	});

	test("order reminders derive from validity without spam", () => {
		expect(capitalOrderReminderMinutes(60)).toBe(15);
		expect(capitalOrderReminderMinutes(10)).toBe(5);
		expect(capitalOrderReminderMinutes(240)).toBe(30);
		expect(capitalOrderReminderMinutes(0)).toBe(5);
		expect(capitalOrderReminderMinutes(Number.NaN)).toBe(5);
	});

	test("a buy order stays valid while the setup holds", () => {
		const base = {
			price: 100,
			maxPrice: 101,
			stopPrice: 98,
			signalEligible: true,
		};
		expect(evaluateBuyOrderValidity(base)).toEqual({
			valid: true,
			reason: null,
		});
		// A cheaper entry against the same stop is better, not invalid.
		expect(evaluateBuyOrderValidity({ ...base, price: 99.5 }).valid).toBe(true);
	});

	test("a buy order closes when the setup no longer holds", () => {
		const base = {
			price: 100,
			maxPrice: 101,
			stopPrice: 98,
			signalEligible: true,
		};
		expect(evaluateBuyOrderValidity({ ...base, price: 101.5 })).toEqual({
			valid: false,
			reason: "price_above_limit",
		});
		expect(
			evaluateBuyOrderValidity({ ...base, signalEligible: false }),
		).toEqual({ valid: false, reason: "signal_ineligible" });
		expect(evaluateBuyOrderValidity({ ...base, price: 98 })).toEqual({
			valid: false,
			reason: "price_at_or_below_stop",
		});
		expect(evaluateBuyOrderValidity({ ...base, positionOpen: true })).toEqual({
			valid: false,
			reason: "position_open",
		});
		// Null bounds are simply not applied.
		expect(
			evaluateBuyOrderValidity({
				...base,
				price: 120,
				maxPrice: null,
				stopPrice: null,
			}).valid,
		).toBe(true);
	});

	test("a top-up buy stays valid while its position is open without a fresh signal", () => {
		const base = {
			price: 100,
			maxPrice: 101,
			stopPrice: 98,
			signalEligible: false,
			positionOpen: true,
			topUp: true,
		};
		expect(evaluateBuyOrderValidity(base)).toEqual({
			valid: true,
			reason: null,
		});
		expect(evaluateBuyOrderValidity({ ...base, positionOpen: false })).toEqual({
			valid: false,
			reason: "position_closed",
		});
		expect(evaluateBuyOrderValidity({ ...base, price: 101.5 })).toEqual({
			valid: false,
			reason: "price_above_limit",
		});
		expect(evaluateBuyOrderValidity({ ...base, price: 98 })).toEqual({
			valid: false,
			reason: "price_at_or_below_stop",
		});
		expect(evaluateBuyOrderValidity({ ...base, topUpGapPct: 0.5 })).toEqual({
			valid: false,
			reason: "top_up_not_needed",
		});
		expect(evaluateBuyOrderValidity({ ...base, topUpGapPct: 1 }).valid).toBe(
			true,
		);
	});

	test("a sell order stays valid while the exit decision still says sell", () => {
		const base = {
			positionShares: 1_000,
			exitAction: "sell" as const,
			exitReason: "target",
			pendingWithdrawals: false,
		};
		expect(evaluateSellOrderValidity(base)).toEqual({
			valid: true,
			reason: null,
		});
		expect(
			evaluateSellOrderValidity({ ...base, exitAction: "scale_out" }).valid,
		).toBe(true);
	});

	test("a sell order closes when the exit setup no longer holds", () => {
		expect(
			evaluateSellOrderValidity({
				positionShares: 1_000,
				exitAction: "hold",
				exitReason: "target",
				pendingWithdrawals: false,
			}),
		).toEqual({ valid: false, reason: "exit_no_longer_indicated" });
		expect(
			evaluateSellOrderValidity({
				positionShares: 0,
				exitAction: "sell",
				exitReason: "target",
				pendingWithdrawals: false,
			}),
		).toEqual({ valid: false, reason: "position_closed" });
	});

	test("a partly filled sell keeps its remainder while the position exists", () => {
		expect(
			evaluateSellOrderValidity({
				positionShares: 1_000,
				filledShares: 250,
				exitAction: "hold",
				exitReason: "scale_out",
				pendingWithdrawals: false,
			}),
		).toEqual({ valid: true, reason: null });
	});

	test("a liquidity sell stays valid while cash is overdrawn", () => {
		const base = {
			positionShares: 1_000,
			exitAction: "hold" as const,
			exitReason: "liquidity",
			pendingWithdrawals: false,
			cashDeficit: true,
		};
		expect(evaluateSellOrderValidity(base)).toEqual({
			valid: true,
			reason: null,
		});
		expect(evaluateSellOrderValidity({ ...base, cashDeficit: false })).toEqual({
			valid: false,
			reason: "withdrawal_covered",
		});
	});

	test("soft sell invalidation needs three consecutive checks", () => {
		let count = 0;
		for (let check = 1; check < SELL_SOFT_INVALID_CHECKS; check++) {
			const decision = advanceSellSoftInvalidation({
				valid: false,
				reason: "exit_no_longer_indicated",
				priorCount: count,
			});
			expect(decision.expire).toBe(false);
			count = decision.count;
		}
		expect(count).toBe(SELL_SOFT_INVALID_CHECKS - 1);
		expect(
			advanceSellSoftInvalidation({
				valid: false,
				reason: "exit_no_longer_indicated",
				priorCount: count,
			}),
		).toEqual({ expire: true, count: 0 });
	});

	test("a valid recheck clears the soft-invalidation counter", () => {
		expect(
			advanceSellSoftInvalidation({
				valid: true,
				reason: null,
				priorCount: 2,
			}),
		).toEqual({ expire: false, count: 0 });
		// After the reset, the next soft miss starts again at one.
		expect(
			advanceSellSoftInvalidation({
				valid: false,
				reason: "exit_no_longer_indicated",
				priorCount: 0,
			}),
		).toEqual({ expire: false, count: 1 });
	});

	test("hard sell invalidation expires immediately", () => {
		for (const reason of ["position_closed", "withdrawal_covered"] as const) {
			expect(
				advanceSellSoftInvalidation({
					valid: false,
					reason,
					priorCount: 0,
				}),
			).toEqual({ expire: true, count: 0 });
		}
	});

	test("soft buy invalidation needs three consecutive checks", () => {
		let count = 0;
		for (let check = 1; check < BUY_SOFT_INVALID_CHECKS; check++) {
			const decision = advanceBuySoftInvalidation({
				valid: false,
				reason: "signal_ineligible",
				priorCount: count,
			});
			expect(decision.expire).toBe(false);
			count = decision.count;
		}
		expect(count).toBe(BUY_SOFT_INVALID_CHECKS - 1);
		expect(
			advanceBuySoftInvalidation({
				valid: false,
				reason: "signal_ineligible",
				priorCount: count,
			}),
		).toEqual({ expire: true, count: 0 });
	});

	test("a valid buy recheck clears the soft-invalidation counter", () => {
		expect(
			advanceBuySoftInvalidation({
				valid: true,
				reason: null,
				priorCount: 2,
			}),
		).toEqual({ expire: false, count: 0 });
		expect(
			advanceBuySoftInvalidation({
				valid: false,
				reason: "signal_ineligible",
				priorCount: 0,
			}),
		).toEqual({ expire: false, count: 1 });
	});

	test("hard buy invalidations expire immediately", () => {
		for (const reason of [
			"position_open",
			"price_above_limit",
			"price_at_or_below_stop",
		] as const) {
			expect(
				advanceBuySoftInvalidation({
					valid: false,
					reason,
					priorCount: 0,
				}),
			).toEqual({ expire: true, count: 0 });
		}
	});

	test("a liquidity sell is tied to the withdrawal it funds", () => {
		const base = {
			positionShares: 1_000,
			exitAction: "hold" as const,
			exitReason: "liquidity",
			pendingWithdrawals: true,
		};
		expect(evaluateSellOrderValidity(base)).toEqual({
			valid: true,
			reason: null,
		});
		expect(
			evaluateSellOrderValidity({ ...base, pendingWithdrawals: false }),
		).toEqual({ valid: false, reason: "withdrawal_covered" });
	});

	test("a still-valid buy alert refreshes on a timer or a material move", () => {
		const now = 1_000_000_000;
		const fiveMinutes = 5 * 60_000;
		expect(
			shouldRefreshBuyAlert({
				nowMs: now,
				lastAlertAtMs: now - fiveMinutes + 1,
				lastAlertPrice: 100,
				price: 100.01,
			}),
		).toBe(false);
		expect(
			shouldRefreshBuyAlert({
				nowMs: now,
				lastAlertAtMs: now - fiveMinutes,
				lastAlertPrice: 100,
				price: 100.01,
			}),
		).toBe(true);
		expect(
			shouldRefreshBuyAlert({
				nowMs: now,
				lastAlertAtMs: now - 1_000,
				lastAlertPrice: 100,
				price: 100.3,
			}),
		).toBe(true);
		// A missing reference price cannot trigger the move branch.
		expect(
			shouldRefreshBuyAlert({
				nowMs: now,
				lastAlertAtMs: now - 1_000,
				lastAlertPrice: 0,
				price: 100.3,
			}),
		).toBe(false);
	});
});
