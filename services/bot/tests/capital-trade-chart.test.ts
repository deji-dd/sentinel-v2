import { describe, expect, it } from "bun:test";

import type { CapitalTradeContext } from "@sentinel/schemas";

import {
	buildCapitalTradeChartConfig,
	type ChartCandle,
} from "../src/lib/capital-trade-chart";
import { renderChartPng } from "../src/lib/chart-render";

function candles(count = 80): ChartCandle[] {
	const start = Date.UTC(2026, 0, 1);
	return Array.from({ length: count }, (_, index) => ({
		bucketStart: new Date(start + index * 86_400_000),
		close: 100 + Math.sin(index / 8) * 4 + (index < 30 ? -index * 0.06 : 0),
	}));
}

function buyTrade(): CapitalTradeContext {
	const series = candles();
	return {
		side: "buy",
		exitPrice: 97.5,
		filled: true,
		entryPrice: 97.5,
		stopPrice: 95.55,
		targetPrice: 101.4,
		entryAt: series[series.length - 1]?.bucketStart.toISOString() ?? null,
		exitAt: series[series.length - 1]?.bucketStart.toISOString() ?? null,
		score: 78,
		zscore20: -1.62,
		sma20: 101.1,
		sd20: 2.2,
		rsi14: 29,
		sharesChange7Pct: 1.2,
		drawdown30Pct: -5.3,
	};
}

function sellTrade(): CapitalTradeContext {
	const series = candles();
	return {
		side: "sell",
		exitPrice: 101.8,
		filled: true,
		entryPrice: 96.4,
		stopPrice: 94.5,
		targetPrice: 100.3,
		entryAt: series[15]?.bucketStart.toISOString() ?? null,
		exitAt: series[series.length - 1]?.bucketStart.toISOString() ?? null,
		score: 71,
		zscore20: 1.1,
		rMultiple: 1.8,
		totalPnl: "1250.5",
		totalPnlPct: 4.2,
		heldDays: 64,
		exitReason: "reversal",
	};
}

type TradeConfig = NonNullable<ReturnType<typeof buildCapitalTradeChartConfig>>;
type Point = { x: number; y: number | null };

function annotation(
	config: TradeConfig,
	key: string,
): Record<string, unknown> | undefined {
	const annotations = config.options?.plugins?.annotation?.annotations as
		Record<string, Record<string, unknown>> | undefined;
	return annotations?.[key];
}

function annotationContent(config: TradeConfig, key: string): string {
	const label = annotation(config, key)?.label as
		{ content?: unknown } | undefined;
	return typeof label?.content === "string" ? label.content : "";
}

function annotationValue(config: TradeConfig, key: string): unknown {
	return annotation(config, key)?.value;
}

function series(config: TradeConfig, label: string): Point[] {
	const dataset = config.data.datasets.find((set) => set.label === label);
	return (dataset?.data ?? []) as Point[];
}

describe("Capital trade chart", () => {
	it("draws the buy signal against the SMA band and frozen risk levels", () => {
		const config = buildCapitalTradeChartConfig({
			title: "[TSB] Buy 1,000 shares",
			candles: candles(),
			trade: buyTrade(),
		});

		expect(config).not.toBeNull();
		const title = JSON.stringify(config?.options?.plugins?.title?.text);
		expect(title).toContain("[TSB] Buy 1,000 shares");
		expect(title).toContain("Score 78");
		expect(title).toContain("z -1.62σ");
		expect(title).toContain("RSI 29");
		expect(annotationContent(config!, "stop")).toBe("Stop 95.55");
		expect(annotationContent(config!, "target")).toBe("Target 101.40");
		expect(annotationContent(config!, "exit")).toBe("BUY 97.50");
		expect(annotation(config!, "entry")).toBeUndefined();
		expect(annotation(config!, "entryThreshold")).toBeUndefined();
		expect(annotation(config!, "exitThreshold")).toBeUndefined();
		expect(series(config!, "SMA20")).toHaveLength(80);
		expect(series(config!, "SMA20 ±1σ")).toHaveLength(80);
		expect(
			config?.data.datasets.some((set) => set.label === "20-day z-score"),
		).toBe(false);
	});

	it("marks both ends of a sell at their timestamps and states the P/L", () => {
		const trade = sellTrade();
		const config = buildCapitalTradeChartConfig({
			title: "[TSB] Sell 1,000 shares",
			candles: candles(),
			trade,
		});

		expect(config).not.toBeNull();
		expect(annotationContent(config!, "entry")).toBe("BUY 96.40");
		expect(annotationContent(config!, "exit")).toBe("SELL 101.80");
		expect(annotationValue(config!, "entry")).toBe(Date.parse(trade.entryAt!));
		expect(annotationValue(config!, "exit")).toBe(Date.parse(trade.exitAt!));
		expect(JSON.stringify(config?.options?.plugins?.title?.text)).toContain(
			"P/L +1,250.50",
		);
	});

	it("does not pin an entry marker to the edge when the position predates the window", () => {
		const trade = sellTrade();
		trade.entryAt = new Date(Date.UTC(2025, 5, 1)).toISOString();
		const config = buildCapitalTradeChartConfig({
			title: "[TSB] Sell 1,000 shares",
			candles: candles(),
			trade,
		});

		expect(config).not.toBeNull();
		expect(annotation(config!, "entry")).toBeUndefined();
	});

	it("uses the engine's sample standard deviation for the band", () => {
		const source = candles();
		const config = buildCapitalTradeChartConfig({
			title: "[TSB] Buy 1,000 shares",
			candles: source,
			trade: buyTrade(),
		});

		const last20 = source.slice(-20).map((candle) => candle.close);
		const average = last20.reduce((sum, value) => sum + value, 0) / 20;
		const variance =
			last20.reduce((sum, value) => sum + (value - average) ** 2, 0) / 19;
		const sd = Math.sqrt(variance);

		expect(series(config!, "SMA20 ±1σ").at(-1)?.y).toBeCloseTo(average + sd, 6);
		expect(series(config!, "−1σ").at(-1)?.y).toBeCloseTo(average - sd, 6);
	});

	it("declines to chart when there is no usable price history", () => {
		expect(
			buildCapitalTradeChartConfig({
				title: "[TSB] Buy 1,000 shares",
				candles: candles(4),
				trade: buyTrade(),
			}),
		).toBeNull();
	});

	it("produces a renderable PNG for an alert attachment", () => {
		const config = buildCapitalTradeChartConfig({
			title: "[TSB] Buy 1,000 shares",
			candles: candles(),
			trade: buyTrade(),
		});
		expect(config).not.toBeNull();
		const png = renderChartPng(config!, 1200, 660);
		expect(png.length).toBeGreaterThan(1000);
	}, 20_000);
});
