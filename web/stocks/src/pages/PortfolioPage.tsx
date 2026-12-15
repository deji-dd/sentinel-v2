import type {
	CapitalAlertDeliveryStatus,
	CapitalAlertPreferences,
	CapitalInvestorPortfolio,
	CapitalWithdrawalQuote,
} from "@sentinel/schemas";
import { Loader2, Wallet } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";

// Lazy: pulls in recharts; keep it out of the initial bundle.
const PerformanceChart = lazy(() =>
	import("../components/PerformanceChart").then((m) => ({
		default: m.PerformanceChart,
	})),
);

function payoutBadgeTone(status: string): "success" | "danger" | "warning" {
	return status === "paid"
		? "success"
		: status === "unfunded"
			? "danger"
			: "warning";
}
import {
	Button,
	CheckboxField,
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
	StatCard,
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
	const [preferences, setPreferences] =
		useState<CapitalAlertPreferences | null>(null);
	const [delivery, setDelivery] = useState<CapitalAlertDeliveryStatus | null>(
		null,
	);
	const [botUserId, setBotUserId] = useState("");
	const [busy, setBusy] = useState(false);
	const [testAlertSent, setTestAlertSent] = useState(false);
	const [selectedInvestorId, setSelectedInvestorId] = useState("");

	const portfolios = portfolio?.portfolios ?? [];
	const selected =
		portfolios.find((entry) => entry.investor.id === selectedInvestorId) ??
		portfolios[0] ??
		null;
	const investor = selected?.investor ?? portfolio?.investor ?? null;
	const totals = selected?.totals ?? portfolio?.totals;
	const lots = selected?.lots ?? portfolio?.lots ?? [];
	const payouts = selected?.payouts ?? portfolio?.payouts ?? [];
	const withdrawals = selected?.withdrawals ?? portfolio?.withdrawals ?? [];
	const selectedInvestorKey = selected?.investor.id ?? "";
	// A viewer has read-only access to that portfolio: no withdrawals or
	// alert-preference changes.
	const canManage = !selected || selected.role !== "viewer";

	const { markUpdated } = useCapitalLive<CapitalInvestorPortfolio>({
		view: "portfolio",
		enabled: authenticated && !authLoading,
		onSnapshot: (data) => {
			setPortfolio(data);
			setLoading(false);
		},
	});

	const load = useCallback(async () => {
		setLoading(true);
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
	// selected in the withdrawal form.
	useEffect(() => {
		const active = lots.filter((lot) => lot.status === "active");
		setLotId((current) =>
			active.some((lot) => lot.id === current)
				? current
				: (active[0]?.id ?? ""),
		);
		setQuote(null);
		setAmount("");
		// Only the selected portfolio drives the reset; `lots` is derived from it.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedInvestorKey]);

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
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not save alerts.");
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
		} catch (err) {
			setError(
				err instanceof Error ? err.message : "Could not send the alert.",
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
		setError(null);
		try {
			const data = await apiFetch<CapitalWithdrawalQuote>(
				"/v2/capital/me/withdrawals/quote",
				{
					method: "POST",
					body: JSON.stringify({ investmentId: lotId, amount }),
				},
			);
			setQuote(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Quote failed.");
		} finally {
			setBusy(false);
		}
	};

	const submitWithdrawal = async () => {
		if (!lotId || !amount) return;
		setBusy(true);
		setError(null);
		try {
			await apiFetch("/v2/capital/me/withdrawals", {
				method: "POST",
				body: JSON.stringify({ investmentId: lotId, amount }),
			});
			setQuote(null);
			setAmount("");
			await load();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Request failed.");
		} finally {
			setBusy(false);
		}
	};

	return (
		<PageShell>
			<PageHeader
				title="Your portfolio"
				description="Every deposit is its own lot, valued at the fund's current unit price when it was recorded."
			/>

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

			{investor ? (
				<p className="mb-4 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
					<span>
						Signed in as{" "}
						<span className="font-semibold text-foreground">
							{investor.displayName}
						</span>
						{investor.tornId ? ` · Torn #${investor.tornId}` : ""}
						{investor.kind === "faction" && investor.factionId
							? ` · Faction #${investor.factionId}`
							: ""}
					</span>
					{selected ? (
						<StatusBadge
							tone={
								selected.role === "admin"
									? "primary"
									: selected.role === "investor"
										? "success"
										: "neutral"
							}
						>
							{selected.role}
						</StatusBadge>
					) : null}
				</p>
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
							disabled={busy}
							onClick={() => void sendTestAlert()}
						>
							Send test alert
						</Button>
					</div>
				</SectionCard>
			</div>

			{totals ? (
				<div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
					<StatCard
						label="Principal"
						value={money(totals.principal)}
						help="Your net deposits, including any payouts compounded back in. It is the capital your return is measured against."
					/>
					<StatCard
						label="Current value"
						value={money(totals.currentValue)}
						tone="info"
						help="What your units are worth at today's unit price: units × unit price."
					/>
					<StatCard
						label="Total profit"
						value={money(totals.totalProfit)}
						tone={Number(totals.totalProfit) >= 0 ? "success" : "danger"}
						hint={`${pct(totals.totalReturnPct)} total return`}
						help="Current value minus principal, plus cash already paid out to you. The percentage is that profit over your principal."
					/>
					<StatCard
						label="XIRR (money-weighted)"
						value={pct(totals.xirrPct)}
						hint={`${totals.daysInvested ?? "—"} days invested${totals.simpleAnnualizedPct === null ? "" : ` · ${pct(totals.simpleAnnualizedPct)} simple`}`}
						help="The yearly return that accounts for when each deposit and payout happened — the fair way to compare investments with different timing. It is not compounded from a single starting sum like CAGR. The simple figure beside it is just total return × 365 ÷ days."
					/>
				</div>
			) : null}

			<div className="mt-4">
				<SectionCard
					title="Fund performance"
					description="The public unit-price line. Your own return includes your lots' payouts and is shown above."
				>
					<Suspense
						fallback={
							<div className="h-56 w-full animate-pulse rounded bg-muted" />
						}
					>
						<PerformanceChart points={portfolio?.performance ?? []} />
					</Suspense>
				</SectionCard>
			</div>

			<div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
				<div className="space-y-4 lg:col-span-2">
					<SectionCard
						title="Lots"
						description="One lot per deposit. Payouts follow each lot's own cadence."
					>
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
											<div className="flex items-center gap-2">
												<StatusBadge tone="primary">
													{lot.frequency}
												</StatusBadge>
												<span className="tabular text-[11px] text-muted-foreground">
													{lot.id.slice(0, 8)}
												</span>
											</div>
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
												<span className="shrink-0 text-[11px] text-muted-foreground">
													{isoDate(payout.dueAtIso)}
												</span>
											</div>
											<div className="flex items-center justify-between gap-3 text-[11px]">
												<span className="tabular text-muted-foreground">
													Gross {compactMoney(payout.grossAmount)} · Fee{" "}
													{compactMoney(payout.feeAmount)}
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
													<TableCell className="tabular text-[11px]">
														{compactMoney(payout.grossAmount)}
													</TableCell>
													<TableCell className="tabular text-[11px]">
														{compactMoney(payout.feeAmount)}
													</TableCell>
													<TableCell className="tabular text-[11px]">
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
						<SectionCard
							title="Request a withdrawal"
							description="A quote shows the performance fee and any loss before anything is paid."
						>
							<div className="space-y-3">
								<div className="space-y-1">
									<Label className="text-xs text-muted-foreground">Lot</Label>
									<Select
										value={lotId}
										onValueChange={(value) => {
											setLotId(value);
											setQuote(null);
										}}
									>
										<SelectTrigger className="w-full">
											<SelectValue placeholder="Select a lot" />
										</SelectTrigger>
										<SelectContent>
											{activeLots.map((lot) => (
												<SelectItem key={lot.id} value={lot.id}>
													{lot.frequency} · {compactMoney(lot.principal)}{" "}
													principal
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<div className="space-y-1">
									<Label className="text-xs text-muted-foreground">
										Amount (USD)
									</Label>
									<NumberInput
										decimals={2}
										placeholder="1,000,000"
										value={amount}
										onValueChange={(value) => {
											setAmount(value);
											setQuote(null);
										}}
									/>
								</div>
								<div className="flex flex-col gap-2 sm:flex-row">
									<Button
										variant="secondary"
										onClick={requestQuote}
										disabled={busy || !lotId || !amount}
									>
										{busy ? <Loader2 className="size-4 animate-spin" /> : null}
										Get quote
									</Button>
									<Button onClick={submitWithdrawal} disabled={busy || !quote}>
										<Wallet className="size-4" /> Request
									</Button>
								</div>

								{quote ? (
									<div className="space-y-1 rounded-lg border border-border/60 p-3 text-sm">
										<div className="flex justify-between gap-2">
											<span className="text-muted-foreground">Gross</span>
											<span className="tabular">{money(quote.grossValue)}</span>
										</div>
										<div className="flex justify-between gap-2">
											<span className="text-muted-foreground">
												Performance fee
											</span>
											<span className="tabular">
												{money(quote.performanceFee)}
											</span>
										</div>
										<div className="flex justify-between gap-2">
											<span className="text-muted-foreground">Exit fee</span>
											<span className="tabular">{money(quote.exitFee)}</span>
										</div>
										{Number(quote.lossAmount) > 0 ? (
											<div className="flex justify-between gap-2 text-warning">
												<span>Realised loss</span>
												<span className="tabular">
													{money(quote.lossAmount)}
												</span>
											</div>
										) : null}
										<div className="flex justify-between gap-2 border-t border-border/60 pt-1 font-semibold">
											<span>Net to you</span>
											<span className="tabular">{money(quote.netAmount)}</span>
										</div>
										{quote.liquidityWarning ? (
											<p className="text-xs text-warning">
												{quote.liquidityWarning}
											</p>
										) : null}
									</div>
								) : null}
							</div>
						</SectionCard>
					) : (
						<SectionCard title="Request a withdrawal">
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
											{request.status}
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
