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
		expect(svg).toContain('BLASTED &amp; <tspan fill="#3581f6">STOCKS</tspan>');
		expect(svg).toContain("$1.034200");
		expect(svg).toContain("+3.42%");
		expect(svg).toContain("+3.59%");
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
		expect(renderCapitalStatsCard({ summary })).not.toContain("<circle");
		expect(
			renderCapitalStatsCard({ summary, performance: performance.slice(0, 1) }),
		).not.toContain("<circle");
		const svg = renderCapitalStatsCard({ summary, performance });
		expect(svg).toContain("<circle");
		expect(svg).toContain("Dec 13");
		expect(svg).toContain("Dec 15 · daily");
	});

	test("labels a short track record instead of hiding the figures", () => {
		const svg = renderCapitalStatsCard({
			summary: { ...summary, daysRunning: 5 },
		});
		expect(svg).toContain("CAGR · SHORT TRACK");
		expect(svg).toContain("Short track record");
		expect(svg).toContain("+3.59%");
	});

	test("colours the trailing wordmark word with the theme primary", () => {
		const dark = renderCapitalStatsCard({ summary });
		expect(dark).toContain(
			'BLASTED &amp; <tspan fill="#3581f6">STOCKS</tspan>',
		);

		const light = renderCapitalStatsCard({ summary, theme: "light" });
		expect(light).toContain(
			'BLASTED &amp; <tspan fill="#146ae3">STOCKS</tspan>',
		);

		const singleWord = renderCapitalStatsCard({
			summary: { ...summary, displayName: "Blasted" },
		});
		expect(singleWord).toContain(
			'fill="#e5e7eb" font-size="24" font-weight="800" letter-spacing="2.5">BLASTED</text>',
		);
	});

	test("escapeXml handles all five entities", () => {
		expect(escapeXml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&apos;");
	});
});
