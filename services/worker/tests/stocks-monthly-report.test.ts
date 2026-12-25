import { describe, expect, test } from "bun:test";

import { isCapitalAlertPayload } from "@sentinel/schemas";

import {
	buildCapitalMonthlyReport,
	type MonthlyClosedTerm,
	type MonthlyDailyPoint,
	monthlyReportWindow,
} from "../src/handlers/stocks/monthly-report";

function point(iso: string, nav: string, investorCount = 4): MonthlyDailyPoint {
	return { capturedAt: new Date(iso), navPerUnit: nav, investorCount };
}

function term(
	closedAtIso: string,
	realizedPct: number,
	holdingDays = 3,
): MonthlyClosedTerm {
	return {
		stockId: 1,
		acronym: "AAA",
		name: "Alpha Holdings",
		openedAt: new Date(Date.parse(closedAtIso) - holdingDays * 86_400_000),
		closedAt: new Date(closedAtIso),
		holdingDays,
		realizedPct,
	};
}

const DAILY = [
	point("2026-10-31T00:00:00.000Z", "1.000000"),
	point("2026-11-01T00:00:00.000Z", "1.010000"),
	point("2026-11-02T00:00:00.000Z", "1.020000"),
	point("2026-11-03T00:00:00.000Z", "1.000000"),
	point("2026-11-30T00:00:00.000Z", "1.050000"),
];

function baseInput(overrides: Record<string, unknown> = {}) {
	const window = monthlyReportWindow(new Date("2026-12-02T08:00:00.000Z"));
	return {
		...window,
		generatedAt: new Date("2026-12-02T08:00:00.000Z"),
		feeSchedule: [
			{ label: "Daily", feeBps: 2500 },
			{ label: "Weekly", feeBps: 1500 },
			{ label: "Monthly", feeBps: 500 },
		],
		withdrawalPerformanceFeeBps: 1000,
		exitFeeBps: 0,
		daily: DAILY,
		firstBuyAt: new Date("2026-01-01T00:00:00.000Z"),
		closedTerms: [
			term("2026-11-10T12:00:00.000Z", 4, 3),
			term("2026-11-20T12:00:00.000Z", -2, 5),
			term("2026-10-15T12:00:00.000Z", 50, 2),
			term("2026-12-01T12:00:00.000Z", 99, 1),
		],
		disclosureCutoff: null,
		...overrides,
	};
}

describe("monthly report window", () => {
	test("covers the last complete calendar month, across a year boundary", () => {
		const window = monthlyReportWindow(new Date("2026-01-15T12:00:00.000Z"));
		expect(window.monthKey).toBe("2025-12");
		expect(window.monthLabel).toBe("December 2025");
		expect(window.periodStart.toISOString()).toBe("2025-12-01T00:00:00.000Z");
		expect(window.periodEnd.toISOString()).toBe("2026-01-01T00:00:00.000Z");
	});
});

