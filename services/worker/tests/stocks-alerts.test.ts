import { describe, expect, test } from "bun:test";

import { parseMoney } from "@sentinel/utils";

import {
	decideEdgeAlert,
	detectPriceTrend,
	formatTrendAlert,
	type TrendPoint,
} from "../src/handlers/stocks/alerts.handler";

const PERIODS = 3;
const MIN_MOVE_PCT = 1;

function series(values: string[]): TrendPoint[] {
	return values.map((navPerUnit) => ({ navPerUnit }));
}

const NOW = 1_000_000_000_000;
const COOLDOWN_MS = 60 * 60_000;

function decide(
	overrides: Partial<Parameters<typeof decideEdgeAlert>[0]> = {},
) {
	return decideEdgeAlert({
		previous: undefined,
		holds: false,
		reset: false,
		firedAt: undefined,
		now: NOW,
		cooldownMs: COOLDOWN_MS,
		...overrides,
	});
}

describe("capital alert edge gate", () => {
	test("seeds an already-true condition without alerting on boot", () => {
		const decision = decide({ previous: undefined, holds: true });
		expect(decision.fire).toBe(false);
		expect(decision.wasTrue).toBe(true);
		expect(decision.firedAt).toBeUndefined();
	});

	test("fires on a rising edge then stays quiet while it holds", () => {
		const rising = decide({ previous: false, holds: true });
		expect(rising.fire).toBe(true);
		expect(rising.firedAt).toBe(NOW);
		const sustained = decide({
			previous: true,
			holds: true,
			firedAt: NOW,
			now: NOW + 10 * 60_000,
		});
		expect(sustained.fire).toBe(false);
		expect(sustained.wasTrue).toBe(true);
	});

	test("does not re-arm inside the hysteresis band", () => {
		const decision = decide({ previous: true, holds: false, reset: false });
		expect(decision.fire).toBe(false);
		expect(decision.wasTrue).toBe(true);
	});

	test("cooldown suppresses a quick re-cross but still arms it", () => {
		const rearmed = decide({ previous: true, holds: false, reset: true });
		expect(rearmed.wasTrue).toBe(false);
		const recross = decide({
			previous: false,
			holds: true,
			firedAt: NOW,
			now: NOW + 30 * 60_000,
		});
		expect(recross.fire).toBe(false);
		expect(recross.wasTrue).toBe(true);
	});

	test("fires again only after a reset and an elapsed cooldown", () => {
		const reset = decide({ previous: true, holds: false, reset: true });
		const recross = decide({
			previous: reset.wasTrue,
			holds: true,
			firedAt: NOW,
			now: NOW + COOLDOWN_MS + 1_000,
		});
		expect(recross.fire).toBe(true);
		expect(recross.firedAt).toBe(NOW + COOLDOWN_MS + 1_000);
	});

	test("keeps state untouched when there is no signal to judge", () => {
		const decision = decide({ previous: false, holds: false, reset: false });
		expect(decision.fire).toBe(false);
		expect(decision.wasTrue).toBe(false);
		expect(decision.firedAt).toBeUndefined();
	});
});

describe("capital unit-price trend insights", () => {
	test("words a rise as 'has risen by x% in y hours'", () => {
		const alert = formatTrendAlert(
			{ direction: "up", changePct: 1.25 },
			PERIODS,
		);
		expect(alert.body).toBe("Unit price has risen by 1.25% in 3 hours.");
		expect(alert.changeLabel).toBe("+1.25%");
	});

	test("words a fall as 'has fallen by x% in y hours'", () => {
		const alert = formatTrendAlert(
			{ direction: "down", changePct: -2.5 },
			PERIODS,
		);
		expect(alert.body).toBe("Unit price has fallen by 2.50% in 3 hours.");
		expect(alert.changeLabel).toBe("-2.50%");
	});

	test("detects a meaningful three-hour rise", () => {
		const trend = detectPriceTrend(
			series(["1.0000", "1.0040", "1.0080", "1.0120"]),
			parseMoney("1.0120"),
			PERIODS,
			MIN_MOVE_PCT,
		);
		expect(trend?.direction).toBe("up");
		expect(trend?.changePct).toBeCloseTo(1.2, 6);
	});

	test("detects a meaningful three-hour fall", () => {
		const trend = detectPriceTrend(
			series(["1.0200", "1.0160", "1.0120", "1.0080"]),
			parseMoney("1.0080"),
			PERIODS,
			MIN_MOVE_PCT,
		);
		expect(trend?.direction).toBe("down");
	});

	test("ignores sub-cent noise while the unit price sits at par", () => {
		expect(
			detectPriceTrend(
				series(["1.0000", "1.0001", "1.0002", "1.0003"]),
				parseMoney("1.0003"),
				PERIODS,
				MIN_MOVE_PCT,
			),
		).toBeNull();
	});

	test("ignores flat hourly snapshots", () => {
		expect(
			detectPriceTrend(
				series(["1.0000", "1.0000", "1.0000", "1.0000"]),
				parseMoney("1.0000"),
				PERIODS,
				MIN_MOVE_PCT,
			),
		).toBeNull();
	});

	test("ignores a streak whose current mark has already reversed", () => {
		expect(
			detectPriceTrend(
				series(["1.0000", "1.0050", "1.0100", "1.0150"]),
				parseMoney("1.0010"),
				PERIODS,
				MIN_MOVE_PCT,
			),
		).toBeNull();
	});

	test("ignores mixed directions and too-short history", () => {
		expect(
			detectPriceTrend(
				series(["1.0000", "1.0100", "0.9900", "1.0000"]),
				parseMoney("1.0000"),
				PERIODS,
				MIN_MOVE_PCT,
			),
		).toBeNull();
		expect(
			detectPriceTrend(
				series(["1.0000", "1.0100", "1.0200"]),
				parseMoney("1.0200"),
				PERIODS,
				MIN_MOVE_PCT,
			),
		).toBeNull();
	});
});
