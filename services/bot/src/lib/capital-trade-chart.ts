import {
	and,
	capitalMarketCandles,
	db,
	desc,
	eq,
	gte,
} from "@sentinel/database";
import type { CapitalTradeContext } from "@sentinel/schemas";
import type { ChartConfiguration } from "chart.js";
import type { AnnotationOptions } from "chartjs-plugin-annotation";

import { renderChartPng } from "./chart-render";

/**
 * Trade alert charts are drawn from the scheduler's own daily candles, the same
 * series the reversal signal is computed from. Chart.js supplies the scales,
 * axes and legend; this module supplies the trading-specific overlays: the
 * SMA20 ±1σ band, the frozen stop/target and the entry/exit markers.
 *
 * The chart deliberately has ONE price axis. The z-score the signal fires on is
 * (price − SMA20) / σ, which the band already draws in price terms; plotting it
 * again on a second, normalised axis made the two lines look comparable when
 * their crossings meant nothing. The signal's z-score stays in the subtitle.
 */

const WIDTH = 1200;
const HEIGHT = 660;
const DAY_MS = 86_400_000;

export interface ChartCandle {
	bucketStart: Date;
	close: number;
}

/** A dataset point: a timestamp on the x axis and a price (or a gap). */
interface PricePoint {
	x: number;
	y: number | null;
}

function mean(values: number[]): number {
	if (values.length === 0) return 0;
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Sample standard deviation (n − 1), matching `capital-signals`' sd20 so the
 * band and the engine's z-score describe the same spread. A population
 * deviation here would understate it and make the band disagree with the
 * signal that fired.
 */
function standardDeviation(values: number[]): number {
	if (values.length < 2) return 0;
	const average = mean(values);
	const variance =
		values.reduce((sum, value) => sum + (value - average) ** 2, 0) /
		(values.length - 1);
	return Math.sqrt(Math.max(0, variance));
}

function fmtPrice(value: number): string {
	return value.toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	});
}

function fmtDate(date: Date): string {
	return date.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
}

/**
 * Timestamp to mark on the x axis, or null when the event falls outside the
 * plotted window. An entry older than the window has no honest position on the
 * chart, and pinning it to the first candle would claim it happened there. The
 * right edge is clamped because "now" can be later than the last stored candle.
 */
function markerTime(
	time: string | null | undefined,
	min: number,
	max: number,
): number | null {
	if (!time) return null;
	const target = Date.parse(time);
	if (!Number.isFinite(target)) return null;
	if (target < min || target > max + DAY_MS) return null;
	return Math.min(target, max);
}

/**
 * Builds the Chart.js configuration for one trade alert. Kept pure so the
 * overlay logic can be tested without a database or the native renderer.
 */
