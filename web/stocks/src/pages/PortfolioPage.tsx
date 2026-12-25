import type {
	CapitalAlertDeliveryStatus,
	CapitalAlertPreferences,
	CapitalInvestorPortfolio,
	CapitalInvestorTotals,
	CapitalLotView,
	CapitalPayoutFrequency,
	CapitalPerformancePoint,
	CapitalWithdrawalQuote,
} from "@sentinel/schemas";
import { Wallet } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { LiveStatus } from "../components/LiveStatus";
import { PersonalValueChart } from "../components/PersonalValueChart";
import { useToast } from "../components/Toaster";
import {
	formatCountdown,
	useQuoteCountdown,
	WithdrawalQuoteDetails,
	withdrawalStatusLabel,
} from "../components/WithdrawalQuote";
function payoutBadgeTone(status: string): "success" | "danger" | "warning" {
	return status === "paid"
		? "success"
		: status === "unfunded"
			? "danger"
			: "warning";
}

function capitalize(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1);
}
import {
	Button,
	CheckboxField,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	EmptyState,
	ErrorBanner,
	Label,
	NumberInput,
	PageHeader,
	PageShell,
	SectionCard,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Spinner,
	StatusBadge,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../components/ui";
import { useAuth } from "../contexts/AuthContext";
import { apiFetch, compactMoney, isoDate, money, pct } from "../lib/api";
import { useCapitalLive } from "../lib/live";
import { cn } from "../lib/utils";
import {
	loadWithdrawalDraft,
	saveWithdrawalDraft,
	withdrawalDraftKey,
} from "../lib/withdrawal-draft";

function PortfolioHero({
	totals,
	lots,
	performance,
	cadence,
	lastUpdatedAt,
	connected,
}: {
	totals: CapitalInvestorTotals;
	lots: CapitalLotView[];
	performance: CapitalPerformancePoint[];
	cadence: CapitalPayoutFrequency | null;
	lastUpdatedAt: number | null;
	connected: boolean;
}) {
	const activeLots = lots.filter((lot) => lot.status === "active");
	const joinedAt = activeLots
		.map((lot) => lot.openedAtIso)
		.filter((value) => Number.isFinite(Date.parse(value)))
		.sort()[0];
	const nextPayout = activeLots
		.map((lot) => lot.nextPayoutAtIso)
		.filter((value): value is string => Boolean(value))
		.sort()[0];
	const latestPerf = [...performance]
		.sort((a, b) => Date.parse(a.capturedAtIso) - Date.parse(b.capturedAtIso))
		.slice(-1)[0];
	const profitable = Number(totals.totalProfit) >= 0;

	return (
		<div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_340px] xl:gap-14">
			<div className="min-w-0">
				<div className="flex flex-wrap items-baseline justify-between gap-3">
					<p className="text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
						Your money
					</p>
					<LiveStatus
						asOfIso={latestPerf?.capturedAtIso}
						lastUpdatedAt={lastUpdatedAt}
						connected={connected}
					/>
				</div>
				<h1 className="mt-3 font-serif text-[clamp(62px,8vw,112px)] font-normal leading-[0.92] tracking-[-0.055em] tabular-nums">
					{compactMoney(totals.currentValue)}
				</h1>
				<p
					className={cn(
						"mt-4 flex flex-wrap items-baseline gap-x-2 text-[22px] leading-tight sm:text-[25px]",
						profitable ? "text-success" : "text-destructive",
					)}
				>
					<span aria-hidden="true" className="font-serif">
						↗
					</span>
					<strong className="font-semibold">{money(totals.totalProfit)}</strong>
					<span className="text-muted-foreground">
						· {pct(totals.totalReturnPct)}
						{joinedAt ? " since you joined" : ""}
					</span>
				</p>
				<p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">
					You put in {money(totals.principal)}. Exact value today:{" "}
					{money(totals.currentValue)}.
				</p>
				<figure className="mt-8">
					<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
						<p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
							Your value · daily close
						</p>
						<div className="hidden items-center gap-4 text-xs text-muted-foreground sm:flex">
							<span className="flex items-center gap-1.5">
								<span className="inline-block h-0.5 w-4 bg-primary" />
								Your value
							</span>
							<span className="flex items-center gap-1.5">
								<span className="inline-block w-4 border-t border-dashed border-warning" />
								You put in
							</span>
						</div>
					</div>
					<PersonalValueChart points={performance} lots={lots} />
					<figcaption className="mt-2 max-w-2xl text-[11px] leading-4 text-muted-foreground">
						Your active lots marked at the daily unit price. The dashed line is
						capital in those lots; cash already paid out is not included.
					</figcaption>
				</figure>
			</div>

			<aside className="h-fit rounded-xl border border-border/80 bg-card p-6 shadow-[0_24px_50px_-44px_rgb(20_33_46/50%)]">
				<section>
					<div className="flex items-start justify-between gap-3">
						<h2 className="font-serif text-[30px] font-normal leading-none tracking-[-0.03em]">
							Your position
						</h2>
						<StatusBadge tone="success">Active</StatusBadge>
					</div>
					<dl className="mt-4">
						<div className="flex items-baseline justify-between gap-4 border-b border-border/60 py-2.5 text-[13px]">
							<dt className="text-muted-foreground">You put in</dt>
							<dd className="tabular-nums">{money(totals.principal)}</dd>
						</div>
						<div className="flex items-baseline justify-between gap-4 border-b border-border/60 py-2.5 text-[13px]">
							<dt className="text-muted-foreground">Value now</dt>
							<dd className="tabular-nums">{money(totals.currentValue)}</dd>
						</div>
						<div className="flex items-baseline justify-between gap-4 border-b border-border/60 py-2.5 text-[13px]">
							<dt className="text-muted-foreground">Profit</dt>
							<dd
								className={cn(
									"tabular-nums",
									profitable ? "text-success" : "text-destructive",
								)}
							>
								{money(totals.totalProfit)}
							</dd>
						</div>
						<div className="flex items-baseline justify-between gap-4 border-b border-border/60 py-2.5 text-[13px]">
							<dt className="text-muted-foreground">Paid to you</dt>
							<dd className="tabular-nums">
								{money(totals.cumulativePayouts)}
							</dd>
						</div>
						<div className="flex items-baseline justify-between gap-4 border-b border-border/60 py-2.5 text-[13px]">
							<dt className="text-muted-foreground">Payout cadence</dt>
							<dd title="New lots use this immediately. Existing lots adopt it after their current payout period settles.">
								{cadence ? capitalize(cadence) : "—"}
							</dd>
						</div>
						<div className="flex items-baseline justify-between gap-4 py-2.5 text-[13px]">
							<dt className="text-muted-foreground">Next payout</dt>
							<dd>{nextPayout ? isoDate(nextPayout) : "—"}</dd>
						</div>
					</dl>
					<p className="text-[11px] leading-4 text-muted-foreground">
						XIRR {pct(totals.xirrPct)} · {totals.daysInvested ?? "—"} days
						invested. Annualised and flattered by a short record.
					</p>
				</section>

				<div className="mt-6 border-t border-border pt-4">
					<a
						className="text-xs font-bold text-primary underline-offset-4 hover:underline"
						href="#/"
					>
						See the full fund ↗
					</a>
				</div>
			</aside>
		</div>
	);
}

