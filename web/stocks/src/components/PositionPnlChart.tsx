import type { CapitalPositionPnlPoint } from "@sentinel/schemas";
import {
	Area,
	AreaChart,
	CartesianGrid,
	ReferenceLine,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";

import { compactMoney, money, pct } from "../lib/api";
import { EmptyState } from "./ui";

interface PnlDatum {
	date: string;
	pnl: number;
	pnlPct: number | null;
	price: number;
	shares: number;
}

function formatPointTime(value: string): string {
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

/**
 * Domain always spans zero: break-even is the whole point of this chart, so
 * the axis must cross it (and the zero line below must sit inside the plot)
 * whether the position is currently up or down.
 */
function pnlDomain(points: PnlDatum[]): [number, number] {
	const values = points.map((point) => point.pnl);
	const min = Math.min(...values, 0);
	const max = Math.max(...values, 0);
	const pad = (max - min) * 0.08 || Math.max(1, Math.abs(max) * 0.05);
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
				{point.pnlPct !== null ? ` (${pct(point.pnlPct)})` : ""}
			</p>
			<p className="tabular text-muted-foreground">
				{money(point.price)} · {point.shares.toLocaleString()} shares
			</p>
		</div>
	);
}

export function PositionPnlChart({
	points,
}: {
	points: CapitalPositionPnlPoint[];
}) {
	const data: PnlDatum[] = points.map((point) => ({
		date: point.capturedAtIso,
		pnl: Number(point.unrealizedPnl),
		pnlPct: point.unrealizedPnlPct,
		price: Number(point.price),
		shares: point.shares,
	}));
	if (data.length < 2) {
		return (
			<EmptyState
				title="Not enough history yet"
				description="Minute marks since this position opened will appear here as prices are recorded."
			/>
		);
	}
	const last = data[data.length - 1];
	const lineColor =
		last && last.pnl >= 0 ? "var(--success)" : "var(--destructive)";
	return (
		<div className="h-56 w-full">
			<ResponsiveContainer width="100%" height="100%">
				<AreaChart data={data}>
					<defs>
						<linearGradient
							id="capitalPositionPnlFill"
							x1="0"
							y1="0"
							x2="0"
							y2="1"
						>
							<stop offset="5%" stopColor={lineColor} stopOpacity={0.35} />
							<stop offset="95%" stopColor={lineColor} stopOpacity={0} />
						</linearGradient>
					</defs>
					<CartesianGrid
						stroke="var(--border)"
						strokeOpacity={0.4}
						vertical={false}
					/>
					<XAxis
						dataKey="date"
						stroke="var(--muted-foreground)"
						fontSize={11}
						tickLine={false}
						axisLine={false}
						tickMargin={8}
						interval="preserveStartEnd"
						minTickGap={48}
						tickFormatter={(value) => formatPointTime(String(value))}
					/>
					<YAxis
						stroke="var(--muted-foreground)"
						fontSize={11}
						tickLine={false}
						axisLine={false}
						width={64}
						domain={pnlDomain(data)}
						tickFormatter={(value) => compactMoney(Number(value))}
					/>
					<Tooltip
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
							value: "0",
							position: "insideTopLeft",
							fill: "var(--muted-foreground)",
							fontSize: 11,
						}}
					/>
					<Area
						type="monotone"
						dataKey="pnl"
						name="Unrealized P/L"
						stroke={lineColor}
						fill="url(#capitalPositionPnlFill)"
						strokeWidth={2}
						isAnimationActive={false}
					/>
				</AreaChart>
			</ResponsiveContainer>
		</div>
	);
}
