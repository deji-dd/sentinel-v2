import type {
	CapitalLotView,
	CapitalPerformancePoint,
} from "@sentinel/schemas";
import { useMemo } from "react";
import {
	Area,
	CartesianGrid,
	ComposedChart,
	Line,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";

import { compactMoney, isoDate } from "../lib/api";
import { EmptyState } from "./ui";

interface PersonalValuePoint {
	at: number;
	value: number;
	principal: number;
}

/**
 * The investor's own mark-to-market value, rather than the fund's unit price.
 *
 * A performance row only stores the unit price. The investor's units are
 * current active-lot units, added in at each lot's opened date and marked at
 * each snapshot. Cash already paid out is deliberately not part of this line;
 * it belongs in the account total, not the value of the position.
 */
export function PersonalValueChart({
	points,
	lots,
}: {
	points: CapitalPerformancePoint[];
	lots: CapitalLotView[];
}) {
	const activeLots = useMemo(
		() => lots.filter((lot) => lot.status === "active"),
		[lots],
	);

	const series = useMemo<PersonalValuePoint[]>(() => {
		const sorted = points
			.map((point) => ({
				at: Date.parse(point.capturedAtIso),
				nav: Number(point.navPerUnit),
			}))
			.filter(
				(point) => Number.isFinite(point.at) && Number.isFinite(point.nav),
			)
			.sort((a, b) => a.at - b.at);
		const firstOpen = Math.min(
			...activeLots.map((lot) => Date.parse(lot.openedAtIso)),
		);
		if (!Number.isFinite(firstOpen)) return [];

		return sorted
			.filter((point) => point.at >= firstOpen)
			.map(({ at, nav }) => {
				let units = 0;
				let principal = 0;
				for (const lot of activeLots) {
					if (Date.parse(lot.openedAtIso) > at) continue;
					units += Number(lot.units);
					principal += Number(lot.principal);
				}
				return { at, value: units * nav, principal };
			});
	}, [points, activeLots]);

	if (series.length < 2) {
		return (
			<EmptyState
				title="Your value history is just beginning"
				description="This chart appears once there are a couple of daily snapshots after your first deposit."
			/>
		);
	}

	return (
		<div
			className="h-[300px] w-full sm:h-[330px]"
			role="img"
			aria-label="Your portfolio value and the amount you put in, over time"
		>
			<ResponsiveContainer width="100%" height="100%">
				<ComposedChart
					data={series}
					margin={{ top: 10, right: 8, bottom: 0, left: 0 }}
				>
					<defs>
						<linearGradient id="personalValueFill" x1="0" y1="0" x2="0" y2="1">
							<stop offset="4%" stopColor="var(--primary)" stopOpacity={0.22} />
							<stop offset="96%" stopColor="var(--primary)" stopOpacity={0} />
						</linearGradient>
					</defs>
					<CartesianGrid
						stroke="var(--border)"
						strokeOpacity={0.75}
						vertical={false}
					/>
					<XAxis
						dataKey="at"
						type="number"
						scale="time"
						domain={["dataMin", "dataMax"]}
						tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
						tickFormatter={(value) =>
							isoDate(new Date(Number(value)).toISOString())
						}
						minTickGap={44}
						tickMargin={9}
						tickLine={false}
						axisLine={false}
					/>
					<YAxis
						tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
						tickFormatter={(value) => compactMoney(Number(value), 4)}
						tickCount={4}
						width={72}
						tickMargin={4}
						tickLine={false}
						axisLine={false}
						domain={["auto", "auto"]}
					/>
					<Tooltip
						trigger="hover"
						labelFormatter={(value) =>
							isoDate(new Date(Number(value)).toISOString())
						}
						formatter={(value, name) => [
							compactMoney(Number(value)),
							name === "principal" ? "You put in" : "Your value",
						]}
						contentStyle={{
							background: "var(--card)",
							border: "1px solid var(--border)",
							borderRadius: 8,
							fontSize: 12,
						}}
					/>
					<Area
						type="monotone"
						dataKey="value"
						name="value"
						stroke="var(--primary)"
						fill="url(#personalValueFill)"
						strokeWidth={2.4}
						dot={false}
						activeDot={{
							r: 4,
							fill: "var(--primary)",
							stroke: "var(--background)",
							strokeWidth: 2,
						}}
						isAnimationActive={false}
					/>
					<Line
						type="stepAfter"
						dataKey="principal"
						name="principal"
						stroke="var(--warning)"
						strokeWidth={1.3}
						strokeDasharray="4 6"
						dot={false}
						activeDot={false}
						isAnimationActive={false}
					/>
				</ComposedChart>
			</ResponsiveContainer>
		</div>
	);
}
