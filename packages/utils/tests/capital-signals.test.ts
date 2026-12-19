import { describe, expect, test } from "bun:test";

import {
	type CapitalCandle,
	type CapitalStockFeatures,
	computeFeatures,
	computeMarketRegime,
	describeBuyReason,
	evaluateExit,
	planEntry,
	scoreStock,
	targetStockWeightPct,
} from "../src/capital-signals";

function makeCandles(
	count: number,
	options: {
		start?: number;
		intervalSeconds?: number;
		base?: number;
		drift?: number;
		wobble?: number;
	} = {},
): CapitalCandle[] {
	const start = options.start ?? Date.UTC(2025, 0, 1) / 1000;
	const interval = options.intervalSeconds ?? 86_400;
	const base = options.base ?? 100;
	const drift = options.drift ?? 0.1;
	const wobble = options.wobble ?? 2;
	const candles: CapitalCandle[] = [];
	let previous = base;
	for (let i = 0; i < count; i++) {
		const close = base + i * drift + Math.sin(i / 3) * wobble;
		const open = previous;
		const high = Math.max(open, close) + 1;
		const low = Math.min(open, close) - 1;
		candles.push({
			timestamp: start + i * interval,
			open,
			high,
			low,
			close,
		});
		previous = close;
	}
	return candles;
}

