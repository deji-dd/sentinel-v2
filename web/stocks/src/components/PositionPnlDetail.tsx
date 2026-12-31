/**
 * Expanded position detail: unrealized P/L marked to market each minute
 * since the position opened, against a highlighted break-even line.
 * Fetched on expand only — the overview snapshot stays lean.
 */
import {
	type CapitalPerformanceGranularity,
	type CapitalPositionPnlHistory,
	type CapitalPositionView,
} from "@sentinel/schemas";
import { TrendingUp } from "lucide-react";
import { Suspense, useEffect, useState } from "react";

import {
	apiFetch,
	compactMoney,
	money,
	pct,
	tctDate,
	tctTime,
} from "../lib/api";
import {
	loadPositionChartDetails,
	loadPositionChartGranularity,
	savePositionChartDetails,
	savePositionChartGranularity,
} from "../lib/preferences";
import { PositionPnlChart } from "./PositionPnlChart";
import { Button, Spinner, Tabs, TabsList, TabsTrigger } from "./ui";

type Book = "live" | "paper";

export function PositionPnlDetail({
	book,
	position,
	admin = false,
}: {
	book: Book;
	position: CapitalPositionView;
	/** The desk reads the unfiltered admin history; the public page is gated. */
	admin?: boolean;
}) {
	const [history, setHistory] = useState<CapitalPositionPnlHistory | null>(
		null,
	);
	const [error, setError] = useState<string | null>(null);
	const [granularity, setGranularity] = useState<CapitalPerformanceGranularity>(
		loadPositionChartGranularity,
	);
	const [showDetails, setShowDetails] = useState<boolean>(
		loadPositionChartDetails,
	);

	const changeGranularity = (value: CapitalPerformanceGranularity) => {
		setGranularity(value);
		savePositionChartGranularity(value);
	};
	const toggleDetails = () => {
		setShowDetails((value) => {
			savePositionChartDetails(!value);
			return !value;
		});
	};

	useEffect(() => {
		let cancelled = false;
		setHistory(null);
		setError(null);
		apiFetch<CapitalPositionPnlHistory>(
			admin
				? `/v2/capital/admin/${book}/positions/${position.stockId}/pnl-history?granularity=${granularity}`
				: `/v2/capital/public/positions/${position.stockId}/pnl-history?book=${book}&granularity=${granularity}`,
		)
			.then((next) => {
				if (!cancelled) setHistory(next);
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(
						err instanceof Error
							? err.message
							: "Failed to load position history.",
					);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [admin, book, position.stockId, granularity]);

	if (error) {
		return <p className="py-3 text-xs text-destructive">{error}</p>;
	}
	if (!history) {
		return <Spinner label="Loading unrealized P/L history…" />;
	}
	const positive = Number(position.unrealizedPnl) >= 0;
	return (
		<div className="py-2">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
					<p className="text-sm font-medium">
						{position.acronym} unrealized P/L since opened
					</p>
					<p className="text-xs text-muted-foreground">
						Opened {tctDate(history.openedAtIso)} {tctTime(history.openedAtIso)}
					</p>
					<p className="tabular text-xs text-muted-foreground">
						Avg cost{" "}
						<span className="text-foreground">
							{money(history.averageCost ?? position.averageCost)}
						</span>
					</p>
					<p className="tabular text-xs text-muted-foreground">
						Price{" "}
						<span className="text-foreground">
							{money(history.currentPrice ?? position.price)}
						</span>
					</p>
					<p className="tabular text-xs text-muted-foreground">
						<span className="text-foreground">
							{position.shares.toLocaleString()}
						</span>{" "}
						shares
					</p>
					<p className="tabular text-xs text-muted-foreground">
						Realized{" "}
						<span className="text-foreground">
							{compactMoney(position.realizedPnl)}
						</span>
					</p>
					<p
						className={`tabular text-xs font-medium ${positive ? "text-success" : "text-destructive"}`}
					>
						{compactMoney(position.unrealizedPnl)}
						{position.unrealizedPnlPct !== null
							? ` (${pct(position.unrealizedPnlPct)})`
							: ""}
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Tabs
						value={granularity}
						onValueChange={(value) =>
							changeGranularity(value as CapitalPerformanceGranularity)
						}
					>
						<TabsList className="h-8">
							<TabsTrigger value="minute" className="px-2.5 text-xs">
								Minute
							</TabsTrigger>
							<TabsTrigger value="hourly" className="px-2.5 text-xs">
								Hourly
							</TabsTrigger>
							<TabsTrigger value="daily" className="px-2.5 text-xs">
								Daily
							</TabsTrigger>
						</TabsList>
					</Tabs>
					<Button
						type="button"
						variant={showDetails ? "secondary" : "outline"}
						size="sm"
						className="h-8 gap-1.5 px-2.5 text-xs"
						aria-pressed={showDetails}
						onClick={toggleDetails}
					>
						<TrendingUp className="size-3.5" />
						Details
					</Button>
				</div>
			</div>
			{history.warnings.length ? (
				<p className="mt-2 text-xs text-warning">
					{history.warnings.join(" ")}
				</p>
			) : null}
			<div className="mt-3">
				<Suspense
					fallback={
						<div className="h-56 w-full animate-pulse rounded bg-muted" />
					}
				>
					<PositionPnlChart
						points={history.points}
						granularity={granularity}
						showDetails={showDetails}
						levels={{
							averageCost: history.averageCost ?? position.averageCost,
							entryPrice: history.entryPrice,
							zExitPrice: history.zExitPrice,
							zExitSigma: history.zExitSigma,
							stopPrice: position.stopPrice,
							targetPrice: position.targetPrice,
							peakPrice: position.peakPrice,
						}}
					/>
				</Suspense>
			</div>
			<p className="mt-2 text-xs text-muted-foreground">
				{history.sampled
					? "Marked to market from the stock's 1-minute closes and the position's fills (average cost) across the full holding period, sampled evenly so long-lived positions stay light."
					: "Marked to market from the stock's 1-minute closes and the position's fills (average cost) across the full holding period."}{" "}
				Hourly and daily views use the last mark in each bucket. Dashed lines
				mark break-even, the frozen hard stop and the current adaptive z-score
				exit when reversal mode is active. Details adds the price trend, moving
				average, drawdown and risk levels.
			</p>
		</div>
	);
}
