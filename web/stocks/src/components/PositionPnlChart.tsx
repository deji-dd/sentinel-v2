import type {
	CapitalPerformanceGranularity,
	CapitalPositionPnlPoint,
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
	/** Price moving average and log trend, expressed in P/L-% space. */
	ma: number | null;
	trend: number | null;
}

function formatPointTime(
	value: string | number,
	granularity: CapitalPerformanceGranularity,
): string {
	const date = new Date(value);
	if (!Number.isFinite(date.getTime())) return "—";
	if (granularity === "daily") {
		return date.toLocaleDateString("en-US", {
			month: "short",
			day: "numeric",
			year: "numeric",
		});
	}
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		hour12: true,
	});
}

/** Short axis tick ("Dec 8, 14:32" intraday, "Dec 8" daily) so the numeric
 * axis's `minTickGap` thinning keeps every label legible on mobile. */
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
	granularity,
}: {
	active?: boolean;
	payload?: Array<{ payload: PnlDatum }>;
	granularity: CapitalPerformanceGranularity;
}) {
	const point = payload?.[0]?.payload;
	if (!active || !point) return null;
	return (
		<div className="rounded-md border border-border bg-card px-3 py-2 text-xs shadow-sm">
			<p className="mb-1 font-medium">
				{formatPointTime(point.date, granularity)}
			</p>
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
				ma: null,
				trend: null,
			});
		}
		result.push(point);
	}
	return result;
}

export interface PnlChartLevels {
	averageCost?: string | null;
	/** First buy fill price for the term; the R-multiple reference. */
	entryPrice?: string | null;
	zExitPrice?: string | null;
	zExitSigma?: number | null;
	/** Frozen entry hard stop. */
	stopPrice?: string | null;
	/** Frozen +2R take-profit. */
	targetPrice?: string | null;
	/** High-water mark since entry. */
	peakPrice?: string | null;
}

/** Moving-average window per granularity: one hour, one day, one week. */
const MA_WINDOWS: Record<CapitalPerformanceGranularity, number> = {
	minute: 60,
	hourly: 24,
	daily: 7,
};

/** Simple moving average of the stock price; null until the window is full. */
function movingAveragePrice(
	data: PnlDatum[],
	window: number,
): (number | null)[] {
	return data.map((_, index) => {
		if (index + 1 < window) return null;
		let sum = 0;
		for (let offset = index - window + 1; offset <= index; offset++) {
			sum += data[offset]?.price ?? 0;
		}
		return sum / window;
	});
}

/**
 * Log-linear price trend: least-squares fit of ln(price) against elapsed days,
 * exponentiated back to price space. Anchored at the first observed price so
 * the line starts where the series starts.
 */
