import {
	CAPITAL_TRADES_PAGE_SIZE,
	type CapitalAdminFillsPage,
	type CapitalAdminOverview,
	type CapitalFillView,
	type CapitalPayoutFrequency,
	type CapitalPerformanceGranularity,
	type CapitalPerformancePoint,
	type CapitalWithdrawalQuote,
	type CapitalWithdrawalView,
} from "@sentinel/schemas";
import {
	ChevronDown,
	ChevronRight,
	Plus,
	Save,
	Trash2,
	TrendingUp,
} from "lucide-react";
import {
	Fragment,
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useState,
} from "react";

import { ConfirmDialog } from "../components/ConfirmDialog";
import { LiveStatus } from "../components/LiveStatus";
import { PositionPnlDetail } from "../components/PositionPnlDetail";
import { useToast } from "../components/Toaster";
import {
	Button,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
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
import {
	useQuoteCountdown,
	WithdrawalQuoteDetails,
	withdrawalStatusLabel,
} from "../components/WithdrawalQuote";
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
import {
	loadWithdrawalDraft,
	saveWithdrawalDraft,
	withdrawalDraftKey,
} from "../lib/withdrawal-draft";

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
	{ value: "cash", label: "Pay out" },
	{ value: "reinvest", label: "Reinvest" },
];

/** Signed percent move from the current price to the adaptive z-exit. */
function zExitDistanceLabel(distance: number | null): string {
	if (distance === null || !Number.isFinite(distance)) return "—";
	return `${distance > 0 ? "+" : ""}${pct(distance)} to exit`;
}

interface ContactDraft {
	tornId: string;
}

interface DeskConfirm {
	title: string;
	description: string;
	confirmLabel: string;
	destructive?: boolean;
	onConfirm: () => void;
}

function emptyContactDraft(): ContactDraft {
	return { tornId: "" };
}