export function buildCapitalTradeChartConfig(input: {
	title: string;
	candles: ChartCandle[];
	trade: CapitalTradeContext;
}): ChartConfiguration<"line", PricePoint[], string> | null {
	const candles = [...input.candles]
		.sort((a, b) => a.bucketStart.getTime() - b.bucketStart.getTime())
		.slice(-90);
	if (candles.length < 10) return null;

	const closes = candles.map((candle) => candle.close);
	const smaValues: (number | null)[] = closes.map((_, index) =>
		index < 19 ? null : mean(closes.slice(index - 19, index + 1)),
	);
	const sdValues: (number | null)[] = closes.map((_, index) =>
		index < 19 ? null : standardDeviation(closes.slice(index - 19, index + 1)),
	);
	const bandUpperValues = smaValues.map((value, index) =>
		value !== null && sdValues[index] != null
			? value + (sdValues[index] ?? 0)
			: null,
	);
	const bandLowerValues = smaValues.map((value, index) =>
		value !== null && sdValues[index] != null
			? value - (sdValues[index] ?? 0)
			: null,
	);

	const toPoints = (values: (number | null)[]): PricePoint[] =>
		candles.map((candle, index) => ({
			x: candle.bucketStart.getTime(),
			y: values[index] ?? null,
		}));

	const points = toPoints(closes);
	const firstX = points[0]?.x ?? 0;
	const lastX = points[points.length - 1]?.x ?? 0;

	const trade = input.trade;

	const subtitle =
		trade.side === "buy"
			? [
					trade.score !== null && trade.score !== undefined
						? `Score ${trade.score.toFixed(0)}`
						: null,
					trade.zscore20 !== null && trade.zscore20 !== undefined
						? `z ${trade.zscore20 >= 0 ? "+" : ""}${trade.zscore20.toFixed(2)}σ`
						: null,
					trade.rsi14 !== null && trade.rsi14 !== undefined
						? `RSI ${trade.rsi14.toFixed(0)}`
						: null,
					trade.sharesChange7Pct !== null &&
					trade.sharesChange7Pct !== undefined
						? `7d shares ${trade.sharesChange7Pct >= 0 ? "+" : ""}${trade.sharesChange7Pct.toFixed(1)}%`
						: null,
				]
					.filter((value): value is string => Boolean(value))
					.join("  ·  ")
			: [
					trade.entryPrice ? `Entry ${fmtPrice(trade.entryPrice)}` : null,
					`Exit ${fmtPrice(trade.exitPrice)}`,
					trade.rMultiple !== null && trade.rMultiple !== undefined
						? `${trade.rMultiple >= 0 ? "+" : ""}${trade.rMultiple.toFixed(2)}R`
						: null,
					trade.totalPnl !== null && trade.totalPnl !== undefined
						? `P/L ${Number(trade.totalPnl) >= 0 ? "+" : ""}${fmtPrice(Number(trade.totalPnl))}`
						: null,
				]
					.filter((value): value is string => Boolean(value))
					.join("  ·  ");

	const annotations: Record<string, AnnotationOptions> = {};
	if (trade.stopPrice !== null && trade.stopPrice !== undefined) {
		annotations.stop = {
			type: "line",
			scaleID: "y",
			value: trade.stopPrice,
			borderColor: "#b44933",
			borderDash: [6, 5],
			borderWidth: 1.4,
			label: {
				display: true,
				content: `Stop ${fmtPrice(trade.stopPrice)}`,
				position: "start",
				color: "#b44933",
				backgroundColor: "transparent",
			},
		};
	}
	if (trade.targetPrice !== null && trade.targetPrice !== undefined) {
		annotations.target = {
			type: "line",
			scaleID: "y",
			value: trade.targetPrice,
			borderColor: "#08765d",
			borderDash: [6, 5],
			borderWidth: 1.4,
			label: {
				display: true,
				content: `Target ${fmtPrice(trade.targetPrice)}`,
				position: "start",
				color: "#08765d",
				backgroundColor: "transparent",
			},
		};
	}

	// A sell closes a position, so its open is worth marking. A buy IS the
	// open: its single marker below already says BUY at the fill.
	const entryX =
		trade.side === "sell" ? markerTime(trade.entryAt, firstX, lastX) : null;
	if (entryX !== null && trade.entryPrice != null) {
		annotations.entry = {
			type: "line",
			scaleID: "x",
			value: entryX,
			borderColor: "#496b84",
			borderDash: [3, 6],
			borderWidth: 1,
			label: {
				display: true,
				content: `BUY ${fmtPrice(trade.entryPrice)}`,
				position: "end",
				color: "#496b84",
				backgroundColor: "transparent",
			},
		};
	}
	const exitX = markerTime(trade.exitAt, firstX, lastX);
	if (exitX !== null) {
		annotations.exit = {
			type: "line",
			scaleID: "x",
			value: exitX,
			borderColor: "#9b9386",
			borderDash: [3, 6],
			borderWidth: 1,
			label: {
				display: true,
				content: `${trade.side === "buy" ? "BUY" : "SELL"} ${fmtPrice(trade.exitPrice)}`,
				position: "start",
				color: trade.side === "buy" ? "#08765d" : "#b3884a",
				backgroundColor: "transparent",
			},
		};
	}

	const lowerBandLabel = "−1σ";

	return {
		type: "line",
		data: {
			datasets: [
				{
					label: `Close · ${trade.side === "buy" ? "buy signal" : "sell result"}`,
					data: points,
					borderColor: "#08765d",
					borderWidth: 2.6,
					pointRadius: 0,
					tension: 0.08,
					order: 1,
				},
				{
					label: "SMA20",
					data: toPoints(smaValues),
					borderColor: "#b3884a",
					borderDash: [7, 4],
					borderWidth: 1.6,
					pointRadius: 0,
					order: 2,
				},
				{
					label: "SMA20 ±1σ",
					data: toPoints(bandUpperValues),
					borderColor: "rgba(179, 136, 74, 0.45)",
					borderDash: [4, 5],
					borderWidth: 1,
					backgroundColor: "rgba(179, 136, 74, 0.10)",
					fill: "+1",
					pointRadius: 0,
					order: 4,
				},
				{
					label: lowerBandLabel,
					data: toPoints(bandLowerValues),
					borderColor: "rgba(179, 136, 74, 0.45)",
					borderDash: [4, 5],
					borderWidth: 1,
					pointRadius: 0,
					order: 4,
				},
			],
		},
		options: {
			responsive: false,
			animation: false,
			layout: { padding: { top: 10, right: 12 } },
			plugins: {
				title: {
					display: true,
					text: [input.title, subtitle].filter(Boolean),
					color: "#14212e",
					align: "start",
					font: {
						size: 18,
						weight: "bold",
						family: "DejaVu Serif, Georgia, serif",
					},
					padding: { bottom: 12 },
				},
				legend: {
					display: true,
					position: "bottom",
					labels: {
						boxWidth: 12,
						color: "#6d777d",
						// The lower edge is part of the filled band, not a
						// separate series; one legend entry avoids reading it as two.
						filter: (item) => item.text !== lowerBandLabel,
					},
				},
				annotation: { annotations },
			},
			scales: {
				x: {
					type: "linear",
					ticks: {
						color: "#6d777d",
						maxTicksLimit: 8,
						maxRotation: 0,
						callback: (value) => fmtDate(new Date(Number(value))),
					},
					grid: { color: "rgba(217, 210, 194, 0.7)" },
				},
				y: {
					type: "linear",
					position: "left",
					ticks: {
						color: "#6d777d",
						callback: (value) => fmtPrice(Number(value)),
					},
					grid: { color: "rgba(217, 210, 194, 0.8)" },
				},
			},
		},
	};
}

/** Fetches recent daily candles and renders the PNG attached to a trade alert. */
export async function generateCapitalTradeChartPng(input: {
	stockId: number;
	title: string;
	trade: CapitalTradeContext;
}): Promise<Buffer | null> {
	const cutoff = new Date(Date.now() - 150 * 86_400_000);
	const rows = await db
		.select({
			bucketStart: capitalMarketCandles.bucketStart,
			close: capitalMarketCandles.close,
		})
		.from(capitalMarketCandles)
		.where(
			and(
				eq(capitalMarketCandles.stockId, input.stockId),
				eq(capitalMarketCandles.intervalMinutes, 1440),
				gte(capitalMarketCandles.bucketStart, cutoff),
			),
		)
		// The most recent candles, not the oldest 120 in the window: the chart's
		// right-hand edge is where the trade marker sits.
		.orderBy(desc(capitalMarketCandles.bucketStart))
		.limit(120);
	const candles = rows.map((row) => ({
		bucketStart: row.bucketStart,
		close: Number(row.close),
	}));
	const config = buildCapitalTradeChartConfig({
		title: input.title,
		candles,
		trade: input.trade,
	});
	if (!config) return null;
	return renderChartPng(config, WIDTH, HEIGHT);
}
