import { describe, expect, test } from "bun:test";

import {
	classifyCashOverdraft,
	classifyShareCheck,
	SHORTFALL_GRACE_MINUTES,
} from "../src/handlers/stocks/reconcile-decision";

const NOW = new Date("2026-12-12T06:00:00.000Z");
const minutesAgo = (minutes: number) =>
	new Date(NOW.getTime() - minutes * 60_000);

const base = {
	fundShares: 100,
	accountShares: 100,
	hasOpenIssue: false,
	lastFillAt: null,
	firstSeenAt: null,
	now: NOW,
};

describe("classifyShareCheck", () => {
	test("account covers the fund and no issue exists → none", () => {
		expect(classifyShareCheck(base)).toEqual({ action: "none" });
	});

	test("account caught up after a late fill → resolves the stale issue", () => {
		expect(
			classifyShareCheck({
				...base,
				hasOpenIssue: true,
				lastFillAt: minutesAgo(1),
			}),
		).toEqual({ action: "resolve" });
	});

	test("position fully sold while an issue is open → resolves it", () => {
		expect(
			classifyShareCheck({
				...base,
				fundShares: 0,
				accountShares: 0,
				hasOpenIssue: true,
				lastFillAt: minutesAgo(1),
			}),
		).toEqual({ action: "resolve" });
	});

	test("the 12 Dec TCP race: a fill 29s old defers instead of alerting", () => {
		expect(
			classifyShareCheck({
				...base,
				fundShares: 189_106,
				accountShares: 0,
				lastFillAt: new Date(NOW.getTime() - 29_000),
			}),
		).toEqual({ action: "skip_recent_fill" });
	});

	test("the 14 Dec WSU race: a mismatch first seen now defers", () => {
		// The account already reflected the sale but the fill log had not been
		// ingested yet, so no booked fill explains the gap.
		expect(
			classifyShareCheck({
				...base,
				fundShares: 934_409,
				accountShares: 0,
			}),
		).toEqual({ action: "defer" });
	});

	test("a mismatch still unexplained inside the grace window defers", () => {
		expect(
			classifyShareCheck({
				...base,
				fundShares: 934_409,
				accountShares: 0,
				firstSeenAt: minutesAgo(SHORTFALL_GRACE_MINUTES - 1),
			}),
		).toEqual({ action: "defer" });
	});

	test("a mismatch that outlives the grace window raises a real shortfall", () => {
		expect(
			classifyShareCheck({
				...base,
				fundShares: 189_106,
				accountShares: 0,
				lastFillAt: minutesAgo(SHORTFALL_GRACE_MINUTES + 1),
				firstSeenAt: minutesAgo(SHORTFALL_GRACE_MINUTES + 1),
			}),
		).toEqual({ action: "raise" });
	});

	test("an already-open issue is not duplicated", () => {
		expect(
			classifyShareCheck({
				...base,
				fundShares: 10,
				accountShares: 0,
				hasOpenIssue: true,
			}),
		).toEqual({ action: "none" });
	});

	test("the grace window is configurable", () => {
		expect(
			classifyShareCheck({
				...base,
				fundShares: 10,
				accountShares: 0,
				lastFillAt: minutesAgo(5),
				firstSeenAt: minutesAgo(5),
				graceMinutes: 1,
			}),
		).toEqual({ action: "raise" });
	});
});

describe("classifyCashOverdraft", () => {
	test("a negative ledger with no issue opens one", () => {
		expect(classifyCashOverdraft({ cash: -30_863n, hasOpenIssue: false })).toBe(
			"raise",
		);
	});

	test("an already-open issue is not duplicated", () => {
		expect(classifyCashOverdraft({ cash: -1n, hasOpenIssue: true })).toBe(
			"none",
		);
	});

	test("cash returning to non-negative auto-resolves the stale issue", () => {
		expect(classifyCashOverdraft({ cash: 23n, hasOpenIssue: true })).toBe(
			"resolve",
		);
		expect(classifyCashOverdraft({ cash: 0n, hasOpenIssue: true })).toBe(
			"resolve",
		);
	});

	test("healthy cash with no issue needs no action", () => {
		expect(classifyCashOverdraft({ cash: 23n, hasOpenIssue: false })).toBe(
			"none",
		);
	});
});
