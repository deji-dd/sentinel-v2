import { describe, expect, test } from "bun:test";

import type {
	CapitalPerformancePoint,
	CapitalSummary,
} from "@sentinel/schemas";

import { escapeXml, renderCapitalStatsCard } from "../src/lib/capital-card";

const summary: CapitalSummary = {
	book: "live",
	displayName: "Blasted & Stocks",
	asOfIso: "2026-12-15T00:00:00.000Z",
	inceptionIso: "2026-01-01T00:00:00.000Z",
	daysRunning: 348,
	aum: "5000000",
	positionsValue: "4000000",
	navPerUnit: "1.0342",
	unitsOutstanding: "4834600",
	investedCapital: "4500000",
	cash: "1000000",
	totalReturnPct: 3.42,
	sinceInceptionReturnPct: 3.42,
	cagrSinceInceptionPct: 3.59,
	maxDrawdownPct: 1.05,
	sharpeSinceInception: 5.6,
	calmarSinceInception: 3.42,
	cumulativePayouts: "123456",
	cumulativeFees: "1234",
	investorCount: 12,
	openIssueCount: 0,
};

const performance: CapitalPerformancePoint[] = [
	{
		capturedAtIso: "2026-12-13T00:00:00.000Z",
		navPerUnit: "1.0300",
		returnPct: 0.5,
		aum: null,
		investorCount: 12,
	},
	{
		capturedAtIso: "2026-12-14T00:00:00.000Z",
		navPerUnit: "1.0320",
		returnPct: 0.19,
		aum: null,
		investorCount: 12,
	},
	{
		capturedAtIso: "2026-12-15T00:00:00.000Z",
		navPerUnit: "1.0342",
		returnPct: 0.21,
		aum: null,
		investorCount: 12,
	},
];

describe("capital stats card", () => {
	test("escapes user text and renders every public metric", () => {
		const svg = renderCapitalStatsCard({ summary, performance });
		expect(svg.startsWith("<svg")).toBe(true);
		expect(svg).toContain(
			'font-size="30" font-weight="400" letter-spacing="-1">Blasted &amp;</text>',
		);
		expect(svg).toContain(
			'fill="#08765d" font-family="DejaVu Serif, Georgia, serif" font-size="30" font-weight="400" letter-spacing="-1">Stocks<tspan fill="#b3884a">.</tspan></text>',
		);
		expect(svg).toContain("$1.034200");
		expect(svg).toContain("GROWTH OF $1");
		expect(svg).toContain("+3.42%");
		expect(svg).toContain("+3.59%");
		expect(svg).toContain(
			'font-family="DejaVu Serif, Georgia, serif" font-size="64" font-weight="400" letter-spacing="-1.5">+3.59%</text>',
		);
		expect(svg).toContain("1.05%");
		expect(svg).toContain("5.60");
		expect(svg).toContain("12");
	});

	test("never prints cash figures", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg).not.toContain("AUM");
		expect(svg).not.toContain("DISTRIBUTIONS");
		expect(svg).not.toContain("$5.00M");
		expect(svg).not.toContain("$123.46K");
	});

	test("draws the unit-price sparkline only with enough history", () => {
		expect(renderCapitalStatsCard({ summary })).not.toContain("Dec 13");
		expect(
			renderCapitalStatsCard({ summary, performance: performance.slice(0, 1) }),
		).not.toContain("Dec 13");
		const svg = renderCapitalStatsCard({ summary, performance });
		expect(svg).toContain("Dec 13");
		expect(svg).toContain("Dec 15 · daily");
	});

	test("projects $1B at the current CAGR with a monthly growth path", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg).toContain("IF YOU PUT IN $1B TODAY");
		expect(svg).toContain("≈ $1.04B in 1 year");
		expect(svg).toContain(
			"+$2.94M a month in value at today&apos;s +3.59% CAGR",
		);
		expect(svg).toContain("5-year path: $1.19B");
		expect(svg).toContain("NOW");
		expect(svg).toContain("1 YEAR");
		expect(svg).toContain("5 YEARS");
		expect(svg).toContain("not a forecast");
	});

	test("does not invent a projection without a CAGR", () => {
		const svg = renderCapitalStatsCard({
			summary: { ...summary, cagrSinceInceptionPct: null },
		});
		expect(svg).toContain("No projection yet");
		expect(svg).not.toContain("IF YOU PUT IN $1B TODAY");
	});

	test("shows the day count without a warning", () => {
		const svg = renderCapitalStatsCard({
			summary: { ...summary, daysRunning: 5 },
		});
		expect(svg).toContain("5 DAYS RUNNING");
		expect(svg).toContain("Past performance is not a promise");
		expect(svg).not.toContain("unreliable");
		expect(svg).toContain("+3.59%");
	});

	test("colours the trailing wordmark word and its gold full stop", () => {
		const dark = renderCapitalStatsCard({ summary, theme: "dark" });
		expect(dark).toContain(
			'fill="#73c6b1" font-family="DejaVu Serif, Georgia, serif" font-size="30" font-weight="400" letter-spacing="-1">Stocks<tspan fill="#d5ad6f">.</tspan></text>',
		);

		const light = renderCapitalStatsCard({ summary, theme: "light" });
		expect(light).toContain(
			'fill="#08765d" font-family="DejaVu Serif, Georgia, serif" font-size="30" font-weight="400" letter-spacing="-1">Stocks<tspan fill="#b3884a">.</tspan></text>',
		);

		const singleWord = renderCapitalStatsCard({
			summary: { ...summary, displayName: "Blasted" },
		});
		expect(singleWord).toContain(
			'fill="#14212e" font-family="DejaVu Serif, Georgia, serif" font-size="30" font-weight="400" letter-spacing="-1">Blasted<tspan fill="#b3884a">.</tspan></text>',
		);
	});

	test("escapeXml handles all five entities", () => {
		expect(escapeXml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&apos;");
	});
});
