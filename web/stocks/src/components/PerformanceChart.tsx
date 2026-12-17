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
import { useCoarsePointer } from "../lib/pointer";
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
 * Decimals that keep ticks distinguishable over the plotted span. The unit price
 * is stored with six decimals, so a tight domain can need more than the four
 * decimals used for display elsewhere.
 */
function navDecimals(domain: [number, number] | ["auto", "auto"]): number {
	const [lower, upper] = domain;
	if (typeof lower !== "number" || typeof upper !== "number") return 4;
	const span = Math.abs(upper - lower);
	if (!Number.isFinite(span) || span <= 0) return 4;
	return Math.min(6, Math.max(4, Math.ceil(-Math.log10(span)) + 1));
}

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
 */
function logTrendSeries(data: ChartPoint[]): (number | null)[] {
	const origin = data[0]?.ts ?? 0;
	const samples = data
		.map((point) => ({
			days: (point.ts - origin) / 86_400_000,
			nav: point.nav,
		}))
		.filter((sample) => Number.isFinite(sample.nav) && sample.nav > 0);
	if (samples.length < 2) return data.map(() => null);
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
	const intercept = (sumY - slope * sumX) / count;
	return data.map((point) => {
		const days = (point.ts - origin) / 86_400_000;
		const value = Math.exp(intercept + slope * days);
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

/**
 * Compound daily growth rate (%) between the first and last positive unit
 * price in view. Uses elapsed calendar time, so it is comparable across minute,
 * hourly and daily granularities and over short intraday spans.
 */
function dailyGrowthPct(data: ChartPoint[]): number | null {
	const valid = data.filter(
		(point) => Number.isFinite(point.nav) && point.nav > 0,
	);
	const first = valid[0];
	const last = valid[valid.length - 1];
	if (!first || !last) return null;
	const days = (last.ts - first.ts) / 86_400_000;
	if (!Number.isFinite(days) || days <= 0) return null;
	const factor = last.nav / first.nav;
	if (!Number.isFinite(factor) || factor <= 0) return null;
	const growth = (factor ** (1 / days) - 1) * 100;
	return Number.isFinite(growth) ? growth : null;
}

export function PerformanceChart({
	points,
	label = "Unit price",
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
	const coarsePointer = useCoarsePointer();
	const yDomain = navDomain(points);
	const decimals = navDecimals(yDomain);
	if (data.length < 2) {
		const desc =
			granularity === "minute"
				? "The chart appears after the first few minute snapshots."
				: granularity === "hourly"
					? "The chart appears after the first few hourly snapshots."
					: "The chart appears after the first few daily snapshots.";
		return <EmptyState title="Not enough history yet" description={desc} />;
	}

	const maWindow = Math.min(
		MA_WINDOWS[granularity],
		Math.max(2, Math.floor(data.length / 4)),
	);
	const ma = showDetails ? movingAverage(data, maWindow) : null;
	const logTrend = showDetails ? logTrendSeries(data) : null;
	const drawdown = showDetails ? drawdownSeries(data) : null;
	const dailyGrowth = showDetails ? dailyGrowthPct(data) : null;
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
							width={52}
							tickMargin={4}
							domain={yDomain}
							tickFormatter={(value) => formatNav(value, decimals)}
						/>
						<Tooltip
							trigger={coarsePointer ? "click" : "hover"}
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
							margin={{ top: 0, right: 14, bottom: 0, left: 0 }}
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
							<YAxis hide domain={[Math.min(-0.1, maxDrawdown * 1.15), 0]} />
							<Tooltip
								trigger={coarsePointer ? "click" : "hover"}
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
					<span title="Compound daily growth rate from the first to the last unit price in view.">
						Daily growth{" "}
						<span
							className={`tabular ${
								dailyGrowth === null || dailyGrowth === 0
									? "text-muted-foreground"
									: dailyGrowth > 0
										? "text-success"
										: "text-destructive"
							}`}
						>
							{dailyGrowth === null
								? "—"
								: `${dailyGrowth > 0 ? "+" : ""}${dailyGrowth.toFixed(3)}%/day`}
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