describe("monthly report builder", () => {
	test("derives the month's return, days and drawdown from daily closes", () => {
		const report = buildCapitalMonthlyReport(baseInput());
		expect(report).not.toBeNull();
		if (!report) throw new Error("report not built");

		expect(report.monthKey).toBe("2026-11");
		expect(report.unitPriceOpen).toBe("1.000000");
		expect(report.unitPriceClose).toBe("1.050000");
		expect(report.monthReturnPct).toBeCloseTo(5, 10);
		expect(report.observedDays).toBe(4);
		expect(report.positiveDays).toBe(3);
		expect(report.bestDayPct).toBeCloseTo(5, 10);
		expect(report.worstDayPct).toBeCloseTo(((1 - 1.02) / 1.02) * 100, 10);
		expect(report.monthMaxDrawdownPct).toBeCloseTo((0.02 / 1.02) * 100, 10);
		// Opening mark + every in-month daily close.
		expect(report.series).toHaveLength(5);
		expect(report.series[0]?.navPerUnit).toBe(1);
		expect(report.series[4]?.navPerUnit).toBe(1.05);
		expect(report.investorCount).toBe(4);
	});

	test("lists only the month's closed terms and applies the disclosure cutoff", () => {
		const report = buildCapitalMonthlyReport(baseInput());
		if (!report) throw new Error("report not built");
		expect(report.closedTradeCount).toBe(2);
		expect(report.closedTrades.map((trade) => trade.realizedPct)).toEqual([
			4, -2,
		]);
		expect(report.winRatePct).toBe(50);
		expect(report.averageClosedPct).toBe(1);
		expect(report.averageHoldingDays).toBe(4);

		const delayed = buildCapitalMonthlyReport(
			baseInput({ disclosureCutoff: new Date("2026-11-15T00:00:00.000Z") }),
		);
		expect(delayed?.closedTradeCount).toBe(1);
		expect(delayed?.closedTrades[0]?.realizedPct).toBe(4);
	});

	test("reports since-inception metrics and the recent month strip", () => {
		const report = buildCapitalMonthlyReport(baseInput());
		if (!report) throw new Error("report not built");
		expect(report.sinceInception.days).toBe(334);
		expect(report.sinceInception.returnPct).toBeCloseTo(5, 10);
		expect(report.sinceInception.cagrPct).not.toBeNull();
		expect(report.sinceInception.maxDrawdownPct).toBeCloseTo(
			(0.02 / 1.02) * 100,
			10,
		);
		expect(report.sinceInception.sharpe).not.toBeNull();
		expect(report.sinceInception.calmar).not.toBeNull();
		expect(report.monthlyHistory.map((month) => month.monthKey)).toEqual([
			"2026-10",
			"2026-11",
		]);
		expect(report.monthlyHistory[1]?.returnPct).toBeCloseTo(5, 10);
	});

	test("returns null rather than inventing a report without a month's data", () => {
		expect(
			buildCapitalMonthlyReport(
				baseInput({
					daily: [point("2026-10-31T00:00:00.000Z", "1.000000")],
				}),
			),
		).toBeNull();
		expect(buildCapitalMonthlyReport(baseInput({ daily: [] }))).toBeNull();
	});

	test("anchors the launch month's opening at par when no prior close exists", () => {
		const report = buildCapitalMonthlyReport(
			baseInput({
				daily: [
					point("2026-11-07T00:00:00.000Z", "1.010000"),
					point("2026-11-30T00:00:00.000Z", "1.050000"),
				],
				firstBuyAt: new Date("2026-11-07T12:00:00.000Z"),
			}),
		);
		expect(report).not.toBeNull();
		if (!report) throw new Error("report not built");
		expect(report.openingFromPar).toBe(true);
		expect(report.unitPriceOpen).toBe("1.000000");
		expect(report.monthReturnPct).toBeCloseTo(5, 10);
		expect(report.series[0]?.capturedAtIso).toBe("2026-11-01T00:00:00.000Z");
		expect(report.series[0]?.navPerUnit).toBe(1);
		expect(report.monthlyHistory.at(-1)?.returnPct).toBeCloseTo(5, 10);
		expect(report.sinceInception.days).toBe(24);
	});

	test("anchors since-inception metrics at the first buy, not at par snapshots", () => {
		const report = buildCapitalMonthlyReport(
			baseInput({
				daily: [
					point("2026-10-31T00:00:00.000Z", "1.000000"),
					point("2026-11-01T00:00:00.000Z", "1.000000"),
					point("2026-11-02T00:00:00.000Z", "1.020000"),
					point("2026-11-03T00:00:00.000Z", "1.000000"),
				],
				firstBuyAt: new Date("2026-11-02T12:00:00.000Z"),
			}),
		);
		if (!report) throw new Error("report not built");
		// Only the post-fill closes remain, which leaves one return and no
		// Sharpe (two returns would exist if the flat par day counted).
		expect(report.sinceInception.maxDrawdownPct).toBeCloseTo(
			(0.02 / 1.02) * 100,
			10,
		);
		expect(report.sinceInception.sharpe).toBeNull();
		expect(report.monthlyHistory.map((month) => month.monthKey)).toEqual([
			"2026-11",
		]);
	});

	test("the report payload passes the capital alert schema guard", () => {
		const report = buildCapitalMonthlyReport(baseInput());
		if (!report) throw new Error("report not built");
		const payload = {
			kind: "monthly_report",
			book: "live",
			title: "Monthly report — November 2026",
			body: "Attached.",
			fields: [{ name: "Month", value: "+5.00%", inline: true }],
			monthlyReport: report,
		};
		expect(isCapitalAlertPayload(payload)).toBe(true);
		expect(
			isCapitalAlertPayload({
				...payload,
				monthlyReport: { ...report, series: "bad" },
			}),
		).toBe(false);
	});
});
