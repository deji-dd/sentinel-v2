import { describe, expect, test } from "bun:test";

import type { CapitalSummary } from "@sentinel/schemas";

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

describe("capital stats card", () => {
	test("escapes user text and renders every public metric", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg.startsWith("<svg")).toBe(true);
		expect(svg).toContain("BLASTED &amp; STOCKS");
		expect(svg).toContain("$1.0342");
		expect(svg).toContain("+3.42%");
		expect(svg).toContain("+3.59%");
		expect(svg).toContain("1.05%");
		expect(svg).toContain("5.60");
		expect(svg).toContain("$123.46K");
		expect(svg).toContain("12");
	});

	test("renders AUM as private when the flag is off", () => {
		const svg = renderCapitalStatsCard({ summary, showAum: false });
		expect(svg).toContain(">Private<");
		expect(svg).not.toContain("$5.00M");
	});

	test("labels a short track record instead of hiding the figures", () => {
		const svg = renderCapitalStatsCard({
			summary: { ...summary, daysRunning: 5 },
		});
		expect(svg).toContain("CAGR · SHORT TRACK");
		expect(svg).toContain("Short track record");
		expect(svg).toContain("+3.59%");
	});

	test("escapeXml handles all five entities", () => {
		expect(escapeXml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&apos;");
	});
});
