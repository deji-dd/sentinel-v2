import {
	CAPITAL_SHORT_TRACK_DAYS,
	CAPITAL_TRADES_PAGE_SIZE,
	type CapitalPerformanceGranularity,
	type CapitalPositionPnlHistory,
	type CapitalPositionView,
	type CapitalPublicOverview,
	type CapitalPublicTrade,
	type CapitalPublicTradesPage,
} from "@sentinel/schemas";
import {
	ArrowUpRight,
	ChevronDown,
	ChevronRight,
	TrendingUp,
} from "lucide-react";
import { Fragment, lazy, Suspense, useEffect, useState } from "react";

// Lazy: pull in recharts; keep it out of the initial bundle.
const PerformanceChart = lazy(() =>
	import("../components/PerformanceChart").then((m) => ({
		default: m.PerformanceChart,
	})),
);
const PositionPnlChart = lazy(() =>
	import("../components/PositionPnlChart").then((m) => ({
		default: m.PositionPnlChart,
	})),
);
import {
	Button,
	EmptyState,
	ErrorBanner,
	PageHeader,
	PageShell,
	Pagination,
	SectionCard,
	Spinner,
	StatCard,
	StatusBadge,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tabs,
	TabsList,
	TabsTrigger,
} from "../components/ui";
import { useAuth } from "../contexts/AuthContext";
import {
	apiBaseUrl,
	apiFetch,
	compactMoney,
	money,
	pct,
	ratio,
	tctDate,
	tctTime,
} from "../lib/api";
import { useCapitalLive } from "../lib/live";

type Book = "live" | "paper";

export function PublicPage() {
	const { loginWithDiscord } = useAuth();

	return (
		<PageShell>
			<PageHeader
				title="Fund"
				description="A managed, transparent Torn City stock trading fund."
				actions={
					<Button onClick={() => loginWithDiscord("/portfolio")}>
						View my portfolio <ArrowUpRight className="size-4" />
					</Button>
				}
			/>
			<BookOverview book="live" />
		</PageShell>
	);
}

