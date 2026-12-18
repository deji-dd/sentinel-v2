import {
	CAPITAL_SHORT_TRACK_DAYS,
	type CapitalPerformanceGranularity,
	type CapitalPublicOverview,
} from "@sentinel/schemas";
import { ArrowUpRight, TrendingUp } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";

// Lazy: pull in recharts; keep it out of the initial bundle.
const PerformanceChart = lazy(() =>
	import("../components/PerformanceChart").then((m) => ({
		default: m.PerformanceChart,
	})),
);
import {
	Button,
	EmptyState,
	ErrorBanner,
	PageHeader,
	PageShell,
	SectionCard,
	Spinner,
	StatCard,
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
	exitReasonLabel,
	money,
	pct,
	ratio,
	tctDate,
} from "../lib/api";
import {
	CAGR_BANDS,
	CALMAR_BANDS,
	calmarDisplay,
	kpiBandTone,
	SHARPE_BANDS,
} from "../lib/kpi";
import { useCapitalLive } from "../lib/live";
import {
	loadChartDetails,
	loadChartGranularity,
	saveChartDetails,
	saveChartGranularity,
} from "../lib/preferences";

type Book = "live" | "paper";

export function PublicPage() {
	const { authenticated, loginWithDiscord } = useAuth();

	return (
		<PageShell>
			<PageHeader
				title="Fund"
				description="A managed, transparent Torn City stock trading fund."
				actions={
					authenticated ? (
						<Button asChild>
							<a href="#/portfolio">
								View my portfolio <ArrowUpRight className="size-4" />
							</a>
						</Button>
					) : (
						<Button onClick={() => loginWithDiscord("/portfolio")}>
							View my portfolio <ArrowUpRight className="size-4" />
						</Button>
					)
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
		useState<CapitalPerformanceGranularity>(loadChartGranularity);
	const [showDetails, setShowDetails] = useState<boolean>(loadChartDetails);

	const changeGranularity = (value: CapitalPerformanceGranularity) => {
		setGranularity(value);
		saveChartGranularity(value);
	};
	const toggleDetails = () => {
		setShowDetails((value) => {
			saveChartDetails(!value);
			return !value;
		});
	};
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

	if (loading) return <Spinner label="Loading the fund…" />;

	const summary = data?.summary;
	const showDollars = data?.flags.showDollarFigures ?? false;
	const delayHours = data?.flags.positionDelayHours ?? 0;
	/** Cash figures render as a placeholder while disclosure is rate-only. */
	const fig = (value: string) => (showDollars ? compactMoney(value) : "—");
	const shortTrackRecord =
		summary?.daysRunning !== null &&
		summary?.daysRunning !== undefined &&
		summary.daysRunning < CAPITAL_SHORT_TRACK_DAYS;
	const cagrHint = shortTrackRecord
		? `Short track record · ${summary?.daysRunning ?? "—"} days`
		: `Indicative · ${summary?.daysRunning ?? "—"} days`;
	const calmar = summary ? calmarDisplay(summary) : null;
	const shortHint = `Short track record · ${summary?.daysRunning ?? "—"} days`;
	const sharpeHint = shortTrackRecord ? shortHint : "Return per unit of risk";
	const calmarHint = shortTrackRecord
		? shortHint
		: calmar === null
			? "Awaiting a real drawdown"
			: "CAGR ÷ max drawdown";
	const performancePoints = data?.performance ?? [];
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

			{data && book === "live" ? (
				<p className="mb-4 text-xs text-muted-foreground">
					{showDollars
						? `Closed trades and their fills are published after the position closes and a ${delayHours}-hour delay, so open positions cannot be copied in real time.`
						: `Disclosure is rates-only: performance percentages are public, while cash amounts, position sizes and trade sizes stay private. Only closed trades are shown, after a ${delayHours}-hour delay.`}
				</p>
			) : null}

			{summary ? (
				<>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
						<StatCard
							label={`Amount Invested${data?.flags.showAum ? "" : " (private)"}`}
							value={data?.flags.showAum ? fig(summary.investedCapital) : "—"}
							hint="Capital deployed"
							help="Total capital put in by investors: all deposits minus withdrawals. It is not what the fund is worth today — for that, multiply units by unit price."
						/>
						<StatCard
							label="Unit price"
							value={money(summary.navPerUnit, 6)}
							hint={`${summary.daysRunning ?? "—"} days running`}
							help="One unit's share of the fund: net assets divided by units outstanding. It starts at $1.00. Deposits and withdrawals buy or redeem units at this price, so new money does not move it — only profit or loss does."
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
							tone={kpiBandTone(
								summary.cagrSinceInceptionPct,
								shortTrackRecord,
								CAGR_BANDS,
							)}
							help={`Compound annual growth rate: the steady yearly rate that would turn $1.00 into today's unit price. It compounds, so it is comparable across different time spans and matches how the strategy's backtests are quoted. Rough bands, relative to the strategy's 5.5-year backtest: below 10% weak, 10–15% decent, 15–20% good, above 20% excellent. Under ${CAPITAL_SHORT_TRACK_DAYS} days the record is too short to trust, so it is labelled short rather than hidden.`}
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
							hint={sharpeHint}
							tone={kpiBandTone(
								summary.sharpeSinceInception,
								shortTrackRecord,
								SHARPE_BANDS,
							)}
							help="How much return the fund earned per unit of ups-and-downs (volatility), annualized with no risk-free rate. Higher is better. Rough bands, relative to this game rather than real-world funds: below 3 weak, 3–4.5 decent, 4.5–6 good, above 6 excellent. The 5.5-year backtest scores about 5.6 and the equal-weight index about 3.5; a short track record flatters it, so read it together with days running."
						/>
						<StatCard
							label="Calmar"
							value={ratio(calmar)}
							hint={calmarHint}
							tone={kpiBandTone(calmar, shortTrackRecord, CALMAR_BANDS)}
							help="Annual return divided by the worst drawdown: return per unit of worst-case pain. Higher is better. Rough bands, relative to the strategy's 5.5-year backtest: below 5 weak, 5–10 decent, 10–15 good, above 15 excellent. It jumps around when the drawdown is tiny, which a young fund's often is, so it is only shown once the drawdown is meaningful."
						/>
						<StatCard
							label="Distributions"
							value={fig(summary.cumulativePayouts)}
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
										? "Unit price — minute snapshots (last 24 hours)."
										: granularity === "hourly"
											? "Unit price — hourly snapshots (last 7 days)."
											: "Unit price — indexed from the fund's daily snapshots."
								}
								actions={
									<div className="flex items-center gap-2">
										<Tabs
											value={granularity}
											onValueChange={(value) =>
												changeGranularity(
													value as CapitalPerformanceGranularity,
												)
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
										showDetails={showDetails}
									/>
								</Suspense>
							</SectionCard>
						</div>
					</div>

					<div className="mt-4 grid items-start gap-4 lg:grid-cols-2">
						<SectionCard
							title="Closed positions"
							description={`Completed trades, published after each position closes and a ${delayHours}-hour delay. Return is realized P/L as a percentage of the total buy cost.`}
						>
							{data?.closedPositions.length ? (
								<>
									<ul className="divide-y divide-border/30 sm:hidden">
										{data.closedPositions.map((position) => (
											<li
												key={`${book}:${position.stockId}:${position.closedAtIso}`}
												className="flex flex-col gap-2 px-2 py-3"
											>
												<div className="flex items-start justify-between gap-3">
													<div className="flex min-w-0 items-center gap-2">
														<span className="tabular shrink-0 text-xs font-medium">
															{position.acronym}
														</span>
														<span className="truncate text-xs text-muted-foreground">
															{position.name}
														</span>
													</div>
													<span
														className={`tabular shrink-0 text-xs ${(position.realizedPct ?? 0) >= 0 ? "text-success" : "text-destructive"}`}
													>
														{pct(position.realizedPct)}
													</span>
												</div>
												<div className="flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
													<span>
														{tctDate(position.openedAtIso)} →{" "}
														{tctDate(position.closedAtIso)} ·{" "}
														{position.holdingDays}d
													</span>
													<span className="truncate">
														{exitReasonLabel(position.exitReason)}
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
													<TableHead>Held</TableHead>
													<TableHead>Return</TableHead>
													{showDollars ? (
														<TableHead>Realized P/L</TableHead>
													) : null}
												</TableRow>
											</TableHeader>
											<TableBody>
												{data.closedPositions.map((position) => (
													<TableRow
														key={`${book}:${position.stockId}:${position.closedAtIso}`}
													>
														<TableCell className="truncate">
															<span className="tabular text-[11px] text-muted-foreground">
																{position.acronym}
															</span>{" "}
															{position.name}
														</TableCell>
														<TableCell className="tabular text-[11px] text-muted-foreground">
															{tctDate(position.openedAtIso)} →{" "}
															{tctDate(position.closedAtIso)} ·{" "}
															{position.holdingDays}d
														</TableCell>
														<TableCell
															className={`tabular text-[11px] ${(position.realizedPct ?? 0) >= 0 ? "text-success" : "text-destructive"}`}
														>
															{pct(position.realizedPct)}
														</TableCell>
														{showDollars ? (
															<TableCell className="tabular text-[11px]">
																{compactMoney(position.realizedPnl)}
															</TableCell>
														) : null}
													</TableRow>
												))}
											</TableBody>
										</Table>
									</div>
								</>
							) : (
								<EmptyState title="No closed positions yet" />
							)}
						</SectionCard>

						{data?.investors.length ? (
							<SectionCard
								title="Investors"
								description={
									showDollars
										? "Investor return rates and cash position. Cadence and payout settings are not shown."
										: "Investor return rates. Cash amounts, cadence and payout settings are not shown."
								}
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
											{showDollars ? (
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
											) : null}
										</li>
									))}
								</ul>
								<div className="hidden sm:block">
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>Investor</TableHead>
												{showDollars ? (
													<>
														<TableHead>Principal</TableHead>
														<TableHead>Value</TableHead>
														<TableHead>Profit</TableHead>
													</>
												) : null}
												<TableHead>XIRR</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{data.investors.map((investor, index) => (
												<TableRow key={index}>
													<TableCell className="truncate">
														Investor {index + 1}
													</TableCell>
													{showDollars ? (
														<>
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
														</>
													) : null}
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
						) : null}
					</div>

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