function DeskMetric({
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

export function DeskPage() {
	return (
		<PageShell>
			<PageHeader
				eyebrow="Operator view"
				title="The desk"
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
	const [pendingAction, setPendingAction] = useState<string | null>(null);
	const busy = pendingAction !== null;
	const { toast } = useToast();
	const [investorDialogOpen, setInvestorDialogOpen] = useState(false);
	const [depositDialogOpen, setDepositDialogOpen] = useState(false);
	const [contactDialogOpen, setContactDialogOpen] = useState(false);
	const [withdrawDialogOpen, setWithdrawDialogOpen] = useState(false);
	const [confirmDialog, setConfirmDialog] = useState<DeskConfirm | null>(null);
	const [tradesPage, setTradesPage] = useState(1);
	const [pagedFills, setPagedFills] = useState<CapitalFillView[] | null>(null);
	const [tradesLoading, setTradesLoading] = useState(false);
	const [expandedStockId, setExpandedStockId] = useState<number | null>(null);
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
	const [performance, setPerformance] = useState<CapitalPerformancePoint[]>([]);
	const [performanceLoading, setPerformanceLoading] = useState(false);

	/**
	 * The chart series is fetched per granularity and is not part of the socket
	 * snapshot, so merge the live mark into it: replace the current bucket's
	 * point, or append one when the bucket rolls over. Without this the KPI
	 * values update while the graph freezes at the last fetch.
	 */
	const mergeLivePerformance = (navPerUnit: string, stamp: number) => {
		const bucketMs =
			granularity === "minute"
				? 60_000
				: granularity === "hourly"
					? 3_600_000
					: 86_400_000;
		const bucketIso = new Date(
			Math.floor(stamp / bucketMs) * bucketMs,
		).toISOString();
		setPerformance((current) => {
			const last = current[current.length - 1];
			if (!last) return current;
			if (last.capturedAtIso === bucketIso) {
				if (last.navPerUnit === navPerUnit) return current;
				return [...current.slice(0, -1), { ...last, navPerUnit }];
			}
			if (bucketIso > last.capturedAtIso) {
				const previous = Number(last.navPerUnit);
				const next = Number(navPerUnit);
				return [
					...current,
					{
						capturedAtIso: bucketIso,
						navPerUnit,
						returnPct:
							previous > 0 && Number.isFinite(next)
								? (next / previous - 1) * 100
								: 0,
						aum: null,
						investorCount: null,
					},
				];
			}
			return current;
		});
	};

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
	const [depositInvestor, setDepositInvestor] = useState("");
	const [depositAmount, setDepositAmount] = useState("");
	const [withdrawInvestor, setWithdrawInvestor] = useState("");
	const [withdrawAmount, setWithdrawAmount] = useState("");
	const [withdrawQuote, setWithdrawQuote] =
		useState<CapitalWithdrawalQuote | null>(null);
	const withdrawQuoteRemaining = useQuoteCountdown(
		withdrawQuote?.validUntilIso,
	);
	const withdrawQuoteExpired =
		withdrawQuote !== null && withdrawQuoteRemaining <= 0;
	const withdrawDraftStorageKey = withdrawalDraftKey("desk", book);

	const { lastUpdatedAt, markUpdated } = useCapitalLive<CapitalAdminOverview>({
		view: "admin",
		book,
		enabled: authenticated && !authLoading,
		onSnapshot: (overview, stamp) => {
			setData(overview);
			mergeLivePerformance(overview.summary.navPerUnit, stamp);
			setLoading(false);
		},
	});

	const load = useCallback(async () => {
		setError(null);
		try {
			const overview = await apiFetch<CapitalAdminOverview>(
				`/v2/capital/admin/${book}/overview`,
			);
			setData(overview);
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
		const draft = loadWithdrawalDraft(withdrawDraftStorageKey);
		setWithdrawInvestor(draft?.investorId ?? "");
		setWithdrawAmount(draft?.amount ?? "");
		setWithdrawQuote(draft?.quote ?? null);
		if (draft?.quote) toast("Withdrawal quote restored.", "info");
	}, [book, withdrawDraftStorageKey, toast]);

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
							: "Failed to load Growth of $1 history.",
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

	const runAction = async (
		fn: () => Promise<unknown>,
		successMessage?: string,
		actionKey = "action",
	) => {
		setPendingAction(actionKey);
		setError(null);
		try {
			await fn();
			await load();
			if (successMessage) toast(successMessage, "success");
			return true;
		} catch (err) {
			toast(err instanceof Error ? err.message : "Action failed.", "error");
			return false;
		} finally {
			setPendingAction(null);
		}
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
		if (isFaction) {
			if (!Number.isInteger(factionId) || factionId <= 0) {
				toast("A valid faction ID is required.", "error");
				return;
			}
		} else if (!Number.isInteger(tornId) || tornId <= 0) {
			toast("A valid Torn ID is required.", "error");
			return;
		}
		const contacts = investorContacts
			.map((contact) => {
				const tornId = Number(contact.tornId);
				if (!Number.isInteger(tornId) || tornId <= 0) return null;
				return { tornId };
			})
			.filter(
				(contact): contact is NonNullable<typeof contact> => contact !== null,
			);
		const ok = await runAction(
			() =>
				apiFetch(`/v2/capital/admin/${book}/investors`, {
					method: "POST",
					body: JSON.stringify({
						kind: investorKind,
						...(isFaction ? { factionId } : { tornId }),
						frequency: investorFrequency,
						payoutMode: investorPayoutMode,
						...(contacts.length > 0 ? { contacts } : {}),
					}),
				}),
			"Investor created.",
			"create-investor",
		);
		if (!ok) return;
		setInvestorTornId("");
		setInvestorFactionId("");
		setInvestorContacts([]);
		setInvestorDialogOpen(false);
	};

	const addContactToInvestor = async () => {
		if (!contactInvestor) return;
		const tornId = Number(contactTornId);
		if (!Number.isInteger(tornId) || tornId <= 0) {
			toast("A Torn ID is required.", "error");
			return;
		}
		const ok = await runAction(
			() =>
				apiFetch(
					`/v2/capital/admin/${book}/investors/${contactInvestor}/contacts`,
					{
						method: "POST",
						body: JSON.stringify({ tornId }),
					},
				),
			"Contact added.",
			"add-contact",
		);
		if (!ok) return;
		setContactTornId("");
		setContactDialogOpen(false);
	};

	const removeContact = (contactId: string) => {
		setConfirmDialog({
			title: "Remove contact?",
			description:
				"They will immediately lose access to this investor's portfolio and alerts.",
			confirmLabel: "Remove",
			destructive: true,
			onConfirm: () => {
				void runAction(
					() =>
						apiFetch(`/v2/capital/admin/${book}/contacts/${contactId}`, {
							method: "DELETE",
						}),
					"Contact removed.",
					`remove-contact-${contactId}`,
				);
			},
		});
	};

	const updateInvestorSettings = async (
		investorId: string,
		patch: Partial<{
			frequency: CapitalPayoutFrequency;
			payoutMode: PayoutMode;
		}>,
	) => {
		await runAction(
			() =>
				apiFetch(`/v2/capital/admin/${book}/investors/${investorId}`, {
					method: "PATCH",
					body: JSON.stringify(patch),
				}),
			"Investor settings saved.",
			`update-investor-${investorId}`,
		);
	};

	const createDeposit = async () => {
		if (!depositInvestor || !depositAmount) return;
		const ok = await runAction(
			() =>
				apiFetch(
					`/v2/capital/admin/${book}/investors/${depositInvestor}/deposits`,
					{
						method: "POST",
						body: JSON.stringify({ amount: depositAmount }),
					},
				),
			"Deposit recorded.",
			"create-deposit",
		);
		if (!ok) return;
		setDepositAmount("");
		setDepositDialogOpen(false);
	};

	const requestWithdrawalQuote = async () => {
		if (!withdrawInvestor || !withdrawAmount) return;
		setPendingAction("withdraw-quote");
		setWithdrawQuote(null);
		try {
			const quote = await apiFetch<CapitalWithdrawalQuote>(
				`/v2/capital/admin/${book}/withdrawals/quote`,
				{
					method: "POST",
					body: JSON.stringify({
						investorId: withdrawInvestor,
						amount: withdrawAmount,
					}),
				},
			);
			setWithdrawQuote(quote);
			saveWithdrawalDraft(withdrawDraftStorageKey, {
				investorId: withdrawInvestor,
				amount: withdrawAmount,
				quote,
			});
		} catch (err) {
			toast(err instanceof Error ? err.message : "Quote failed.", "error");
		} finally {
			setPendingAction(null);
		}
	};

	const requestWithdrawal = async () => {
		if (!withdrawQuote || withdrawQuoteExpired) return;
		const ok = await runAction(
			() =>
				apiFetch(`/v2/capital/admin/${book}/withdrawals`, {
					method: "POST",
					body: JSON.stringify({ quoteId: withdrawQuote.quoteId }),
				}),
			"Withdrawal requested.",
			"request-withdrawal",
		);
		if (ok) {
			setWithdrawAmount("");
			setWithdrawQuote(null);
			setWithdrawDialogOpen(false);
			saveWithdrawalDraft(withdrawDraftStorageKey, {
				investorId: withdrawInvestor,
				amount: "",
				quote: null,
			});
		}
	};

	const changeWithdrawal = async (
		request: CapitalWithdrawalView,
		action: "approve" | "reject" | "pay",
	) => {
		const message =
			action === "approve"
				? "Withdrawal approved."
				: action === "reject"
					? "Withdrawal rejected."
					: "Withdrawal marked paid.";
		await runAction(
			() =>
				apiFetch(
					`/v2/capital/admin/${book}/withdrawals/${request.id}/${action}`,
					{ method: "POST", body: "{}" },
				),
			message,
			`withdrawal-${action}-${request.id}`,
		);
	};

	const investors = data?.investors ?? [];
	const closedPositions = data?.closedPositions ?? [];
	const fundSettings = data?.settings;

	// Page 1 comes from the live overview snapshot; older pages are fetched.
	const tradesTotal = data?.recentFillsTotal ?? 0;
	const tradesPageCount = Math.ceil(tradesTotal / CAPITAL_TRADES_PAGE_SIZE);
	const recentTrades =
		tradesPage === 1 ? (data?.recentFills ?? []) : (pagedFills ?? []);

	const summary = data?.summary;
	// Consistent with the book digest: fund value minus active invested
	// principal, excluding distributions.
	const fundProfit = summary
		? Number(summary.aum) - Number(summary.investedCapital)
		: null;
	const cagrHint = `${summary?.daysRunning ?? "—"} days`;
	const calmar = summary ? calmarDisplay(summary) : null;
	const sharpeHint = "Return per unit of risk";
	const calmarHint =
		calmar === null ? "Awaiting a real drawdown" : "CAGR ÷ max drawdown";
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

			{summary ? (
				<>
					<div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_340px] xl:gap-14">
						<div className="min-w-0">
							<div className="flex flex-wrap items-baseline justify-between gap-3">
								<p className="text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
									Portfolio value
								</p>
								<LiveStatus
									asOfIso={summary.asOfIso}
									lastUpdatedAt={lastUpdatedAt}
								/>
							</div>
							<p className="mt-3 font-serif text-[clamp(64px,8vw,112px)] font-normal leading-[0.92] tracking-[-0.055em] tabular-nums">
								{compactMoney(summary.aum)}
							</p>
							<p
								className={`mt-4 flex flex-wrap items-baseline gap-x-2 text-[22px] leading-tight sm:text-[25px] ${
									(summary.sinceInceptionReturnPct ?? 0) >= 0
										? "text-success"
										: "text-destructive"
								}`}
							>
								<span aria-hidden="true" className="font-serif">
									{(summary.sinceInceptionReturnPct ?? 0) >= 0 ? "↗" : "↘"}
								</span>
								<strong className="font-semibold">
									{pct(summary.sinceInceptionReturnPct)}
								</strong>
								<span className="text-muted-foreground">
									unit-price return since first fill
								</span>
							</p>
							<p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">
								Cash plus open positions at market. This is the whole book —
								investor capital, retained fees and distributions are all
								included in the unit price.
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
											showDetails={showDetails}
										/>
									</Suspense>
								)}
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
								<DeskMetric
									label="CAGR"
									value={pct(summary.cagrSinceInceptionPct)}
									hint={cagrHint}
									toneClass={kpiBandTone(
										summary.cagrSinceInceptionPct,
										CAGR_BANDS,
									)}
								/>
								<DeskMetric
									label="Max drawdown"
									value={pct(summary.maxDrawdownPct)}
									hint="Peak to trough"
								/>
								<DeskMetric
									label="Sharpe"
									value={ratio(summary.sharpeSinceInception)}
									hint={sharpeHint}
									toneClass={kpiBandTone(
										summary.sharpeSinceInception,
										SHARPE_BANDS,
									)}
								/>
								<DeskMetric
									label="Calmar"
									value={ratio(calmar)}
									hint={calmarHint}
									toneClass={kpiBandTone(calmar, CALMAR_BANDS)}
								/>
							</div>
							<dl className="mt-5 border-t border-border pt-3 text-[12px]">
								<div
									className="flex items-baseline justify-between gap-3 py-2"
									title="Book value minus active invested principal; excludes distributions"
								>
									<dt className="text-muted-foreground">
										Profit (book − principal)
									</dt>
									<dd
										className={`tabular-nums ${
											(fundProfit ?? 0) >= 0
												? "text-success"
												: "text-destructive"
										}`}
									>
										{money(fundProfit)}
									</dd>
								</div>
								<div className="flex items-baseline justify-between gap-3 py-2">
									<dt className="text-muted-foreground">Available cash</dt>
									<dd className="tabular-nums">{money(summary.cash)}</dd>
								</div>
								<div className="flex items-baseline justify-between gap-3 py-2">
									<dt className="text-muted-foreground">Capital deployed</dt>
									<dd className="tabular-nums">
										{money(summary.positionsValue)}
									</dd>
								</div>
								<div className="flex items-baseline justify-between gap-3 py-2">
									<dt className="text-muted-foreground">Retained fees</dt>
									<dd className="tabular-nums text-success">
										{money(summary.cumulativeFees)}
									</dd>
								</div>
								<div className="flex items-baseline justify-between gap-3 py-2">
									<dt className="text-muted-foreground">Amount invested</dt>
									<dd className="tabular-nums">
										{compactMoney(summary.investedCapital)}
									</dd>
								</div>
								<div className="flex items-baseline justify-between gap-3 py-2">
									<dt className="text-muted-foreground">Distributions</dt>
									<dd className="tabular-nums">
										{compactMoney(summary.cumulativePayouts)}
									</dd>
								</div>
								<div className="flex items-baseline justify-between gap-3 py-2">
									<dt className="text-muted-foreground">Growth of $1</dt>
									<dd className="tabular-nums">
										{money(summary.navPerUnit, 6)}
									</dd>
								</div>
							</dl>
							<div className="mt-4 border-t border-border pt-4 text-xs leading-5 text-muted-foreground">
								<p className="mb-2">
									Profit is book value less active principal; unit-price return
									is a separate measure and not any investor’s personal return.
								</p>
								<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
									Shareable card:{" "}
									<a
										className="font-bold text-primary underline-offset-2 hover:underline"
										href={`${cardOrigin}/card.png`}
										target="_blank"
										rel="noreferrer"
									>
										PNG
									</a>{" "}
									·{" "}
									<a
										className="font-bold text-primary underline-offset-2 hover:underline"
										href={`${cardOrigin}/card.svg`}
										target="_blank"
										rel="noreferrer"
									>
										SVG
									</a>
								</div>
							</div>
						</aside>
					</div>
				</>
			) : null}

			<div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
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
										loading={pendingAction === `pay-payout-${payout.id}`}
										onClick={() =>
											setConfirmDialog({
												title: "Mark payout paid?",
												description: `${payout.investorName}'s ${compactMoney(payout.netAmount)} net payout. Only do this after the in-game transfer; it cannot be undone.`,
												confirmLabel: "Mark paid",
												onConfirm: () => {
													void runAction(
														() =>
															apiFetch(
																`/v2/capital/admin/${book}/payouts/pay`,
																{
																	method: "POST",
																	body: JSON.stringify({
																		obligationId: payout.id,
																	}),
																},
															),
														"Payout marked paid.",
														`pay-payout-${payout.id}`,
													);
												},
											})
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
					actions={
						<Button size="sm" onClick={() => setWithdrawDialogOpen(true)}>
							<Plus className="size-4" />{" "}
							{withdrawQuote && !withdrawQuoteExpired
								? "Review quote"
								: "Request withdrawal"}
						</Button>
					}
				>
					{data?.withdrawalsPending.length ? (
						<div className="space-y-2">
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
											{withdrawalStatusLabel(request.status)}
										</p>
									</div>
									<div className="flex flex-wrap gap-2">
										{request.status === "requested" ||
										request.status === "quoted" ? (
											<Button
												variant="outline"
												disabled={busy}
												loading={
													pendingAction === `withdrawal-approve-${request.id}`
												}
												onClick={() =>
													void changeWithdrawal(request, "approve")
												}
											>
												Approve
											</Button>
										) : (
											<Button
												disabled={busy}
												loading={
													pendingAction === `withdrawal-pay-${request.id}`
												}
												onClick={() =>
													setConfirmDialog({
														title: "Mark withdrawal paid?",
														description: `${request.investorName}'s ${compactMoney(request.netAmount)} net withdrawal. Only do this after the in-game transfer; it cannot be undone.`,
														confirmLabel: "Mark paid",
														onConfirm: () =>
															void changeWithdrawal(request, "pay"),
													})
												}
											>
												Mark paid
											</Button>
										)}
										<Button
											variant="ghost"
											disabled={busy}
											loading={
												pendingAction === `withdrawal-reject-${request.id}`
											}
											onClick={() =>
												setConfirmDialog({
													title: "Reject withdrawal?",
													description: `${request.investorName}'s ${compactMoney(request.netAmount)} net withdrawal request will be closed.`,
													confirmLabel: "Reject",
													destructive: true,
													onConfirm: () =>
														void changeWithdrawal(request, "reject"),
												})
											}
										>
											Reject
										</Button>
									</div>
								</div>
							))}
						</div>
					) : (
						<EmptyState title="No withdrawals pending" />
					)}
				</SectionCard>
			</div>

			<div className="mt-4">
				<SectionCard
					title="Investor contacts"
					description="Anyone added to an investor can manage it and request everything. They can turn their own daily digest off in Portfolio."
					actions={
						<Button
							size="sm"
							variant="outline"
							onClick={() => setContactDialogOpen(true)}
						>
							<Plus className="size-4" /> Add contact
						</Button>
					}
				>
					<div className="space-y-3">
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
													</span>
													<Button
														variant="ghost"
														size="icon"
														className="size-6"
														aria-label="Remove contact"
														onClick={() => removeContact(contact.id)}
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

			<div className="mt-4">
				<SectionCard
					title="Investors"
					description="Cadence is one setting per investor. New lots follow it immediately; existing lots finish their current payout period at their recorded cadence, then switch."
					actions={
						<div className="flex flex-wrap items-center gap-2">
							<Button size="sm" onClick={() => setInvestorDialogOpen(true)}>
								<Plus className="size-4" /> Add investor
							</Button>
							<Button
								size="sm"
								variant="outline"
								onClick={() => setDepositDialogOpen(true)}
								disabled={!investors.length}
							>
								<Plus className="size-4" /> Record deposit
							</Button>
						</div>
					}
				>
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
										<div className="flex items-center justify-between gap-3 text-xs">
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
										<div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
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
												<TableCell className="tabular text-xs">
													{compactMoney(row.principal)}
												</TableCell>
												<TableCell className="tabular text-xs">
													{compactMoney(row.currentValue)}
												</TableCell>
												<TableCell
													className={
														Number(row.totalProfit) >= 0
															? "tabular text-xs text-success"
															: "tabular text-xs text-destructive"
													}
												>
													{compactMoney(row.totalProfit)}
												</TableCell>
												<TableCell className="tabular text-xs">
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
					description="Sorted by closest to the adaptive z-score exit (percent move from the current price) first. Select a position for its unrealized P/L since entry, with the frozen hard stop and the adaptive z-score exit (rolling 20-day mean and volatility). Minute, hourly and daily views all cover the full holding period; Details adds trend, drawdown and exit-distance metrics."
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
												<div className="flex items-center justify-between gap-3 text-xs">
													<span className="tabular text-muted-foreground">
														@ {money(position.averageCost)} ·{" "}
														{compactMoney(position.marketValue)}
														{position.holdingDays !== null
															? ` · ${position.holdingDays}d held`
															: ""}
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
												{position.zExitPrice &&
												position.zExitDistancePct !== null ? (
													<div className="tabular flex items-center justify-between gap-3 text-xs text-muted-foreground">
														<span>Z-exit {money(position.zExitPrice)}</span>
														<span className="text-warning">
															{zExitDistanceLabel(position.zExitDistancePct)}
														</span>
													</div>
												) : null}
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
											<TableHead>Days held</TableHead>
											<TableHead>Avg cost</TableHead>
											<TableHead>Price</TableHead>
											<TableHead>Value</TableHead>
											<TableHead>Unrealized</TableHead>
											<TableHead>Weight</TableHead>
											<TableHead title="Sorted closest to the adaptive z-score exit first.">
												Z-exit
											</TableHead>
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
															<span className="tabular text-xs text-muted-foreground">
																{position.acronym}
															</span>{" "}
															{position.stockName}
														</TableCell>
														<TableCell className="tabular text-xs">
															{position.holdingDays !== null
																? `${position.holdingDays}d`
																: "—"}
														</TableCell>
														<TableCell className="tabular text-xs">
															{money(position.averageCost)}
														</TableCell>
														<TableCell className="tabular text-xs">
															{money(position.price)}
														</TableCell>
														<TableCell className="tabular text-xs">
															{compactMoney(position.marketValue)}
														</TableCell>
														<TableCell
															className={
																Number(position.unrealizedPnl) >= 0
																	? "tabular text-xs text-success"
																	: "tabular text-xs text-destructive"
															}
														>
															<span className="block">
																{compactMoney(position.unrealizedPnl)}
															</span>
															{position.unrealizedPnlPct !== null ? (
																<span className="block text-xs">
																	{pct(position.unrealizedPnlPct)}
																</span>
															) : null}
														</TableCell>
														<TableCell className="tabular text-xs">
															{pct(position.weightPct, 1)}
														</TableCell>
														<TableCell className="tabular text-xs">
															{position.zExitPrice ? (
																<>
																	<span className="block">
																		{money(position.zExitPrice)}
																	</span>
																	{position.zExitDistancePct !== null ? (
																		<span
																			className="block text-xs text-warning"
																			title="Percent move from the current price to the adaptive z-score exit; closest first."
																		>
																			{zExitDistanceLabel(
																				position.zExitDistancePct,
																			)}
																		</span>
																	) : null}
																</>
															) : (
																"—"
															)}
														</TableCell>
													</TableRow>
													{expanded ? (
														<TableRow>
															<TableCell colSpan={8}>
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
					title="Closed positions"
					description="Completed trades with realized P/L, newest first."
				>
					{closedPositions.length ? (
						<>
							<ul className="divide-y divide-border/30 sm:hidden">
								{closedPositions.map((position) => (
									<li
										key={`${position.stockId}:${position.closedAtIso}`}
										className="flex flex-col gap-2 px-2 py-3"
									>
										<div className="flex items-start justify-between gap-3">
											<div className="flex min-w-0 items-center gap-2">
												<span className="tabular shrink-0 text-xs font-medium">
													{position.acronym}
												</span>
												<span className="min-w-0 break-words text-xs text-muted-foreground">
													{position.name}
												</span>
											</div>
											<span
												className={`tabular shrink-0 text-xs ${(position.realizedPct ?? 0) >= 0 ? "text-success" : "text-destructive"}`}
											>
												{pct(position.realizedPct)}
											</span>
										</div>
										<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
											<span className="tabular">
												{tctDate(position.openedAtIso)} →{" "}
												{tctDate(position.closedAtIso)} · {position.holdingDays}
												d
											</span>
											<span className="break-words">
												{exitReasonLabel(position.exitReason)}
											</span>
										</div>
										<div className="tabular text-xs">
											<span className="text-muted-foreground">
												Realized P/L{" "}
											</span>
											<span
												className={
													Number(position.realizedPnl) >= 0
														? "text-success"
														: "text-destructive"
												}
											>
												{compactMoney(position.realizedPnl)}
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
											<TableHead>Realized P/L</TableHead>
											<TableHead>Return</TableHead>
											<TableHead>Exit</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{closedPositions.map((position) => (
											<TableRow
												key={`${position.stockId}:${position.closedAtIso}`}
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
													className={`tabular text-xs ${Number(position.realizedPnl) >= 0 ? "text-success" : "text-destructive"}`}
												>
													{compactMoney(position.realizedPnl)}
												</TableCell>
												<TableCell
													className={`tabular text-xs ${(position.realizedPct ?? 0) >= 0 ? "text-success" : "text-destructive"}`}
												>
													{pct(position.realizedPct)}
												</TableCell>
												<TableCell className="text-xs text-muted-foreground">
													{exitReasonLabel(position.exitReason)}
												</TableCell>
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
											<span className="shrink-0 text-xs text-muted-foreground">
												{tctDate(trade.occurredAtIso)}
											</span>
										</div>
										<div className="flex items-center justify-between gap-3 text-xs">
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
												<TableCell className="tabular text-xs">
													{trade.shares.toLocaleString()}
												</TableCell>
												<TableCell className="tabular text-xs">
													{money(trade.price)}
												</TableCell>
												<TableCell className="tabular text-xs">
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

			{fundSettings ? (
				<div className="mt-4">
					<SectionCard
						title="How the fund works"
						description="Only profit that is paid out attracts a fee."
					>
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
							{[
								{ label: "Daily payout", bps: fundSettings.feeRateDailyBps },
								{ label: "Weekly payout", bps: fundSettings.feeRateWeeklyBps },
								{
									label: "Monthly payout",
									bps: fundSettings.feeRateMonthlyBps,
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
			<Dialog open={investorDialogOpen} onOpenChange={setInvestorDialogOpen}>
				<DialogContent className="sm:max-w-xl">
					<DialogHeader>
						<DialogTitle>Create investor</DialogTitle>
						<DialogDescription>
							Live users need a Torn ID; factions need a faction ID. Cadence and
							profit handling are investor settings; every later deposit
							inherits them.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-3">
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
									<Label className="text-xs text-muted-foreground">
										Cadence
									</Label>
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
												<SelectItem
													key={frequency.value}
													value={frequency.value}
												>
													{frequency.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<div className="space-y-1">
									<Label className="text-xs text-muted-foreground">
										Profit
									</Label>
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
							<div className="rounded-lg border border-border/60 p-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div>
										<p className="text-xs font-medium">Admins with access</p>
										<p className="text-xs text-muted-foreground">
											Each user sees this faction portfolio. Admins can invest
											and withdraw; viewers can only read.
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
												className="flex items-center gap-2 rounded-md border border-border/40 p-2"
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
												<Button
													variant="ghost"
													size="icon"
													aria-label="Remove user"
													onClick={() =>
														setInvestorContacts((current) =>
															current.filter(
																(_, rowIndex) => rowIndex !== index,
															),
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
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="outline">Cancel</Button>
						</DialogClose>
						<Button
							onClick={() => void createInvestor()}
							loading={pendingAction === "create-investor"}
							disabled={
								busy ||
								(investorKind === "faction"
									? Number(investorFactionId) <= 0
									: Number(investorTornId) <= 0)
							}
						>
							<Save className="size-4" /> Create
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog open={depositDialogOpen} onOpenChange={setDepositDialogOpen}>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>Record a deposit</DialogTitle>
						<DialogDescription>
							Only the amount is entered here. Cadence and profit handling come
							from the investor's settings. A new investor's first deposit must
							be at least 1,000,000,000; later deposits can be any positive
							amount.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-3">
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">Investor</Label>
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
						</div>
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">Amount</Label>
							<NumberInput
								placeholder="Amount"
								value={depositAmount}
								onValueChange={setDepositAmount}
							/>
						</div>
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="outline">Cancel</Button>
						</DialogClose>
						<Button
							onClick={() => void createDeposit()}
							loading={pendingAction === "create-deposit"}
							disabled={busy || !depositInvestor || !depositAmount}
						>
							Record deposit
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog open={contactDialogOpen} onOpenChange={setContactDialogOpen}>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>Add investor contact</DialogTitle>
						<DialogDescription>
							Anyone added to an investor can manage it and request everything.
							They can turn their own daily digest off in Portfolio.
						</DialogDescription>
					</DialogHeader>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="outline">Cancel</Button>
						</DialogClose>
						<Button
							onClick={() => void addContactToInvestor()}
							loading={pendingAction === "add-contact"}
							disabled={busy || !contactInvestor || Number(contactTornId) <= 0}
						>
							<Plus className="size-4" /> Add contact
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog open={withdrawDialogOpen} onOpenChange={setWithdrawDialogOpen}>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>Request withdrawal</DialogTitle>
						<DialogDescription>
							A quote locks the fees and net amount for 15 minutes. Nothing is
							submitted until you request the withdrawal.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-3">
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
							<div className="space-y-1">
								<Label className="text-xs text-muted-foreground">
									Investor
								</Label>
								<Select
									value={withdrawInvestor || undefined}
									onValueChange={(value) => {
										setWithdrawInvestor(value);
										setWithdrawQuote(null);
										saveWithdrawalDraft(withdrawDraftStorageKey, {
											investorId: value,
											amount: withdrawAmount,
											quote: null,
										});
									}}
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
							</div>
							<div className="space-y-1">
								<Label className="text-xs text-muted-foreground">Amount</Label>
								<NumberInput
									placeholder="Amount"
									value={withdrawAmount}
									onValueChange={(value) => {
										setWithdrawAmount(value);
										setWithdrawQuote(null);
										saveWithdrawalDraft(withdrawDraftStorageKey, {
											investorId: withdrawInvestor,
											amount: value,
											quote: null,
										});
									}}
								/>
							</div>
						</div>
						{withdrawQuote ? (
							<div className="space-y-2">
								<WithdrawalQuoteDetails
									quote={withdrawQuote}
									remainingSeconds={withdrawQuoteRemaining}
								/>
								<Button
									className="w-full"
									onClick={() => void requestWithdrawal()}
									loading={pendingAction === "request-withdrawal"}
									disabled={busy || withdrawQuoteExpired}
								>
									Request withdrawal
								</Button>
							</div>
						) : null}
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="outline">Close</Button>
						</DialogClose>
						{withdrawQuote && !withdrawQuoteExpired ? null : (
							<Button
								variant="secondary"
								onClick={() => void requestWithdrawalQuote()}
								loading={pendingAction === "withdraw-quote"}
								disabled={busy || !withdrawInvestor || !withdrawAmount}
							>
								{withdrawQuote ? "Get new quote" : "Get quote"}
							</Button>
						)}
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={confirmDialog !== null}
				onOpenChange={(open) => {
					if (!open) setConfirmDialog(null);
				}}
				title={confirmDialog?.title ?? ""}
				description={confirmDialog?.description ?? ""}
				confirmLabel={confirmDialog?.confirmLabel}
				destructive={confirmDialog?.destructive}
				busy={busy}
				onConfirm={() => {
					const action = confirmDialog?.onConfirm;
					setConfirmDialog(null);
					action?.();
				}}
			/>
		</>
	);
}