describe("capital signals", () => {
	test("computes features from a rising series", () => {
		const candles = makeCandles(120);
		const last = candles[candles.length - 1];
		expect(last).toBeDefined();
		const features = computeFeatures({
			stockId: 1,
			price: last?.close ?? 0,
			candles,
			regimeOn: true,
		});
		expect(features).not.toBeNull();
		if (!features) return;
		expect(features.historyDays).toBeGreaterThan(100);
		expect(features.returns.d7).not.toBeNull();
		expect(features.returns.d30).not.toBeNull();
		expect(features.ema20).toBeGreaterThan(0);
		expect(features.atr).toBeGreaterThan(0);
		expect(features.volatilityPct).toBeGreaterThan(0);
	});

	test("scores an uptrend as eligible and blocks overextension", () => {
		const candles = makeCandles(120, { drift: 0.3, wobble: 0.5 });
		const last = candles[candles.length - 1];
		const features = computeFeatures({
			stockId: 1,
			price: (last?.close ?? 0) * 1.01,
			candles,
			regimeOn: true,
		});
		expect(features).not.toBeNull();
		if (!features) return;
		const score = scoreStock(features, {
			minEntryScore: 50,
			maxRsi: 75,
			overboughtSigma: 2,
		});
		expect(score.score).toBeGreaterThan(0);
		expect(score.components.trend).toBeGreaterThan(0);

		const overbought = scoreStock(
			{
				...features,
				rsi14: 95,
				zscore20: 3,
			},
			{ minEntryScore: 50, maxRsi: 75, overboughtSigma: 2 },
		);
		expect(overbought.flags).toContain("overbought");
		expect(overbought.eligible).toBe(false);
	});

	test("reversal mode buys an oversold dip and ignores a rising series", () => {
		const candles = makeCandles(120, { drift: 0, wobble: 1 });
		for (let i = 0; i < 5; i++) {
			const candle = candles[candles.length - 5 + i];
			if (candle) candle.close = 100 - (i + 1) * 1.4;
		}
		const last = candles[candles.length - 1];
		const features = computeFeatures({
			stockId: 1,
			price: last?.close ?? 0,
			candles,
			regimeOn: true,
		});
		expect(features).not.toBeNull();
		if (!features) return;

		const dip = scoreStock(features, {
			mode: "reversal",
			minEntryScore: 50,
			maxRsi: 75,
			overboughtSigma: 2,
			reversalEntrySigma: 1,
		});
		expect(dip.eligible).toBe(true);
		expect(dip.components.trend).toBeGreaterThan(50);

		const rising = makeCandles(120, { drift: 0.3, wobble: 0.5 });
		const risingLast = rising[rising.length - 1];
		const risingFeatures = computeFeatures({
			stockId: 2,
			price: risingLast?.close ?? 0,
			candles: rising,
			regimeOn: true,
		});
		expect(risingFeatures).not.toBeNull();
		if (!risingFeatures) return;
		const notOversold = scoreStock(risingFeatures, {
			mode: "reversal",
			minEntryScore: 50,
			maxRsi: 75,
			overboughtSigma: 2,
			reversalEntrySigma: 1,
		});
		expect(notOversold.flags).toContain("not_oversold");
		expect(notOversold.eligible).toBe(false);
	});

	test("reversal mode flags overbought, volatility and falling knives", () => {
		const candles = makeCandles(120, { drift: 0.2 });
		const last = candles[candles.length - 1];
		const features = computeFeatures({
			stockId: 1,
			price: last?.close ?? 0,
			candles,
			regimeOn: true,
		});
		expect(features).not.toBeNull();
		if (!features) return;
		const config = {
			mode: "reversal" as const,
			minEntryScore: 40,
			maxRsi: 75,
			overboughtSigma: 2,
			reversalEntrySigma: 1,
		};
		const overbought = scoreStock(
			{ ...features, zscore20: -2, rsi14: 90 },
			config,
		);
		expect(overbought.flags).toContain("overbought");
		expect(overbought.eligible).toBe(false);

		const volatile = scoreStock(
			{ ...features, zscore20: -2, rsi14: 40, volatilityPct: 90 },
			config,
		);
		expect(volatile.flags).toContain("too_volatile");
		expect(volatile.eligible).toBe(false);

		const knife = scoreStock(
			{ ...features, zscore20: -2, rsi14: 40, drawdown90Pct: -70 },
			config,
		);
		expect(knife.flags).toContain("falling_knife");
		expect(knife.eligible).toBe(false);
	});

	test("reversal mode exits when price mean-reverts", () => {
		const config = {
			trailingTriggerR: 1,
			trailingAtrMultiplier: 1.5,
			trailingPct: 6,
			tightenTrailPct: 4,
			scaleOutR: 5,
			scaleOutFraction: 0.3333,
			timeStopDays: 20,
		};
		const reverted = evaluateExit({
			entryPrice: 94,
			price: 100.5,
			peakPrice: 100.5,
			stopPrice: 90,
			atr: 2,
			ema20: 99,
			ema50: 101,
			score: 40,
			daysHeld: 4,
			scaledOut: false,
			mode: "reversal",
			meanPrice: 100,
			zscore20: 0.1,
			reversalExitSigma: 0,
			config,
		});
		expect(reverted.action).toBe("sell");
		expect(reverted.reason).toContain("Mean reversion");

		const stillBelow = evaluateExit({
			entryPrice: 94,
			price: 96,
			peakPrice: 96,
			stopPrice: 90,
			atr: 2,
			ema20: 99,
			ema50: 101,
			score: 80,
			daysHeld: 4,
			scaledOut: false,
			mode: "reversal",
			meanPrice: 100,
			zscore20: -0.6,
			reversalExitSigma: 0,
			config,
		});
		expect(stillBelow.action).toBe("hold");
	});

	test("detects the market regime from daily closes", () => {
		const rising = makeCandles(60, { drift: 0.5 });
		expect(computeMarketRegime(rising, 50).on).toBe(true);

		const falling = makeCandles(60, { drift: -0.5 });
		expect(computeMarketRegime(falling, 50).on).toBe(false);
	});

	test("sizes entries by risk, weight and cash", () => {
		const plan = planEntry({
			nav: "100000000000",
			freeCash: "50000000000",
			price: 100,
			atr: 2,
			existingWeightPct: 0,
			config: {
				riskPerTradePct: 0.5,
				maxStockWeightPct: 20,
				stopAtrMultiplier: 2,
				stopMinPct: 4,
				minNotional: "10000000",
			},
		});
		expect(plan.shares).toBeGreaterThan(0);
		expect(plan.stopPrice).toBeLessThan(100);
		expect(plan.targetPrice).toBeGreaterThan(100);
		expect(plan.positionPct).toBeLessThanOrEqual(20);
		expect(plan.riskAmount / 100_000_000_000).toBeLessThanOrEqual(0.005 + 1e-9);
	});

	test("derives the target weight from the confidence multiplier", () => {
		const target = (sizeMultiplier: number) =>
			targetStockWeightPct({
				maxStockWeightPct: 12,
				maxSizeMultiplier: 1.5,
				sizeMultiplier,
			});
		expect(target(0.5)).toBeCloseTo(4, 6);
		expect(target(1)).toBeCloseTo(8, 6);
		expect(target(1.5)).toBeCloseTo(12, 6);
	});

	test("blocks a position below the minimum notional", () => {
		const plan = planEntry({
			nav: "100000000000",
			freeCash: "50000000000",
			price: 100,
			atr: 2,
			existingWeightPct: 0,
			config: {
				riskPerTradePct: 0.0001,
				maxStockWeightPct: 20,
				stopAtrMultiplier: 2,
				stopMinPct: 4,
				minNotional: "10000000",
			},
		});
		expect(plan.shares).toBe(0);
	});

	test("exits on stop, trail, scale-out and time stop", () => {
		const config = {
			trailingTriggerR: 1,
			trailingAtrMultiplier: 1.5,
			trailingPct: 6,
			tightenTrailPct: 4,
			scaleOutR: 2,
			scaleOutFraction: 0.3333,
			timeStopDays: 20,
		};

		const stop = evaluateExit({
			entryPrice: 100,
			price: 94,
			peakPrice: 105,
			stopPrice: 95,
			atr: 2,
			ema20: 98,
			ema50: 97,
			score: 70,
			daysHeld: 2,
			scaledOut: false,
			config,
		});
		expect(stop.action).toBe("sell");

		const scale = evaluateExit({
			entryPrice: 100,
			price: 112,
			peakPrice: 112,
			stopPrice: 95,
			atr: 2,
			ema20: 105,
			ema50: 102,
			score: 80,
			daysHeld: 10,
			scaledOut: false,
			config,
		});
		expect(scale.action).toBe("scale_out");
		expect(scale.fraction).toBeGreaterThan(0);

		const time = evaluateExit({
			entryPrice: 100,
			price: 101,
			peakPrice: 102,
			stopPrice: 95,
			atr: 2,
			ema20: 101,
			ema50: 100,
			score: 70,
			daysHeld: 25,
			scaledOut: false,
			config,
		});
		expect(time.action).toBe("sell");
	});

	test("every exit branch reports its own reason code", () => {
		// The engine maps `reasonCode` straight onto the order/fill `exit_reason`
		// that the desk and the outcome review read. A branch that silently
		// changes code would corrupt the realized-R mix after live starts.
		const base = {
			entryPrice: 100,
			stopPrice: 90,
			atr: 2,
			ema20: 101,
			ema50: 100,
			score: 70,
			daysHeld: 5,
			scaledOut: false,
		};
		const config = {
			trailingTriggerR: 1,
			trailingAtrMultiplier: 2,
			trailingPct: 2,
			tightenTrailPct: 1.5,
			scaleOutR: 1,
			scaleOutFraction: 0.3333,
			timeStopDays: 20,
		};

		const stop = evaluateExit({
			...base,
			price: 90,
			peakPrice: 100,
			config,
		});
		expect(stop.reasonCode).toBe("stop");
		expect(stop.fraction).toBe(1);

		// +1R, then a 4-point giveback from the 120 peak.
		const trail = evaluateExit({
			...base,
			price: 110,
			peakPrice: 120,
			config,
		});
		expect(trail.reasonCode).toBe("trail");
		expect(trail.fraction).toBe(1);

		const scale = evaluateExit({
			...base,
			price: 110,
			peakPrice: 110,
			config,
		});
		expect(scale.reasonCode).toBe("scale_out");
		expect(scale.action).toBe("scale_out");
		expect(scale.fraction).toBeCloseTo(config.scaleOutFraction, 4);

		const target = evaluateExit({
			...base,
			price: 125,
			peakPrice: 125,
			targetPrice: 125,
			config: { ...config, scaleOutR: 5 },
		});
		expect(target.reasonCode).toBe("target");

		const tightened = evaluateExit({
			...base,
			price: 115,
			peakPrice: 120,
			scaledOut: true,
			config: {
				...config,
				trailingTriggerR: 5,
				tightenTrailPct: 1.5,
			},
		});
		expect(tightened.reasonCode).toBe("tighten_trail");

		const time = evaluateExit({
			...base,
			price: 105,
			peakPrice: 105,
			daysHeld: 20,
			config,
		});
		expect(time.reasonCode).toBe("time");

		const reversal = evaluateExit({
			...base,
			price: 105,
			peakPrice: 105,
			mode: "reversal",
			meanPrice: 100,
			zscore20: 1,
			config,
		});
		expect(reversal.reasonCode).toBe("reversal");

		const hold = evaluateExit({
			...base,
			price: 101,
			peakPrice: 101,
			config,
		});
		expect(hold.reasonCode).toBe("none");
		expect(hold.action).toBe("hold");
	});
});

