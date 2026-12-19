import type {
	CapitalPerformanceGranularity,
	CapitalPerformancePoint,
} from "@sentinel/schemas";
import {
	Area,
	AreaChart,
	CartesianGrid,
	ComposedChart,
	Line,
	ReferenceDot,
	ReferenceLine,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";

import { isoDate } from "../lib/api";
import { primeTooltipOnTouchStart } from "../lib/pointer";
import { EmptyState } from "./ui";

function formatPointTime(
	value: string,
	granularity: CapitalPerformanceGranularity,
): string {
	if (granularity !== "daily") {
		const date = new Date(value);
		if (!Number.isFinite(date.getTime())) return "—";
		return date.toLocaleString("en-US", {
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
			hour12: true,
		});
	}
	return isoDate(value);
}

/**
 * Short axis tick (the kobosol mini-app convention): "Dec 8" daily,
 * "Dec 8, 14:32" intraday. Paired with a numeric axis and `minTickGap`, the
 * whole series fits the plot width at any viewport — ticks thin out instead
 * of overlapping or forcing a horizontal scroll/zoom on mobile.
 */
function formatAxisTime(
	value: number | string,
	granularity: CapitalPerformanceGranularity,
): string {
	const date = new Date(Number(value));
	if (!Number.isFinite(date.getTime())) return "—";
	if (granularity === "daily") {
		return date.toLocaleDateString("en-US", {
			month: "short",
			day: "numeric",
		});
	}
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

/**
 * The unit-price display standard is fixed six decimals on every surface, so
 * axis ticks, tooltips and the high/low summary all read at the same precision.
 */
const NAV_DECIMALS = 6;

/** Format a NAV value with the precision the current domain needs. */
function formatNav(value: number | string, decimals: number): string {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed.toFixed(decimals) : "—";
}

/**
 * Hug the data instead of anchoring the Y axis at zero. The unit price sits near
 * 1.0 and moves are a fraction of a percent, so a zero baseline flattens the
 * chart into a straight line. The buffer keeps the line off the edges, and the
 * span is never widened past the data: a quiet series is exactly what makes a
 * rare move meaningful, so small changes must stay visible.
 */
function navDomain(
	points: CapitalPerformancePoint[],
): [number, number] | ["auto", "auto"] {
	const values = points
		.map((point) => Number(point.navPerUnit))
		.filter((value) => Number.isFinite(value));
	if (values.length === 0) return ["auto", "auto"];
	const min = Math.min(...values);
	const max = Math.max(...values);
	const pad = (max - min) * 0.08 || Math.abs(max) * 0.001 || 1;
	return [min - pad, max + pad];
}

interface ChartPoint {
	ts: number;
	nav: number;
}

/** A dated event to pin on the chart (for example when the viewer invested). */
export interface PerformanceMarker {
	ts: number;
	label: string;
}

/** Moving-average window per granularity: one hour, one day, one week. */
const MA_WINDOWS: Record<CapitalPerformanceGranularity, number> = {
	minute: 60,
	hourly: 24,
	daily: 7,
};

/** Simple moving average of the unit price; null until the window is full. */
function movingAverage(data: ChartPoint[], window: number): (number | null)[] {
	return data.map((_, index) => {
		if (index + 1 < window) return null;
		let sum = 0;
		for (let offset = index - window + 1; offset <= index; offset++) {
			sum += data[offset]?.nav ?? 0;
		}
		return sum / window;
	});
}

/**
 * Log-linear trend line: least-squares fit of ln(unit price) against elapsed
 * days, exponentiated back to price space. A straight line in log space is a
 * constant compound growth rate, which suits a compounding unit price far
 * better than a linear fit on price levels.
 *
 * The line is anchored at the actual first unit price in view rather than the
 * fitted intercept, so it starts where the series starts (the least-squares
 * intercept can sit slightly above or below the first observation).
 */
function logTrendSeries(data: ChartPoint[]): (number | null)[] {
	const origin = data[0]?.ts ?? 0;
	const samples = data
		.map((point) => ({
			ts: point.ts,
			days: (point.ts - origin) / 86_400_000,
			nav: point.nav,
		}))
		.filter((sample) => Number.isFinite(sample.nav) && sample.nav > 0);
	if (samples.length < 2) return data.map(() => null);
	const anchor = samples[0];
	if (!anchor) return data.map(() => null);
	let sumX = 0;
	let sumY = 0;
	let sumXY = 0;
	let sumXX = 0;
	for (const sample of samples) {
		const y = Math.log(sample.nav);
		sumX += sample.days;
		sumY += y;
		sumXY += sample.days * y;
		sumXX += sample.days * sample.days;
	}
	const count = samples.length;
	const denominator = count * sumXX - sumX * sumX;
	if (!Number.isFinite(denominator) || denominator <= 0) {
		return data.map(() => null);
	}
	const slope = (count * sumXY - sumX * sumY) / denominator;
	// Pin the line to the first observed price while keeping the fitted slope.
	return data.map((point) => {
		const days = (point.ts - anchor.ts) / 86_400_000;
		const value = anchor.nav * Math.exp(slope * days);
		return Number.isFinite(value) ? value : null;
	});
}

/** Percentage below the running peak, zero at a new high. */
function drawdownSeries(data: ChartPoint[]): { ts: number; dd: number }[] {
	let peak = Number.NEGATIVE_INFINITY;
	return data.map((point) => {
		peak = Math.max(peak, point.nav);
		return { ts: point.ts, dd: peak > 0 ? (point.nav / peak - 1) * 100 : 0 };
	});
}

/** One period of the selected tab: minute, hour or day. */
const PERIOD_MS: Record<CapitalPerformanceGranularity, number> = {
	minute: 60_000,
	hourly: 3_600_000,
	daily: 86_400_000,
};

const GROWTH_PERIOD: Record<
	CapitalPerformanceGranularity,
	{ label: string; suffix: string; title: string }
> = {
	minute: {
		label: "Minute growth",
		suffix: "/min",
		title:
			"Compound growth per minute from the first to the last unit price in view.",
	},
	hourly: {
		label: "Hourly growth",
		suffix: "/hr",
		title:
			"Compound growth per hour from the first to the last unit price in view.",
	},
	daily: {
		label: "Daily growth",
		suffix: "/day",
		title:
			"Compound growth per day from the first to the last unit price in view.",
	},
};

/**
 * Compound growth rate (%) per period of the selected granularity, between the
 * first and last positive unit price in view. Uses elapsed time, so the stat
 * always matches the minute/hourly/daily tab the user is looking at.
 */
function periodGrowthPct(
	data: ChartPoint[],
	granularity: CapitalPerformanceGranularity,
): number | null {
	const valid = data.filter(
		(point) => Number.isFinite(point.nav) && point.nav > 0,
	);
	const first = valid[0];
	const last = valid[valid.length - 1];
	if (!first || !last) return null;
	const periods = (last.ts - first.ts) / PERIOD_MS[granularity];
	if (!Number.isFinite(periods) || periods <= 0) return null;
	const factor = last.nav / first.nav;
	if (!Number.isFinite(factor) || factor <= 0) return null;
	const growth = (factor ** (1 / periods) - 1) * 100;
	return Number.isFinite(growth) ? growth : null;
}

function formatPeriodGrowth(value: number | null, suffix: string): string {
	if (value === null) return "—";
	const abs = Math.abs(value);
	const decimals = abs >= 0.01 ? 3 : abs >= 0.001 ? 4 : abs >= 0.0001 ? 5 : 6;
	return `${value > 0 ? "+" : ""}${value.toFixed(decimals)}${suffix}`;
}

/** Keep tooltip rows in chart order; Recharts sorts by series name by default. */
function tooltipItemOrder(item: { dataKey?: unknown }): number {
	switch (item.dataKey) {
		case "nav":
			return 0;
		case "ma":
			return 1;
		case "trend":
			return 2;
		default:
			return 3;
	}
}

/** One selection drives both the unit-price chart and its drawdown strip. */
const CHART_SYNC_ID = "capital-performance";

export function PerformanceChart({
	points,
	label = "Growth of $1",
	granularity = "daily",
	showDetails = false,
	markers = [],
}: {
	points: CapitalPerformancePoint[];
	label?: string;
	granularity?: CapitalPerformanceGranularity;
	showDetails?: boolean;
	markers?: PerformanceMarker[];
}) {
	const data: ChartPoint[] = points.map((point) => ({
		ts: new Date(point.capturedAtIso).getTime(),
		nav: Number(point.navPerUnit),
	}));
	const yDomain = navDomain(points);
	const decimals = NAV_DECIMALS;
	if (data.length < 2) {
		const desc =
			granularity === "minute"
				? "The chart appears after the first few minute snapshots."
				: granularity === "hourly"
					? "The chart appears after the first few hourly snapshots."
					: "The chart appears after the first few daily snapshots.";
		return <EmptyState title="Not enough history yet" description={desc} />;
	}

	const yTickWidth = Math.max(
		58,
		Math.max(
			Math.abs(typeof yDomain[0] === "number" ? yDomain[0] : 0),
			Math.abs(typeof yDomain[1] === "number" ? yDomain[1] : 0),
		).toFixed(decimals).length *
			6 +
			12,
	);
	const maWindow = Math.min(
		MA_WINDOWS[granularity],
		Math.max(2, Math.floor(data.length / 4)),
	);
	const ma = showDetails ? movingAverage(data, maWindow) : null;
	const logTrend = showDetails ? logTrendSeries(data) : null;
	const drawdown = showDetails ? drawdownSeries(data) : null;
	const periodGrowth = showDetails ? periodGrowthPct(data, granularity) : null;
	const growthPeriod = GROWTH_PERIOD[granularity];
	const maxDrawdown = drawdown
		? drawdown.reduce((worst, point) => Math.min(worst, point.dd), 0)
		: 0;
	const plotted = data.map((point, index) => ({
		...point,
		ma: ma?.[index] ?? null,
		trend: logTrend?.[index] ?? null,
	}));
	const high = data.reduce((best, point) =>
		point.nav > best.nav ? point : best,
	);
	const low = data.reduce((best, point) =>
		point.nav < best.nav ? point : best,
	);
	const firstTs = data[0]?.ts ?? 0;
	const lastTs = data[data.length - 1]?.ts ?? 0;
	const visibleMarkers = markers
		.map((marker) => {
			const ts = Math.min(lastTs, Math.max(firstTs, marker.ts));
			const nearest =
				data.find((point) => point.ts >= ts) ?? data[data.length - 1];
			return { ...marker, ts, nearest };
		})
		.filter((marker) => Number.isFinite(marker.ts));

	return (
		<div className="w-full">
			<div className="h-56 w-full">
				<ResponsiveContainer width="100%" height="100%">
					<ComposedChart
						data={plotted}
						syncId={CHART_SYNC_ID}
						syncMethod="index"
						onTouchStart={(_, event) => primeTooltipOnTouchStart(event)}
						margin={{
							top: visibleMarkers.length ? 20 : 8,
							right: 14,
							bottom: 0,
							left: 0,
						}}
					>
						<defs>
							<linearGradient id="capitalNavFill" x1="0" y1="0" x2="0" y2="1">
								<stop
									offset="5%"
									stopColor="var(--primary)"
									stopOpacity={0.35}
								/>
								<stop offset="95%" stopColor="var(--primary)" stopOpacity={0} />
							</linearGradient>
						</defs>
						<CartesianGrid
							stroke="var(--border)"
							strokeOpacity={0.4}
							vertical={false}
						/>
						<XAxis
							dataKey="ts"
							type="number"
							domain={["dataMin", "dataMax"]}
							tick={{ fill: "var(--muted-foreground)", fontSize: 10 }}
							tickFormatter={(value) => formatAxisTime(value, granularity)}
							minTickGap={40}
							tickMargin={8}
							tickLine={false}
							axisLine={false}
						/>
						<YAxis
							tick={{ fill: "var(--muted-foreground)", fontSize: 10 }}
							tickLine={false}
							axisLine={false}
							width={yTickWidth}
							tickMargin={4}
							domain={yDomain}
							tickFormatter={(value) => formatNav(value, decimals)}
						/>
						<Tooltip
							trigger="hover"
							itemSorter={tooltipItemOrder}
							labelFormatter={(value) =>
								formatPointTime(
									new Date(Number(value)).toISOString(),
									granularity,
								)
							}
							formatter={(value) => formatNav(String(value), decimals)}
							contentStyle={{
								background: "var(--card)",
								border: "1px solid var(--border)",
								borderRadius: 8,
								fontSize: 12,
							}}
						/>
						<Area
							type="monotone"
							dataKey="nav"
							name={label}
							stroke="var(--primary)"
							fill="url(#capitalNavFill)"
							strokeWidth={2}
						/>
						{visibleMarkers.map((marker) => (
							<ReferenceLine
								key={`${marker.ts}:${marker.label}`}
								x={marker.ts}
								stroke="var(--primary)"
								strokeOpacity={0.5}
								strokeDasharray="3 3"
								label={{
									value: marker.label,
									position: "insideTop",
									fill: "var(--primary)",
									fontSize: 10,
								}}
							/>
						))}
						{visibleMarkers.map((marker) =>
							marker.nearest ? (
								<ReferenceDot
									key={`marker-dot:${marker.ts}:${marker.label}`}
									x={marker.nearest.ts}
									y={marker.nearest.nav}
									r={4}
									fill="var(--primary)"
									stroke="var(--background)"
									strokeWidth={2}
								/>
							) : null,
						)}
						{showDetails ? (
							<>
								{ma ? (
									<Line
										type="monotone"
										dataKey="ma"
										name={`MA ${maWindow}`}
										stroke="var(--info)"
										strokeWidth={1.5}
										dot={false}
										activeDot={false}
									/>
								) : null}
								{logTrend ? (
									<Line
										type="monotone"
										dataKey="trend"
										name="Log trend"
										stroke="var(--warning)"
										strokeWidth={1.5}
										strokeDasharray="4 4"
										dot={false}
										activeDot={false}
									/>
								) : null}
								<ReferenceDot
									x={high.ts}
									y={high.nav}
									r={3}
									fill="var(--primary)"
									stroke="var(--background)"
									strokeWidth={1.5}
								/>
								<ReferenceDot
									x={low.ts}
									y={low.nav}
									r={3}
									fill="var(--card)"
									stroke="var(--info)"
									strokeWidth={1.5}
								/>
							</>
						) : null}
					</ComposedChart>
				</ResponsiveContainer>
			</div>
			{drawdown ? (
				<div className="mt-1 h-12 w-full">
					<ResponsiveContainer width="100%" height="100%">
						<AreaChart
							data={drawdown}
							syncId={CHART_SYNC_ID}
							syncMethod="index"
							// A hidden YAxis does not consume layout width in Recharts,
							// so reserve the main chart's gutter with the margin.
							margin={{ top: 0, right: 14, bottom: 0, left: yTickWidth }}
						>
							<defs>
								<linearGradient
									id="capitalDrawdownFill"
									x1="0"
									y1="0"
									x2="0"
									y2="1"
								>
									<stop
										offset="0%"
										stopColor="var(--destructive)"
										stopOpacity={0.45}
									/>
									<stop
										offset="100%"
										stopColor="var(--destructive)"
										stopOpacity={0}
									/>
								</linearGradient>
							</defs>
							<XAxis
								dataKey="ts"
								type="number"
								domain={["dataMin", "dataMax"]}
								hide
							/>
							{/*
							 * Reserve the same left gutter as the unit-price chart so
							 * the drawdown strip starts at the plot's left edge instead
							 * of under the main chart's Y-axis labels.
							 */}
							<YAxis hide domain={[Math.min(-0.1, maxDrawdown * 1.15), 0]} />
							<Tooltip
								trigger="hover"
								labelFormatter={(value) =>
									formatPointTime(
										new Date(Number(value)).toISOString(),
										granularity,
									)
								}
								formatter={(value) => `${Number(value).toFixed(3)}%`}
								contentStyle={{
									background: "var(--card)",
									border: "1px solid var(--border)",
									borderRadius: 8,
									fontSize: 12,
								}}
							/>
							<Area
								type="monotone"
								dataKey="dd"
								name="Drawdown"
								stroke="var(--destructive)"
								strokeWidth={1}
								fill="url(#capitalDrawdownFill)"
							/>
						</AreaChart>
					</ResponsiveContainer>
				</div>
			) : null}
			{showDetails ? (
				<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-muted-foreground">
					<span title={growthPeriod.title}>
						{growthPeriod.label}{" "}
						<span
							className={`tabular ${
								periodGrowth === null || periodGrowth === 0
									? "text-muted-foreground"
									: periodGrowth > 0
										? "text-success"
										: "text-destructive"
							}`}
						>
							{formatPeriodGrowth(periodGrowth, `%${growthPeriod.suffix}`)}
						</span>
					</span>
					<span>
						High{" "}
						<span className="tabular text-primary">
							{formatNav(high.nav, decimals)}
						</span>
					</span>
					<span>
						Low{" "}
						<span className="tabular text-info">
							{formatNav(low.nav, decimals)}
						</span>
					</span>
					<span>
						Max DD{" "}
						<span className="tabular text-destructive">
							{maxDrawdown.toFixed(3)}%
						</span>
					</span>
				</div>
			) : null}
			{markers.length ? (
				<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-muted-foreground">
					{markers.map((marker) => (
						<span key={`${marker.ts}:${marker.label}`}>
							<span className="mr-1.5 inline-block size-1.5 rounded-full bg-primary align-middle" />
							{marker.label} ·{" "}
							<span className="tabular">
								{formatPointTime(
									new Date(marker.ts).toISOString(),
									granularity,
								)}
							</span>
						</span>
					))}
				</div>
			) : null}
		</div>
	);
}