function logTrendPrice(data: PnlDatum[]): (number | null)[] {
	const origin = data[0]?.ts ?? 0;
	const samples = data
		.map((point) => ({
			ts: point.ts,
			days: (point.ts - origin) / 86_400_000,
			price: point.price,
		}))
		.filter((sample) => Number.isFinite(sample.price) && sample.price > 0);
	if (samples.length < 2) return data.map(() => null);
	const anchor = samples[0];
	if (!anchor) return data.map(() => null);
	let sumX = 0;
	let sumY = 0;
	let sumXY = 0;
	let sumXX = 0;
	for (const sample of samples) {
		const y = Math.log(sample.price);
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
	return data.map((point) => {
		const days = (point.ts - anchor.ts) / 86_400_000;
		const value = anchor.price * Math.exp(slope * days);
		return Number.isFinite(value) ? value : null;
	});
}

/** Percentage below the running price peak, zero at a new high. */
function priceDrawdown(data: PnlDatum[]): { ts: number; dd: number }[] {
	let peak = Number.NEGATIVE_INFINITY;
	return data.map((point) => {
		peak = Math.max(peak, point.price);
		return { ts: point.ts, dd: peak > 0 ? (point.price / peak - 1) * 100 : 0 };
	});
}

/**
 * Cost basis per share at a mark. The API stores only the P/L percentage, but
 * `price / (1 + pct)` reconstructs the average cost that applied at that mark,
 * including the effect of later top-ups. The overlay lines need this because
 * the chart's Y axis is P/L %, not price.
 */
function costBasisAt(point: PnlDatum): number | null {
	if (point.pct === null) return null;
	const factor = 1 + point.pct / 100;
	if (!Number.isFinite(factor) || factor <= 0) return null;
	return point.price / factor;
}

function priceToPnlPct(price: number, point: PnlDatum): number | null {
	const cost = costBasisAt(point);
	if (cost === null || !Number.isFinite(cost) || cost <= 0) return null;
	const value = (price / cost - 1) * 100;
	return Number.isFinite(value) ? value : null;
}

function signedPct(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

export function PositionPnlChart({
	points,
	levels,
	granularity = "minute",
	showDetails = false,
}: {
	points: CapitalPositionPnlPoint[];
	levels?: PnlChartLevels;
	granularity?: CapitalPerformanceGranularity;
	showDetails?: boolean;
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
			ma: null,
			trend: null,
		};
	});
	const data = withBreakEvenCrossings(rawData);
	if (data.length < 2) {
		return (
			<EmptyState
				title="Not enough history yet"
				description="Price marks since this position opened will appear here as they are recorded."
			/>
		);
	}
	const firstPoint = data[0];
	const lastPoint = data[data.length - 1];
	if (!firstPoint || !lastPoint) return null;
	const averageCost =
		Number(levels?.averageCost) ||
		(lastPoint.pct !== null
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
	const levelDefs = [
		{
			key: "stop",
			label: "Hard stop",
			price: levels?.stopPrice ?? null,
			color: "var(--destructive)",
			position: "insideBottomRight" as const,
			detailOnly: false,
		},
		{
			key: "zExit",
			label:
				levels?.zExitSigma !== null && levels?.zExitSigma !== undefined
					? `Z-exit +${levels.zExitSigma.toFixed(1)}σ`
					: "Z-exit",
			price: levels?.zExitPrice ?? null,
			color: "var(--warning)",
			position: "insideTopRight" as const,
			detailOnly: false,
		},
		{
			key: "target",
			label: "Target",
			price: levels?.targetPrice ?? null,
			color: "var(--info)",
			position: "insideTopLeft" as const,
			detailOnly: true,
		},
	];
	const levelLines = levelDefs.flatMap((def) => {
		const pctValue = levelPct(def.price);
		return pctValue === null ? [] : [{ ...def, pct: pctValue }];
	});
	const visibleLevelLines = levelLines.filter(
		(line) => !line.detailOnly || showDetails,
	);

	// Details mirror the unit-price chart: a moving average, a log trend, a
	// drawdown strip and high/low markers, plus position-specific risk levels.
	const maWindow = Math.min(
		MA_WINDOWS[granularity],
		Math.max(2, Math.floor(data.length / 4)),
	);
	const maPrices = showDetails ? movingAveragePrice(data, maWindow) : null;
	const trendPrices = showDetails ? logTrendPrice(data) : null;
	const drawdown = showDetails ? priceDrawdown(data) : null;
	const plotted = data.map((point, index) => {
		const maPrice = maPrices?.[index] ?? null;
		const trendPrice = trendPrices?.[index] ?? null;
		return {
			...point,
			ma: maPrice === null ? null : priceToPnlPct(maPrice, point),
			trend: trendPrice === null ? null : priceToPnlPct(trendPrice, point),
		};
	});
	const detailValues = plotted
		.flatMap((point) => [point.ma, point.trend])
		.filter((value): value is number => value !== null);
	const high = data.reduce((best, point) =>
		point.price > best.price ? point : best,
	);
	const low = data.reduce((best, point) =>
		point.price < best.price ? point : best,
	);
	const maxDrawdown = drawdown
		? drawdown.reduce((worst, point) => Math.min(worst, point.dd), 0)
		: 0;
	const priceChangePct =
		firstPoint.price > 0
			? (lastPoint.price / firstPoint.price - 1) * 100
			: null;
	const distanceTo = (level: string | null | undefined): number | null => {
		const parsed = Number(level);
		if (!Number.isFinite(parsed) || parsed <= 0 || lastPoint.price <= 0) {
			return null;
		}
		return (parsed / lastPoint.price - 1) * 100;
	};
	const entry = Number(levels?.entryPrice);
	const stop = Number(levels?.stopPrice);
	const risk = entry - stop;
	const rNow =
		Number.isFinite(entry) &&
		entry > 0 &&
		Number.isFinite(stop) &&
		Number.isFinite(risk) &&
		risk > 0
			? (lastPoint.price - entry) / risk
			: null;
	const peak = Number(levels?.peakPrice);
	const offPeak =
		Number.isFinite(peak) && peak > 0
			? (lastPoint.price / peak - 1) * 100
			: null;

	return (
		<div className="w-full">
			<div className="h-56 w-full">
				<ResponsiveContainer width="100%" height="100%">
					<ComposedChart
						data={plotted}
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
							tickFormatter={(value) => formatAxisTime(value, granularity)}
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
							domain={pctDomain(data, [
								...visibleLevelLines.map((line) => line.pct),
								...detailValues,
							])}
							tickFormatter={(value) => `${Number(value).toFixed(2)}%`}
						/>
						<Tooltip
							trigger="hover"
							content={<PnlTooltip granularity={granularity} />}
							labelFormatter={(value) =>
								formatPointTime(Number(value), granularity)
							}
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
						{visibleLevelLines.map((line) => (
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
						{showDetails ? (
							<>
								<Line
									type="monotone"
									dataKey="ma"
									name={`MA ${maWindow}`}
									stroke="var(--info)"
									strokeWidth={1.5}
									dot={false}
									activeDot={false}
									isAnimationActive={false}
								/>
								<Line
									type="monotone"
									dataKey="trend"
									name="Log trend"
									stroke="var(--warning)"
									strokeWidth={1.5}
									strokeDasharray="4 4"
									dot={false}
									activeDot={false}
									isAnimationActive={false}
								/>
							</>
						) : null}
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
						{showDetails && high.pct !== null ? (
							<ReferenceDot
								x={high.ts}
								y={high.pct}
								r={3}
								fill="var(--primary)"
								stroke="var(--background)"
								strokeWidth={1.5}
							/>
						) : null}
						{showDetails && low.pct !== null ? (
							<ReferenceDot
								x={low.ts}
								y={low.pct}
								r={3}
								fill="var(--card)"
								stroke="var(--info)"
								strokeWidth={1.5}
							/>
						) : null}
					</ComposedChart>
				</ResponsiveContainer>
			</div>
			{drawdown ? (
				<div className="mt-1 h-12 w-full">
					<ResponsiveContainer width="100%" height="100%">
						<AreaChart
							data={drawdown}
							margin={{ top: 0, right: 14, bottom: 0, left: 52 }}
						>
							<defs>
								<linearGradient
									id="positionPnlDrawdownFill"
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
								trigger="hover"
								labelFormatter={(value) =>
									formatPointTime(Number(value), granularity)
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
								name="Price drawdown"
								stroke="var(--destructive)"
								strokeWidth={1}
								fill="url(#positionPnlDrawdownFill)"
							/>
						</AreaChart>
					</ResponsiveContainer>
				</div>
			) : null}
			{showDetails ? (
				<>
					<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-xs text-muted-foreground">
						<span title="Stock price change from the first to the last mark in view.">
							Price Δ{" "}
							<span
								className={`tabular ${
									priceChangePct === null || priceChangePct === 0
										? "text-muted-foreground"
										: priceChangePct > 0
											? "text-success"
											: "text-destructive"
								}`}
							>
								{signedPct(priceChangePct)}
							</span>
						</span>
						<span title="Highest stock price in view.">
							High{" "}
							<span className="tabular text-primary">{money(high.price)}</span>
						</span>
						<span title="Lowest stock price in view.">
							Low <span className="tabular text-info">{money(low.price)}</span>
						</span>
						<span title="Worst fall from a running price high in view.">
							Max DD{" "}
							<span className="tabular text-destructive">
								{pct(maxDrawdown)}
							</span>
						</span>
					</div>
					<div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-xs text-muted-foreground">
						<span title="Price above the frozen hard stop, in units of initial risk (entry − stop).">
							R now{" "}
							<span className="tabular text-foreground">
								{rNow === null ? "—" : `${rNow.toFixed(2)}R`}
							</span>
						</span>
						<span title="Percent move from the last price to the frozen hard stop.">
							To hard stop{" "}
							<span className="tabular text-destructive">
								{signedPct(distanceTo(levels?.stopPrice))}
							</span>
						</span>
						<span title="Percent move from the last price to the current adaptive z-score exit.">
							To z-exit{" "}
							<span className="tabular text-warning">
								{signedPct(distanceTo(levels?.zExitPrice))}
							</span>
						</span>
						<span title="Percent move from the last price to the frozen target.">
							To target{" "}
							<span className="tabular text-info">
								{signedPct(distanceTo(levels?.targetPrice))}
							</span>
						</span>
						<span title="High-water mark since entry.">
							Peak{" "}
							<span className="tabular text-foreground">
								{Number.isFinite(peak) && peak > 0 ? money(peak) : "—"}
							</span>
						</span>
						<span title="Current price versus the high-water mark since entry.">
							Off peak{" "}
							<span className="tabular text-destructive">
								{signedPct(offPeak)}
							</span>
						</span>
					</div>
				</>
			) : null}
		</div>
	);
}