function BookOverview({ book }: { book: Book }) {
	const [data, setData] = useState<CapitalPublicOverview | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [granularity, setGranularity] =
		useState<CapitalPerformanceGranularity>("hourly");
	const [expandedStockId, setExpandedStockId] = useState<number | null>(null);
	const [tradesPage, setTradesPage] = useState(1);
	const [pagedTrades, setPagedTrades] = useState<CapitalPublicTrade[] | null>(
		null,
	);
	const [tradesLoading, setTradesLoading] = useState(false);

	const { markUpdated } = useCapitalLive<CapitalPublicOverview>({
		view: "public",
		book,
		granularity,
		onSnapshot: (overview) => {
			setData(overview);
			setError(null);
			setLoading(false);
		},
	});

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		apiFetch<CapitalPublicOverview>(
			`/v2/capital/public?book=${book}&granularity=${granularity}`,
		)
			.then((overview) => {
				if (cancelled) return;
				setData(overview);
				markUpdated();
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : "Failed to load.");
				}
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [book, granularity, markUpdated]);

	useEffect(() => {
		setTradesPage(1);
		setPagedTrades(null);
		setExpandedStockId(null);
	}, [book]);

	useEffect(() => {
		if (tradesPage <= 1) {
			setPagedTrades(null);
			return;
		}
		let cancelled = false;
		setTradesLoading(true);
		apiFetch<CapitalPublicTradesPage>(
			`/v2/capital/public/trades?book=${book}&page=${tradesPage}&pageSize=${CAPITAL_TRADES_PAGE_SIZE}`,
		)
			.then((page) => {
				if (!cancelled) setPagedTrades(page.trades);
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(
						err instanceof Error ? err.message : "Failed to load trades.",
					);
				}
			})
			.finally(() => {
				if (!cancelled) setTradesLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [book, tradesPage]);

	const togglePosition = (stockId: number) =>
		setExpandedStockId((current) => (current === stockId ? null : stockId));

	if (loading) return <Spinner label="Loading the fund…" />;

	const summary = data?.summary;
	const shortTrackRecord =
		summary?.daysRunning !== null &&
		summary?.daysRunning !== undefined &&
		summary.daysRunning < CAPITAL_SHORT_TRACK_DAYS;
	const cagrHint = shortTrackRecord
		? `Short track record · ${summary?.daysRunning ?? "—"} days`
		: `Indicative · ${summary?.daysRunning ?? "—"} days`;
	const performancePoints = data?.performance ?? [];
	const tradesTotal = data?.tradesTotal ?? 0;
	const tradesPageCount = Math.ceil(tradesTotal / CAPITAL_TRADES_PAGE_SIZE);
	const trades = tradesPage === 1 ? (data?.trades ?? []) : (pagedTrades ?? []);
	// In production the card lives on the stocks host (/card.png); only a local
	// dev server needs to point at the API, which also serves the alias.
	const isLocalHost =
		typeof window !== "undefined" &&
		(window.location.hostname === "localhost" ||
			window.location.hostname === "127.0.0.1");
	const cardOrigin = isLocalHost
		? apiBaseUrl
		: "https://stocks.blasted-labs.tech";

	return (
		<>
			{error ? <ErrorBanner message={error} /> : null}

			{data?.warnings.length ? (
				<div className="mb-4 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
					{data.warnings.join(" ")}
				</div>
			) : null}

			{summary ? (
				<>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
						<StatCard
							label={data?.flags.showAum ? "Amount Invested" : "AUM (private)"}
							value={
								data?.flags.showAum
									? compactMoney(summary.investedCapital)
									: "—"
							}
							hint="Capital deployed"
							help="Total capital put in by investors: all deposits minus withdrawals. It is not what the fund is worth today — for that, multiply units by unit price."
						/>
						<StatCard
							label="Unit price"
							value={money(summary.navPerUnit, 4)}
							hint={`${summary.daysRunning ?? "—"} days running`}
							help="One unit's share of the fund: net assets divided by units outstanding. It starts at $1.00. Deposits and withdrawals buy or redeem units at this price, so new money does not move it — only profit or loss does. Also called NAV per unit."
						/>
						<StatCard
							label="Unit price return"
							value={pct(summary.sinceInceptionReturnPct)}
							hint="Since inception"
							tone={
								(summary.sinceInceptionReturnPct ?? 0) >= 0
									? "success"
									: "danger"
							}
							help="How much one unit has gained or lost since the fund started at $1.00. Cash paid out to investors is not included, so this is the fund's compounding result, not an investor's total return."
						/>
						<StatCard
							label="CAGR"
							value={pct(summary.cagrSinceInceptionPct)}
							hint={cagrHint}
							tone={
								shortTrackRecord
									? "warning"
									: (summary.cagrSinceInceptionPct ?? 0) >= 0
										? "success"
										: "danger"
							}
							help={`Compound annual growth rate: the steady yearly rate that would turn $1.00 into today's unit price. It compounds, so it is comparable across different time spans and matches how the strategy's backtests are quoted. Under ${CAPITAL_SHORT_TRACK_DAYS} days the record is too short to trust, so it is labelled short rather than hidden.`}
						/>
						<StatCard
							label="Max drawdown"
							value={pct(summary.maxDrawdownPct)}
							hint="Peak to trough · lower is better"
							help="The worst fall from a running high to a later low in unit price: 'if I bought at the top, how far down did I go?' Smaller is better. It is measured on unit price, so deposits and withdrawals cannot create or hide a drawdown."
						/>
						<StatCard
							label="Sharpe"
							value={ratio(summary.sharpeSinceInception)}
							hint="Return per unit of risk"
							tone={
								summary.sharpeSinceInception === null
									? "default"
									: summary.sharpeSinceInception >= 1
										? "success"
										: summary.sharpeSinceInception < 0
											? "danger"
											: "warning"
							}
							help="How much return the fund earned per unit of ups-and-downs (volatility), annualized with no risk-free rate. Higher is better. Rough bands: below 1 is weak, 1–2 is decent, 2–3 is good, above 3 is excellent. A short track record flatters it, so read it together with days running."
						/>
						<StatCard
							label="Calmar"
							value={ratio(summary.calmarSinceInception)}
							hint="CAGR ÷ max drawdown"
							tone={
								summary.calmarSinceInception === null
									? "default"
									: summary.calmarSinceInception >= 1
										? "success"
										: summary.calmarSinceInception < 0
											? "danger"
											: "warning"
							}
							help="Annual return divided by the worst drawdown: return per unit of worst-case pain. Higher is better. Above 1 means the yearly return beats the worst fall; above 3 is strong. It jumps around when the drawdown is tiny, which a young fund's often is."
						/>
						<StatCard
							label="Distributions"
							value={compactMoney(summary.cumulativePayouts)}
							hint={
								data?.flags.showFees
									? `${compactMoney(summary.cumulativeFees)} performance fees`
									: undefined
							}
							help="Cash actually paid out to investors so far, plus any performance fees taken (when shown). Distributions are not part of unit price return: they are profit handed out rather than left to compound."
						/>
					</div>

					<div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
						<span>Shareable stats card:</span>
						<a
							className="font-medium text-primary underline-offset-2 hover:underline"
							href={`${cardOrigin}/card.png`}
							target="_blank"
							rel="noreferrer"
						>
							PNG
						</a>
						<span>·</span>
						<a
							className="font-medium text-primary underline-offset-2 hover:underline"
							href={`${cardOrigin}/card.svg`}
							target="_blank"
							rel="noreferrer"
						>
							SVG
						</a>
						<span className="text-muted-foreground/70">
							refreshes at most once a minute
						</span>
					</div>

					<div className="mt-4">
						<div>
							<SectionCard
								title="Unit price history"
								description={
									granularity === "minute"
										? "Unit price (NAV per unit) — minute snapshots (last 24 hours)."
										: granularity === "hourly"
											? "Unit price (NAV per unit) — hourly snapshots (last 7 days)."
											: "Unit price (net assets per unit) — indexed from the fund's daily snapshots."
								}
								actions={
									<Tabs
										value={granularity}
										onValueChange={(value) =>
											setGranularity(value as CapitalPerformanceGranularity)
										}
									>
										<TabsList className="h-8">
											<TabsTrigger value="minute" className="px-3 text-xs">
												Minute (24h)
											</TabsTrigger>
											<TabsTrigger value="hourly" className="px-3 text-xs">
												Hourly (7d)
											</TabsTrigger>
											<TabsTrigger value="daily" className="px-3 text-xs">
												Daily
											</TabsTrigger>
										</TabsList>
									</Tabs>
								}
							>
								<Suspense
									fallback={
										<div className="h-56 w-full animate-pulse rounded bg-muted" />
									}
								>
									<PerformanceChart
										points={performancePoints}
										granularity={granularity}
									/>
								</Suspense>
							</SectionCard>
						</div>
					</div>

					<div className="mt-4">
						<SectionCard
							title="Current positions"
							description="Open fund positions and marked-to-market profit/loss. Select a position to see its unrealized P/L since it opened."
						>
							{data?.positions.length ? (
								<>
									{/* Mobile (kobosol-style): two-line list rows
									    that fit the viewport — tag first, name
									    truncates, no horizontal scrolling. */}
									<ul className="divide-y divide-border/30 sm:hidden">
										{data.positions.map((position) => {
											const expanded = expandedStockId === position.stockId;
											return (
												<li key={`${book}:${position.stockId}`}>
													<button
														type="button"
														aria-expanded={expanded}
														onClick={() => togglePosition(position.stockId)}
														className="flex w-full flex-col gap-2 px-2 py-3 text-left transition hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
													>
														<div className="flex items-start justify-between gap-3">
															<div className="flex min-w-0 items-center gap-2">
																{expanded ? (
																	<ChevronDown className="size-4 shrink-0 text-muted-foreground" />
																) : (
																	<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
																)}
																<span className="tabular shrink-0 text-xs font-medium">
																	{position.acronym}
																</span>
																<span className="truncate text-xs text-muted-foreground">
																	{position.stockName}
																</span>
															</div>
															<span className="tabular shrink-0 text-xs">
																{money(position.price)}
															</span>
														</div>
														<div className="flex items-center justify-between gap-3 text-[11px]">
															<span className="tabular text-muted-foreground">
																{position.shares.toLocaleString()} @{" "}
																{money(position.averageCost)} ·{" "}
																{compactMoney(position.marketValue)}
															</span>
															<span
																className={
																	Number(position.unrealizedPnl) >= 0
																		? "tabular shrink-0 text-success"
																		: "tabular shrink-0 text-destructive"
																}
															>
																{compactMoney(position.unrealizedPnl)}
																{position.unrealizedPnlPct !== null
																	? ` (${pct(position.unrealizedPnlPct)})`
																	: ""}
															</span>
														</div>
													</button>
													{expanded ? (
														<div className="border-t border-border/40 px-2 pb-3">
															<PositionPnlDetail
																book={book}
																position={position}
															/>
														</div>
													) : null}
												</li>
											);
										})}
									</ul>
									<div className="hidden sm:block">
										<Table>
											<TableHeader>
												<TableRow>
													<TableHead>Stock</TableHead>
													<TableHead>Shares</TableHead>
													<TableHead>Avg cost</TableHead>
													<TableHead>Price</TableHead>
													<TableHead>Value</TableHead>
													<TableHead>Unrealized P/L</TableHead>
													<TableHead>Realized P/L</TableHead>
												</TableRow>
											</TableHeader>
											<TableBody>
												{data.positions.map((position) => {
													const expanded = expandedStockId === position.stockId;
													return (
														<Fragment key={`${book}:${position.stockId}`}>
															<TableRow
																onClick={() => togglePosition(position.stockId)}
																onKeyDown={(event) => {
																	if (
																		event.key === "Enter" ||
																		event.key === " "
																	) {
																		event.preventDefault();
																		togglePosition(position.stockId);
																	}
																}}
																aria-expanded={expanded}
																tabIndex={0}
																className="cursor-pointer"
															>
																<TableCell>
																	{expanded ? (
																		<ChevronDown className="mr-1 inline size-4 text-muted-foreground" />
																	) : (
																		<ChevronRight className="mr-1 inline size-4 text-muted-foreground" />
																	)}
																	<span className="tabular text-[11px] text-muted-foreground">
																		{position.acronym}
																	</span>{" "}
																	{position.stockName}
																</TableCell>
																<TableCell className="tabular text-[11px]">
																	{position.shares.toLocaleString()}
																</TableCell>
																<TableCell className="tabular text-[11px]">
																	{money(position.averageCost)}
																</TableCell>
																<TableCell className="tabular text-[11px]">
																	{money(position.price)}
																</TableCell>
																<TableCell className="tabular text-[11px]">
																	{compactMoney(position.marketValue)}
																</TableCell>
																<TableCell
																	className={
																		Number(position.unrealizedPnl) >= 0
																			? "tabular text-[11px] text-success"
																			: "tabular text-[11px] text-destructive"
																	}
																>
																	<span className="block">
																		{compactMoney(position.unrealizedPnl)}
																	</span>
																	{position.unrealizedPnlPct !== null ? (
																		<span className="block text-[11px]">
																			{pct(position.unrealizedPnlPct)}
																		</span>
																	) : null}
																</TableCell>
																<TableCell
																	className={
																		Number(position.realizedPnl) >= 0
																			? "tabular text-[11px] text-success"
																			: "tabular text-[11px] text-destructive"
																	}
																>
																	{compactMoney(position.realizedPnl)}
																</TableCell>
															</TableRow>
															{expanded ? (
																<TableRow>
																	<TableCell colSpan={7}>
																		<PositionPnlDetail
																			book={book}
																			position={position}
																		/>
																	</TableCell>
																</TableRow>
															) : null}
														</Fragment>
													);
												})}
											</TableBody>
										</Table>
									</div>
								</>
							) : (
								<EmptyState title="No open positions" />
							)}
						</SectionCard>
					</div>

					{data?.investors.length ? (
						<div className="mt-4">
							<SectionCard
								title="Investors"
								description="Investor results. Cadence and payout settings are not shown."
							>
								<ul className="divide-y divide-border/30 sm:hidden">
									{data.investors.map((investor, index) => (
										<li key={index} className="flex flex-col gap-2 px-2 py-3">
											<div className="flex items-start justify-between gap-3">
												<span className="text-xs">Investor {index + 1}</span>
												<span className="tabular shrink-0 text-xs">
													{pct(
														investor.xirrPct ?? investor.simpleAnnualizedPct,
													)}{" "}
													{investor.xirrPct === null ? "simple ann." : "XIRR"}
												</span>
											</div>
											<div className="flex items-center justify-between gap-3 text-[11px]">
												<span className="tabular text-muted-foreground">
													{compactMoney(investor.principal)} →{" "}
													{compactMoney(investor.currentValue)}
												</span>
												<span
													className={
														Number(investor.totalProfit) >= 0
															? "tabular shrink-0 text-success"
															: "tabular shrink-0 text-destructive"
													}
												>
													{compactMoney(investor.totalProfit)} profit
												</span>
											</div>
										</li>
									))}
								</ul>
								<div className="hidden sm:block">
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>Investor</TableHead>
												<TableHead>Principal</TableHead>
												<TableHead>Value</TableHead>
												<TableHead>Profit</TableHead>
												<TableHead>XIRR</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{data.investors.map((investor, index) => (
												<TableRow key={index}>
													<TableCell className="truncate">
														Investor {index + 1}
													</TableCell>
													<TableCell className="tabular text-[11px]">
														{compactMoney(investor.principal)}
													</TableCell>
													<TableCell className="tabular text-[11px]">
														{compactMoney(investor.currentValue)}
													</TableCell>
													<TableCell
														className={
															Number(investor.totalProfit) >= 0
																? "tabular text-[11px] text-success"
																: "tabular text-[11px] text-destructive"
														}
													>
														{compactMoney(investor.totalProfit)}
													</TableCell>
													<TableCell className="tabular text-[11px]">
														{pct(
															investor.xirrPct ?? investor.simpleAnnualizedPct,
														)}
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								</div>
							</SectionCard>
						</div>
					) : null}

					<div className="mt-4">
						<SectionCard
							title="Recent trades"
							description="Confirmed live fills."
						>
							{trades.length ? (
								<>
									<ul className="divide-y divide-border/30 sm:hidden">
										{trades.map((trade) => (
											<li
												key={trade.id}
												className="flex flex-col gap-2 px-2 py-3"
											>
												<div className="flex items-start justify-between gap-3">
													<div className="flex min-w-0 items-center gap-2">
														<StatusBadge
															tone={trade.side === "buy" ? "success" : "danger"}
														>
															{trade.side}
														</StatusBadge>
														<span className="tabular shrink-0 text-xs font-medium">
															{trade.acronym}
														</span>
														<span className="truncate text-xs text-muted-foreground">
															{trade.name}
														</span>
													</div>
													<span className="shrink-0 text-[11px] text-muted-foreground">
														{tctDate(trade.occurredAtIso)}
													</span>
												</div>
												<div className="flex items-center justify-between gap-3 text-[11px]">
													<span className="tabular text-muted-foreground">
														{trade.shares.toLocaleString()} @{" "}
														{money(trade.price)} ·{" "}
														{compactMoney(trade.notional)}
													</span>
													<span className="tabular shrink-0 text-muted-foreground">
														{tctTime(trade.occurredAtIso)}
													</span>
												</div>
											</li>
										))}
									</ul>
									<div className="hidden sm:block">
										<Table>
											<TableHeader>
												<TableRow>
													<TableHead>Stock</TableHead>
													<TableHead>Side</TableHead>
													<TableHead>Shares</TableHead>
													<TableHead>Price</TableHead>
													<TableHead>Value</TableHead>
													<TableHead>Date</TableHead>
												</TableRow>
											</TableHeader>
											<TableBody>
												{trades.map((trade) => (
													<TableRow key={trade.id}>
														<TableCell>
															<span className="tabular text-[11px] text-muted-foreground">
																{trade.acronym}
															</span>{" "}
															{trade.name}
														</TableCell>
														<TableCell>
															<StatusBadge
																tone={
																	trade.side === "buy" ? "success" : "danger"
																}
															>
																{trade.side}
															</StatusBadge>
														</TableCell>
														<TableCell className="tabular text-[11px]">
															{trade.shares.toLocaleString()}
														</TableCell>
														<TableCell className="tabular text-[11px]">
															{money(trade.price)}
														</TableCell>
														<TableCell className="tabular text-[11px]">
															{compactMoney(trade.notional)}
														</TableCell>
														<TableCell className="text-xs text-muted-foreground">
															<span className="block">
																{tctDate(trade.occurredAtIso)}
															</span>
															<span className="block tabular text-[11px]">
																{tctTime(trade.occurredAtIso)}
															</span>
														</TableCell>
													</TableRow>
												))}
											</TableBody>
										</Table>
									</div>
								</>
							) : (
								<EmptyState title="No public trades yet" />
							)}
							<Pagination
								page={tradesPage}
								pageCount={tradesPageCount}
								onPageChange={setTradesPage}
								disabled={tradesLoading}
								label={`Page ${tradesPage} of ${tradesPageCount} · ${tradesTotal.toLocaleString()} fills`}
							/>
						</SectionCard>

						<div className="mt-4">
							<SectionCard
								title="How the fund works"
								description="Only profit that is paid out attracts a fee."
							>
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
									{data?.feeSchedule.map((fee) => (
										<div
											key={fee.frequency}
											className="rounded-lg border border-border/60 px-3 py-2"
										>
											<p className="text-xs text-muted-foreground">
												{fee.label} payout
											</p>
											<p className="tabular text-sm font-semibold">
												{(fee.feeBps / 100).toFixed(0)}% of profit
											</p>
										</div>
									))}
								</div>
								<p className="mt-3 text-xs text-muted-foreground">
									Principal stays invested and withdrawals are quoted before
									approval. Torn City is a game; this page is informational, not
									financial advice.
								</p>
							</SectionCard>
						</div>
					</div>
				</>
			) : null}

			<div className="mt-6 rounded-xl border border-border/60 bg-card p-4 text-xs text-muted-foreground">
				<TrendingUp className="mr-1 inline size-3.5" />
				Want to invest? Contact{" "}
				<a
					href="https://www.torn.com/profiles.php?XID=1934909"
					className="text-primary underline"
				>
					Blasted
				</a>{" "}
				for details.
			</div>
		</>
	);
}

/**
 * Expanded position detail: unrealized P/L marked to market each minute
 * since the position opened, against a highlighted break-even line.
 * Fetched on expand only — the overview snapshot stays lean.
 */
function PositionPnlDetail({
	book,
	position,
}: {
	book: Book;
	position: CapitalPositionView;
}) {
	const [history, setHistory] = useState<CapitalPositionPnlHistory | null>(
		null,
	);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		apiFetch<CapitalPositionPnlHistory>(
			`/v2/capital/public/positions/${position.stockId}/pnl-history?book=${book}`,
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
	}, [book, position.stockId]);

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
					Entry{" "}
					<span className="text-foreground">{money(history.entryPrice)}</span>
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
					<PositionPnlChart points={history.points} />
				</Suspense>
			</div>
			<p className="mt-2 text-[11px] text-muted-foreground">
				{history.sampled
					? "Marked to market from the stock's 1-minute closes and the position's fills (average cost), sampled evenly so long-lived positions stay light. The dashed line is break-even ($0)."
					: "Marked to market each minute from the stock's 1-minute closes and the position's fills (average cost). The dashed line is break-even ($0)."}
			</p>
		</div>
	);
}
