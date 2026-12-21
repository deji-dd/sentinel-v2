import { describe, expect, test } from "bun:test";

import type { CapitalSummary } from "@sentinel/schemas";

import {
	escapeXml,
	rasterizeCardPng,
	renderCapitalStatsCard,
} from "../src/lib/capital-card";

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
		expect(svg).toContain(
			'font-size="30" font-weight="400" letter-spacing="-1">Blasted &amp;</text>',
		);
		expect(svg).toContain(
			'fill="#08765d" font-family="DejaVu Serif, Georgia, serif" font-size="30" font-weight="400" letter-spacing="-1">Stocks<tspan fill="#b3884a">.</tspan></text>',
		);
		expect(svg).toContain("$1.034200");
		expect(svg).toContain("CAGR · ANNUALISED");
		expect(svg).toContain("Fund pulse");
		expect(svg).toContain("348-DAY RECORD");
		expect(svg).toContain("GROWTH SINCE");
		expect(svg).toContain("FIRST FILL");
		expect(svg).toContain("Unit-price return");
		expect(svg).toContain("MAX DRAWDOWN");
		expect(svg).toContain("Peak to trough");
		expect(svg).toContain("SHARPE");
		expect(svg).toContain("Return per unit of risk");
		expect(svg).toContain("CALMAR");
		expect(svg).toContain("CAGR ÷ max drawdown");
		expect(svg).toContain("IF YOU PUT IN $1B TODAY");
		expect(svg).toContain("3.42%");
		expect(svg).toContain(
			'font-family="DejaVu Serif, Georgia, serif" font-size="78" font-weight="400" letter-spacing="-2.4">3.59%</text>',
		);
		expect(svg).toContain("1.05%");
		expect(svg).toContain("5.60");
		expect(svg).toContain("12 investors");
	});

	test("uses the fund page's unsigned hero percentages", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg).toContain('letter-spacing="-2.4">3.59%</text>');
		expect(svg).toContain(
			'font-size="27" letter-spacing="-0.5">$1.034200</tspan><tspan fill="#6d777d" font-size="13">  unit price  ·  3.42% since first fill</tspan>',
		);
	});

	test("never prints cash figures", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg).not.toContain("AUM");
		expect(svg).not.toContain("DISTRIBUTIONS");
		expect(svg).not.toContain("$5.00M");
		expect(svg).not.toContain("$123.46K");
	});

	test("shows the $1B principal projection text without its growth-path graph", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg).toContain("IF YOU PUT IN $1B TODAY");
		expect(svg).toContain("≈ $1.04B in 1 year");
		expect(svg).toContain(
			"+$2.94M a month in value at today&apos;s +3.59% CAGR",
		);
		expect(svg).toContain("5-year path: $1.19B");
		expect(svg).toContain("not a forecast");
		expect(svg).not.toContain("<path");
		expect(svg).not.toContain("1 YEAR");
		expect(svg).not.toContain("5 YEARS");
	});

	test("does not draw any sparkline or Growth of $1 chart", () => {
		const svg = renderCapitalStatsCard({ summary });
		expect(svg).not.toContain("Growth of $1</text>");
		expect(svg).not.toContain("Dec 13");
		expect(svg).not.toContain("daily</text>");
	});

	test("shows a dash for each missing metric and no projection without a CAGR", () => {
		const svg = renderCapitalStatsCard({
			summary: { ...summary, cagrSinceInceptionPct: null },
		});
		expect(svg).toContain(">—</text>");
		expect(svg).toContain("No projection yet");
		expect(svg).not.toContain("IF YOU PUT IN $1B TODAY");
	});

	test("shows the day count in the fund pulse pill without a warning", () => {
		const svg = renderCapitalStatsCard({
			summary: { ...summary, daysRunning: 5 },
		});
		expect(svg).toContain("5-DAY RECORD");
		expect(svg).toContain("Past performance is not a promise");
		expect(svg).not.toContain("unreliable");
		expect(svg).toContain("3.59%");
	});

	test("wraps the Calmar hint like the fund page", () => {
		const svg = renderCapitalStatsCard({
			summary: {
				...summary,
				maxDrawdownPct: 0.07,
				calmarSinceInception: null,
			},
		});
		expect(svg).toContain("Awaiting a real");
		expect(svg).toContain("drawdown");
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

	test("rasterizes the card PNG at 3x for a crisp embed", () => {
		const png = rasterizeCardPng(renderCapitalStatsCard({ summary }));
		const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
		expect(view.getUint32(16)).toBe(3000);
		expect(view.getUint32(20)).toBe(2100);
	}, 30_000);

	test("escapeXml handles all five entities", () => {
		expect(escapeXml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&apos;");
	});
});
