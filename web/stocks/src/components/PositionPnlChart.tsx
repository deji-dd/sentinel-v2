import type { CapitalPositionPnlPoint } from "@sentinel/schemas";
import {
	Area,
	CartesianGrid,
	ComposedChart,
	Line,
	ReferenceLine,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";

import { money, pct } from "../lib/api";
import { primeTooltipOnTouchStart } from "../lib/pointer";
import { EmptyState } from "./ui";

interface PnlDatum {
	ts: number;
	date: string;
	pnl: number;
	/** Null when cost basis is zero, so the percentage is undefined. */
	pct: number | null;
	pos: number | null;
	neg: number | null;
	/** Unclamped series split at break-even so each line segment keeps its color. */
	posLine: number | null;
	negLine: number | null;
	price: number;
	shares: number;
}

function formatPointTime(value: string | number): string {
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

/** Short axis tick ("Dec 8, 14:32", the kobosol convention) so the numeric
 * axis's `minTickGap` thinning keeps every label legible on mobile. */
function formatAxisTime(value: number | string): string {
	const date = new Date(Number(value));
	if (!Number.isFinite(date.getTime())) return "—";
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

/**
 * Domain always spans zero: break-even is the whole point of this chart, so
 * the axis must cross it (and the zero line below must sit inside the plot)
 * whether the position is currently up or down.
 */
function pctDomain(points: PnlDatum[], extra: number[] = []): [number, number] {
	const values = [
		...points
			.map((point) => point.pct)
			.filter((value): value is number => value !== null),
		...extra.filter((value) => Number.isFinite(value)),
	];
	const min = Math.min(...values, 0);
	const max = Math.max(...values, 0);
	const pad = (max - min) * 0.08 || 0.1;
	return [min - pad, max + pad];
}

function PnlTooltip({
	active,
	payload,
}: {
	active?: boolean;
	payload?: Array<{ payload: PnlDatum }>;
}) {
	const point = payload?.[0]?.payload;
	if (!active || !point) return null;
	return (
		<div className="rounded-md border border-border bg-card px-3 py-2 text-xs shadow-sm">
			<p className="mb-1 font-medium">{formatPointTime(point.date)}</p>
			<p
				className={
					point.pnl >= 0 ? "tabular text-success" : "tabular text-destructive"
				}
			>
				{money(point.pnl)} unrealized P/L
				{point.pct !== null ? ` (${pct(point.pct)})` : ""}
			</p>
			<p className="tabular text-muted-foreground">
				{money(point.price)} · {point.shares.toLocaleString()} shares
			</p>
		</div>
	);
}

/** Insert an interpolated 0% point wherever the series crosses break-even. */
function withBreakEvenCrossings(points: PnlDatum[]): PnlDatum[] {
	const result: PnlDatum[] = [];
	for (const point of points) {
		const previous = result[result.length - 1];
		if (
			previous &&
			previous.pct !== null &&
			point.pct !== null &&
			((previous.pct > 0 && point.pct < 0) ||
				(previous.pct < 0 && point.pct > 0))
		) {
			const span = point.pct - previous.pct;
			const ratio = span === 0 ? 0.5 : (0 - previous.pct) / span;
			const ts = previous.ts + (point.ts - previous.ts) * ratio;
			result.push({
				ts,
				date: new Date(ts).toISOString(),
				pnl: previous.pnl + (point.pnl - previous.pnl) * ratio,
				pct: 0,
				pos: 0,
				neg: 0,
				posLine: 0,
				negLine: 0,
				price: previous.price + (point.price - previous.price) * ratio,
				shares: previous.shares,
			});
		}
		result.push(point);
	}
	return result;
}

export interface PnlChartLevels {
	averageCost?: string | null;
	zExitPrice?: string | null;
	zExitSigma?: number | null;
}

export function PositionPnlChart({
	points,
	levels,
}: {
	points: CapitalPositionPnlPoint[];
	levels?: PnlChartLevels;
}) {
	const rawData: PnlDatum[] = points.map((point) => {
		const value = point.unrealizedPnlPct;
		return {
			ts: new Date(point.capturedAtIso).getTime(),
			date: point.capturedAtIso,
			pnl: Number(point.unrealizedPnl),
			pct: value,
			// Split series for the break-even shading: the profit band fills
			// from zero up, the loss band from zero down. Keep nulls as gaps
			// instead of drawing a fabricated 0% mark.
			pos: value === null ? null : Math.max(value, 0),
			neg: value === null ? null : Math.min(value, 0),
			posLine: value === null ? null : value >= 0 ? value : null,
			negLine: value === null ? null : value <= 0 ? value : null,
			price: Number(point.price),
			shares: point.shares,
		};
	});
	const data = withBreakEvenCrossings(rawData);
	if (data.length < 2) {
		return (
			<EmptyState
				title="Not enough history yet"
				description="Minute marks since this position opened will appear here as prices are recorded."
			/>
		);
	}
	const lastPoint = data[data.length - 1];
	const averageCost =
		Number(levels?.averageCost) ||
		(lastPoint && lastPoint.pct !== null
			? lastPoint.price / (1 + lastPoint.pct / 100)
			: Number.NaN);
	const levelPct = (price: string | null | undefined): number | null => {
		if (!price || !Number.isFinite(averageCost) || averageCost <= 0) {
			return null;
		}
		const parsed = Number(price);
		if (!Number.isFinite(parsed) || parsed <= 0) return null;
		return (parsed / averageCost - 1) * 100;
	};
	const levelLines = [
		{
			key: "zExit",
			label:
				levels?.zExitSigma !== null && levels?.zExitSigma !== undefined
					? `Z-exit +${levels.zExitSigma.toFixed(1)}σ`
					: "Z-exit",
			price: levels?.zExitPrice ?? null,
			pct: levelPct(levels?.zExitPrice),
			color: "var(--warning)",
			position: "insideTopRight" as const,
		},
	].filter((line): line is typeof line & { pct: number } => line.pct !== null);
	return (
		<div className="h-56 w-full">
			<ResponsiveContainer width="100%" height="100%">
				<ComposedChart
					data={data}
					onTouchStart={(_, event) => primeTooltipOnTouchStart(event)}
					margin={{ top: 8, right: 14, bottom: 0, left: 0 }}
				>
					<CartesianGrid
						stroke="var(--border)"
						strokeOpacity={0.4}
						vertical={false}
					/>
					<XAxis
						dataKey="ts"
						type="number"
						domain={["dataMin", "dataMax"]}
						tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
						tickFormatter={(value) => formatAxisTime(value)}
						minTickGap={36}
						tickMargin={8}
						tickLine={false}
						axisLine={false}
					/>
					<YAxis
						tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
						tickLine={false}
						axisLine={false}
						width={52}
						tickMargin={4}
						domain={pctDomain(
							data,
							levelLines.map((line) => line.pct),
						)}
						tickFormatter={(value) => `${Number(value).toFixed(2)}%`}
					/>
					<Tooltip
						trigger="hover"
						content={<PnlTooltip />}
						labelFormatter={(value) => formatPointTime(String(value))}
					/>
					<ReferenceLine
						y={0}
						stroke="var(--foreground)"
						strokeOpacity={0.55}
						strokeWidth={1.5}
						strokeDasharray="6 4"
						label={{
							value: "0%",
							position: "insideTopLeft",
							fill: "var(--muted-foreground)",
							fontSize: 11,
						}}
					/>
					{levelLines.map((line) => (
						<ReferenceLine
							key={line.key}
							y={line.pct}
							stroke={line.color}
							strokeOpacity={0.8}
							strokeWidth={1}
							strokeDasharray="3 4"
							label={{
								value: `${line.label} ${money(line.price)}`,
								position: line.position,
								fill: line.color,
								fontSize: 11,
							}}
						/>
					))}
					<Area
						type="monotone"
						dataKey="pos"
						stroke="none"
						fill="var(--success)"
						fillOpacity={0.2}
						baseValue={0}
						activeDot={false}
						isAnimationActive={false}
					/>
					<Area
						type="monotone"
						dataKey="neg"
						stroke="none"
						fill="var(--destructive)"
						fillOpacity={0.2}
						baseValue={0}
						activeDot={false}
						isAnimationActive={false}
					/>
					<Line
						type="monotone"
						dataKey="posLine"
						name="Unrealized P/L %"
						stroke="var(--success)"
						strokeWidth={2}
						dot={false}
						activeDot={false}
						isAnimationActive={false}
					/>
					<Line
						type="monotone"
						dataKey="negLine"
						name="Unrealized P/L %"
						stroke="var(--destructive)"
						strokeWidth={2}
						dot={false}
						activeDot={false}
						isAnimationActive={false}
					/>
				</ComposedChart>
			</ResponsiveContainer>
		</div>
	);
}
