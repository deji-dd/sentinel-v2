import {
	CAPITAL_SHORT_TRACK_DAYS,
	CAPITAL_TRADES_PAGE_SIZE,
	type CapitalAdminFillsPage,
	type CapitalAdminOverview,
	type CapitalContactRole,
	type CapitalFillView,
	type CapitalPayoutFrequency,
	type CapitalPerformanceGranularity,
	type CapitalPerformancePoint,
	type CapitalSettings,
	type CapitalWithdrawalView,
} from "@sentinel/schemas";
import { ChevronDown, ChevronRight, Plus, Save, Trash2 } from "lucide-react";
import {
	Fragment,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useState,
} from "react";

import { PositionPnlDetail } from "../components/PositionPnlDetail";
import {
	Button,
	CheckboxField,
	EmptyState,
	ErrorBanner,
	HelpTip,
	Input,
	Label,
	NumberInput,
	PageHeader,
	PageShell,
	Pagination,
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
	isoDate,
	money,
	pct,
	ratio,
	tctDate,
	tctTime,
} from "../lib/api";
import { useCapitalLive } from "../lib/live";

// Lazy: pull in recharts; keep it out of the initial bundle.
const PerformanceChart = lazy(() =>
	import("../components/PerformanceChart").then((m) => ({
		default: m.PerformanceChart,
	})),
);

type Book = "live" | "paper";
type PayoutMode = "cash" | "reinvest";

const FREQUENCIES: Array<{ value: CapitalPayoutFrequency; label: string }> = [
	{ value: "daily", label: "Daily" },
	{ value: "weekly", label: "Weekly" },
	{ value: "monthly", label: "Monthly" },
];

const PAYOUT_MODES: Array<{ value: PayoutMode; label: string }> = [
	{ value: "cash", label: "Pay profit out" },
	{ value: "reinvest", label: "Reinvest profit" },
];

const CONTACT_ROLES: Array<{ value: CapitalContactRole; label: string }> = [
	{ value: "admin", label: "Admin" },
	{ value: "primary", label: "Primary (alerts)" },
	{ value: "viewer", label: "Viewer" },
];

interface ContactDraft {
	tornId: string;
	discordId: string;
	name: string;
	role: CapitalContactRole;
}

function emptyContactDraft(): ContactDraft {
	return { tornId: "", discordId: "", name: "", role: "admin" };
}

export function DeskPage() {
	return (
		<PageShell>
			<PageHeader
				title="Desk"
				description="Live recommendations, investors, payouts and reconciliation."
			/>
			<DeskBook book="live" />
		</PageShell>
	);
}

