import {
	type CapitalPerformanceGranularity,
	type CapitalPublicOverview,
} from "@sentinel/schemas";
import { ArrowUpRight, TrendingUp } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";

// Lazy: pull in recharts; keep it out of the initial bundle.
const PerformanceChart = lazy(() =>
	import("../components/PerformanceChart").then((m) => ({
		default: m.PerformanceChart,
	})),
);
import { LiveStatus } from "../components/LiveStatus";
import {
	Button,
	EmptyState,
	ErrorBanner,
	HelpTip,
	PageHeader,
	PageShell,
	SectionCard,
	Spinner,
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

function FundMetric({
	label,
	value,
	hint,
	toneClass,
	help,
}: {
	label: string;
	value: string;
	hint?: string;
	toneClass?: string;
	help?: ReactNode;
}) {
	return (
		<div>
			<div className="flex items-center gap-1 whitespace-nowrap text-[11px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
				{label}
				{help ? (
					<HelpTip label={`More information about ${label}`}>{help}</HelpTip>
				) : null}
			</div>
			<p
				className={`mt-2 font-serif text-[28px] leading-none tracking-[-0.025em] tabular-nums ${toneClass ?? ""}`}
			>
				{value}
			</p>
			{hint ? (
				<p className="mt-1.5 text-xs leading-4 text-muted-foreground">{hint}</p>
			) : null}
		</div>
	);
}

export function PublicPage() {
	const { authenticated, loginWithDiscord } = useAuth();

	return (
		<PageShell>
			<PageHeader
				eyebrow="Live book"
				title="The fund"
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
	const { connected, lastUpdatedAt, markUpdated } =
		useCapitalLive<CapitalPublicOverview>({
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
	const calmar = summary ? calmarDisplay(summary) : null;
	const sharpeHint = "Return per unit of risk";
	const calmarHint =
		calmar === null ? "Awaiting a real drawdown" : "CAGR ÷ max drawdown";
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
					<div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_340px] xl:gap-14">
						<div className="min-w-0">
							<div className="flex flex-wrap items-baseline justify-between gap-3">
								<p className="text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
									Unit price
								</p>
								<LiveStatus
									asOfIso={summary.asOfIso}
									lastUpdatedAt={lastUpdatedAt}
									connected={connected}
								/>
							</div>
							<p className="mt-3 font-serif text-[clamp(64px,8vw,112px)] font-normal leading-[0.92] tracking-[-0.055em] tabular-nums">
								{money(summary.navPerUnit, 6)}
							</p>
							<p className="mt-4 flex flex-wrap items-baseline gap-x-2 text-[22px] leading-tight sm:text-[25px]">
								<strong
									className={`font-semibold tabular-nums ${
										(summary.sinceInceptionReturnPct ?? 0) >= 0
											? "text-success"
											: "text-destructive"
									}`}
								>
									{pct(summary.sinceInceptionReturnPct)}
								</strong>
								<span className="text-muted-foreground">
									unit-price return since first fill
								</span>
							</p>
							<p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">
								Each unit started at $1.00. This is the change in the unit
								price, before cash distributions, and not any investor’s
								personal return. Annualised growth is shown over the current{" "}
								<span className="whitespace-nowrap">
									{summary.daysRunning ?? "—"}-day record
								</span>{" "}
								below.
							</p>
							<div className="mt-8">
								<div className="mb-4 flex flex-wrap items-start justify-between gap-3">
									<div>
										<h2 className="font-serif text-[26px] font-normal leading-none tracking-[-0.03em]">
											Growth of $1
										</h2>
										<p className="mt-1.5 text-xs text-muted-foreground">
											{granularity === "minute"
												? "Minute snapshots — last 24 hours."
												: granularity === "hourly"
													? "Hourly snapshots — last 30 days."
													: "Daily snapshots from the fund’s history."}
										</p>
									</div>
									<div className="flex flex-wrap items-center gap-2">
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
													Hourly (30d)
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
								</div>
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
							</div>
						</div>

						<aside className="h-fit rounded-xl border border-border/80 bg-card p-6 shadow-[0_24px_50px_-44px_rgb(20_33_46/50%)]">
							<div className="flex items-start justify-between gap-3">
								<h2 className="font-serif text-[30px] font-normal leading-none tracking-[-0.03em]">
									Fund metrics
								</h2>
								<span className="whitespace-nowrap rounded-full border border-border px-2 py-1 text-[10px] font-bold uppercase tracking-[0.11em] text-muted-foreground">
									{summary.daysRunning ?? "—"}-day record
								</span>
							</div>
							<div className="mt-5 grid grid-cols-2 gap-x-5 gap-y-5">
								<FundMetric
									label="CAGR"
									value={pct(summary.cagrSinceInceptionPct)}
									hint={`Annualised · ${summary.daysRunning ?? "—"}-day record`}
									toneClass={kpiBandTone(
										summary.cagrSinceInceptionPct,
										CAGR_BANDS,
									)}
									help="Compound annual growth from the unit price — the yearly pace implied by today’s figure. It is annualised over a short record and is not a forecast."
								/>
								<FundMetric
									label="Max drawdown"
									value={pct(summary.maxDrawdownPct)}
									hint="Peak to trough"
									help="The worst fall from a running high to a later low in unit price."
								/>
								<FundMetric
									label="Sharpe"
									value={ratio(summary.sharpeSinceInception)}
									hint={sharpeHint}
									toneClass={kpiBandTone(
										summary.sharpeSinceInception,
										SHARPE_BANDS,
									)}
									help="Return per unit of risk, annualised with no risk-free rate."
								/>
								<FundMetric
									label="Calmar"
									value={ratio(calmar)}
									hint={calmarHint}
									toneClass={kpiBandTone(calmar, CALMAR_BANDS)}
									help="Annual return divided by the worst drawdown."
								/>
							</div>
							<div className="mt-4 border-t border-border pt-4 text-xs leading-5 text-muted-foreground">
								The record is short, so read annualised figures with caution. A
								unit-price return excludes cash distributions and is not an
								investor’s personal return. A shareable card is available as{" "}
								<a
									className="font-bold text-primary underline-offset-2 hover:underline"
									href={`${cardOrigin}/card.png`}
									target="_blank"
									rel="noreferrer"
								>
									PNG
								</a>{" "}
								or{" "}
								<a
									className="font-bold text-primary underline-offset-2 hover:underline"
									href={`${cardOrigin}/card.svg`}
									target="_blank"
									rel="noreferrer"
								>
									SVG
								</a>
								. Risks &amp; terms:{" "}
								<a
									className="font-bold text-primary underline-offset-2 hover:underline"
									href={`${cardOrigin}/terms.png`}
									target="_blank"
									rel="noreferrer"
								>
									PNG
								</a>{" "}
								or{" "}
								<a
									className="font-bold text-primary underline-offset-2 hover:underline"
									href={`${cardOrigin}/terms.svg`}
									target="_blank"
									rel="noreferrer"
								>
									SVG
								</a>
								.
							</div>
						</aside>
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
												<div className="text-xs text-muted-foreground">
													<span>
														{tctDate(position.openedAtIso)} →{" "}
														{tctDate(position.closedAtIso)} ·{" "}
														{position.holdingDays}d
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
															<span className="tabular text-xs text-muted-foreground">
																{position.acronym}
															</span>{" "}
															{position.name}
														</TableCell>
														<TableCell className="tabular text-xs text-muted-foreground">
															{tctDate(position.openedAtIso)} →{" "}
															{tctDate(position.closedAtIso)} ·{" "}
															{position.holdingDays}d
														</TableCell>
														<TableCell
															className={`tabular text-xs ${(position.realizedPct ?? 0) >= 0 ? "text-success" : "text-destructive"}`}
														>
															{pct(position.realizedPct)}
														</TableCell>
														{showDollars ? (
															<TableCell className="tabular text-xs">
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

						<div className="space-y-4">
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
													<div className="flex items-center justify-between gap-3 text-xs">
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
																<TableCell className="tabular text-xs">
																	{compactMoney(investor.principal)}
																</TableCell>
																<TableCell className="tabular text-xs">
																	{compactMoney(investor.currentValue)}
																</TableCell>
																<TableCell
																	className={
																		Number(investor.totalProfit) >= 0
																			? "tabular text-xs text-success"
																			: "tabular text-xs text-destructive"
																	}
																>
																	{compactMoney(investor.totalProfit)}
																</TableCell>
															</>
														) : null}
														<TableCell className="tabular text-xs">
															{pct(
																investor.xirrPct ??
																	investor.simpleAnnualizedPct,
															)}
														</TableCell>
													</TableRow>
												))}
											</TableBody>
										</Table>
									</div>
								</SectionCard>
							) : null}

							<div>
								<SectionCard
									title="How the fund works"
									description="Only profit that is paid out or withdrawn attracts a fee."
								>
									<div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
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
										{data ? (
											<div className="rounded-lg border border-border/60 px-3 py-2">
												<p className="text-xs text-muted-foreground">
													Withdrawal
												</p>
												<p className="tabular text-sm font-semibold">
													{(data.withdrawalPerformanceFeeBps / 100).toFixed(0)}%
													of profit
												</p>
											</div>
										) : null}
									</div>
									<p className="mt-3 text-xs text-muted-foreground">
										A new investor&apos;s first deposit must be at least
										1,000,000,000; later deposits can be any positive amount.
										Principal stays invested and withdrawals are quoted before
										approval. Torn City is a game; this page is informational,
										not financial advice.
									</p>
								</SectionCard>
							</div>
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
