import { describe, expect, it } from "bun:test";

import type { CapitalMonthlyReport } from "@sentinel/schemas";

import {
	generateCapitalMonthlyReportPng,
	renderCapitalMonthlyReportSvg,
} from "../src/lib/capital-monthly-report";

function reportFixture(): CapitalMonthlyReport {
	const points = [
		"2026-10-31T00:00:00.000Z",
		"2026-11-01T00:00:00.000Z",
		"2026-11-02T00:00:00.000Z",
		"2026-11-03T00:00:00.000Z",
		"2026-11-30T00:00:00.000Z",
	];
	const values = [1, 1.01, 1.02, 1, 1.05];
	return {
		monthKey: "2026-11",
		monthLabel: "November 2026",
		periodStartIso: "2026-11-01T00:00:00.000Z",
		periodEndIso: "2026-12-01T00:00:00.000Z",
		generatedAtIso: "2026-12-02T08:00:00.000Z",
		unitPriceOpen: "1.000000",
		unitPriceClose: "1.050000",
		monthReturnPct: 5,
		openingFromPar: false,
		bestDayPct: 5,
		worstDayPct: -1.9607843137,
		positiveDays: 3,
		observedDays: 4,
		monthMaxDrawdownPct: 1.9607843137,
		series: points.map((capturedAtIso, index) => ({
			capturedAtIso,
			navPerUnit: values[index] ?? 1,
		})),
		closedTradeCount: 2,
		winRatePct: 50,
		averageClosedPct: 1,
		averageHoldingDays: 4,
		closedTrades: [
			{
				stockId: 1,
				acronym: "AAA",
				name: "Alpha Holdings",
				openedAtIso: "2026-11-07T12:00:00.000Z",
				closedAtIso: "2026-11-10T12:00:00.000Z",
				holdingDays: 3,
				realizedPct: 4,
			},
			{
				stockId: 2,
				acronym: "BBB",
				name: "Beta Industries",
				openedAtIso: "2026-11-15T12:00:00.000Z",
				closedAtIso: "2026-11-20T12:00:00.000Z",
				holdingDays: 5,
				realizedPct: -2,
			},
		],
		sinceInception: {
			unitPrice: "1.050000",
			returnPct: 5,
			days: 334,
			cagrPct: 5.509,
			maxDrawdownPct: 1.96,
			sharpe: 5.6,
			calmar: 2.81,
		},
		monthlyHistory: [
			{ monthKey: "2026-10", label: "Oct", returnPct: null },
			{ monthKey: "2026-11", label: "Nov", returnPct: 5 },
		],
		feeSchedule: [
			{ label: "Daily", feeBps: 2500 },
			{ label: "Weekly", feeBps: 1500 },
			{ label: "Monthly", feeBps: 500 },
		],
		withdrawalPerformanceFeeBps: 1000,
		exitFeeBps: 0,
		investorCount: 4,
	};
}

describe("Capital monthly report renderer", () => {
	it("draws the month, headline figures and trades", () => {
		const svg = renderCapitalMonthlyReportSvg(reportFixture());
		expect(svg).toContain("Monthly report.");
		expect(svg).toContain("November 2026");
		expect(svg).toContain("1–30 November 2026");
		expect(svg).toContain("+5.00%");
		expect(svg).toContain("1.000000 → 1.050000");
		expect(svg).toContain("AAA");
		expect(svg).toContain("Alpha Holdings");
		expect(svg).toContain("+4.00%");
		expect(svg).toContain("-2.00%");
	});

	it("uses the wordmark and keeps the masthead and footer minimal", () => {
		const svg = renderCapitalMonthlyReportSvg(reportFixture());
		expect(svg).toContain(">Blasted</text>");
		expect(svg).toContain('Stocks<tspan fill="#b3884a">.</tspan></text>');
		expect(svg).toContain("MONTHLY REPORT");
		expect(svg).not.toContain("UNAUDITED");
		expect(svg).not.toContain("daily close, UTC");
		expect(svg).not.toContain("unit-price returns");
		expect(svg).not.toContain("Fees on profit");
		expect(svg).not.toContain("Terms and risk disclosure");
		expect(svg).not.toContain("Unaudited report");
		expect(svg).toContain("Blasted Stocks • November 2026");
		expect(svg).toContain("Generated 2 Dec 2026");
	});

	it("is public-safe: no dollar figures or AUM in the image", () => {
		const svg = renderCapitalMonthlyReportSvg(reportFixture());
		expect(svg).not.toContain("$");
		expect(svg).not.toMatch(/\bAUM\b/);
		expect(svg).not.toContain("investment dollars");
	});

	it("marks the launch month as opening at par", () => {
		const report = reportFixture();
		report.openingFromPar = true;
		const svg = renderCapitalMonthlyReportSvg(report);
		expect(svg).toContain("first month, opened at par");
	});

	it("caps the table and says how many closed trades were hidden", () => {
		const report = reportFixture();
		report.closedTrades = Array.from({ length: 9 }, (_, index) => ({
			stockId: index + 1,
			acronym: `S${index}`,
			name: `Stock ${index}`,
			openedAtIso: "2026-11-01T00:00:00.000Z",
			closedAtIso: `2026-11-${String(10 + index).padStart(2, "0")}T00:00:00.000Z`,
			holdingDays: 2,
			realizedPct: index - 4,
		}));
		report.closedTradeCount = 9;
		const svg = renderCapitalMonthlyReportSvg(report);
		expect(svg).toContain("Showing the most recent 8 of 9 closed trades");
	});

	it("says so when nothing closed during the month", () => {
		const report = reportFixture();
		report.closedTrades = [];
		report.closedTradeCount = 0;
		const svg = renderCapitalMonthlyReportSvg(report);
		expect(svg).toContain("No positions were closed in November 2026.");
	});

	it("rasterizes one PNG named for the month", () => {
		const { png, fileName } = generateCapitalMonthlyReportPng(reportFixture());
		expect(fileName).toBe("blasted-stocks-monthly-2026-11.png");
		expect(png[0]).toBe(0x89);
		expect(png[1]).toBe(0x50);
		expect(png[2]).toBe(0x4e);
		expect(png[3]).toBe(0x47);
		expect(png.byteLength).toBeGreaterThan(10_000);
	}, 30_000);
});