describe("frozen stop and exit ladder", () => {
	const exitConfig = {
		trailingTriggerR: 1,
		trailingAtrMultiplier: 2,
		trailingPct: 2,
		tightenTrailPct: 1.5,
		scaleOutR: 1,
		scaleOutFraction: 0.3333,
		timeStopDays: 20,
	};

	test("entry stop uses realistic Torn ATRs and clamps the geometry", () => {
		// A 0.6% daily ATR on a $381 stock: 3 × ATR ≈ $6.86 (1.8%), inside the
		// 1.5–3% band. The old 4% floor would have risked $15.24.
		const plan = planEntry({
			nav: "100000000000",
			freeCash: "50000000000",
			price: 381,
			atr: 2.29,
			existingWeightPct: 0,
			config: {
				riskPerTradePct: 0.5,
				maxStockWeightPct: 12,
				stopAtrMultiplier: 3,
				stopMinPct: 1.5,
				stopMaxPct: 3,
				targetR: 2,
				minNotional: "10000000",
			},
		});
		const stopPct = ((381 - plan.stopPrice) / 381) * 100;
		expect(stopPct).toBeGreaterThan(1.5);
		expect(stopPct).toBeLessThan(3);
		expect(plan.targetPrice).toBeCloseTo(381 + (381 - plan.stopPrice) * 2, 6);
	});

	test("R does not move when ATR changes after entry", () => {
		const stopPrice = 98.2; // frozen entry stop
		const atSlowAtr = evaluateExit({
			entryPrice: 100,
			price: 101.8,
			peakPrice: 101.8,
			stopPrice,
			atr: 0.6,
			ema20: 100,
			ema50: 99,
			score: 80,
			daysHeld: 3,
			scaledOut: false,
			mode: "reversal",
			zscore20: 0.2,
			reversalExitSigma: 1,
			config: exitConfig,
		});
		const atFastAtr = evaluateExit({
			entryPrice: 100,
			price: 101.8,
			peakPrice: 101.8,
			stopPrice,
			atr: 3,
			ema20: 100,
			ema50: 99,
			score: 80,
			daysHeld: 3,
			scaledOut: false,
			mode: "reversal",
			zscore20: 0.2,
			reversalExitSigma: 1,
			config: exitConfig,
		});
		expect(atSlowAtr.rMultiple).toBeCloseTo(1, 6);
		expect(atFastAtr.rMultiple).toBeCloseTo(1, 6);
	});

	test("trailing stop measures from the since-entry peak, not a pre-entry high", () => {
		const base = {
			entryPrice: 100,
			price: 102,
			stopPrice: 98,
			atr: 0.6,
			ema20: 100,
			ema50: 99,
			score: 80,
			daysHeld: 3,
			scaledOut: true,
			// Disable the +1R trim so this test isolates the trail.
			config: { ...exitConfig, scaleOutR: 5 },
		};
		// Never made a new high: the 30-day high (105) is irrelevant.
		const noNewHigh = evaluateExit({
			...base,
			peakPrice: 102,
			mode: "momentum",
		});
		expect(noNewHigh.action).toBe("hold");

		// Peaked at 104.1 and has fallen more than the 2% trail.
		const trailed = evaluateExit({
			...base,
			peakPrice: 104.1,
			mode: "momentum",
		});
		expect(trailed.action).toBe("sell");
		expect(trailed.reasonCode).toBe("trail");
	});

	test("trims a third at +1R and uses the +2R target for the rest", () => {
		const base = {
			entryPrice: 100,
			stopPrice: 98,
			targetPrice: 104,
			atr: 0.6,
			ema20: 100,
			ema50: 99,
			score: 80,
			daysHeld: 3,
			mode: "reversal" as const,
			zscore20: 0.2,
			reversalExitSigma: 1,
			config: exitConfig,
		};
		const trim = evaluateExit({
			...base,
			price: 102,
			peakPrice: 102,
			scaledOut: false,
		});
		expect(trim.action).toBe("scale_out");
		expect(trim.reasonCode).toBe("scale_out");

		const target = evaluateExit({
			...base,
			price: 104,
			peakPrice: 104,
			scaledOut: true,
		});
		expect(target.action).toBe("sell");
		expect(target.reasonCode).toBe("target");
	});

	test("reversal exits at the upper band, not at the mean", () => {
		const base = {
			entryPrice: 100,
			price: 100.5,
			peakPrice: 100.5,
			stopPrice: 98,
			atr: 0.6,
			ema20: 100.5,
			ema50: 101,
			score: 40,
			daysHeld: 4,
			scaledOut: true,
			mode: "reversal" as const,
			meanPrice: 100,
			reversalExitSigma: 1,
			config: { ...exitConfig, scaleOutR: 5 },
		};
		const atMean = evaluateExit({ ...base, zscore20: 0.2 });
		expect(atMean.action).toBe("hold");

		const atUpperBand = evaluateExit({ ...base, zscore20: 1.1 });
		expect(atUpperBand.action).toBe("sell");
		expect(atUpperBand.reasonCode).toBe("reversal");
	});

	test("the z-exit can be gated behind a minimum R multiple", () => {
		const base = {
			entryPrice: 100,
			stopPrice: 98,
			atr: 0.6,
			ema20: 100,
			ema50: 101,
			score: 40,
			daysHeld: 4,
			scaledOut: true,
			mode: "reversal" as const,
			meanPrice: 100,
			zscore20: 1.1,
			reversalExitSigma: 1,
			config: { ...exitConfig, scaleOutR: 5, zExitMinR: 1 },
		};
		// z has recovered (+1.1σ) but the trade is only +0.25R: hold.
		const tooSmall = evaluateExit({
			...base,
			price: 100.5,
			peakPrice: 100.5,
		});
		expect(tooSmall.action).toBe("hold");

		// Same z, now at +1R: the thesis exit is allowed.
		const atOneR = evaluateExit({
			...base,
			price: 102,
			peakPrice: 102,
		});
		expect(atOneR.action).toBe("sell");
		expect(atOneR.reasonCode).toBe("reversal");
	});

	test("confidence sizing stays inside the per-name cap", () => {
		const config = {
			riskPerTradePct: 0.5,
			maxStockWeightPct: 12,
			stopAtrMultiplier: 3,
			stopMinPct: 1.5,
			stopMaxPct: 3,
			targetR: 2,
			minNotional: "10000000",
		};
		const low = planEntry({
			nav: "100000000000",
			freeCash: "100000000000",
			price: 100,
			atr: 0.6,
			existingWeightPct: 0,
			sizeMultiplier: 0.5,
			maxSizeMultiplier: 1.5,
			config,
		});
		const high = planEntry({
			nav: "100000000000",
			freeCash: "100000000000",
			price: 100,
			atr: 0.6,
			existingWeightPct: 0,
			sizeMultiplier: 1.5,
			maxSizeMultiplier: 1.5,
			config,
		});
		expect(low.positionPct).toBeCloseTo(4, 1);
		expect(high.positionPct).toBeCloseTo(12, 1);
	});
});

