import { describe, expect, test } from "bun:test";

import {
	cadenceChangeNextPayoutAt,
	capitalDayKey,
	capitalDaysBetween,
	capitalDayStart,
	nextAlignedPayoutAt,
	nextEligiblePayoutAt,
	sameCapitalDay,
} from "../src/capital-time";

describe("capital accounting day", () => {
	test("floors to 00:00 UTC", () => {
		expect(
			capitalDayStart(new Date("2026-12-17T23:59:59.999Z")).toISOString(),
		).toBe("2026-12-17T00:00:00.000Z");
		expect(
			capitalDayStart(new Date("2026-12-17T00:00:00.000Z")).toISOString(),
		).toBe("2026-12-17T00:00:00.000Z");
	});

	test("keys by UTC date", () => {
		expect(capitalDayKey(new Date("2026-12-17T23:59:59.999Z"))).toBe(
			"2026-12-17",
		);
	});

	test("counts days at 00:00 UTC rather than the entry anniversary", () => {
		const firstEntry = new Date("2026-12-07T17:17:29.000Z");
		expect(
			capitalDaysBetween(firstEntry, new Date("2026-12-07T23:59:59Z")),
		).toBe(0);
		expect(
			capitalDaysBetween(firstEntry, new Date("2026-12-08T00:00:00Z")),
		).toBe(1);
		expect(
			capitalDaysBetween(firstEntry, new Date("2026-12-19T19:52:00Z")),
		).toBe(12);
		expect(
			capitalDaysBetween(firstEntry, new Date("2026-12-20T00:00:00Z")),
		).toBe(13);
		expect(
			capitalDaysBetween(firstEntry, new Date("2026-12-07T00:00:00Z")),
		).toBe(0);
	});

	test("compares across midnight", () => {
		expect(
			sameCapitalDay(
				new Date("2026-12-17T23:59:59.999Z"),
				new Date("2026-12-18T00:00:00.000Z"),
			),
		).toBe(false);
		expect(
			sameCapitalDay(
				new Date("2026-12-17T00:00:00.000Z"),
				new Date("2026-12-17T23:59:59.999Z"),
			),
		).toBe(true);
	});

	test("the daily payout boundary is the next accounting day", () => {
		for (const iso of [
			"2026-12-17T00:00:00.000Z",
			"2026-12-17T12:34:56.789Z",
			"2026-12-17T23:59:59.999Z",
		]) {
			const at = new Date(iso);
			expect(nextAlignedPayoutAt(at, "daily").getTime()).toBe(
				capitalDayStart(at).getTime() + 86_400_000,
			);
		}
	});
});

describe("capital payout calendar", () => {
	test("daily lots align to the next UTC midnight", () => {
		expect(
			nextAlignedPayoutAt(
				new Date("2026-01-01T12:34:56Z"),
				"daily",
			).toISOString(),
		).toBe("2026-01-02T00:00:00.000Z");
	});

	test("weekly lots align to Monday 00:00 UTC", () => {
		expect(
			nextAlignedPayoutAt(
				new Date("2026-01-01T12:00:00Z"),
				"weekly",
			).toISOString(),
		).toBe("2026-01-05T00:00:00.000Z");
		expect(
			nextAlignedPayoutAt(
				new Date("2026-01-05T00:00:00Z"),
				"weekly",
			).toISOString(),
		).toBe("2026-01-12T00:00:00.000Z");
	});

	test("monthly lots align to the 1st at 00:00 UTC", () => {
		expect(
			nextAlignedPayoutAt(
				new Date("2026-01-31T18:00:00Z"),
				"monthly",
			).toISOString(),
		).toBe("2026-02-01T00:00:00.000Z");
	});
});

describe("capital payout minimum accrual", () => {
	test("daily lot skips a boundary less than half a day away", () => {
		// 19:27 -> 4h33m to midnight, so the first payout rolls to the next day.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-11-14T19:27:21Z"),
				"daily",
			).toISOString(),
		).toBe("2026-11-16T00:00:00.000Z");
		// 10:00 -> 14h to midnight, enough to settle at the next boundary.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-11-14T10:00:00Z"),
				"daily",
			).toISOString(),
		).toBe("2026-11-15T00:00:00.000Z");
	});

	test("weekly lot skips a boundary less than half a week away", () => {
		// Sunday 23:00 -> 1h to Monday, so the first payout rolls a full week.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-01-04T23:00:00Z"),
				"weekly",
			).toISOString(),
		).toBe("2026-01-12T00:00:00.000Z");
		// Thursday 12:00 -> exactly 3.5 days to Monday, so it settles then.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-01-01T12:00:00Z"),
				"weekly",
			).toISOString(),
		).toBe("2026-01-05T00:00:00.000Z");
	});

	test("monthly lot skips a boundary less than half a month away", () => {
		// Nov 30 -> 1 day to Dec 1, so the first payout rolls to Jan 1.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-11-30T12:00:00Z"),
				"monthly",
			).toISOString(),
		).toBe("2027-01-01T00:00:00.000Z");
		// Nov 2 -> 29 days to Dec 1, enough to settle on Dec 1.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-11-02T12:00:00Z"),
				"monthly",
			).toISOString(),
		).toBe("2026-12-01T00:00:00.000Z");
		// Jan 31 -> 1 day to Feb 1, so the first payout rolls to Mar 1.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-01-31T12:00:00Z"),
				"monthly",
			).toISOString(),
		).toBe("2026-03-01T00:00:00.000Z");
	});

	test("a cadence change never pulls the next payout earlier", () => {
		const now = new Date("2026-12-17T12:00:00Z");
		// Monthly -> daily: the new daily boundary is tomorrow, but the lot was
		// already scheduled for the next monthly boundary, so it must wait.
		expect(
			cadenceChangeNextPayoutAt(
				new Date("2027-01-01T00:00:00Z"),
				new Date("2026-12-01T00:00:00Z"),
				"daily",
				now,
			).toISOString(),
		).toBe("2027-01-01T00:00:00.000Z");
	});

	test("a cadence change respects the new cadence's minimum accrual", () => {
		const now = new Date("2026-12-17T12:00:00Z");
		// Daily -> monthly: tomorrow's old daily boundary would be a stub under
		// monthly, so the schedule moves to the first eligible monthly boundary.
		expect(
			cadenceChangeNextPayoutAt(
				new Date("2026-12-18T00:00:00Z"),
				new Date("2026-12-16T00:00:00Z"),
				"monthly",
				now,
			).toISOString(),
		).toBe("2027-01-01T00:00:00.000Z");
	});

	test("a missing or past next payout moves to the new cadence", () => {
		const now = new Date("2026-12-17T12:00:00Z");
		expect(
			cadenceChangeNextPayoutAt(
				null,
				new Date("2026-12-01T00:00:00Z"),
				"daily",
				now,
			).toISOString(),
		).toBe("2026-12-18T00:00:00.000Z");
		expect(
			cadenceChangeNextPayoutAt(
				new Date("2026-12-10T00:00:00Z"),
				new Date("2026-12-01T00:00:00Z"),
				"weekly",
				now,
			).toISOString(),
		).toBe("2026-12-21T00:00:00.000Z");
	});

	test("a backdated lot keeps its next boundary in the future", () => {
		// The deposit is backdated to January, but scheduling happens in November:
		// the minimum is already satisfied, so the next boundary after now wins.
		expect(
			nextEligiblePayoutAt(
				new Date("2026-01-01T00:00:00Z"),
				"monthly",
				new Date("2026-11-20T12:00:00Z"),
			).toISOString(),
		).toBe("2026-12-01T00:00:00.000Z");
	});
});
