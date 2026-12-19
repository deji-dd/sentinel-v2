/**
 * Expanded position detail: unrealized P/L marked to market each minute
 * since the position opened, against a highlighted break-even line.
 * Fetched on expand only — the overview snapshot stays lean.
 */
import {
	type CapitalPositionPnlHistory,
	type CapitalPositionView,
} from "@sentinel/schemas";
import { Suspense, useEffect, useState } from "react";

import {
	apiFetch,
	compactMoney,
	money,
	pct,
	tctDate,
	tctTime,
} from "../lib/api";
import { PositionPnlChart } from "./PositionPnlChart";
import { Spinner } from "./ui";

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

	useEffect(() => {
		let cancelled = false;
		apiFetch<CapitalPositionPnlHistory>(
			admin
				? `/v2/capital/admin/${book}/positions/${position.stockId}/pnl-history`
				: `/v2/capital/public/positions/${position.stockId}/pnl-history?book=${book}`,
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
	}, [admin, book, position.stockId]);

	if (error) {
		return <p className="py-3 text-xs text-destructive">{error}</p>;
	}
	if (!history) {
		return <Spinner label="Loading unrealized P/L history…" />;
	}
	const positive = Number(position.unrealizedPnl) >= 0;
	return (
		<div className="py-2">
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
						levels={{
							averageCost: position.averageCost,
							zExitPrice: history.zExitPrice,
							zExitSigma: history.zExitSigma,
						}}
					/>
				</Suspense>
			</div>
			<p className="mt-2 text-[11px] text-muted-foreground">
				{history.sampled
					? "Marked to market from the stock's 1-minute closes and the position's fills (average cost), sampled evenly so long-lived positions stay light."
					: "Marked to market each minute from the stock's 1-minute closes and the position's fills (average cost)."}{" "}
				Dashed lines mark break-even and the current adaptive z-score exit when
				reversal mode is active.
			</p>
		</div>
	);
}