describe("describeBuyReason", () => {
	function features(overrides: Partial<CapitalStockFeatures> = {}) {
		const candles = makeCandles(120, { drift: 0.3, wobble: 0.5 });
		const last = candles[candles.length - 1];
		const base = computeFeatures({
			stockId: 1,
			price: (last?.close ?? 0) * 1.01,
			candles,
			regimeOn: true,
		});
		if (!base) throw new Error("features failed to compute");
		return { ...base, ...overrides };
	}

	test("reversal reason explains the dip, flow and drawdown", () => {
		const reason = describeBuyReason(
			features({
				zscore20: -1.62,
				sharesChange7Pct: 1.24,
				drawdown30Pct: -6.4,
			}),
			"reversal",
		);
		expect(reason).toContain("Buy the dip");
		expect(reason).toContain("1.6σ below its 20-day mean");
		expect(reason).toContain("7-day shares +1.2% (net inflow)");
		expect(reason).toContain("down 6.4% from its 30-day high");
	});

	test("reversal reason names outflow and skips a shallow drawdown", () => {
		const reason = describeBuyReason(
			features({
				zscore20: -1.3,
				sharesChange7Pct: -0.8,
				drawdown30Pct: -1,
			}),
			"reversal",
		);
		expect(reason).toContain("net outflow");
		expect(reason).not.toContain("30-day high");
	});

	test("reversal reason omits flow when the store has none", () => {
		const reason = describeBuyReason(
			features({
				zscore20: -1.4,
				sharesChange7Pct: null,
				sharesChange30Pct: null,
			}),
			"reversal",
		);
		expect(reason).not.toContain("shares");
	});

	test("momentum reason describes an uptrend and relative strength", () => {
		const reason = describeBuyReason(
			features({
				ema20: 105,
				ema50: 100,
				rsi14: 58,
				returns: { ...features().returns, d30: 4.2 },
				relativeStrength30Pct: 3.1,
			}),
			"momentum",
		);
		expect(reason).toContain("Trending up");
		expect(reason).toContain("+4.2% over 30 days");
		expect(reason).toContain("RSI 58");
		expect(reason).toContain("outperforming the market by 3.1%");
	});
});

