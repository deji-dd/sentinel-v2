import { describe, expect, test } from "bun:test";

import {
	classifyShareCheck,
	SHORTFALL_GRACE_MINUTES,
} from "../src/handlers/stocks/reconcile-decision";

const NOW = new Date("2026-12-12T06:00:00.000Z");
const minutesAgo = (minutes: number) =>
	new Date(NOW.getTime() - minutes * 60_000);

describe("classifyShareCheck", () => {
	test("account covers the fund and no issue exists → none", () => {
		expect(
			classifyShareCheck({
				fundShares: 100,
				accountShares: 100,
				hasOpenIssue: false,
				lastFillAt: null,
				now: NOW,
			}),
		).toEqual({ action: "none" });
	});

	test("account caught up after a late fill → resolves the stale issue", () => {
		expect(
			classifyShareCheck({
				fundShares: 100,
				accountShares: 100,
				hasOpenIssue: true,
				lastFillAt: minutesAgo(1),
				now: NOW,
			}),
		).toEqual({ action: "resolve" });
	});

	test("position fully sold while an issue is open → resolves it", () => {
		expect(
			classifyShareCheck({
				fundShares: 0,
				accountShares: 0,
				hasOpenIssue: true,
				lastFillAt: minutesAgo(1),
				now: NOW,
			}),
		).toEqual({ action: "resolve" });
	});

	test("the 12 Dec TCP race: a fill 29s old defers instead of alerting", () => {
		expect(
			classifyShareCheck({
				fundShares: 189_106,
				accountShares: 0,
				hasOpenIssue: false,
				lastFillAt: new Date(NOW.getTime() - 29_000),
				now: NOW,
			}),
		).toEqual({ action: "skip_recent_fill" });
	});

	test("a fill older than the grace window raises a real shortfall", () => {
		expect(
			classifyShareCheck({
				fundShares: 189_106,
				accountShares: 0,
				hasOpenIssue: false,
				lastFillAt: minutesAgo(SHORTFALL_GRACE_MINUTES + 1),
				now: NOW,
			}),
		).toEqual({ action: "raise" });
	});

	test("no fill history at all raises immediately", () => {
		expect(
			classifyShareCheck({
				fundShares: 10,
				accountShares: 0,
				hasOpenIssue: false,
				lastFillAt: null,
				now: NOW,
			}),
		).toEqual({ action: "raise" });
	});

	test("an already-open issue is not duplicated", () => {
		expect(
			classifyShareCheck({
				fundShares: 10,
				accountShares: 0,
				hasOpenIssue: true,
				lastFillAt: null,
				now: NOW,
			}),
		).toEqual({ action: "none" });
	});

	test("the grace window is configurable", () => {
		expect(
			classifyShareCheck({
				fundShares: 10,
				accountShares: 0,
				hasOpenIssue: false,
				lastFillAt: minutesAgo(5),
				now: NOW,
				graceMinutes: 1,
			}),
		).toEqual({ action: "raise" });
	});
});