function DeskBook({ book }: { book: Book }) {
	const { authenticated, loading: authLoading, loginWithDiscord } = useAuth();
	const [data, setData] = useState<CapitalAdminOverview | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [settingsDraft, setSettingsDraft] = useState<CapitalSettings | null>(
		null,
	);
	const [tradesPage, setTradesPage] = useState(1);
	const [pagedFills, setPagedFills] = useState<CapitalFillView[] | null>(null);
	const [tradesLoading, setTradesLoading] = useState(false);
	const [expandedStockId, setExpandedStockId] = useState<number | null>(null);
	const [granularity, setGranularity] =
		useState<CapitalPerformanceGranularity>("hourly");
	const [performance, setPerformance] = useState<CapitalPerformancePoint[]>([]);
	const [performanceLoading, setPerformanceLoading] = useState(false);

	const [investorName, setInvestorName] = useState("");
	const [investorTornId, setInvestorTornId] = useState("");
	const [investorFactionId, setInvestorFactionId] = useState("");
	const [investorKind, setInvestorKind] = useState("user");
	const [investorFrequency, setInvestorFrequency] =
		useState<CapitalPayoutFrequency>("weekly");
	const [investorPayoutMode, setInvestorPayoutMode] =
		useState<PayoutMode>("cash");
	const [investorContacts, setInvestorContacts] = useState<ContactDraft[]>([]);
	const [contactInvestor, setContactInvestor] = useState("");
	const [contactTornId, setContactTornId] = useState("");
	const [contactDiscordId, setContactDiscordId] = useState("");
	const [contactName, setContactName] = useState("");
	const [contactRole, setContactRole] = useState<CapitalContactRole>("admin");
	const [depositInvestor, setDepositInvestor] = useState("");
	const [depositAmount, setDepositAmount] = useState("");
	const [withdrawInvestor, setWithdrawInvestor] = useState("");
	const [withdrawAmount, setWithdrawAmount] = useState("");

	const { markUpdated } = useCapitalLive<CapitalAdminOverview>({
		view: "admin",
		book,
		enabled: authenticated && !authLoading,
		onSnapshot: (overview) => {
			setData(overview);
			setSettingsDraft((current) => current ?? overview.settings);
			setLoading(false);
		},
	});

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const overview = await apiFetch<CapitalAdminOverview>(
				`/v2/capital/admin/${book}/overview`,
			);
			setData(overview);
			setSettingsDraft(overview.settings);
			const first = overview.investors[0]?.investor.id;
			if (first) {
				setDepositInvestor((current) => current || first);
				setContactInvestor((current) => current || first);
			}
			markUpdated();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load the desk.");
		} finally {
			setLoading(false);
		}
	}, [book, markUpdated]);

	useEffect(() => {
		if (!authLoading && authenticated) void load();
		if (!authLoading && !authenticated) setLoading(false);
	}, [authLoading, authenticated, load]);

	useEffect(() => {
		setTradesPage(1);
		setPagedFills(null);
		setExpandedStockId(null);
	}, [book]);

	useEffect(() => {
		if (!authenticated || authLoading) return;
		let cancelled = false;
		setPerformanceLoading(true);
		apiFetch<{ performance: CapitalPerformancePoint[] }>(
			`/v2/capital/admin/${book}/performance?granularity=${granularity}`,
		)
			.then((response) => {
				if (!cancelled) setPerformance(response.performance);
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(
						err instanceof Error
							? err.message
							: "Failed to load unit price history.",
					);
				}
			})
			.finally(() => {
				if (!cancelled) setPerformanceLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [authenticated, authLoading, book, granularity]);

	useEffect(() => {
		if (tradesPage <= 1) {
			setPagedFills(null);
			return;
		}
		let cancelled = false;
		setTradesLoading(true);
		apiFetch<CapitalAdminFillsPage>(
			`/v2/capital/admin/${book}/fills?page=${tradesPage}&pageSize=${CAPITAL_TRADES_PAGE_SIZE}`,
		)
			.then((page) => {
				if (!cancelled) setPagedFills(page.fills);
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

	const runAction = async (fn: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
			await load();
			return true;
		} catch (err) {
			setError(err instanceof Error ? err.message : "Action failed.");
			return false;
		} finally {
			setBusy(false);
		}
	};

	const patchSettings = (patch: Partial<CapitalSettings>) => {
		setSettingsDraft((current) =>
			current ? { ...current, ...patch } : current,
		);
	};

	if (authLoading || loading) return <Spinner label="Loading the desk…" />;

	if (!authenticated) {
		return (
			<div className="space-y-4">
				<EmptyState
					title="Sign-in required"
					description="Owner-only control surface."
				/>
				<div className="flex justify-center">
					<Button onClick={() => loginWithDiscord("/desk")}>
						Sign in with Discord
					</Button>
				</div>
			</div>
		);
	}

	const createInvestor = async () => {
		const tornId = Number(investorTornId);
		const factionId = Number(investorFactionId);
		const isFaction = investorKind === "faction";
		if (!investorName.trim()) {
			setError("A display name is required.");
			return;
		}
		if (isFaction) {
			if (!Number.isInteger(factionId) || factionId <= 0) {
				setError("A valid faction ID is required.");
				return;
			}
		} else if (!Number.isInteger(tornId) || tornId <= 0) {
			setError("A valid Torn ID is required.");
			return;
		}
		const contacts = investorContacts
			.map((contact) => {
				const tornId = Number(contact.tornId);
				const hasTornId = Number.isInteger(tornId) && tornId > 0;
				const discordId = contact.discordId.trim();
				if (!hasTornId && !discordId) return null;
				return {
					...(hasTornId ? { tornId } : {}),
					...(discordId ? { discordId } : {}),
					...(contact.name.trim() ? { name: contact.name.trim() } : {}),
					role: contact.role,
				};
			})
			.filter(
				(contact): contact is NonNullable<typeof contact> => contact !== null,
			);
		const ok = await runAction(() =>
			apiFetch(`/v2/capital/admin/${book}/investors`, {
				method: "POST",
				body: JSON.stringify({
					kind: investorKind,
					displayName: investorName.trim(),
					...(isFaction ? { factionId } : { tornId }),
					frequency: investorFrequency,
					payoutMode: investorPayoutMode,
					...(contacts.length > 0 ? { contacts } : {}),
				}),
			}),
		);
		if (!ok) return;
		setInvestorName("");
		setInvestorTornId("");
		setInvestorFactionId("");
		setInvestorContacts([]);
	};

	const addContactToInvestor = async () => {
		if (!contactInvestor) return;
		const tornId = Number(contactTornId);
		const hasTornId = Number.isInteger(tornId) && tornId > 0;
		if (!hasTornId && !contactDiscordId.trim()) {
			setError("A Torn ID or Discord ID is required.");
			return;
		}
		const ok = await runAction(() =>
			apiFetch(
				`/v2/capital/admin/${book}/investors/${contactInvestor}/contacts`,
				{
					method: "POST",
					body: JSON.stringify({
						...(hasTornId ? { tornId } : {}),
						...(contactDiscordId.trim()
							? { discordId: contactDiscordId.trim() }
							: {}),
						...(contactName.trim() ? { name: contactName.trim() } : {}),
						role: contactRole,
					}),
				},
			),
		);
		if (!ok) return;
		setContactTornId("");
		setContactDiscordId("");
		setContactName("");
	};

	const removeContact = async (contactId: string) => {
		await runAction(() =>
			apiFetch(`/v2/capital/admin/${book}/contacts/${contactId}`, {
				method: "DELETE",
			}),
		);
	};

	const updateInvestorSettings = async (
		investorId: string,
		patch: Partial<{
			frequency: CapitalPayoutFrequency;
			payoutMode: PayoutMode;
		}>,
	) => {
		setBusy(true);
		setError(null);
		try {
			await apiFetch(`/v2/capital/admin/${book}/investors/${investorId}`, {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			await load();
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: "Failed to update investor settings.",
			);
		} finally {
			setBusy(false);
		}
	};

	const createDeposit = async () => {
		if (!depositInvestor || !depositAmount) return;
		await runAction(() =>
			apiFetch(
				`/v2/capital/admin/${book}/investors/${depositInvestor}/deposits`,
				{
					method: "POST",
					body: JSON.stringify({ amount: depositAmount }),
				},
			),
		);
		setDepositAmount("");
	};

	const requestWithdrawal = async () => {
		if (!withdrawInvestor || !withdrawAmount) return;
		const ok = await runAction(() =>
			apiFetch(`/v2/capital/admin/${book}/withdrawals`, {
				method: "POST",
				body: JSON.stringify({
					investorId: withdrawInvestor,
					amount: withdrawAmount,
				}),
			}),
		);
		if (ok) setWithdrawAmount("");
	};

	const changeWithdrawal = async (
		request: CapitalWithdrawalView,
		action: "approve" | "reject" | "pay",
	) => {
		await runAction(() =>
			apiFetch(
				`/v2/capital/admin/${book}/withdrawals/${request.id}/${action}`,
				{ method: "POST", body: "{}" },
			),
		);
	};

	const saveSettings = async () => {
		if (!settingsDraft) return;
		await runAction(() =>
			apiFetch(`/v2/capital/admin/${book}/settings`, {
				method: "PUT",
				body: JSON.stringify({
					feeRateDailyBps: settingsDraft.feeRateDailyBps,
					feeRateWeeklyBps: settingsDraft.feeRateWeeklyBps,
					feeRateMonthlyBps: settingsDraft.feeRateMonthlyBps,
					withdrawalExitFeeBps: settingsDraft.withdrawalExitFeeBps,
					engineEnabled: settingsDraft.engineEnabled,
					liveEnabled: settingsDraft.liveEnabled,
				}),
			}),
		);
	};

	const openOrders =
		data?.orders.filter(
			(order) =>
				order.status === "recommended" ||
				order.status === "accepted" ||
				order.status === "partially_filled",
		) ?? [];

	const investors = data?.investors ?? [];

	// Page 1 comes from the live overview snapshot; older pages are fetched.
	const tradesTotal = data?.recentFillsTotal ?? 0;
	const tradesPageCount = Math.ceil(tradesTotal / CAPITAL_TRADES_PAGE_SIZE);
	const recentTrades =
		tradesPage === 1 ? (data?.recentFills ?? []) : (pagedFills ?? []);

	const summary = data?.summary;
	const shortTrackRecord =
		summary?.daysRunning !== null &&
		summary?.daysRunning !== undefined &&
		summary.daysRunning < CAPITAL_SHORT_TRACK_DAYS;
	const cagrHint = shortTrackRecord
		? `Short track record · ${summary?.daysRunning ?? "—"} days`
		: `Indicative · ${summary?.daysRunning ?? "—"} days`;
	// In production the card lives on the stocks host (/card.png); only a local
	// dev server needs to point at the API, which also serves the alias.
	const isLocalHost =
		typeof window !== "undefined" &&
		(window.location.hostname === "localhost" ||
			window.location.hostname === "127.0.0.1");
	const cardOrigin = isLocalHost
		? apiBaseUrl
		: "https://stocks.blasted-labs.tech";
	const togglePosition = (stockId: number) =>
		setExpandedStockId((current) => (current === stockId ? null : stockId));

	return (
		<>
			{error ? <ErrorBanner message={error} /> : null}

			{data?.summary ? (
				<div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
					<StatCard
						label="Available cash"
						value={money(data.summary.cash)}
						hint="Liquid and ready to deploy"
						tone="info"
						help="Cash in the book. The engine keeps a reserve of 15% of NAV plus any unpaid payouts; the rest can fund new positions."
					/>
					<StatCard
						label="Capital deployed"
						value={money(data.summary.positionsValue)}
						hint={
							Number(data.summary.aum) > 0
								? `${pct((Number(data.summary.positionsValue) / Number(data.summary.aum)) * 100, 1)} of NAV at market`
								: "No capital deployed yet"
						}
						help="Market value of the open stock positions at the last price. AUM is this plus available cash."
					/>
					<StatCard
						label="Portfolio value"
						value={money(data.summary.aum)}
						hint="Cash + positions at market"
					/>
					<StatCard
						label="Retained fees"
						value={money(data.summary.cumulativeFees)}
						hint="Performance + exit fees kept by the owner"
						tone="success"
						help="Every performance and exit fee booked out of the fund. Fees are automatically reinvested into the operator investor's fee lot at the current NAV, so the cash stays in the fund and compounds as your own capital. Deposit under the operator from the deposit panel to add more."
					/>
				</div>
			) : null}

			{summary ? (
				<>
					<div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
						<StatCard
							label="Amount Invested"
							value={compactMoney(summary.investedCapital)}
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
							hint={`${compactMoney(summary.cumulativeFees)} performance fees`}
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
							{performanceLoading ? (
								<div className="h-56 w-full animate-pulse rounded bg-muted" />
							) : (
								<Suspense
									fallback={
										<div className="h-56 w-full animate-pulse rounded bg-muted" />
									}
								>
									<PerformanceChart
										points={performance}
										granularity={granularity}
									/>
								</Suspense>
							)}
						</SectionCard>
					</div>
				</>
			) : null}

			<div className="mt-4">
				<SectionCard
					title="Create investor"
					description="Live users need a Torn ID; factions need a faction ID. Cadence and profit handling are investor settings; every later deposit inherits them."
				>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">
								Display name
							</Label>
							<Input
								placeholder="Display name"
								value={investorName}
								onChange={(event) => setInvestorName(event.target.value)}
							/>
						</div>
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">Kind</Label>
							<Select
								value={investorKind}
								onValueChange={(value) => {
									setInvestorKind(value);
									if (value === "faction") {
										setInvestorContacts((current) =>
											current.length > 0 ? current : [emptyContactDraft()],
										);
									}
								}}
							>
								<SelectTrigger className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="user">User</SelectItem>
									<SelectItem value="faction">Faction</SelectItem>
								</SelectContent>
							</Select>
						</div>
						{investorKind === "faction" ? (
							<div className="space-y-1">
								<Label className="text-xs text-muted-foreground">
									Faction ID (required)
								</Label>
								<NumberInput
									group={false}
									placeholder="e.g. 12345"
									value={investorFactionId}
									onValueChange={setInvestorFactionId}
								/>
							</div>
						) : (
							<div className="space-y-1">
								<Label className="text-xs text-muted-foreground">
									Torn ID (required)
								</Label>
								<NumberInput
									group={false}
									placeholder="e.g. 1934909"
									value={investorTornId}
									onValueChange={setInvestorTornId}
								/>
							</div>
						)}
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
							<div className="space-y-1">
								<Label className="text-xs text-muted-foreground">Cadence</Label>
								<Select
									value={investorFrequency}
									onValueChange={(value) =>
										setInvestorFrequency(value as CapitalPayoutFrequency)
									}
								>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{FREQUENCIES.map((frequency) => (
											<SelectItem key={frequency.value} value={frequency.value}>
												{frequency.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<div className="space-y-1">
								<Label className="text-xs text-muted-foreground">Profit</Label>
								<Select
									value={investorPayoutMode}
									onValueChange={(value) =>
										setInvestorPayoutMode(value as PayoutMode)
									}
								>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{PAYOUT_MODES.map((mode) => (
											<SelectItem key={mode.value} value={mode.value}>
												{mode.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						</div>
					</div>

					{investorKind === "faction" ? (
						<div className="mt-3 rounded-lg border border-border/60 p-3">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div>
									<p className="text-xs font-medium">Admins with access</p>
									<p className="text-xs text-muted-foreground">
										Each user sees this faction portfolio. Admins can invest and
										withdraw; viewers can only read.
									</p>
								</div>
								<Button
									variant="outline"
									size="sm"
									onClick={() =>
										setInvestorContacts((current) => [
											...current,
											emptyContactDraft(),
										])
									}
								>
									<Plus className="size-4" /> Add user
								</Button>
							</div>
							{investorContacts.length === 0 ? (
								<p className="mt-2 text-xs text-muted-foreground">
									No extra users. The faction investor itself still owns the
									lots.
								</p>
							) : (
								<div className="mt-2 space-y-2">
									{investorContacts.map((contact, index) => (
										<div
											// Draft rows have no stable id; the index is the identity.
											key={`contact-${index}`}
											className="grid grid-cols-1 gap-2 rounded-md border border-border/40 p-2 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_150px_auto]"
										>
											<NumberInput
												group={false}
												placeholder="Torn ID"
												value={contact.tornId}
												onValueChange={(value) =>
													setInvestorContacts((current) =>
														current.map((row, rowIndex) =>
															rowIndex === index
																? { ...row, tornId: value }
																: row,
														),
													)
												}
											/>
											<Input
												placeholder="Discord ID (optional)"
												value={contact.discordId}
												onChange={(event) =>
													setInvestorContacts((current) =>
														current.map((row, rowIndex) =>
															rowIndex === index
																? { ...row, discordId: event.target.value }
																: row,
														),
													)
												}
											/>
											<Input
												placeholder="Name (optional)"
												value={contact.name}
												onChange={(event) =>
													setInvestorContacts((current) =>
														current.map((row, rowIndex) =>
															rowIndex === index
																? { ...row, name: event.target.value }
																: row,
														),
													)
												}
											/>
											<Select
												value={contact.role}
												onValueChange={(value) =>
													setInvestorContacts((current) =>
														current.map((row, rowIndex) =>
															rowIndex === index
																? {
																		...row,
																		role: value as CapitalContactRole,
																	}
																: row,
														),
													)
												}
											>
												<SelectTrigger className="w-full">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{CONTACT_ROLES.map((role) => (
														<SelectItem key={role.value} value={role.value}>
															{role.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<Button
												variant="ghost"
												size="icon"
												aria-label="Remove user"
												onClick={() =>
													setInvestorContacts((current) =>
														current.filter((_, rowIndex) => rowIndex !== index),
													)
												}
											>
												<Trash2 className="size-4" />
											</Button>
										</div>
									))}
								</div>
							)}
						</div>
					) : null}

					<Button
						className="mt-2"
						onClick={createInvestor}
						disabled={
							busy ||
							!investorName.trim() ||
							(investorKind === "faction"
								? Number(investorFactionId) <= 0
								: Number(investorTornId) <= 0)
						}
					>
						<Save className="size-4" /> Create
					</Button>
				</SectionCard>
			</div>

			<div className="mt-4">
				<SectionCard
					title="Investor contacts"
					description="Grant a user admin or read-only access to an investor's portfolio. Contacts see that portfolio on their own portfolio page."
				>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">Investor</Label>
							<Select
								value={contactInvestor || undefined}
								onValueChange={setContactInvestor}
							>
								<SelectTrigger className="w-full">
									<SelectValue placeholder="Select investor…" />
								</SelectTrigger>
								<SelectContent>
									{investors.map((row) => (
										<SelectItem key={row.investor.id} value={row.investor.id}>
											{row.investor.displayName}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">Torn ID</Label>
							<NumberInput
								group={false}
								placeholder="Torn ID"
								value={contactTornId}
								onValueChange={setContactTornId}
							/>
						</div>
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">
								Discord ID
							</Label>
							<Input
								placeholder="Optional"
								value={contactDiscordId}
								onChange={(event) => setContactDiscordId(event.target.value)}
							/>
						</div>
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">Role</Label>
							<Select
								value={contactRole}
								onValueChange={(value) =>
									setContactRole(value as CapitalContactRole)
								}
							>
								<SelectTrigger className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{CONTACT_ROLES.map((role) => (
										<SelectItem key={role.value} value={role.value}>
											{role.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div className="flex items-end">
							<Button
								className="w-full"
								onClick={() => void addContactToInvestor()}
								disabled={
									busy ||
									!contactInvestor ||
									(!contactDiscordId.trim() && Number(contactTornId) <= 0)
								}
							>
								<Plus className="size-4" /> Add
							</Button>
						</div>
					</div>
					<div className="mt-3 space-y-3">
						{investors.filter((row) => row.investor.contacts.length > 0)
							.length === 0 ? (
							<EmptyState title="No contacts yet" />
						) : (
							investors
								.filter((row) => row.investor.contacts.length > 0)
								.map((row) => (
									<div key={row.investor.id}>
										<p className="text-xs font-medium">
											{row.investor.displayName}
										</p>
										<ul className="mt-1 flex flex-wrap gap-2">
											{row.investor.contacts.map((contact) => (
												<li
													key={contact.id}
													className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1 text-xs"
												>
													<span className="truncate">
														{contact.name ??
															(contact.tornId
																? `Torn #${contact.tornId}`
																: `Discord ${contact.discordId}`)}
														<span className="text-muted-foreground">
															{" "}
															· {contact.role}
														</span>
													</span>
													<Button
														variant="ghost"
														size="icon"
														className="size-6"
														aria-label="Remove contact"
														onClick={() => void removeContact(contact.id)}
													>
														<Trash2 className="size-3" />
													</Button>
												</li>
											))}
										</ul>
									</div>
								))
						)}
					</div>
				</SectionCard>
			</div>

			<div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
				<SectionCard
					title="Record a deposit"
					description="Only the amount is entered here. Cadence and profit handling come from the investor's settings below."
				>
					<div className="space-y-2">
						<Select
							value={depositInvestor || undefined}
							onValueChange={setDepositInvestor}
						>
							<SelectTrigger className="w-full">
								<SelectValue placeholder="Select investor…" />
							</SelectTrigger>
							<SelectContent>
								{investors.map((row) => (
									<SelectItem key={row.investor.id} value={row.investor.id}>
										{row.investor.displayName} · {compactMoney(row.principal)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<NumberInput
							decimals={2}
							placeholder="Amount"
							value={depositAmount}
							onValueChange={setDepositAmount}
						/>
						<Button
							onClick={createDeposit}
							disabled={busy || !depositInvestor || !depositAmount}
						>
							Record deposit
						</Button>
					</div>
				</SectionCard>

				<SectionCard
					title="Payouts"
					description="Mark a payout paid after the in-game transfer."
				>
					{data?.payoutsDue.length ? (
						<div className="space-y-2">
							{data.payoutsDue.map((payout) => (
								<div
									key={payout.id}
									className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 p-2 text-sm"
								>
									<div className="min-w-0">
										<p className="truncate font-medium">
											{payout.investorName}
										</p>
										<p className="text-xs text-muted-foreground">
											{compactMoney(payout.netAmount)} net · {payout.frequency}{" "}
											· {payout.status}
										</p>
									</div>
									<Button
										variant="outline"
										disabled={busy}
										onClick={() =>
											void runAction(() =>
												apiFetch(`/v2/capital/admin/${book}/payouts/pay`, {
													method: "POST",
													body: JSON.stringify({
														obligationId: payout.id,
													}),
												}),
											)
										}
									>
										Mark paid
									</Button>
								</div>
							))}
						</div>
					) : (
						<EmptyState title="No payouts due" />
					)}
				</SectionCard>

				<SectionCard
					title="Withdrawals"
					description="Request, approve and settle an investor exit. Operator withdrawals skip performance and exit fees."
				>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
						<Select
							value={withdrawInvestor || undefined}
							onValueChange={setWithdrawInvestor}
						>
							<SelectTrigger className="w-full">
								<SelectValue placeholder="Select investor…" />
							</SelectTrigger>
							<SelectContent>
								{investors.map((row) => (
									<SelectItem key={row.investor.id} value={row.investor.id}>
										{row.investor.displayName} ·{" "}
										{compactMoney(row.currentValue)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<NumberInput
							decimals={2}
							placeholder="Amount"
							value={withdrawAmount}
							onValueChange={setWithdrawAmount}
						/>
						<Button
							variant="outline"
							onClick={requestWithdrawal}
							disabled={busy || !withdrawInvestor || !withdrawAmount}
						>
							Request withdrawal
						</Button>
					</div>
					{data?.withdrawalsPending.length ? (
						<div className="mt-3 space-y-2">
							{data.withdrawalsPending.map((request) => (
								<div
									key={request.id}
									className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 p-2 text-sm"
								>
									<div className="min-w-0">
										<p className="truncate font-medium">
											{request.investorName}
										</p>
										<p className="text-xs text-muted-foreground">
											{compactMoney(request.netAmount)} net ·{" "}
											{compactMoney(request.grossValue)} gross ·{" "}
											{request.status}
										</p>
									</div>
									<div className="flex flex-wrap gap-2">
										{request.status === "requested" ||
										request.status === "quoted" ? (
											<Button
												variant="outline"
												disabled={busy}
												onClick={() =>
													void changeWithdrawal(request, "approve")
												}
											>
												Approve
											</Button>
										) : (
											<Button
												disabled={busy}
												onClick={() => void changeWithdrawal(request, "pay")}
											>
												Mark paid
											</Button>
										)}
										<Button
											variant="ghost"
											disabled={busy}
											onClick={() => void changeWithdrawal(request, "reject")}
										>
											Reject
										</Button>
									</div>
								</div>
							))}
						</div>
					) : (
						<div className="mt-3">
							<EmptyState title="No withdrawals pending" />
						</div>
					)}
				</SectionCard>
			</div>

			<div className="mt-4">
				<SectionCard title="Investors">
					{investors.length ? (
						<>
							<ul className="divide-y divide-border/30 sm:hidden">
								{investors.map((row) => (
									<li
										key={row.investor.id}
										className="flex flex-col gap-2 px-2 py-3"
									>
										<div className="flex items-start justify-between gap-3">
											<div className="flex min-w-0 items-center gap-2">
												<span className="truncate text-xs">
													{row.investor.displayName}
												</span>
												{row.investor.kind === "operator" ? (
													<StatusBadge tone="success">Operator</StatusBadge>
												) : null}
												{row.investor.kind === "faction" ? (
													<StatusBadge tone="info">Faction</StatusBadge>
												) : null}
											</div>
											<span className="tabular shrink-0 text-xs">
												{pct(row.xirrPct ?? row.simpleAnnualizedPct)}{" "}
												{row.xirrPct === null ? "simple ann." : "XIRR"}
											</span>
										</div>
										<div className="flex items-center justify-between gap-3 text-[11px]">
											<span className="tabular text-muted-foreground">
												{compactMoney(row.principal)} →{" "}
												{compactMoney(row.currentValue)}
											</span>
											<span
												className={
													Number(row.totalProfit) >= 0
														? "tabular shrink-0 text-success"
														: "tabular shrink-0 text-destructive"
												}
											>
												{compactMoney(row.totalProfit)} profit
											</span>
										</div>
										<div className="flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
											<span>{row.investor.frequency} cadence</span>
											<span>
												{row.investor.payoutMode === "reinvest"
													? "Reinvest profit"
													: "Pay profit out"}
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
											<TableHead>Amount invested</TableHead>
											<TableHead>Value</TableHead>
											<TableHead>Profit</TableHead>
											<TableHead>XIRR</TableHead>
											<TableHead>Cadence</TableHead>
											<TableHead>Payout</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{investors.map((row) => (
											<TableRow key={row.investor.id}>
												<TableCell>
													<div className="flex items-center gap-2">
														<span className="truncate">
															{row.investor.displayName}
														</span>
														{row.investor.kind === "operator" ? (
															<StatusBadge tone="success">Operator</StatusBadge>
														) : null}
														{row.investor.kind === "faction" ? (
															<StatusBadge tone="info">Faction</StatusBadge>
														) : null}
													</div>
												</TableCell>
												<TableCell className="tabular text-[11px]">
													{compactMoney(row.principal)}
												</TableCell>
												<TableCell className="tabular text-[11px]">
													{compactMoney(row.currentValue)}
												</TableCell>
												<TableCell
													className={
														Number(row.totalProfit) >= 0
															? "tabular text-[11px] text-success"
															: "tabular text-[11px] text-destructive"
													}
												>
													{compactMoney(row.totalProfit)}
												</TableCell>
												<TableCell className="tabular text-[11px]">
													{pct(row.xirrPct ?? row.simpleAnnualizedPct)}
												</TableCell>
												<TableCell>
													<Select
														value={row.investor.frequency}
														onValueChange={(value) =>
															void updateInvestorSettings(row.investor.id, {
																frequency: value as CapitalPayoutFrequency,
															})
														}
														disabled={busy}
													>
														<SelectTrigger size="sm" className="w-26">
															<SelectValue />
														</SelectTrigger>
														<SelectContent>
															{FREQUENCIES.map((frequency) => (
																<SelectItem
																	key={frequency.value}
																	value={frequency.value}
																>
																	{frequency.label}
																</SelectItem>
															))}
														</SelectContent>
													</Select>
												</TableCell>
												<TableCell>
													<Select
														value={row.investor.payoutMode}
														onValueChange={(value) =>
															void updateInvestorSettings(row.investor.id, {
																payoutMode: value as PayoutMode,
															})
														}
														disabled={busy}
													>
														<SelectTrigger size="sm" className="w-29">
															<SelectValue />
														</SelectTrigger>
														<SelectContent>
															{PAYOUT_MODES.map((mode) => (
																<SelectItem key={mode.value} value={mode.value}>
																	{mode.label}
																</SelectItem>
															))}
														</SelectContent>
													</Select>
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</div>
						</>
					) : (
						<EmptyState title="No investors yet" />
					)}
				</SectionCard>
			</div>

			<div className="mt-4">
				<SectionCard
					title="Open positions"
					description="Frozen entry stop and target from the entry order, plus the since-entry high-water mark. The engine never recomputes the stop. Select a position to see its unrealized P/L since it opened."
				>
					{data?.positions.length ? (
						<>
							{/* Mobile: two-line rows that fit the viewport. */}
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
														admin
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
											<TableHead>Unrealized</TableHead>
											<TableHead>Weight</TableHead>
											<TableHead>Stop</TableHead>
											<TableHead>Target</TableHead>
											<TableHead>Peak</TableHead>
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
															if (event.key === "Enter" || event.key === " ") {
																event.preventDefault();
																togglePosition(position.stockId);
															}
														}}
														aria-expanded={expanded}
														tabIndex={0}
														className="cursor-pointer"
													>
														<TableCell className="truncate">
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
														<TableCell className="tabular text-[11px]">
															{pct(position.weightPct, 1)}
														</TableCell>
														<TableCell className="tabular text-[11px]">
															{position.stopPrice
																? money(position.stopPrice)
																: "—"}
														</TableCell>
														<TableCell className="tabular text-[11px]">
															{position.targetPrice
																? money(position.targetPrice)
																: "—"}
														</TableCell>
														<TableCell className="tabular text-[11px]">
															{position.peakPrice
																? money(position.peakPrice)
																: "—"}
														</TableCell>
													</TableRow>
													{expanded ? (
														<TableRow>
															<TableCell colSpan={10}>
																<PositionPnlDetail
																	book={book}
																	position={position}
																	admin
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

			<div className="mt-4">
				<SectionCard
					title="Open orders"
					description="Pending recommendations. Accepting is advisory; fills are booked from your Torn logs or recorded manually. Open orders stay open while their setup holds (no time limit); the stored expiry is only a dead-man switch."
				>
					{openOrders.length ? (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Generated</TableHead>
									<TableHead>Stock</TableHead>
									<TableHead>Side</TableHead>
									<TableHead>Shares</TableHead>
									<TableHead>Price</TableHead>
									<TableHead>Stop</TableHead>
									<TableHead>Target</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Expires</TableHead>
									<TableHead>Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{openOrders.map((order) => (
									<TableRow key={order.id}>
										<TableCell className="text-xs text-muted-foreground">
											{isoDate(order.generatedAtIso)}
										</TableCell>
										<TableCell className="truncate">
											{order.acronym} {order.stockName}
										</TableCell>
										<TableCell>
											<StatusBadge
												tone={order.side === "buy" ? "success" : "danger"}
											>
												{order.side}
											</StatusBadge>
										</TableCell>
										<TableCell className="tabular text-[11px]">
											{order.recommendedShares.toLocaleString()}
										</TableCell>
										<TableCell className="tabular text-[11px]">
											{money(order.priceGuide)}
										</TableCell>
										<TableCell className="tabular text-[11px]">
											{order.stopPrice ? money(order.stopPrice) : "—"}
										</TableCell>
										<TableCell className="tabular text-[11px]">
											{order.targetPrice ? money(order.targetPrice) : "—"}
										</TableCell>
										<TableCell className="text-xs">{order.status}</TableCell>
										<TableCell className="text-xs text-muted-foreground">
											auto (while valid)
										</TableCell>
										<TableCell>
											<div className="flex gap-1">
												<Button
													size="xs"
													variant="outline"
													disabled={busy}
													onClick={() =>
														void runAction(() =>
															apiFetch(
																`/v2/capital/admin/${book}/orders/${order.id}/accept`,
																{ method: "POST", body: "{}" },
															),
														)
													}
												>
													Accept
												</Button>
												<Button
													size="xs"
													variant="ghost"
													disabled={busy}
													onClick={() =>
														void runAction(() =>
															apiFetch(
																`/v2/capital/admin/${book}/orders/${order.id}/cancel`,
																{ method: "POST", body: "{}" },
															),
														)
													}
												>
													Cancel
												</Button>
											</div>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					) : (
						<EmptyState title="No open orders" />
					)}
				</SectionCard>
			</div>

			<div className="mt-4">
				<SectionCard title="Recent trades" description="Confirmed live fills.">
					{recentTrades.length ? (
						<>
							<ul className="divide-y divide-border/30 sm:hidden">
								{recentTrades.map((trade) => (
									<li key={trade.id} className="flex flex-col gap-2 px-2 py-3">
										<div className="flex items-start justify-between gap-3">
											<div className="flex min-w-0 items-center gap-2">
												<StatusBadge
													tone={trade.side === "buy" ? "success" : "danger"}
												>
													{trade.side}
												</StatusBadge>
												<span className="truncate text-xs font-medium">
													{trade.stockName}
												</span>
											</div>
											<span className="shrink-0 text-[11px] text-muted-foreground">
												{tctDate(trade.occurredAtIso)}
											</span>
										</div>
										<div className="flex items-center justify-between gap-3 text-[11px]">
											<span className="tabular text-muted-foreground">
												{trade.shares.toLocaleString()} @ {money(trade.price)} ·{" "}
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
										{recentTrades.map((trade) => (
											<TableRow key={trade.id}>
												<TableCell>{trade.stockName}</TableCell>
												<TableCell>
													<StatusBadge
														tone={trade.side === "buy" ? "success" : "danger"}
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
														{isoDate(trade.occurredAtIso)}
													</span>
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</div>
						</>
					) : (
						<EmptyState title="No trades yet" />
					)}
					<Pagination
						page={tradesPage}
						pageCount={tradesPageCount}
						onPageChange={setTradesPage}
						disabled={tradesLoading}
						label={`Page ${tradesPage} of ${tradesPageCount} · ${tradesTotal.toLocaleString()} fills`}
					/>
				</SectionCard>
			</div>

			{settingsDraft ? (
				<div className="mt-4">
					<SectionCard
						title="How the fund works"
						description="Only profit that is paid out attracts a fee."
					>
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
							{[
								{ label: "Daily payout", bps: settingsDraft.feeRateDailyBps },
								{ label: "Weekly payout", bps: settingsDraft.feeRateWeeklyBps },
								{
									label: "Monthly payout",
									bps: settingsDraft.feeRateMonthlyBps,
								},
							].map((fee) => (
								<div
									key={fee.label}
									className="rounded-lg border border-border/60 px-3 py-2"
								>
									<p className="text-xs text-muted-foreground">{fee.label}</p>
									<p className="tabular text-sm font-semibold">
										{(fee.bps / 100).toFixed(0)}% of profit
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
			) : null}

			{settingsDraft ? (
				<div className="mt-4">
					<SectionCard
						title="Settings"
						description="Fees and engine switches. Alerts are always sent to your Discord DMs."
						actions={
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => void saveSettings()}
							>
								<Save className="size-4" /> Save settings
							</Button>
						}
					>
						<div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
							<div className="space-y-2">
								<p className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
									Fees (% of distributed profit)
								</p>
								<div className="grid grid-cols-3 gap-2">
									<SettingsNumber
										label="Daily"
										value={settingsDraft.feeRateDailyBps / 100}
										decimals={2}
										onChange={(value) =>
											patchSettings({
												feeRateDailyBps: Math.round(value * 100),
											})
										}
									/>
									<SettingsNumber
										label="Weekly"
										value={settingsDraft.feeRateWeeklyBps / 100}
										decimals={2}
										onChange={(value) =>
											patchSettings({
												feeRateWeeklyBps: Math.round(value * 100),
											})
										}
									/>
									<SettingsNumber
										label="Monthly"
										value={settingsDraft.feeRateMonthlyBps / 100}
										decimals={2}
										onChange={(value) =>
											patchSettings({
												feeRateMonthlyBps: Math.round(value * 100),
											})
										}
									/>
								</div>
								<p className="text-xs text-muted-foreground">
									Withdrawal exit fee:{" "}
									{pct(settingsDraft.withdrawalExitFeeBps / 100, 2)} (fixed)
								</p>
							</div>
							<div className="space-y-2">
								<p className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
									Engine
									<HelpTip>
										"Live recommendations enabled" makes the engine score and
										create recommendations for the live book. It never places
										orders automatically — fills are still booked from your Torn
										logs or recorded manually.
									</HelpTip>
								</p>
								<div className="flex flex-wrap gap-3 pt-1">
									<CheckboxField
										label="Engine enabled"
										checked={settingsDraft.engineEnabled}
										onCheckedChange={(checked) =>
											patchSettings({ engineEnabled: checked })
										}
									/>
									<CheckboxField
										label="Live recommendations enabled"
										checked={settingsDraft.liveEnabled}
										onCheckedChange={(checked) =>
											patchSettings({ liveEnabled: checked })
										}
									/>
								</div>
								<p className="text-xs text-muted-foreground">
									All alerts go to your Discord DMs. There are no channel
									settings.
								</p>
							</div>
						</div>
					</SectionCard>
				</div>
			) : null}
		</>
	);
}

function SettingsNumber({
	label,
	value,
	decimals = 0,
	onChange,
}: {
	label: string;
	value: number;
	decimals?: number;
	onChange: (value: number) => void;
}) {
	return (
		<div className="space-y-1">
			<Label className="text-xs text-muted-foreground">{label}</Label>
			<NumberInput
				decimals={decimals}
				value={String(value)}
				onValueChange={(next) => onChange(Number(next || 0))}
			/>
		</div>
	);
}