describe("exit logic edge cases", () => {
	const exitConfig = {
		trailingTriggerR: 1,
		trailingAtrMultiplier: 2,
		trailingPct: 2,
		tightenTrailPct: 1.5,
		scaleOutR: 1,
		scaleOutFraction: 0.3333,
		timeStopDays: 20,
		zExitMinR: 0,
	};

	test("reversal z-exit respects mean reversion above zero R (legacy)", () => {
		// zscore20 >= reversalExitSigma (1) triggers the exit
		const atMean = evaluateExit({
			entryPrice: 100,
			stopPrice: 98,
			price: 100.5,
			peakPrice: 100.5,
			atr: 0.6,
			ema20: 100,
			ema50: 101,
			score: 40,
			daysHeld: 5,
			scaledOut: true,
			mode: "reversal",
			meanPrice: 100,
			zscore20: 1.1,
			reversalExitSigma: 1,
			config: { ...exitConfig, scaleOutR: 5 },
		});
		expect(atMean.action).toBe("sell");
		expect(atMean.reasonCode).toBe("reversal");
	});

	test("reversal z-exit with zExitMinR=1 blocks early mean reversion", () => {
		// z recovered but R < 1, so zExitMinR=1 blocks
		const atMean = evaluateExit({
			entryPrice: 100,
			stopPrice: 98,
			price: 100.5,
			peakPrice: 100.5,
			atr: 0.6,
			ema20: 100,
			ema50: 101,
			score: 40,
			daysHeld: 5,
			scaledOut: true,
			mode: "reversal",
			meanPrice: 100,
			zscore20: 1.1,
			reversalExitSigma: 1,
			config: { ...exitConfig, scaleOutR: 5, zExitMinR: 1 },
		});
		// R = (100.5 - 100) / 2 = 0.25 < 1, so hold
		expect(atMean.action).toBe("hold");
	});

	test("trailing stop tightens after +1R scale out", () => {
		const base = {
			entryPrice: 100,
			stopPrice: 98,
			targetPrice: 104,
			atr: 0.6,
			ema20: 100,
			ema50: 99,
			score: 80,
			daysHeld: 3,
			mode: "reversal" as const,
			zscore20: 0.2,
			reversalExitSigma: 1,
			config: exitConfig,
		};
		const beforeTrim = evaluateExit({
			...base,
			price: 101.5,
			peakPrice: 101.5,
			scaledOut: false,
		});
		expect(beforeTrim.action).toBe("hold");
		const afterTrim = evaluateExit({
			...base,
			price: 103.5,
			peakPrice: 104,
			scaledOut: true,
		});
		expect(afterTrim.action).toBe("hold");
		const trailed = evaluateExit({
			...base,
			price: 102,
			peakPrice: 104,
			scaledOut: true,
		});
		expect(trailed.action).toBe("sell");
		expect(trailed.reasonCode).toBe("tighten_trail");
	});

	test("time stop fires regardless of other conditions", () => {
		const base = {
			entryPrice: 100,
			stopPrice: 98,
			targetPrice: 104,
			atr: 0.6,
			ema20: 100,
			ema50: 99,
			score: 80,
			scaledOut: false,
			mode: "reversal" as const,
			zscore20: -1.5,
			reversalExitSigma: 1,
			config: { ...exitConfig, timeStopDays: 5 },
		};
		const timedOut = evaluateExit({
			...base,
			price: 101,
			peakPrice: 101,
			daysHeld: 6,
		});
		expect(timedOut.action).toBe("sell");
		expect(timedOut.reasonCode).toBe("time");
	});

	test("scale out fires once at +1R", () => {
		const base = {
			entryPrice: 100,
			stopPrice: 98,
			targetPrice: 104,
			atr: 0.6,
			ema20: 100,
			ema50: 99,
			score: 80,
			daysHeld: 3,
			scaledOut: false,
			mode: "reversal" as const,
			zscore20: 0.2,
			reversalExitSigma: 1,
			config: { ...exitConfig, scaleOutR: 1 },
		};
		const atOneR = evaluateExit({
			...base,
			price: 102,
			peakPrice: 102,
		});
		expect(atOneR.action).toBe("scale_out");
		expect(atOneR.reasonCode).toBe("scale_out");
		expect(atOneR.fraction).toBeCloseTo(1 / 3, 2);

		const alreadyScaled = evaluateExit({
			...base,
			price: 103,
			peakPrice: 103,
			scaledOut: true,
		});
		expect(alreadyScaled.action).not.toBe("scale_out");
	});

	test("hard stop is immutable and ignores ATR changes", () => {
		const stopPrice = 98;
		const atLowAtr = evaluateExit({
			entryPrice: 100,
			price: 97.5,
			peakPrice: 105,
			stopPrice,
			atr: 0.2,
			ema20: 99,
			ema50: 98,
			score: 70,
			daysHeld: 2,
			scaledOut: false,
			mode: "reversal",
			zscore20: -1.5,
			reversalExitSigma: 1,
			config: exitConfig,
		});
		const atHighAtr = evaluateExit({
			entryPrice: 100,
			price: 97.5,
			peakPrice: 105,
			stopPrice,
			atr: 5.0,
			ema20: 99,
			ema50: 98,
			score: 70,
			daysHeld: 2,
			scaledOut: false,
			mode: "reversal",
			zscore20: -1.5,
			reversalExitSigma: 1,
			config: exitConfig,
		});
		expect(atLowAtr.action).toBe("sell");
		expect(atLowAtr.reasonCode).toBe("stop");
		expect(atHighAtr.action).toBe("sell");
		expect(atHighAtr.reasonCode).toBe("stop");
	});
});