export function PortfolioPage() {
	const { authenticated, loading: authLoading, loginWithDiscord } = useAuth();
	const [portfolio, setPortfolio] = useState<CapitalInvestorPortfolio | null>(
		null,
	);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [lotId, setLotId] = useState("");
	const [amount, setAmount] = useState("");
	const [quote, setQuote] = useState<CapitalWithdrawalQuote | null>(null);
	const [withdrawDialogOpen, setWithdrawDialogOpen] = useState(false);
	const [preferences, setPreferences] =
		useState<CapitalAlertPreferences | null>(null);
	const [delivery, setDelivery] = useState<CapitalAlertDeliveryStatus | null>(
		null,
	);
	const [botUserId, setBotUserId] = useState("");
	const [busy, setBusy] = useState(false);
	const { toast } = useToast();
	const [testAlertSent, setTestAlertSent] = useState(false);
	const [selectedInvestorId, setSelectedInvestorId] = useState(() => {
		if (typeof window === "undefined") return "";
		return new URLSearchParams(window.location.search).get("investorId") ?? "";
	});
	const portfolios = portfolio?.portfolios ?? [];
	const selected =
		portfolios.find((entry) => entry.investor.id === selectedInvestorId) ??
		portfolios[0] ??
		null;
	const totals = selected?.totals ?? portfolio?.totals;
	const lots = selected?.lots ?? portfolio?.lots ?? [];
	const investorCadence =
		selected?.investor.frequency ?? portfolio?.investor?.frequency ?? null;
	const payouts = selected?.payouts ?? portfolio?.payouts ?? [];
	const withdrawals = selected?.withdrawals ?? portfolio?.withdrawals ?? [];
	const selectedInvestorKey = selected?.investor.id ?? "";
	const withdrawDraftStorageKey = withdrawalDraftKey(
		"portfolio",
		selectedInvestorKey,
	);
	// A viewer has read-only access to that portfolio: no withdrawals or
	// alert-preference changes.
	const canManage = !selected || selected.role !== "viewer";
	const quoteRemaining = useQuoteCountdown(quote?.validUntilIso);
	const quoteExpired = quote !== null && quoteRemaining <= 0;

	const { connected, lastUpdatedAt, markUpdated } =
		useCapitalLive<CapitalInvestorPortfolio>({
			view: "portfolio",
			enabled: authenticated && !authLoading,
			onSnapshot: (data) => {
				setPortfolio(data);
				setLoading(false);
			},
		});

	const load = useCallback(async () => {
		setError(null);
		try {
			const data = await apiFetch<CapitalInvestorPortfolio>("/v2/capital/me");
			setPortfolio(data);
			const primary = data.portfolios[0] ?? data;
			const firstActive = primary.lots.find((lot) => lot.status === "active");
			if (firstActive) setLotId((current) => current || firstActive.id);
			markUpdated();
		} catch (err) {
			setError(
				err instanceof Error ? err.message : "Failed to load portfolio.",
			);
		} finally {
			setLoading(false);
		}
	}, [markUpdated]);

	useEffect(() => {
		if (!authLoading && authenticated) void load();
		if (!authLoading && !authenticated) setLoading(false);
	}, [authLoading, authenticated, load]);

	useEffect(() => {
		if (authLoading || !authenticated) return;
		let cancelled = false;
		const query = selectedInvestorKey
			? `?investorId=${encodeURIComponent(selectedInvestorKey)}`
			: "";
		apiFetch<{
			success: boolean;
			preferences: CapitalAlertPreferences | null;
			delivery: CapitalAlertDeliveryStatus | null;
			botUserId: string;
		}>(`/v2/capital/me/alerts${query}`)
			.then((data) => {
				if (cancelled) return;
				setPreferences(data.preferences);
				setDelivery(data.delivery);
				setBotUserId(data.botUserId ?? "");
			})
			.catch(() => {
				if (cancelled) return;
				setPreferences(null);
				setDelivery(null);
			});
		return () => {
			cancelled = true;
		};
	}, [authLoading, authenticated, selectedInvestorKey]);

	// Switching portfolio must not leave a lot (or quote) from the previous one
	// selected in the withdrawal form. Restore that portfolio's saved draft,
	// including an unexpired quote, so a reload does not throw the 15-minute
	// lock away and start a new one.
	useEffect(() => {
		if (!selectedInvestorKey) return;
		const active = lots.filter((lot) => lot.status === "active");
		const draft = loadWithdrawalDraft(withdrawDraftStorageKey);
		const draftLot = draft?.investmentId;
		setLotId(
			draftLot && active.some((lot) => lot.id === draftLot)
				? draftLot
				: (active[0]?.id ?? ""),
		);
		setAmount(draft?.amount ?? "");
		setQuote(draft?.quote ?? null);
		if (draft?.quote) toast("Withdrawal quote restored.", "info");
		// Only the selected portfolio drives the reset; `lots` is derived from it.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedInvestorKey, withdrawDraftStorageKey]);

	const toggleAlertPreference = async (
		key: "payoutsEnabled" | "returnEnabled" | "digestEnabled",
		value: boolean,
	) => {
		setBusy(true);
		setError(null);
		try {
			const data = await apiFetch<{
				success: boolean;
				preferences: CapitalAlertPreferences;
			}>("/v2/capital/me/alerts", {
				method: "PUT",
				body: JSON.stringify({
					[key]: value,
					...(selectedInvestorKey ? { investorId: selectedInvestorKey } : {}),
				}),
			});
			setPreferences(data.preferences);
			toast("Alert preferences saved.", "success");
		} catch (err) {
			toast(
				err instanceof Error ? err.message : "Could not save alerts.",
				"error",
			);
		} finally {
			setBusy(false);
		}
	};

	const sendTestAlert = async () => {
		setBusy(true);
		setError(null);
		setTestAlertSent(false);
		try {
			await apiFetch("/v2/capital/me/test-alert", {
				method: "POST",
				body: "{}",
			});
			setTestAlertSent(true);
			toast("Test alert queued.", "success");
		} catch (err) {
			toast(
				err instanceof Error ? err.message : "Could not send the alert.",
				"error",
			);
		} finally {
			setBusy(false);
		}
	};

	if (authLoading || loading)
		return <Spinner label="Loading your portfolio…" />;

	if (!authenticated) {
		return (
			<PageShell>
				<PageHeader
					eyebrow="Portfolio"
					title="Your portfolio"
					description="Sign in with Discord to see your lots, payouts and withdrawal quotes."
					actions={
						<Button onClick={() => loginWithDiscord("/portfolio")}>
							Sign in with Discord
						</Button>
					}
				/>
				<EmptyState
					title="Sign-in required"
					description="Only you can see your position. The public fund page stays available without an account."
				/>
			</PageShell>
		);
	}

	const activeLots = lots.filter((lot) => lot.status === "active");

	const requestQuote = async () => {
		if (!lotId || !amount) return;
		setBusy(true);
		const draftBase = { investmentId: lotId, amount };
		saveWithdrawalDraft(withdrawDraftStorageKey, {
			...draftBase,
			quote: null,
		});
		setQuote(null);
		try {
			const data = await apiFetch<CapitalWithdrawalQuote>(
				"/v2/capital/me/withdrawals/quote",
				{
					method: "POST",
					body: JSON.stringify({ investmentId: lotId, amount }),
				},
			);
			setQuote(data);
			saveWithdrawalDraft(withdrawDraftStorageKey, {
				...draftBase,
				quote: data,
			});
		} catch (err) {
			toast(err instanceof Error ? err.message : "Quote failed.", "error");
		} finally {
			setBusy(false);
		}
	};

	const submitWithdrawal = async () => {
		if (!lotId || !quote || quoteExpired) return;
		setBusy(true);
		try {
			await apiFetch("/v2/capital/me/withdrawals", {
				method: "POST",
				body: JSON.stringify({
					investmentId: lotId,
					quoteId: quote.quoteId,
				}),
			});
			setQuote(null);
			setAmount("");
			setWithdrawDialogOpen(false);
			saveWithdrawalDraft(withdrawDraftStorageKey, {
				investmentId: lotId,
				amount: "",
				quote: null,
			});
			toast("Withdrawal requested.", "success");
			await load();
		} catch (err) {
			toast(err instanceof Error ? err.message : "Request failed.", "error");
		} finally {
			setBusy(false);
		}
	};

	return (
		<PageShell>
			{!totals ? (
				<PageHeader
					eyebrow="Portfolio"
					title="Your money"
					description="Your position, valued at the fund's current unit price."
				/>
			) : null}

			{error ? <ErrorBanner message={error} /> : null}

			{portfolios.length > 1 ? (
				<div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
					<Label
						htmlFor="portfolio-select"
						className="text-xs text-muted-foreground"
					>
						Portfolio
					</Label>
					<Select
						value={selected?.investor.id ?? ""}
						onValueChange={setSelectedInvestorId}
					>
						<SelectTrigger id="portfolio-select" className="w-full sm:max-w-sm">
							<SelectValue placeholder="Select a portfolio" />
						</SelectTrigger>
						<SelectContent>
							{portfolios.map((entry) => (
								<SelectItem key={entry.investor.id} value={entry.investor.id}>
									{entry.investor.displayName} ·{" "}
									{entry.investor.kind === "faction"
										? "Faction"
										: entry.investor.kind === "operator"
											? "Operator"
											: entry.investor.kind === "test"
												? "Test"
												: "Personal"}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			) : null}

			{totals ? (
				<PortfolioHero
					totals={totals}
					lots={lots}
					performance={portfolio?.performance ?? []}
					cadence={investorCadence}
					lastUpdatedAt={lastUpdatedAt}
					connected={connected}
				/>
			) : null}

			{delivery?.dmClosed ? (
				<div className="mt-4 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm text-warning">
					<p className="font-semibold">Your alerts aren't reaching Discord</p>
					<p className="mt-1 text-warning/90">
						Discord rejected the bot's direct message. Follow these steps — the
						warning disappears automatically once a message gets through.
					</p>
					<ol className="mt-3 list-decimal space-y-2 pl-5">
						<li>
							Open a direct message with the bot.{" "}
							{botUserId ? (
								<Button variant="outline" size="sm" asChild>
									<a
										href={`https://discord.com/channels/@me/${botUserId}`}
										target="_blank"
										rel="noreferrer"
									>
										Message the bot
									</a>
								</Button>
							) : null}
						</li>
						<li>
							In Discord, go to User Settings → Privacy &amp; Safety and turn on
							“Allow direct messages from server members”.{" "}
							<Button variant="outline" size="sm" asChild>
								<a
									href="https://discord.com/settings/privacy"
									target="_blank"
									rel="noreferrer"
								>
									Privacy settings
								</a>
							</Button>
						</li>
						<li>
							Send any message to the bot, then return here. Your payout and
							return alerts resume on the next successful delivery.
						</li>
					</ol>
				</div>
			) : null}

			<div className="mt-4">
				<SectionCard
					title="Alerts"
					description="Personal updates are sent to your linked Discord account. Each alert links back here so you can change these any time."
				>
					{preferences ? (
						<>
							{canManage ? null : (
								<p className="mb-2 text-xs text-muted-foreground">
									Your access to this portfolio is read-only. An admin can
									change its alert settings.
								</p>
							)}
							<div className="flex flex-wrap gap-6">
								<CheckboxField
									label="Payout alerts — due and paid, including reinvestments"
									checked={preferences.payoutsEnabled}
									disabled={!canManage}
									onCheckedChange={(checked) =>
										void toggleAlertPreference("payoutsEnabled", checked)
									}
								/>
								<CheckboxField
									label="Return alerts — total-return milestone crossings"
									checked={preferences.returnEnabled}
									disabled={!canManage}
									onCheckedChange={(checked) =>
										void toggleAlertPreference("returnEnabled", checked)
									}
								/>
								<CheckboxField
									label="Daily digest — a morning summary of your position"
									checked={preferences.digestEnabled}
									disabled={!canManage}
									onCheckedChange={(checked) =>
										void toggleAlertPreference("digestEnabled", checked)
									}
								/>
							</div>
						</>
					) : (
						<p className="text-sm text-muted-foreground">
							Link an investment to this Discord account to receive personal
							alerts.
						</p>
					)}
					<div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-4">
						<div>
							<p className="text-sm font-medium">Test DM delivery</p>
							<p className="text-xs text-muted-foreground">
								Sends a test alert through the same path real alerts use, so you
								can check the bot can DM you.
								{testAlertSent ? " Test alert queued." : ""}
							</p>
						</div>
						<Button
							variant="outline"
							size="sm"
							loading={busy}
							disabled={busy}
							onClick={() => void sendTestAlert()}
						>
							Send test alert
						</Button>
					</div>
				</SectionCard>
			</div>

			<div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
				<div className="space-y-4 lg:col-span-2">
					<SectionCard title="Lots" description="One lot per deposit.">
						{activeLots.length === 0 ? (
							<EmptyState
								title="No active investment"
								description={
									<>
										Contact{" "}
										<a
											href="https://www.torn.com/profiles.php?XID=1934909"
											className="text-primary underline"
										>
											Blasted
										</a>{" "}
										to open a lot. Deposits are recorded manually after the
										in-game transfer.
									</>
								}
							/>
						) : (
							<div className="space-y-3">
								{activeLots.map((lot) => (
									<div
										key={lot.id}
										className="rounded-lg border border-border/60 p-3"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="tabular text-xs text-muted-foreground">
												{lot.id.slice(0, 8)}
											</span>
											<span className="text-xs text-muted-foreground">
												Next: {isoDate(lot.nextPayoutAtIso)}
											</span>
										</div>
										<div className="mt-2 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
											<div>
												<p className="text-xs text-muted-foreground">
													Principal
												</p>
												<p className="tabular">{compactMoney(lot.principal)}</p>
											</div>
											<div>
												<p className="text-xs text-muted-foreground">Value</p>
												<p className="tabular">
													{compactMoney(lot.currentValue)}
												</p>
											</div>
											<div>
												<p className="text-xs text-muted-foreground">
													Total profit
												</p>
												<p className="tabular">
													{compactMoney(lot.totalProfit)}
												</p>
											</div>
											<div>
												<p className="text-xs text-muted-foreground">
													{lot.xirrPct === null ? "Simple ann." : "XIRR"}
												</p>
												<p className="tabular">
													{pct(lot.xirrPct ?? lot.simpleAnnualizedPct)}
												</p>
											</div>
										</div>
									</div>
								))}
							</div>
						)}
					</SectionCard>

					<SectionCard title="Payout history">
						{payouts.length ? (
							<>
								{/* Mobile (kobosol-style): two-line list rows
								    that fit the viewport instead of a
								    horizontally scrolling table. */}
								<ul className="divide-y divide-border/30 sm:hidden">
									{payouts.map((payout) => (
										<li
											key={payout.id}
											className="flex flex-col gap-2 px-2 py-3"
										>
											<div className="flex items-start justify-between gap-3">
												<StatusBadge tone={payoutBadgeTone(payout.status)}>
													{payout.status}
												</StatusBadge>
												<span className="shrink-0 text-xs text-muted-foreground">
													{isoDate(payout.dueAtIso)}
												</span>
											</div>
											<div className="flex items-center justify-between gap-3 text-xs">
												<span className="tabular text-muted-foreground">
													Gross {compactMoney(payout.grossAmount)} · Fee{" "}
													{compactMoney(payout.feeAmount)} · Rounding{" "}
													{compactMoney(payout.roundingAmount)}
												</span>
												<span className="tabular shrink-0">
													Net {compactMoney(payout.netAmount)}
												</span>
											</div>
										</li>
									))}
								</ul>
								<div className="hidden sm:block">
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>Due</TableHead>
												<TableHead>Gross</TableHead>
												<TableHead>Fee</TableHead>
												<TableHead>Rounding</TableHead>
												<TableHead>Net</TableHead>
												<TableHead>Status</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{payouts.map((payout) => (
												<TableRow key={payout.id}>
													<TableCell className="text-xs text-muted-foreground">
														{isoDate(payout.dueAtIso)}
													</TableCell>
													<TableCell className="tabular text-xs">
														{compactMoney(payout.grossAmount)}
													</TableCell>
													<TableCell className="tabular text-xs">
														{compactMoney(payout.feeAmount)}
													</TableCell>
													<TableCell className="tabular text-xs">
														{compactMoney(payout.roundingAmount)}
													</TableCell>
													<TableCell className="tabular text-xs">
														{compactMoney(payout.netAmount)}
													</TableCell>
													<TableCell>
														<StatusBadge tone={payoutBadgeTone(payout.status)}>
															{payout.status}
														</StatusBadge>
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								</div>
							</>
						) : (
							<EmptyState title="No payouts yet" />
						)}
					</SectionCard>
				</div>

				<div className="space-y-4">
					{canManage ? (
						<>
							<SectionCard
								title="Withdrawal"
								description="A quote shows the performance fee and any loss before anything is paid."
								actions={
									<Button size="sm" onClick={() => setWithdrawDialogOpen(true)}>
										<Wallet className="size-4" />{" "}
										{quote && !quoteExpired
											? "Review quote"
											: "Request withdrawal"}
									</Button>
								}
							>
								<p className="text-xs text-muted-foreground">
									{quote && !quoteExpired
										? `Quote expires in ${formatCountdown(quoteRemaining)}.`
										: "Quotes are locked for 15 minutes."}
								</p>
							</SectionCard>

							<Dialog
								open={withdrawDialogOpen}
								onOpenChange={setWithdrawDialogOpen}
							>
								<DialogContent className="sm:max-w-lg">
									<DialogHeader>
										<DialogTitle>Request withdrawal</DialogTitle>
										<DialogDescription>
											A quote locks the fees and net amount for 15 minutes.
											Nothing is submitted until you request the withdrawal.
										</DialogDescription>
									</DialogHeader>
									<div className="space-y-3">
										<div className="space-y-1">
											<Label className="text-xs text-muted-foreground">
												Lot
											</Label>
											<Select
												value={lotId}
												onValueChange={(value) => {
													setLotId(value);
													setQuote(null);
													saveWithdrawalDraft(withdrawDraftStorageKey, {
														investmentId: value,
														amount,
														quote: null,
													});
												}}
											>
												<SelectTrigger className="w-full">
													<SelectValue placeholder="Select a lot" />
												</SelectTrigger>
												<SelectContent>
													{activeLots.map((lot) => (
														<SelectItem key={lot.id} value={lot.id}>
															{compactMoney(lot.principal)} principal
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>
										<div className="space-y-1">
											<Label className="text-xs text-muted-foreground">
												Amount
											</Label>
											<NumberInput
												placeholder="1,000,000"
												value={amount}
												onValueChange={(value) => {
													setAmount(value);
													setQuote(null);
													saveWithdrawalDraft(withdrawDraftStorageKey, {
														investmentId: lotId,
														amount: value,
														quote: null,
													});
												}}
											/>
										</div>
										{quote ? (
											<div className="space-y-2">
												<WithdrawalQuoteDetails
													quote={quote}
													remainingSeconds={quoteRemaining}
												/>
												<Button
													className="w-full"
													onClick={() => void submitWithdrawal()}
													loading={busy}
													disabled={busy || quoteExpired}
												>
													<Wallet className="size-4" /> Request withdrawal
												</Button>
											</div>
										) : null}
									</div>
									<DialogFooter>
										<DialogClose asChild>
											<Button variant="outline">Close</Button>
										</DialogClose>
										{quote && !quoteExpired ? null : (
											<Button
												variant="secondary"
												onClick={() => void requestQuote()}
												loading={busy}
												disabled={busy || !lotId || !amount}
											>
												{quote ? "Get new quote" : "Get quote"}
											</Button>
										)}
									</DialogFooter>
								</DialogContent>
							</Dialog>
						</>
					) : (
						<SectionCard title="Withdrawal">
							<p className="text-sm text-muted-foreground">
								Your access to this portfolio is read-only. Ask an admin of this
								investor to request a withdrawal.
							</p>
						</SectionCard>
					)}

					<SectionCard title="Withdrawal requests">
						{withdrawals.length ? (
							<ul className="space-y-2 text-sm">
								{withdrawals.map((request) => (
									<li
										key={request.id}
										className="flex items-center justify-between gap-2"
									>
										<span className="min-w-0 truncate text-xs text-muted-foreground">
											{isoDate(request.requestedAtIso)} ·{" "}
											{compactMoney(request.netAmount)}
										</span>
										<StatusBadge
											tone={
												request.status === "paid"
													? "success"
													: request.status === "rejected"
														? "danger"
														: "warning"
											}
										>
											{withdrawalStatusLabel(request.status)}
										</StatusBadge>
									</li>
								))}
							</ul>
						) : (
							<EmptyState title="No withdrawal requests" />
						)}
					</SectionCard>
				</div>
			</div>
		</PageShell>
	);
}
