import { describe, expect, test } from "bun:test";

import {
	type CapitalTermsInput,
	rasterizeTermsPng,
	renderCapitalTermsSvg,
} from "../src/lib/capital-terms";

const input: CapitalTermsInput = {
	displayName: "Blasted Stocks",
	daysRunning: 14,
	asOfIso: "2026-12-21T12:00:00.000Z",
	feeSchedule: [
		{ label: "Daily", feeBps: 2500 },
		{ label: "Weekly", feeBps: 1500 },
		{ label: "Monthly", feeBps: 500 },
	],
	withdrawalPerformanceFeeEnabled: true,
	withdrawalPerformanceFeeBps: 1000,
	withdrawalExitFeeBps: 0,
};

describe("capital risks and terms image", () => {
	test("renders the live fees, entry date and limits from its input", () => {
		const svg = renderCapitalTermsSvg(input);
		expect(svg).toContain("Risks &amp; Terms");
		expect(svg).toContain(
			"NEW INVESTOR ENTRY OPENS 1 JANUARY 2027 AT 00:00 UTC",
		);
		expect(svg).toContain("$1,000,000,000");
		expect(svg).toContain("daily 25% / weekly 15% / monthly 5%");
		expect(svg).toContain("Withdrawal fee: 10% of profit");
		expect(svg).toContain("Exit fee: none");
		expect(svg).toContain("locked for 15 minutes");
		expect(svg).toContain("not a forecast");
		expect(svg).toContain("14-day live record");
		expect(svg).toContain(
			'fill="#08765d" font-family="DejaVu Serif, Georgia, serif" font-size="34"',
		);
		expect(svg).not.toContain("Torn dollars");
		expect(svg).not.toContain("existing investors can top up");
		expect(svg).not.toContain("permitted by Torn");
		expect(svg).toContain("Only invest money you can afford to lose.");
	});

	test("switches to 'entry is open' after the entry date", () => {
		const svg = renderCapitalTermsSvg({
			...input,
			asOfIso: "2027-01-01T00:00:00.000Z",
		});
		expect(svg).toContain("New investor entry is open.");
		expect(svg).not.toContain("NEW INVESTOR ENTRY OPENS");
	});

	test("reflects changed fees and exit fee automatically", () => {
		const svg = renderCapitalTermsSvg({
			...input,
			withdrawalPerformanceFeeBps: 1250,
			withdrawalExitFeeBps: 100,
		});
		expect(svg).toContain("Withdrawal fee: 12.5% of profit");
		expect(svg).toContain("Exit fee: 1% of gross");
	});

	test("rasterizes at 3000px wide for a crisp postable image", () => {
		const png = rasterizeTermsPng(renderCapitalTermsSvg(input));
		const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
		expect(view.getUint32(16)).toBe(3000);
		expect(view.getUint32(20)).toBeGreaterThan(3000);
	}, 30_000);
});
