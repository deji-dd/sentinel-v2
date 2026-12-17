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

/**
 * Least-squares trend line over the visible window, in unit-price terms.
 *
 * The x axis is normalized to [0, 1] first so millisecond timestamps cannot
 * lose precision in the fit. The slope is also reported per day for the
 * footer, relative to the window mean so it reads as a percentage.
 */
function fitTrend(data: ChartPoint[]): { values: number[]; perDayPct: number } {
	const first = data[0];
	const last = data[data.length - 1];
	if (!first || !last || data.length < 2) return { values: [], perDayPct: 0 };
	const span = last.ts - first.ts;
	const xs = data.map((point) => (span > 0 ? (point.ts - first.ts) / span : 0));
	const count = data.length;
	const meanX = xs.reduce((sum, x) => sum + x, 0) / count;
	const meanY = data.reduce((sum, point) => sum + point.nav, 0) / count;
	let numerator = 0;
	let denominator = 0;
	for (let index = 0; index < count; index++) {
		const x = xs[index] ?? 0;
		const y = data[index]?.nav ?? meanY;
		numerator += (x - meanX) * (y - meanY);
		denominator += (x - meanX) ** 2;
	}
	const slope = denominator > 0 ? numerator / denominator : 0;
	const values = xs.map((x) => meanY + slope * (x - meanX));
	const perDayPct =
		span > 0 && meanY > 0 ? (slope / meanY) * (86_400_000 / span) * 100 : 0;
	return { values, perDayPct };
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

/** Percentage below the running peak, zero at a new high. */
function drawdownSeries(data: ChartPoint[]): { ts: number; dd: number }[] {
	let peak = Number.NEGATIVE_INFINITY;
	return data.map((point) => {
		peak = Math.max(peak, point.nav);
		return { ts: point.ts, dd: peak > 0 ? (point.nav / peak - 1) * 100 : 0 };
	});
}

export function PerformanceChart({
	points,
	label = "Unit price",
	granularity = "daily",
	showDetails = false,
}: {
	points: CapitalPerformancePoint[];
	label?: string;
	granularity?: CapitalPerformanceGranularity;
	showDetails?: boolean;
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

	const trend = showDetails ? fitTrend(data) : null;
	const maWindow = Math.min(
		MA_WINDOWS[granularity],
		Math.max(2, Math.floor(data.length / 4)),
	);
	const ma = showDetails ? movingAverage(data, maWindow) : null;
	const drawdown = showDetails ? drawdownSeries(data) : null;
	const maxDrawdown = drawdown
		? drawdown.reduce((worst, point) => Math.min(worst, point.dd), 0)
		: 0;
	const plotted = data.map((point, index) => ({
		...point,
		trend: trend?.values[index] ?? point.nav,
		ma: ma?.[index] ?? null,
	}));
	const high = data.reduce((best, point) =>
		point.nav > best.nav ? point : best,
	);
	const low = data.reduce((best, point) =>
		point.nav < best.nav ? point : best,
	);

	return (
		<div className="w-full">
			<div className="h-56 w-full">
				<ResponsiveContainer width="100%" height="100%">
					<ComposedChart
						data={plotted}
						margin={{ top: 8, right: 14, bottom: 0, left: 0 }}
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
						{trend ? (
							<>
								<Line
									type="linear"
									dataKey="trend"
									name="Trend"
									stroke="var(--muted-foreground)"
									strokeDasharray="4 4"
									strokeWidth={1.5}
									dot={false}
									activeDot={false}
								/>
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
								<ReferenceDot
									x={high.ts}
									y={high.nav}
									r={3.5}
									fill="var(--success)"
									stroke="var(--background)"
									strokeWidth={1.5}
								/>
								<ReferenceDot
									x={low.ts}
									y={low.nav}
									r={3.5}
									fill="var(--destructive)"
									stroke="var(--background)"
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
							<Area
								type="monotone"
								dataKey="dd"
								stroke="var(--destructive)"
								strokeWidth={1}
								fill="url(#capitalDrawdownFill)"
							/>
						</AreaChart>
					</ResponsiveContainer>
				</div>
			) : null}
			{trend ? (
				<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-muted-foreground">
					<span>
						High{" "}
						<span className="tabular text-success">
							{formatNav(high.nav, decimals)}
						</span>
					</span>
					<span>
						Low{" "}
						<span className="tabular text-destructive">
							{formatNav(low.nav, decimals)}
						</span>
					</span>
					<span>
						Trend{" "}
						<span
							className={`tabular ${trend.perDayPct >= 0 ? "text-success" : "text-destructive"}`}
						>
							{trend.perDayPct >= 0 ? "+" : ""}
							{trend.perDayPct.toFixed(3)}%/day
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
		</div>
	);
}
