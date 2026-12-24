import { describe, expect, test } from "bun:test";

import type { RuleBacktestMetrics } from "../src/capital-rule-backtest";
import type {
	RuleReestimateCandidate,
	RuleReestimateOutcome,
} from "../src/capital-rule-reestimate";
import {
	compareRuleReestimateCandidate,
	RULE_REESTIMATE_GRID,
	RULE_REESTIMATE_MIN_TRADES,
} from "../src/capital-rule-reestimate";

function metrics(
	overrides: Partial<RuleBacktestMetrics> = {},
): RuleBacktestMetrics {
	return {
		label: "test",
		cagrPct: 26,
		sharpe: 4,
		maxDrawdownPct: 2,
		trades: 80,
		winRatePct: 70,
		avgRPct: 0.5,
		avgHoldDays: 10,
		avgDeployedPct: 70,
		maxDeployedPct: 100,
		stops: 5,
		targets: 30,
		reversals: 20,
		timeStops: 5,
		trails: 10,
		topUps: 10,
		...overrides,
	};
}

function incumbent(
	recent = metrics({ cagrPct: 20 }),
	prior = metrics({ cagrPct: 20 }),
): RuleReestimateOutcome["incumbent"] {
	return { entrySigma: 1.25, reversalExitSigma: 1, recent, prior };
}

function candidate(
	recent: Partial<RuleBacktestMetrics> = {},
	prior: Partial<RuleBacktestMetrics> = {},
): RuleReestimateCandidate {
	return {
		label: "entry -1.0",
		entrySigma: 1,
		reversalExitSigma: 1,
		recent: metrics(recent),
		prior: metrics(prior),
		passes: false,
		reasons: [],
	};
}

describe("reversal alpha re-estimate gates", () => {
	test("a candidate that beats the incumbent in both windows passes", () => {
		const reasons = compareRuleReestimateCandidate(candidate(), incumbent());
		expect(reasons).toEqual([]);
	});

	test("improvement in only one window is rejected", () => {
		const reasons = compareRuleReestimateCandidate(
			candidate({ cagrPct: 21 }, { cagrPct: 22 }),
			incumbent(),
		);
		expect(reasons.join(" ")).toMatch(/prior CAGR/);
	});

	test("a lower Sharpe, worse drawdown, or thin sample is rejected", () => {
		expect(
			compareRuleReestimateCandidate(
				candidate({ sharpe: 3.9 }),
				incumbent(),
			).join(" "),
		).toMatch(/Sharpe/);
		expect(
			compareRuleReestimateCandidate(
				candidate({ maxDrawdownPct: 2.6 }),
				incumbent(),
			).join(" "),
		).toMatch(/drawdown/);
		expect(
			compareRuleReestimateCandidate(
				candidate({ trades: RULE_REESTIMATE_MIN_TRADES - 1 }),
				incumbent(),
			).join(" "),
		).toMatch(/insufficient sample/);
	});

	test("recent CAGR must be positive even if it improves on a negative base", () => {
		const reasons = compareRuleReestimateCandidate(
			candidate({ cagrPct: -1 }, { cagrPct: 22 }),
			incumbent(
				metrics({ cagrPct: -5, sharpe: 1 }),
				metrics({ cagrPct: 10, sharpe: 1 }),
			),
		);
		expect(reasons.join(" ")).toMatch(/recent CAGR is not positive/);
	});

	test("the pre-registered grid is small and keeps the incumbent as a baseline", () => {
		expect(RULE_REESTIMATE_GRID.length).toBeGreaterThan(2);
		expect(RULE_REESTIMATE_GRID.length).toBeLessThanOrEqual(6);
		expect(
			RULE_REESTIMATE_GRID.some(
				(entry) => entry.entrySigma === 1.25 && entry.reversalExitSigma === 1,
			),
		).toBe(true);
	});
});
