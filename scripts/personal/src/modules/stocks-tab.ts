import {
	CAPITAL_CALMAR_MIN_DRAWDOWN_PCT,
	CAPITAL_SHORT_TRACK_DAYS,
} from "../../../../packages/schemas/src/capital";
import { apiClient, ApiError } from "../api";
import {
	escapeHtml,
	formatCompactNumber,
	formatDecimal,
	formatMoney,
	formatNumber,
	formatPercent,
	formatTimestamp,
	POLLING_CONFIG,
	STORAGE_KEYS,
} from "../config";
import {
	bestBbOption,
	fundComparison,
	type RankedAllocationOption,
	rankStockAllocations,
} from "../lib/stock-allocation";
import type {
	CapitalPublicOverview,
	StockBenefit,
	StockBlock,
	StockHolding,
	StockPortfolioResponse,
	StockTerm,
} from "../types";
import { renderLineChart } from "../ui/chart-core";

declare function GM_getValue<T>(key: string, defaultValue?: T): T;
declare function GM_setValue<T>(key: string, value: T): void;

/**
 * The Stocks tab: what the portfolio is worth, what it has paid out, and which
 * block is worth buying next.
 *
 * THE FOUR NUMBERS, AND WHY THEY ARE SEPARATE
 *
 * 1. INVESTED (TERM) is cash spent on buys since the position was last opened —
 *    the denominator of ROI, not what the position is worth today.
 *
 * 2. DIVIDEND INCOME is flat money actually received: cash dividends, plus items
 *    and points at their market price. It deliberately excludes share-price
 *    movement, so "profit gained from stocks" reads as income, not as a paper
 *    gain the account has not banked.
 *
 * 3. MARKET VALUE and its unrealised movement are the paper side: what the shares
 *    would fetch today against what they cost.
 *
 * 4. TERM ROI is the total return — income, realised sales and market movement —
 *    over invested, and it is claimed ONLY for positions that can earn: one
 *    complete benefit block, a payout with a dollar figure, and a known cost
 *    basis. A passive block and a holding below its block size accrue nothing, so
 *    a "ROI" for them would describe a return the stock never made; they show a
 *    dash and the reason instead.
 *
 * A DASH IS AN ANSWER
 *
 * Stock benefits pay in money, items, energy, nerve, happiness, points, ammo
 * packs, random properties, or nothing at all. Money, items and points have a
 * market price; the rest do not, and they show a dash plus the reason rather than
 * a zero that would read as "this stock pays nothing".
 *
 * INCREMENTS ARE CUMULATIVE
 *
 * Every increment costs twice the last ON TOP of it, so block three of a stock
 * needs 4× the first block's shares on top of the 3× already held. The block table
 * lists the block being worked toward — and the next couple after it — and ranks
 * them by the return on the cash still outstanding, so a block that is 90% bought
 * outranks a marginally better block that has not been started.
 */

type HoldingSortKey = "value" | "income" | "unrealized" | "roi" | "term";
type BlockFilter = "all" | "active" | "passive" | "buyable" | "held";
type BlockSortKey = "next" | "yield" | "pays" | "cost" | "progress" | "shares";
type StockView = "income" | "fund" | "compare";
/** Which yield the block table's minimum threshold is measured against. */
type YieldBasis = "block" | "next";

/** A block row plus the one thing the payload leaves to the reader: is it next? */
interface BlockRow extends StockBlock {
	/** The increment a purchase would advance right now: the next unbought block. */
	actionable: boolean;
}

const HOLDING_SORT_KEYS: readonly HoldingSortKey[] = [
	"value",
	"income",
	"unrealized",
	"roi",
	"term",
];

const BLOCK_SORT_KEYS: readonly BlockSortKey[] = [
	"next",
	"yield",
	"pays",
	"cost",
	"progress",
	"shares",
];

const BLOCK_FILTERS: readonly BlockFilter[] = [
	"all",
	"active",
	"passive",
	"buyable",
	"held",
];

const PAGE_SIZES: readonly number[] = [10, 25, 50];

const STOCK_VIEWS: readonly StockView[] = ["income", "fund", "compare"];

const STOCK_VIEW_LABELS: Record<StockView, { label: string; hint: string }> = {
	income: { label: "BB income", hint: "Personal benefit blocks" },
	fund: { label: "Blasted Stocks", hint: "Managed fund" },
	compare: { label: "Compare", hint: "Which buy next?" },
};

const RESOURCE_LABELS: Record<string, string> = {
	energy: "energy",
	nerve: "nerve",
	happy: "happiness",
	points: "points",
};

const BENEFIT_KIND_LABELS: Record<string, string> = {
	cash: "Cash",
	item: "Item",
	resource: "Resource",
	ammo: "Ammo pack",
	property: "Property",
	passive: "Passive",
};

const FILTER_LABELS: Record<BlockFilter, string> = {
	all: "All",
	active: "Active",
	passive: "Passive",
	buyable: "Buyable",
	held: "Held",
};

/** A compact, human label for what one payout is, e.g. "100 energy". */
export function formatBenefitLabel(benefit: StockBenefit): string {
	const { valuation } = benefit;
	if (valuation.kind === "cash" && valuation.cashPerCycle) {
		return formatMoney(valuation.cashPerCycle);
	}
	if (valuation.kind === "resource" && valuation.resourceUnit) {
		return `${formatNumber(valuation.resourceQuantity ?? 0)} ${RESOURCE_LABELS[valuation.resourceUnit] ?? valuation.resourceUnit}`;
	}
	if (valuation.kind === "item" && valuation.itemName) {
		return `${formatNumber(valuation.itemQuantity ?? 1)}× ${valuation.itemName}`;
	}
	return benefit.description;
}

/** A dash with the reason attached, so an unknown figure is never read as zero. */
function dash(reason: string | undefined): string {
	const title = reason ? ` title="${escapeHtml(reason)}"` : "";
	return `<span class="stock-dash"${title}>—</span>`;
}

/**
 * Whether a cached payload is one this build can render.
 *
 * The stock payload changed shape when income was split from ROI and the flat
 * catalogue became per-increment blocks, so a payload from the previous build has
 * to be recognised and thrown away rather than rendered.
 */
function isCurrentShape(portfolio: StockPortfolioResponse): boolean {
	return (
		Array.isArray(portfolio.blocks) &&
		typeof portfolio.totals?.income === "number" &&
		Array.isArray(portfolio.holdings)
	);
}

/** Whether a cached public fund snapshot has the fields this build renders. */
function isCurrentFundShape(
	overview: CapitalPublicOverview | null,
): overview is CapitalPublicOverview {
	return Boolean(
		overview &&
		overview.success &&
		overview.summary &&
		typeof overview.summary.navPerUnit === "string" &&
		Array.isArray(overview.performance) &&
		Array.isArray(overview.closedPositions) &&
		Array.isArray(overview.feeSchedule),
	);
}

function numeric(value: number | string | null | undefined): number | null {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

/** A plain percentage with no forced plus sign (for drawdowns and fees). */
function plainPercent(value: number | null, decimals = 2): string {
	return value === null ? "—" : `${formatDecimal(value, decimals)}%`;
}

function humanExitReason(reason: string | null): string {
	if (!reason) return "—";
	return reason
		.replace(/_/g, " ")
		.replace(/\b\w/g, (character) => character.toUpperCase());
}

/** Groups block rows by stock, so "the next unbought increment" can be found. */
function markActionable(blocks: readonly StockBlock[]): BlockRow[] {
	const seenNext = new Set<number>();
	return blocks.map((block) => {
		const actionable = !block.held && !seenNext.has(block.stockId);
		if (actionable) seenNext.add(block.stockId);
		return { ...block, actionable };
	});
}

export class StocksTab {
	private container: HTMLElement;
	private portfolio: StockPortfolioResponse | null = null;
	private holdingLedger: string | null = null;
	private onOpenSettings: () => void;
	private sortKey: HoldingSortKey = "value";
	private filter: BlockFilter = "all";
	private blockSort: BlockSortKey = "next";
	private page = 1;
	private pageSize = 10;
	/** Yield floor for the block table, in percent. 0 hides nothing. */
	private minYield = 0;
	/** The threshold input's raw text, so a half-typed "12." is not reformatted. */
	private minYieldRaw = "";
	private yieldBasis: YieldBasis = "block";
	/** Set when a re-render was triggered by the yield input, to put the caret back. */
	private restoreYieldFocus = false;
	private expanded = new Set<number>();
	private syncing = false;
	private lastFetchedAt = 0;
	private errorMessage: string | null = null;
	private view: StockView = "income";
	private fundOverview: CapitalPublicOverview | null = null;
	private fundError: string | null = null;

	constructor(container: HTMLElement, onOpenSettings: () => void) {
		this.container = container;
		this.onOpenSettings = onOpenSettings;

		// Values written by older builds are migrated rather than trusted: "profit"
		// and "dividends" no longer exist as columns, and the old "unowned" filter
		// meant something different before increments were modelled.
		const storedSort = GM_getValue<string>(STORAGE_KEYS.stockSort, "value");
		this.sortKey = HOLDING_SORT_KEYS.includes(storedSort as HoldingSortKey)
			? (storedSort as HoldingSortKey)
			: storedSort === "dividends"
				? "income"
				: "value";
		const storedFilter = GM_getValue<string>(STORAGE_KEYS.stockFilter, "all");
		this.filter = BLOCK_FILTERS.includes(storedFilter as BlockFilter)
			? (storedFilter as BlockFilter)
			: "all";
		const storedPageSize = GM_getValue<number>(STORAGE_KEYS.stockPageSize, 10);
		this.pageSize = PAGE_SIZES.includes(storedPageSize) ? storedPageSize : 10;
		const storedBlockSort = GM_getValue<string>(
			STORAGE_KEYS.stockBlockSort,
			"next",
		);
		this.blockSort = BLOCK_SORT_KEYS.includes(storedBlockSort as BlockSortKey)
			? (storedBlockSort as BlockSortKey)
			: "next";

		const storedMinYield = GM_getValue<number>(STORAGE_KEYS.stockMinYield, 0);
		this.minYield =
			Number.isFinite(storedMinYield) && storedMinYield > 0
				? storedMinYield
				: 0;
		this.minYieldRaw = this.minYield > 0 ? String(this.minYield) : "";
		this.yieldBasis =
			GM_getValue<string>(STORAGE_KEYS.stockYieldBasis, "block") === "next"
				? "next"
				: "block";
		const storedView = GM_getValue<string>(STORAGE_KEYS.stockView, "income");
		this.view = STOCK_VIEWS.includes(storedView as StockView)
			? (storedView as StockView)
			: "income";
	}

	public async init(): Promise<void> {
		const cached = apiClient.getCachedStockPortfolio();
		// A payload cached by an older build (catalogue rows and reader-supplied
		// resource rates) has none of the fields this tab now renders, so it is
		// discarded rather than painted as a wall of blanks until the fetch lands.
		this.portfolio = cached && isCurrentShape(cached) ? cached : null;
		const cachedFund = apiClient.getCachedBlastedStocksOverview();
		this.fundOverview = isCurrentFundShape(cachedFund) ? cachedFund : null;
		this.render();
		await this.refresh(true);
	}

	/** Loads only the public fund snapshot, leaving a cached copy visible on error. */
	private async fetchFundOverview(): Promise<void> {
		try {
			const overview = await apiClient.getBlastedStocksOverview();
			if (!isCurrentFundShape(overview)) {
				throw new Error("Blasted Stocks returned an unexpected payload.");
			}
			this.fundOverview = overview;
			this.fundError = null;
		} catch (err) {
			this.fundError =
				err instanceof Error ? err.message : "Could not load Blasted Stocks.";
		}
	}

	/**
	 * Refreshes the portfolio, at most once every 45 seconds unless forced.
	 *
	 * The drawer polls its active tab every 15s, and this endpoint replays the
	 * whole personal log to rebuild cost bases; re-running it every poll would be
	 * four times the work for a figure that moves when a dividend lands, not when
	 * a second passes.
	 */
	public async refresh(force = false): Promise<void> {
		if (
			!force &&
			Date.now() - this.lastFetchedAt <
				POLLING_CONFIG.STOCK_PORTFOLIO_MIN_INTERVAL_MS
		) {
			return;
		}
		try {
			// The public fund call must not be able to take the personal portfolio
			// down with it: it catches internally and only sets fundError.
			const fundPromise = this.fetchFundOverview();
			const [portfolio, state] = await Promise.all([
				apiClient.getStockPortfolio(),
				apiClient.getStocksLedgerState().catch(() => null),
			]);
			this.portfolio = portfolio;
			this.holdingLedger = state
				? `${formatNumber(state.totalIndexedLogs)} dividends indexed`
				: null;
			this.errorMessage = null;
			await fundPromise;
			this.lastFetchedAt = Date.now();
			this.render();
		} catch (err) {
			this.renderError(err);
		}
	}

	/** Retry only the public fund request after it failed or returned no stats. */
	private async refreshFund(): Promise<void> {
		await this.fetchFundOverview();
		this.render();
	}

	/** Pulls the live position and prices from Torn (explicit user action). */
	private async sync(): Promise<void> {
		if (this.syncing) return;
		this.syncing = true;
		this.render();
		try {
			this.portfolio = await apiClient.syncStockPortfolio();
			this.errorMessage = null;
			this.lastFetchedAt = Date.now();
		} catch (err) {
			this.errorMessage = err instanceof Error ? err.message : "Sync failed.";
		} finally {
			this.syncing = false;
			this.render();
		}
	}

	private renderError(err: unknown): void {
		const unauthorized = err instanceof ApiError && err.isUnauthorized;
		this.errorMessage = err instanceof Error ? err.message : String(err);
		this.container.innerHTML = `
			<div class="kpi-card" style="border-color: #ef4444; background: rgba(239, 68, 68, 0.1);">
				<div class="kpi-label" style="color: #f87171;">Connection Alert</div>
				<div style="font-size: 13px; color: #fca5a5; margin: 6px 0;">${escapeHtml(this.errorMessage)}</div>
				${
					unauthorized
						? `<button id="btn-stocks-settings" class="btn-primary" style="margin-top: 8px; width: fit-content;">Configure API Key in Settings</button>`
						: `<button id="btn-stocks-retry" class="btn-primary" style="margin-top: 8px; width: fit-content;">Retry</button>`
				}
			</div>
		`;

		this.container
			.querySelector("#btn-stocks-settings")
			?.addEventListener("click", () => this.onOpenSettings());
		this.container
			.querySelector("#btn-stocks-retry")
			?.addEventListener("click", () => {
				void this.refresh(true);
			});
	}

	public render(): void {
		const portfolio = this.portfolio;
		if (!portfolio) {
			this.container.innerHTML = `
				<div style="padding: 40px 0; text-align: center; color: #94a3b8; font-family: monospace; font-size: 13px;">
					Loading stock portfolio…
				</div>
			`;
			return;
		}

		const viewBody =
			this.view === "fund"
				? this.renderFundView()
				: this.view === "compare"
					? this.renderCompareView(portfolio)
					: this.renderIncomeView(portfolio);

		this.container.innerHTML = `
			${this.renderViewNav()}
			${viewBody}
		`;

		this.bindEvents();
		if (this.view === "fund") this.paintFundChart();
		this.restoreYieldFocusIfNeeded();
	}

	/** The existing personal portfolio view, unchanged behind its own sub-tab. */
	private renderIncomeView(portfolio: StockPortfolioResponse): string {
		return `
			${this.renderToolbar(portfolio)}
			${this.renderKpis(portfolio)}
			${this.renderHoldings(portfolio)}
			${this.renderBlocks(portfolio)}
			${this.renderWarnings(portfolio)}
		`;
	}

	/** Switches between the personal income book, the fund, and their comparison. */
	private renderViewNav(): string {
		return `
			<div class="stock-view-nav" role="group" aria-label="Stock strategy views">
				${STOCK_VIEWS.map((view) => {
					const { label, hint } = STOCK_VIEW_LABELS[view];
					return `
						<button
							type="button"
							class="stock-view-tab ${this.view === view ? "active" : ""}"
							data-stock-view="${view}"
							aria-pressed="${this.view === view}"
						>
							<span class="stock-view-label">${escapeHtml(label)}</span>
							<span class="stock-view-hint">${escapeHtml(hint)}</span>
						</button>
					`;
				}).join("")}
			</div>
		`;
	}

	private renderViewToolbar(title: string, subtitle: string): string {
		return `
			<div class="stock-toolbar">
				<div class="stock-toolbar-meta">
					<div class="stock-toolbar-title">${escapeHtml(title)}</div>
					<div class="stock-toolbar-sub">${subtitle}</div>
				</div>
				<div class="stock-toolbar-actions">
					<a
						class="btn-paginator stock-external-link"
						href="https://stocks.blasted-labs.tech"
						target="_blank"
						rel="noopener noreferrer"
					>Open fund ↗</a>
					<button id="btn-stocks-refresh" type="button" class="btn-primary btn-stocks-sync">Refresh</button>
				</div>
			</div>
		`;
	}

	/** A failed refresh is non-fatal: keep showing the last fund snapshot. */
	private renderFundNotice(): string {
		if (!this.fundError || !this.fundOverview) return "";
		return `
			<div class="stock-fund-notice" role="status">
				Could not refresh Blasted Stocks: ${escapeHtml(this.fundError)}
				Showing the last cached snapshot.
			</div>
		`;
	}

	// ── Blasted Stocks ───────────────────────────────────────────────────────

	private renderFundStat(
		label: string,
		value: string,
		sub: string,
		tone: string,
		help: string,
	): string {
		return `
			<div class="kpi-card" title="${escapeHtml(help)}">
				<div class="kpi-label">${escapeHtml(label)}</div>
				<div class="kpi-value ${tone}">${escapeHtml(value)}</div>
				<div class="kpi-sub">${escapeHtml(sub)}</div>
			</div>
		`;
	}

	private renderFundView(): string {
		const overview = this.fundOverview;
		const daysAge = overview
			? `live public stats · updated ${this.ageLabel(overview.summary.asOfIso)}`
			: "live public stats";
		const toolbar = this.renderViewToolbar(
			"Blasted Stocks",
			`Managed stock trading fund · ${escapeHtml(daysAge)}`,
		);

		if (!overview) {
			return `
				${toolbar}
				<div class="kpi-card stock-fund-empty">
					<div class="kpi-label">Fund stats unavailable</div>
					<div class="stock-fund-empty-copy">
						${escapeHtml(this.fundError ?? "The public fund snapshot has not loaded yet.")}
					</div>
					<button id="btn-fund-retry" type="button" class="btn-primary">Retry Blasted Stocks</button>
				</div>
			`;
		}

		const summary = overview.summary;
		const comparison = fundComparison(overview);
		const days = comparison.daysRunning;
		const nav = numeric(summary.navPerUnit);
		const sinceInception = numeric(summary.sinceInceptionReturnPct);
		const cagr = comparison.annualReturnPct;
		const maxDrawdown = numeric(summary.maxDrawdownPct);
		const sharpe = numeric(summary.sharpeSinceInception);
		const calmar =
			maxDrawdown !== null && maxDrawdown >= CAPITAL_CALMAR_MIN_DRAWDOWN_PCT
				? numeric(summary.calmarSinceInception)
				: null;
		const daysText =
			days === null
				? "track record unknown"
				: `${formatNumber(days)} day${days === 1 ? "" : "s"} running`;
		const shortHint =
			comparison.shortTrackRecord && days !== null
				? `Short track record · ${days} days`
				: days === null
					? "Track record unknown"
					: `Indicative · ${days} days`;
		const fees = overview.feeSchedule
			.map((fee) => `${fee.label} ${formatDecimal(fee.feeBps / 100, 2)}%`)
			.join(" · ");

		return `
			${toolbar}
			${this.renderFundNotice()}
			${
				comparison.shortTrackRecord
					? `<div class="stock-fund-warning" role="note">
						<strong>Short track record · ${escapeHtml(String(days ?? "unknown"))} days.</strong>
						Annualised fund figures are shown from day one, but a small sample can
						flatter them. Treat this comparison as provisional until
						${CAPITAL_SHORT_TRACK_DAYS} days.
					</div>`
					: ""
			}
			<div class="kpi-grid kpi-grid-stocks">
				${this.renderFundStat(
					"Unit price",
					nav === null ? "—" : `$${nav.toFixed(6)}`,
					`Started at $1.00 · ${daysText}`,
					"val-blue",
					"One unit's share of the fund's net assets. It starts at $1.00; deposits and withdrawals issue or redeem units at this price, so only profit or loss moves it.",
				)}
				${this.renderFundStat(
					"Unit price return",
					sinceInception === null ? "—" : formatPercent(sinceInception),
					"Since inception",
					sinceInception === null
						? ""
						: sinceInception >= 0
							? "val-green"
							: "profit-neg",
					"How much one unit has gained or lost since the fund started at $1.00. Cash paid out to investors is not included by this measure.",
				)}
				${this.renderFundStat(
					"CAGR",
					cagr === null ? "—" : formatPercent(cagr),
					shortHint,
					cagr === null ? "" : cagr >= 0 ? "val-green" : "profit-neg",
					"Compound annual growth rate of the unit price: the steady yearly rate that would turn $1.00 into today's unit price. It excludes cash distributions.",
				)}
				${this.renderFundStat(
					"Max drawdown",
					plainPercent(maxDrawdown),
					"Peak to trough · lower is better",
					"",
					"The worst fall from a running high to a later low in unit price. Smaller is better; deposits and withdrawals cannot create or hide it.",
				)}
				${this.renderFundStat(
					"Sharpe",
					sharpe === null ? "—" : formatDecimal(sharpe, 2),
					shortHint,
					"",
					"Return per unit of volatility, annualised with no risk-free rate. Higher is better, but a short track record flatters it.",
				)}
				${this.renderFundStat(
					"Calmar",
					calmar === null ? "—" : formatDecimal(calmar, 2),
					maxDrawdown === null || maxDrawdown < CAPITAL_CALMAR_MIN_DRAWDOWN_PCT
						? "Awaiting a real drawdown"
						: "CAGR ÷ max drawdown",
					"",
					"CAGR divided by max drawdown. Withheld until max drawdown reaches 0.5%, so a tiny dip cannot turn it into a division artefact.",
				)}
			</div>
			<div class="stock-fund-facts">
				<span><strong>${formatNumber(summary.investorCount)}</strong> investor${summary.investorCount === 1 ? "" : "s"}</span>
				<span><strong>${formatNumber(overview.closedPositions.length)}</strong> closed trade${overview.closedPositions.length === 1 ? "" : "s"} on record</span>
				<span><strong>${escapeHtml(daysText)}</strong></span>
			</div>
			${
				fees
					? `<div class="stock-fund-fees"><strong>Performance fee:</strong> ${escapeHtml(fees)} of profit.</div>`
					: ""
			}
			<div class="weekly-table-card stock-fund-chart-card">
				<div class="weekly-paginator stock-fund-card-head">
					<div class="paginator-title">
						<span>Unit price history</span>
						<span class="paginator-range">daily · rates only</span>
					</div>
				</div>
				<div id="stock-fund-chart" class="stock-fund-chart"></div>
			</div>
			${this.renderClosedPositions(overview)}
		`;
	}

	private renderClosedPositions(overview: CapitalPublicOverview): string {
		const closed = overview.closedPositions.slice(0, 6);
		const rows = closed
			.map((position) => {
				const returnPct = numeric(position.realizedPct);
				return `
					<tr>
						<td class="text-left">
							<div class="stock-name">
								<span class="stock-acronym">${escapeHtml(position.acronym)}</span>
								<span class="stock-full">${escapeHtml(position.name)}</span>
							</div>
						</td>
						<td class="td-num">${formatDecimal(position.holdingDays, 1)}d</td>
						<td class="td-num ${returnPct === null ? "" : returnPct >= 0 ? "profit-pos" : "profit-neg"}">
							${returnPct === null ? "—" : formatPercent(returnPct)}
						</td>
						<td class="text-left">${escapeHtml(humanExitReason(position.exitReason))}</td>
						<td class="td-num">${escapeHtml(formatTimestamp(new Date(position.closedAtIso).getTime() / 1000))}</td>
					</tr>
				`;
			})
			.join("");

		return `
			<div class="weekly-table-card stock-fund-trades-card">
				<div class="weekly-paginator">
					<div class="paginator-title">
						<span>Closed trades</span>
						<span class="paginator-range">
							${overview.closedPositions.length} on record · published after the close
						</span>
					</div>
				</div>
				${
					closed.length === 0
						? `<div class="stock-catalog-note">No closed trades have been published yet.</div>`
						: `<div class="weekly-table-scroll">
							<table class="company-ledger-table stock-table stock-fund-trades-table">
								<thead>
									<tr>
										<th class="text-left">Stock</th>
										<th class="text-right">Held</th>
										<th class="text-right">Return</th>
										<th class="text-left">Exit</th>
										<th class="text-right">Closed</th>
									</tr>
								</thead>
								<tbody>${rows}</tbody>
							</table>
						</div>`
				}
			</div>
		`;
	}

	private paintFundChart(): void {
		const wrap = this.container.querySelector<HTMLElement>("#stock-fund-chart");
		if (!wrap || !this.fundOverview) return;
		const points = this.fundOverview.performance
			.map((point) => ({
				capturedAtIso: point.capturedAtIso,
				nav: numeric(point.navPerUnit),
			}))
			.filter(
				(point): point is { capturedAtIso: string; nav: number } =>
					point.nav !== null,
			);
		if (points.length < 2) {
			wrap.innerHTML = `<div class="stock-fund-chart-empty">Not enough unit-price history to chart yet.</div>`;
			return;
		}

		renderLineChart(wrap, {
			series: [
				{
					key: "nav",
					label: "Unit price",
					color: "#38bdf8",
					values: points.map((point) => point.nav),
					area: true,
				},
			],
			labels: points.map((point) => {
				const date = new Date(point.capturedAtIso);
				return Number.isFinite(date.getTime())
					? date.toLocaleDateString(undefined, {
							month: "short",
							day: "numeric",
						})
					: point.capturedAtIso;
			}),
			ariaLabel: `Blasted Stocks unit price over ${points.length} daily points`,
			emptyMessage: "No unit-price history yet.",
			width: wrap.clientWidth || 540,
			height: 210,
			formatPrimary: (value) => `$${value.toFixed(4)}`,
		});
	}

	// ── Compare: BB income vs Blasted Stocks ─────────────────────────────────

	private renderCompareView(portfolio: StockPortfolioResponse): string {
		const ranked = rankStockAllocations(portfolio.blocks, this.fundOverview);
		const fund = fundComparison(this.fundOverview);
		const bestBb = bestBbOption(ranked);
		const leader = ranked.find((option) => option.rank === 1) ?? null;
		const fundLabel =
			fund.annualReturnPct === null ? "—" : formatPercent(fund.annualReturnPct);

		let leadText: string;
		if (!leader) {
			leadText =
				"No priced BB block and no fund CAGR are available to rank yet.";
		} else if (leader.kind === "fund") {
			leadText = `<strong>Blasted Stocks</strong> leads the headline ranking at ${escapeHtml(formatPercent(leader.annualReturnPct))} CAGR${
				bestBb
					? `, ahead of the best BB (${escapeHtml(bestBb.acronym)} at ${escapeHtml(formatPercent(bestBb.annualReturnPct))})`
					: ", with no priced BB available to compare"
			}.`;
		} else if (fund.annualReturnPct === null) {
			leadText = `<strong>${escapeHtml(leader.acronym)}</strong> leads the available BB options at ${escapeHtml(formatPercent(leader.annualReturnPct))}; Blasted Stocks stats are unavailable right now.`;
		} else {
			leadText = `<strong>${escapeHtml(leader.acronym)}</strong> leads the headline ranking at ${escapeHtml(formatPercent(leader.annualReturnPct))}, ahead of Blasted Stocks at ${escapeHtml(fundLabel)} CAGR.`;
		}

		const shortWarning =
			fund.shortTrackRecord && fund.daysRunning !== null
				? `Blasted Stocks has only ${fund.daysRunning} day${fund.daysRunning === 1 ? "" : "s"} of live history, so its annualised figures are provisional.`
				: "";

		return `
			${this.renderViewToolbar(
				"BB or Blasted Stocks?",
				"Every eligible next BB and the fund, ranked by annualised rate",
			)}
			${this.renderFundNotice()}
			<div class="stock-compare-callout">
				<div class="stock-compare-kicker">At a glance</div>
				<div class="stock-compare-lead">${leadText}</div>
				${shortWarning ? `<div class="stock-compare-caveat">${escapeHtml(shortWarning)}</div>` : ""}
			</div>
			<div class="stock-sleeve-grid">
				${this.renderBestBbSleeve(bestBb)}
				${this.renderFundSleeve(fund)}
			</div>
			${this.renderAllocationRanking(ranked)}
			<div class="stock-compare-note">
				<strong>How this ranks:</strong> BB rows use annual income ÷ the cash still
				needed to finish the next block, at today's item and points prices. The fund
				row uses unit-price CAGR since inception; cash distributions are excluded by
				that measure. This is a headline-return ranking, not a risk-adjusted score:
				BBs have no stored volatility history, so the fund's drawdown and Sharpe are
				shown for context rather than folded into a made-up score.
			</div>
		`;
	}

	private renderBestBbSleeve(option: RankedAllocationOption | null): string {
		const block = option?.block ?? null;
		if (!option || !block) {
			return `
				<div class="stock-sleeve-card stock-sleeve-bb">
					<div class="stock-sleeve-kicker">
						<span class="stock-chip owned">Personal · Income</span>
						<span>Benefit blocks</span>
					</div>
					<div class="stock-sleeve-name">Best BB to buy</div>
					<div class="stock-sleeve-empty">
						No priceable, non-passive block is available to work toward right now.
					</div>
				</div>
			`;
		}

		const cost =
			option.costToComplete === null
				? "cash left to finish unknown"
				: `${formatMoney(option.costToComplete)} left to finish`;
		return `
			<div class="stock-sleeve-card stock-sleeve-bb">
				<div class="stock-sleeve-kicker">
					<span class="stock-chip owned">Personal · Income</span>
					<span>Benefit blocks</span>
				</div>
				<div class="stock-sleeve-name">
					<span class="stock-acronym">${escapeHtml(option.acronym)}</span>
					${escapeHtml(option.name)}
				</div>
				<div class="stock-sleeve-return">
					${escapeHtml(formatPercent(option.annualReturnPct))}
					<span>annualised yield</span>
				</div>
				<div class="stock-sleeve-meta">
					<span>Block ${block.increment} · ${escapeHtml(cost)}</span>
					<span>${escapeHtml(block.payoutLabel)}${block.frequencyDays ? ` / ${block.frequencyDays}d` : ""}</span>
				</div>
			</div>
		`;
	}

	private renderFundSleeve(fund: ReturnType<typeof fundComparison>): string {
		const summary = this.fundOverview?.summary;
		const days =
			fund.daysRunning === null
				? "track record unknown"
				: `${fund.daysRunning} day${fund.daysRunning === 1 ? "" : "s"} running`;
		const maxDrawdown = numeric(summary?.maxDrawdownPct);
		const sharpe = numeric(summary?.sharpeSinceInception);
		const riskBits = [
			maxDrawdown === null ? null : `max DD ${plainPercent(maxDrawdown)}`,
			sharpe === null ? null : `Sharpe ${formatDecimal(sharpe, 2)}`,
		].filter((value): value is string => value !== null);

		return `
			<div class="stock-sleeve-card stock-sleeve-fund">
				<div class="stock-sleeve-kicker">
					<span class="stock-chip fund-chip">Managed fund</span>
					<span>Public stats</span>
				</div>
				<div class="stock-sleeve-name">
					<span class="stock-acronym">FUND</span>
					Blasted Stocks
				</div>
				<div class="stock-sleeve-return">
					${fund.annualReturnPct === null ? "—" : escapeHtml(formatPercent(fund.annualReturnPct))}
					<span>unit-price CAGR</span>
				</div>
				<div class="stock-sleeve-meta">
					<span>${escapeHtml(days)}${fund.shortTrackRecord ? " · provisional" : ""}</span>
					${riskBits.length > 0 ? `<span>${escapeHtml(riskBits.join(" · "))}</span>` : ""}
				</div>
			</div>
		`;
	}

	private renderAllocationRanking(
		ranked: readonly RankedAllocationOption[],
	): string {
		const rows = ranked
			.map((option) => this.renderAllocationRow(option))
			.join("");
		return `
			<div class="weekly-table-card stock-compare-table-card">
				<div class="weekly-paginator">
					<div class="paginator-title">
						<span>Next-buy ranking</span>
						<span class="paginator-range">${ranked.length} option${ranked.length === 1 ? "" : "s"} · highest annualised rate first</span>
					</div>
				</div>
				<div class="weekly-table-scroll">
					<table class="company-ledger-table stock-table stock-allocation-table">
						<thead>
							<tr>
								<th class="text-left">#</th>
								<th class="text-left">Option</th>
								<th class="text-right">Annualised rate</th>
								<th class="text-right">Cash to finish</th>
								<th class="text-left">Risk / payout</th>
							</tr>
						</thead>
						<tbody>${rows}</tbody>
					</table>
				</div>
			</div>
		`;
	}

	private renderAllocationRow(option: RankedAllocationOption): string {
		const block = option.block;
		const flags: string[] = [];
		if (option.kind === "fund") {
			flags.push('<span class="stock-chip fund-chip">Managed fund</span>');
			if (option.shortTrackRecord) {
				flags.push('<span class="stock-chip warn">Short record</span>');
			}
		} else if (block) {
			flags.push(
				`<span class="stock-chip">BB · block ${block.increment}</span>`,
			);
			if (block.progressPct > 0) {
				flags.push(
					`<span class="stock-chip own-partial">${block.progressPct.toFixed(0)}% bought</span>`,
				);
			}
		}
		if (option.rank === 1) {
			flags.push('<span class="stock-chip next-buy">Top return</span>');
		}

		const returnDetail =
			option.kind === "fund"
				? option.shortTrackRecord
					? "short track record · provisional"
					: "unit-price CAGR"
				: option.returnVsFundPts === null
					? "fund CAGR unavailable"
					: `${option.returnVsFundPts > 0 ? "+" : ""}${formatDecimal(option.returnVsFundPts, 1)} pts vs fund`;
		const returnDetailClass =
			option.kind === "bb" && option.returnVsFundPts !== null
				? option.returnVsFundPts > 0
					? "profit-pos"
					: option.returnVsFundPts < 0
						? "profit-neg"
						: ""
				: "";

		const costCell =
			option.kind === "fund"
				? `${dash("Deposit size is chosen on the fund page.")}<span class="stock-cell-sub">deposit via fund</span>`
				: option.costToComplete === null
					? dash("Cash remaining is unavailable for this block.")
					: `${formatMoney(option.costToComplete)}<span class="stock-cell-sub">to complete block</span>`;

		let riskCell: string;
		if (option.kind === "fund") {
			const summary = this.fundOverview?.summary;
			const maxDrawdown = numeric(summary?.maxDrawdownPct);
			const sharpe = numeric(summary?.sharpeSinceInception);
			const riskBits = [
				maxDrawdown === null ? null : `max DD ${plainPercent(maxDrawdown)}`,
				sharpe === null ? null : `Sharpe ${formatDecimal(sharpe, 2)}`,
			].filter((value): value is string => value !== null);
			riskCell = `<span>${escapeHtml(riskBits.length > 0 ? riskBits.join(" · ") : "risk stats unavailable")}</span><span class="stock-cell-sub">${option.shortTrackRecord ? "provisional · " : ""}${escapeHtml(
				option.shortTrackRecord ? "short track record" : "unit-price history",
			)}</span>`;
		} else if (block) {
			riskCell = `<span class="val-purple">${escapeHtml(block.payoutLabel)}${block.frequencyDays ? ` / ${block.frequencyDays}d` : ""}</span><span class="stock-cell-sub">personal income</span>`;
		} else {
			riskCell = "—";
		}

		return `
			<tr class="${option.rank === 1 ? "stock-allocation-first" : ""}">
				<td class="text-left stock-rank">${option.rank === null ? "—" : `#${option.rank}`}</td>
				<td class="text-left">
					<div class="stock-name">
						<span class="stock-acronym">${escapeHtml(option.acronym)}</span>
						<span class="stock-full">${escapeHtml(option.name)}</span>
					</div>
					<div class="stock-flags">${flags.join("")}</div>
				</td>
				<td class="td-num">
					<span>${option.annualReturnPct === null ? "—" : escapeHtml(formatPercent(option.annualReturnPct))}</span>
					<span class="stock-cell-sub ${returnDetailClass}">${escapeHtml(returnDetail)}</span>
				</td>
				<td class="td-num">${costCell}</td>
				<td class="text-left">${riskCell}</td>
			</tr>
		`;
	}

	/**
	 * Puts the caret back in the yield floor input after it re-rendered the table.
	 *
	 * The whole tab is rebuilt from a template string on every change, which is
	 * fine for buttons but would drop focus on each keystroke of a text field.
	 */
	private restoreYieldFocusIfNeeded(): void {
		if (!this.restoreYieldFocus) return;
		this.restoreYieldFocus = false;
		const input =
			this.container.querySelector<HTMLInputElement>("#input-min-yield");
		if (!input) return;
		input.focus();
		const end = input.value.length;
		input.setSelectionRange(end, end);
	}

	// ── Toolbar ──────────────────────────────────────────────────────────────

	private renderToolbar(portfolio: StockPortfolioResponse): string {
		const positionAge = this.ageLabel(portfolio.positionAsOfIso);
		const priceAge = this.ageLabel(portfolio.pricesAsOfIso);
		const held = portfolio.totals.holdingsCount;

		return `
			<div class="stock-toolbar">
				<div class="stock-toolbar-meta">
					<div class="stock-toolbar-title">Stock Portfolio</div>
					<div class="stock-toolbar-sub">
						${held} holding${held === 1 ? "" : "s"} ·
						position ${escapeHtml(positionAge)} ·
						prices ${escapeHtml(priceAge)}
						${this.holdingLedger ? ` · ${escapeHtml(this.holdingLedger)}` : ""}
						${portfolio.pointsPrice > 0 ? ` · points ${formatMoney(portfolio.pointsPrice)}` : ""}
					</div>
				</div>
				<button id="btn-stocks-sync" class="btn-primary btn-stocks-sync" ${this.syncing ? "disabled" : ""}>
					${this.syncing ? "Syncing…" : "Refresh from Torn"}
				</button>
			</div>
		`;
	}

	private ageLabel(iso: string | null): string {
		if (!iso) return "never";
		const at = new Date(iso).getTime();
		if (!Number.isFinite(at)) return "unknown";
		const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
		if (minutes < 2) return "just now";
		if (minutes < 60) return `${minutes}m ago`;
		const hours = Math.round(minutes / 60);
		if (hours < 36) return `${hours}h ago`;
		return `${Math.round(hours / 24)}d ago`;
	}

	// ── KPIs ─────────────────────────────────────────────────────────────────

	private renderKpis(portfolio: StockPortfolioResponse): string {
		const t = portfolio.totals;
		if (t.holdingsCount === 0) {
			return `
				<div class="kpi-card" style="margin-top: 12px;">
					<div class="kpi-label">No Positions</div>
					<div style="font-size: 12.5px; color: #cbd5e1; margin-top: 6px; line-height: 1.5;">
						Nothing is held right now. The block table below lists what every stock pays,
						what each increment costs, and the return on the shares still needed to
						complete it.
					</div>
				</div>
			`;
		}

		const nextPayout = this.nextPayout(portfolio);
		const measuredCoverage =
			t.invested > 0
				? `${formatMoney(t.measuredInvested)} of ${formatMoney(t.invested)} invested`
				: "nothing invested";
		const roiSub =
			t.roiPct === null
				? t.holdingsCount === 0
					? "no positions"
					: "no measurable position"
				: `${measuredCoverage} · ${t.measuredHoldingsCount} of ${t.holdingsCount} position${t.holdingsCount === 1 ? "" : "s"}`;

		return `
			<div class="kpi-grid kpi-grid-stocks">
				<div class="kpi-card" title="Cash spent on buys since each position was last opened. This is the ROI denominator, not what the position is worth today.">
					<div class="kpi-label">Invested (term)</div>
					<div class="kpi-value">${formatMoney(t.invested)}</div>
					<div class="kpi-sub">${formatMoney(t.costBasis)} of shares still held</div>
				</div>
				<div class="kpi-card" title="What the shares would fetch at today's price, against what they cost.">
					<div class="kpi-label">Market Value</div>
					<div class="kpi-value val-blue">${formatMoney(t.marketValue)}</div>
					<div class="kpi-sub">${t.unrealized >= 0 ? "+" : ""}${formatMoney(t.unrealized)} unrealised vs ${formatMoney(t.costBasis)} cost</div>
				</div>
				<div class="kpi-card" title="Flat income actually paid out this term: cash dividends, plus items and points at market price. Share-price movement is not counted here.">
					<div class="kpi-label">Dividend Income (term)</div>
					<div class="kpi-value val-purple">${formatMoney(t.income)}</div>
					<div class="kpi-sub">
						${t.dividendsCount} collected${t.dividendsUnpriced > 0 ? ` · ${t.dividendsUnpriced} unvalued` : ""}
					</div>
				</div>
				<div class="kpi-card" title="Total return — income, sales and market movement — over invested, for positions with a complete, priceable block and a known cost basis. Passive blocks and holdings below one block accrue nothing, so they are excluded rather than averaged in.">
					<div class="kpi-label">Term ROI</div>
					<div class="kpi-value ${t.roiPct !== null && t.roiPct >= 0 ? "val-green" : t.roiPct !== null ? "profit-neg" : ""}">
						${t.roiPct === null ? "—" : formatPercent(t.roiPct)}
					</div>
					<div class="kpi-sub">${roiSub}</div>
				</div>
				<div class="kpi-card" title="What the blocks held right now would pay over a year, at today's market prices for items and points.">
					<div class="kpi-label">Forward Income (year)</div>
					<div class="kpi-value">${formatMoney(t.forwardAnnualIncome)}</div>
					<div class="kpi-sub">
						${
							t.forwardYieldOnCostPct === null
								? "no complete, priceable block held"
								: `${formatPercent(t.forwardYieldOnCostPct)} a year on ${formatMoney(t.costBasis)} cost`
						}
					</div>
				</div>
			</div>
			${
				nextPayout
					? `<div class="stock-next-payout">
						<span class="stock-next-dot ${nextPayout.ready ? "ready" : ""}"></span>
						${escapeHtml(nextPayout.label)}
					</div>`
					: ""
			}
		`;
	}

	/** The soonest dividend across held positions, or a note that none is coming. */
	private nextPayout(
		portfolio: StockPortfolioResponse,
	): { label: string; ready: boolean } | null {
		let best: { acronym: string; daysUntil: number; ready: boolean } | null =
			null;
		for (const holding of portfolio.holdings) {
			const progress = holding.progress;
			if (!progress || progress.passiveActive !== null) continue;
			if (progress.daysUntil === null) continue;
			if (!best || progress.daysUntil < best.daysUntil) {
				best = {
					acronym: holding.acronym,
					daysUntil: progress.daysUntil,
					ready: progress.available,
				};
			}
		}
		if (!best) return null;
		if (best.ready) {
			return {
				label: `${best.acronym} dividend is ready to collect — claim it before the next midnight cron.`,
				ready: true,
			};
		}
		return {
			label: `${best.acronym} pays in ${best.daysUntil} day${best.daysUntil === 1 ? "" : "s"}.`,
			ready: false,
		};
	}

	// ── Holdings table ───────────────────────────────────────────────────────

	private sortedHoldings(portfolio: StockPortfolioResponse): StockHolding[] {
		const holdings = [...portfolio.holdings];
		const value = (holding: StockHolding): number => {
			switch (this.sortKey) {
				case "income":
					return holding.income;
				case "unrealized":
					return holding.unrealized;
				case "roi":
					return holding.roiPct ?? Number.NEGATIVE_INFINITY;
				case "term":
					return holding.term.days ?? 0;
				default:
					return holding.marketValue;
			}
		};
		return holdings.sort((a, b) => value(b) - value(a));
	}

	private renderHoldings(portfolio: StockPortfolioResponse): string {
		if (portfolio.holdings.length === 0) return "";

		const rows = this.sortedHoldings(portfolio)
			.map((holding) => this.renderHoldingRow(holding))
			.join("");

		const header = (
			key: HoldingSortKey,
			label: string,
			align: "left" | "right" = "right",
			title?: string,
		): string => `
			<th class="text-${align} ${this.sortKey === key ? "sorted" : ""}" data-sort="${key}" role="button" tabindex="0"${title ? ` title="${escapeHtml(title)}"` : ""}>
				${label}${this.sortKey === key ? " ▾" : ""}
			</th>
		`;

		return `
			<div class="weekly-table-card" style="margin-top: 14px;">
				<div class="weekly-paginator" style="border-bottom: none;">
					<div class="paginator-title">
						<span>Holdings</span>
						<span class="paginator-range">current term · tap a row for detail</span>
					</div>
				</div>
				<div class="weekly-table-scroll">
					<table class="company-ledger-table stock-table">
						<thead>
							<tr>
								<th class="text-left">Stock</th>
								<th class="text-right">Shares</th>
								<th class="text-right">Avg</th>
								<th class="text-right">Price</th>
								${header("value", "Value")}
								${header("unrealized", "Unreal.", "right", "Market value minus the cost of the shares still held.")}
								${header("income", "Income", "right", "Dividends actually paid out this term, at market price. Flat income, not share-price movement.")}
								${header("roi", "ROI", "right", "Total return over invested — income, sales and market movement. Dashed for passive blocks, holdings below one complete block and payouts with no dollar value.")}
							</tr>
						</thead>
						<tbody>${rows}</tbody>
					</table>
				</div>
			</div>
		`;
	}

	private renderHoldingRow(holding: StockHolding): string {
		const isOpen = this.expanded.has(holding.stockId);
		const roiClass =
			holding.roiPct === null
				? ""
				: holding.roiPct >= 0
					? "profit-pos"
					: "profit-neg";
		const progress = holding.progress;
		const progressPct =
			progress?.days !== null &&
			progress?.days !== undefined &&
			progress.frequencyDays
				? Math.max(
						0,
						Math.min(100, (progress.days / progress.frequencyDays) * 100),
					)
				: 0;

		const flags: string[] = [];
		if (holding.benefit.passive)
			flags.push('<span class="stock-chip passive">Passive</span>');
		if (holding.increments > 1)
			flags.push(
				`<span class="stock-chip">${holding.increments} blocks</span>`,
			);
		if (holding.increments === 0)
			flags.push(
				`<span class="stock-chip warn">${holding.nextBlockProgressPct.toFixed(0)}% to block 1</span>`,
			);
		if (holding.reconciliation.source !== "logs")
			flags.push('<span class="stock-chip warn">Basis from purchases</span>');
		if (!holding.benefit.valuation.priced)
			flags.push('<span class="stock-chip warn">Unpriced</span>');
		if (progress?.available && progress.passiveActive === null)
			flags.push('<span class="stock-chip ready">Collect</span>');

		return `
			<tr class="stock-row ${isOpen ? "open" : ""}" data-stock="${holding.stockId}">
				<td class="text-left">
					<div class="stock-name">
						<span class="stock-acronym">${escapeHtml(holding.acronym)}</span>
						<span class="stock-full">${escapeHtml(holding.name)}</span>
					</div>
					<div class="stock-flags">${flags.join("")}</div>
				</td>
				<td class="td-num">${formatCompactNumber(holding.shares, 2)}</td>
				<td class="td-num">$${holding.avgCost > 0 ? holding.avgCost.toFixed(2) : "—"}</td>
				<td class="td-num">$${holding.price > 0 ? holding.price.toFixed(2) : "—"}</td>
				<td class="td-num">${holding.marketValue > 0 ? formatCompactNumber(holding.marketValue, 2) : "—"}</td>
				<td class="td-num ${holding.unrealized > 0 ? "profit-pos" : holding.unrealized < 0 ? "profit-neg" : ""}">
					${holding.price > 0 ? `${holding.unrealized >= 0 ? "+" : ""}${formatCompactNumber(holding.unrealized, 2)}` : "—"}
				</td>
				<td class="td-num ${holding.income > 0 ? "val-purple" : ""}">
					${holding.income > 0 ? formatCompactNumber(holding.income, 2) : "—"}
				</td>
				<td class="td-num ${roiClass}">
					${
						holding.roiPct === null
							? dash(holding.roiNote)
							: formatPercent(holding.roiPct)
					}
				</td>
			</tr>
			${
				isOpen
					? `<tr class="stock-detail-row"><td colspan="8">${this.renderHoldingDetail(holding, progressPct)}</td></tr>`
					: ""
			}
		`;
	}

	private renderHoldingDetail(
		holding: StockHolding,
		progressPct: number,
	): string {
		const term = holding.term;
		const benefit = holding.benefit;
		const progress = holding.progress;

		return `
			<div class="stock-detail">
				<div class="stock-detail-grid">
					${this.detailStat("Term opened", term.start ? formatTimestamp(term.start) : "unknown")}
					${this.detailStat("Days held", term.days === null ? "—" : term.days.toFixed(1))}
					${this.detailStat("Invested", formatMoney(term.invested))}
					${this.detailStat("Cost basis held", formatMoney(term.costBasis))}
					${this.detailStat("Income (term)", formatMoney(term.dividendsValue))}
					${this.detailStat("Realised sales", formatMoney(term.realized))}
					${this.detailStat("Unrealised", formatMoney(holding.unrealized))}
					${this.detailStat("Annualised ROI", holding.annualizedRoiPct === null ? "—" : formatPercent(holding.annualizedRoiPct))}
					${this.detailStat("Next block yield", holding.nextBlockYieldPct === null ? "—" : formatPercent(holding.nextBlockYieldPct))}
					${this.detailStat("To next block", `${formatNumber(holding.sharesToNextBlock)} shares (${holding.nextBlockProgressPct.toFixed(0)}%)`)}
				</div>

				${
					holding.roiNote
						? `<div class="stock-detail-line" style="color: #fbbf24;">
							No term ROI: ${escapeHtml(holding.roiNote)}
						</div>`
						: ""
				}
				${
					holding.nextBlockYieldPct === null && holding.nextBlockNote
						? `<div class="stock-detail-line" style="color: #94a3b8;">
							${escapeHtml(holding.nextBlockNote)}
						</div>`
						: ""
				}
				${
					holding.previousTerm
						? `<div class="stock-detail-line">
							Previous term: <strong>${holding.previousTerm.profit >= 0 ? "+" : ""}${formatMoney(holding.previousTerm.profit)}</strong>
							(${holding.previousTerm.roiPct === null ? "—" : formatPercent(holding.previousTerm.roiPct)})
							over ${holding.previousTerm.days.toFixed(0)} days, closed ${formatTimestamp(holding.previousTerm.end)}.
						</div>`
						: ""
				}

				<div class="stock-benefit-block">
					<div class="stock-benefit-head">
						<span class="stock-chip ${benefit.passive ? "passive" : ""}">${escapeHtml(BENEFIT_KIND_LABELS[benefit.kind] ?? benefit.kind)}</span>
						<span class="stock-benefit-desc">${escapeHtml(benefit.description)}</span>
					</div>
					<div class="stock-benefit-meta">
						${escapeHtml(formatBenefitLabel(benefit))} per
						${benefit.frequencyDays ? `${benefit.frequencyDays} days` : "hold period"} ·
						${formatNumber(benefit.requirementShares)} shares a block ·
						${benefit.increments} block${benefit.increments === 1 ? "" : "s"} ·
						${benefit.valuation.priced ? `worth ${formatMoney(benefit.valuation.valuePerCycle)} a cycle` : "payout has no dollar value"}
						${benefit.note ? `<br><span style="color: #94a3b8;">${escapeHtml(benefit.note)}</span>` : ""}
					</div>
					${
						progress
							? `<div class="stock-progress">
									<div class="stock-progress-track">
										<div class="stock-progress-fill ${progress.available ? "ready" : ""}" style="width: ${progressPct.toFixed(1)}%"></div>
									</div>
									<div class="stock-progress-label">${escapeHtml(progress.note ?? "")}</div>
								</div>`
							: ""
					}
				</div>

				${this.renderDividendList(term)}
				${this.renderLotList(term)}
				${this.renderHoldingWarnings(holding)}
			</div>
		`;
	}

	private detailStat(label: string, value: string): string {
		return `
			<div class="stock-detail-stat">
				<div class="stock-detail-label">${escapeHtml(label)}</div>
				<div class="stock-detail-value">${escapeHtml(value)}</div>
			</div>
		`;
	}

	private renderDividendList(term: StockTerm): string {
		if (term.dividends.length === 0) {
			return `<div class="stock-detail-line" style="color: #94a3b8;">No dividends collected in this term.</div>`;
		}

		const recent = [...term.dividends].reverse().slice(0, 8);
		const rows = recent
			.map((dividend) => {
				const what =
					dividend.kind === "cash"
						? "Cash"
						: dividend.kind === "resource"
							? `${formatNumber(dividend.resourceQuantity ?? 0)} ${RESOURCE_LABELS[dividend.resourceUnit ?? ""] ?? ""}`
							: `${formatNumber(dividend.resourceQuantity ?? 1)}× ${dividend.itemName ?? `item ${dividend.itemId ?? "?"}`}`;
				return `
					<div class="stock-mini-row">
						<span>${escapeHtml(formatTimestamp(dividend.timestamp))}</span>
						<span class="stock-mini-what">${escapeHtml(what)}</span>
						<span class="${dividend.priced ? "profit-pos" : ""}">${dividend.priced ? formatMoney(dividend.value) : "unpriced"}</span>
					</div>
				`;
			})
			.join("");

		return `
			<div class="stock-detail-sub">
				Dividends this term (${term.dividends.length})
				${term.dividendsUnpriced > 0 ? ` · ${term.dividendsUnpriced} unvalued` : ""}
			</div>
			${rows}
			${term.dividends.length > recent.length ? `<div class="stock-mini-row"><span style="color: #94a3b8;">…${term.dividends.length - recent.length} older</span></div>` : ""}
		`;
	}

	private renderLotList(term: StockTerm): string {
		if (term.lots.length === 0 && term.sells.length === 0) return "";

		const lots = term.lots
			.slice(-6)
			.map(
				(lot) => `
				<div class="stock-mini-row">
					<span>${escapeHtml(formatTimestamp(lot.timestamp))}</span>
					<span class="stock-mini-what">bought ${formatNumber(lot.shares)} @ $${lot.price.toFixed(2)}</span>
					<span>${formatMoney(lot.worth)}</span>
				</div>
			`,
			)
			.join("");

		const sells = term.sells
			.slice(-4)
			.map(
				(sale) => `
				<div class="stock-mini-row">
					<span>${escapeHtml(formatTimestamp(sale.timestamp))}</span>
					<span class="stock-mini-what">sold ${formatNumber(sale.shares)}</span>
					<span class="${sale.realized >= 0 ? "profit-pos" : "profit-neg"}">${sale.realized >= 0 ? "+" : ""}${formatMoney(sale.realized)}${sale.fromLog ? "" : "*"}</span>
				</div>
			`,
			)
			.join("");

		return `
			<div class="stock-detail-sub">Purchases in this term</div>
			${lots}
			${term.sells.length > 0 ? `<div class="stock-detail-sub">Sales in this term</div>${sells}` : ""}
		`;
	}

	private renderHoldingWarnings(holding: StockHolding): string {
		if (holding.warnings.length === 0) return "";
		const items = holding.warnings
			.map((warning) => `<li>${escapeHtml(warning)}</li>`)
			.join("");
		return `
			<div class="stock-detail-sub">Caveats</div>
			<ul class="stock-warning-list">${items}</ul>
		`;
	}

	// ── Block table: every increment, ranked by what to buy next ─────────────

	/**
	 * The yield a minimum threshold is applied to.
	 *
	 * "Est. yield" is the block's own return over its whole cost. "Next to Buy" is
	 * the return on the cash the next purchase would spend, which is the same
	 * number for a block nobody has started — and for a block a purchase cannot
	 * advance (already held, or not reachable yet) it falls back to the block's own
	 * yield, exactly as the ranking does.
	 */
	/** The floor as the reader typed it: "20%", never "+20.0%". */
	private yieldFloorLabel(): string {
		const value = Number.isInteger(this.minYield)
			? String(this.minYield)
			: this.minYield.toFixed(1);
		return `${value}%`;
	}

	private yieldForThreshold(row: BlockRow): number | null {
		if (this.yieldBasis === "next") {
			if (row.actionable) return row.nextToBuyYieldPct;
			return row.dividendYieldPct;
		}
		return row.dividendYieldPct;
	}

	/**
	 * Rows in the order the table shows them.
	 *
	 * "Next to Buy" is the default and the point of the table: the one block per
	 * stock that a purchase can advance is ranked by the return on the cash still
	 * needed to complete it, so a block that is nearly bought beats a slightly
	 * better block that has not been started. Blocks already held and blocks that
	 * cannot be reached yet follow, ranked by their own yield.
	 */
	private orderedBlocks(portfolio: StockPortfolioResponse): BlockRow[] {
		const rows = markActionable(portfolio.blocks).filter((row) => {
			switch (this.filter) {
				case "active":
					return !row.passive;
				case "passive":
					return row.passive;
				case "buyable":
					return row.actionable;
				case "held":
					return row.held;
				default:
					return true;
			}
		});

		const numberOr = (value: number | null): number =>
			value ?? Number.NEGATIVE_INFINITY;

		// The yield floor. A row whose yield is unknown cannot be shown to clear the
		// threshold, so an unpriceable block is filtered out rather than kept and
		// read as "pays nothing".
		const limited =
			this.minYield > 0
				? rows.filter((row) => {
						const yieldPct = this.yieldForThreshold(row);
						return yieldPct !== null && yieldPct >= this.minYield;
					})
				: rows;

		const compare = (a: BlockRow, b: BlockRow): number => {
			switch (this.blockSort) {
				case "yield":
					return numberOr(b.dividendYieldPct) - numberOr(a.dividendYieldPct);
				case "pays":
					return numberOr(b.payoutValue) - numberOr(a.payoutValue);
				case "cost":
					return numberOr(b.cost) - numberOr(a.cost);
				case "progress":
					return b.progressPct - a.progressPct;
				case "shares":
					return b.shares - a.shares;
				default: {
					// Actionable blocks first — they are the only ones a purchase can
					// move — and within each group the best return first.
					if (a.actionable !== b.actionable) return a.actionable ? -1 : 1;
					const aScore = a.actionable
						? numberOr(a.nextToBuyYieldPct)
						: numberOr(a.dividendYieldPct);
					const bScore = b.actionable
						? numberOr(b.nextToBuyYieldPct)
						: numberOr(b.dividendYieldPct);
					if (bScore !== aScore) return bScore - aScore;
					return numberOr(b.dividendYieldPct) - numberOr(a.dividendYieldPct);
				}
			}
		};

		return limited.sort(compare);
	}

	private renderBlocks(portfolio: StockPortfolioResponse): string {
		const all = markActionable(portfolio.blocks);
		const rows = this.orderedBlocks(portfolio);

		const totalPages = Math.max(1, Math.ceil(rows.length / this.pageSize));
		if (this.page > totalPages) this.page = totalPages;
		const start = (this.page - 1) * this.pageSize;
		const pageRows = rows.slice(start, start + this.pageSize);
		const topId = rows.find((row) => row.actionable)?.stockId ?? null;

		const chips = BLOCK_FILTERS.map(
			(value) => `
				<button class="btn-pill ${this.filter === value ? "active" : ""}" data-block-filter="${value}">
					${FILTER_LABELS[value]}
				</button>
			`,
		).join("");

		const header = (key: BlockSortKey, label: string): string => `
			<th class="text-right ${this.blockSort === key ? "sorted" : ""}" data-block-sort="${key}" role="button" tabindex="0">
				${label}${this.blockSort === key ? " ▾" : ""}
			</th>
		`;

		const body =
			pageRows.length === 0
				? `<tr><td colspan="6" style="text-align: center; color: #94a3b8; padding: 18px;">${
						this.minYield > 0 && all.length > 0
							? `No block clears the ${this.yieldFloorLabel()} yield floor on ${this.yieldBasis === "next" ? "Next to Buy" : "Est. yield"}. Lower it to see the rest.`
							: "No blocks match this filter."
					}</td></tr>`
				: pageRows
						.map((row) => this.renderBlockRow(row, row.stockId === topId))
						.join("");

		const yieldFiltered = this.minYield > 0;
		const filterCount = yieldFiltered
			? `${rows.length} of ${all.length} · ≥${this.yieldFloorLabel()}`
			: `${rows.length} of ${all.length}`;

		return `
			<div class="weekly-table-card" style="margin-top: 14px;">
				<div class="weekly-paginator">
					<div class="paginator-title">
						<span>Blocks to Buy</span>
						<span class="paginator-range">
							${filterCount} blocks · page ${this.page} of ${totalPages}
						</span>
					</div>
					<div class="btn-pill-group">${chips}</div>
				</div>
				<div class="stock-block-filters">
					<label class="stock-yield-filter" title="Hide every block whose annualised return is below this. A block with no priceable payout cannot clear it, so unpriceable blocks are hidden too.">
						<span>Min yield</span>
						<input
							id="input-min-yield"
							class="input-text"
							type="number"
							min="0"
							step="1"
							placeholder="0"
							value="${escapeHtml(this.minYieldRaw)}"
						/>
						<span>%</span>
					</label>
					<label class="stock-yield-filter" title="Which yield the floor is measured against. Next to Buy is the return on the cash the next purchase spends — the number the table is ranked by — and a block a purchase cannot advance falls back to its own yield.">
						<span>on</span>
						<select id="sel-yield-basis" class="input-text">
							<option value="block" ${this.yieldBasis === "block" ? "selected" : ""}>Est. yield</option>
							<option value="next" ${this.yieldBasis === "next" ? "selected" : ""}>Next to Buy</option>
						</select>
					</label>
					${
						yieldFiltered
							? `<button id="btn-yield-clear" class="btn-paginator" title="Show every block again">Clear</button>`
							: ""
					}
				</div>
				<div class="stock-catalog-note">
					Each increment costs double the last, so block 2 of a stock pays the same coupon
					for twice the shares. <strong>Next to Buy</strong> is the annualised return on the
					shares still needed to complete that block — the cash the next purchase would
					actually spend — which is why a half-built block can outrank a better one you have
					not started.
				</div>
				<div class="weekly-table-scroll">
					<table class="company-ledger-table stock-table stock-catalog-table">
						<thead>
							<tr>
								<th class="text-left">Stock</th>
								${header("shares", "Block")}
								${header("progress", "Progress")}
								${header("cost", "Cost")}
								${header("pays", "Pays")}
								${header("yield", "Est. yield")}
							</tr>
						</thead>
						<tbody>${body}</tbody>
					</table>
				</div>
				<div class="stock-block-paginator">
					<div class="paginator-controls">
						<button id="btn-block-prev" class="btn-paginator" ${this.page <= 1 ? "disabled" : ""} title="Previous page">‹ Prev</button>
						<span class="paginator-range">Page ${this.page} / ${totalPages}</span>
						<button id="btn-block-next" class="btn-paginator" ${this.page >= totalPages ? "disabled" : ""} title="Next page">Next ›</button>
					</div>
					<label class="stock-page-size">
						<span>Rows</span>
						<select id="sel-block-page-size" class="input-text">
							${PAGE_SIZES.map(
								(size) =>
									`<option value="${size}" ${size === this.pageSize ? "selected" : ""}>${size}</option>`,
							).join("")}
						</select>
					</label>
				</div>
			</div>
		`;
	}

	private renderBlockRow(row: BlockRow, isTopBuy: boolean): string {
		const flags: string[] = [];
		if (row.held) flags.push('<span class="stock-chip owned">Held</span>');
		else if (row.progressPct > 0)
			flags.push(
				`<span class="stock-chip own-partial">${row.progressPct.toFixed(0)}% bought</span>`,
			);
		if (isTopBuy && row.actionable)
			flags.push('<span class="stock-chip next-buy">① Next to buy</span>');
		if (row.passive)
			flags.push('<span class="stock-chip passive">Passive</span>');
		if (row.capped)
			flags.push('<span class="stock-chip warn">Cap reached</span>');
		if (row.payoutValue === null)
			flags.push('<span class="stock-chip warn">Unpriced</span>');

		const yieldClass =
			row.dividendYieldPct === null
				? ""
				: row.dividendYieldPct >= 0
					? "profit-pos"
					: "profit-neg";
		const progressCell = row.held
			? '<span class="stock-held-mark">complete</span>'
			: `<span>${formatCompactNumber(row.sharesRemaining, 2)} left</span>
				<span class="stock-cell-sub">${row.progressPct.toFixed(0)}% of ${formatCompactNumber(row.shares, 2)}</span>`;

		const costCell =
			row.cost === null
				? dash("No share price on record for this stock.")
				: `<span>${formatMoney(row.cost)}</span>
					${row.costRemaining !== null && row.costRemaining > 0 ? `<span class="stock-cell-sub">${formatMoney(row.costRemaining)} to go</span>` : ""}`;

		const paysCell =
			row.payoutValue === null
				? dash(row.payoutNote)
				: `<span class="val-purple">${formatMoney(row.payoutValue)}</span>
					<span class="stock-cell-sub">${escapeHtml(row.payoutLabel)}${row.frequencyDays ? ` / ${row.frequencyDays}d` : ""}</span>`;

		return `
			<tr class="${row.held ? "stock-owned" : ""}">
				<td class="text-left">
					<div class="stock-name">
						<span class="stock-acronym">${escapeHtml(row.acronym)}</span>
						<span class="stock-full">${escapeHtml(row.name)}</span>
					</div>
					<div class="stock-flags">${flags.join("")}</div>
				</td>
				<td class="td-num">
					<span>${formatCompactNumber(row.shares, 2)}</span>
					<span class="stock-cell-sub">block ${row.increment}</span>
				</td>
				<td class="td-num">${progressCell}</td>
				<td class="td-num">${costCell}</td>
				<td class="td-num">${paysCell}</td>
				<td class="td-num ${yieldClass}">
					${row.dividendYieldPct === null ? dash(row.payoutNote ?? "No priceable payout, so no yield.") : formatPercent(row.dividendYieldPct)}
				</td>
			</tr>
		`;
	}

	// ── Warnings ─────────────────────────────────────────────────────────────

	private renderWarnings(portfolio: StockPortfolioResponse): string {
		const warnings = [...portfolio.warnings];
		if (this.errorMessage) warnings.unshift(this.errorMessage);
		if (warnings.length === 0) return "";

		const rows = warnings
			.map(
				(warning) => `
				<div class="directive-row">
					<span class="directive-tag tag-insight">Caveat</span>
					<span class="directive-text" style="color: #94a3b8;">${escapeHtml(warning)}</span>
				</div>
			`,
			)
			.join("");

		return `
			<div class="directives-card" style="margin-top: 10px;">
				<div class="directives-header">
					<span class="directives-title">Data Caveats (${warnings.length})</span>
				</div>
				<div class="directives-list" style="margin-top: 8px;">${rows}</div>
			</div>
		`;
	}

	// ── Events ───────────────────────────────────────────────────────────────

	private bindEvents(): void {
		this.container
			.querySelectorAll<HTMLButtonElement>("button[data-stock-view]")
			.forEach((button) => {
				button.addEventListener("click", () => {
					const view = button.getAttribute(
						"data-stock-view",
					) as StockView | null;
					if (!view || !STOCK_VIEWS.includes(view)) return;
					this.view = view;
					GM_setValue(STORAGE_KEYS.stockView, view);
					this.render();
				});
			});

		this.container
			.querySelector("#btn-stocks-refresh")
			?.addEventListener("click", () => {
				void this.refresh(true);
			});

		this.container
			.querySelector("#btn-fund-retry")
			?.addEventListener("click", () => {
				void this.refreshFund();
			});

		this.container
			.querySelector("#btn-stocks-sync")
			?.addEventListener("click", () => {
				void this.sync();
			});

		this.container
			.querySelectorAll<HTMLButtonElement>("button[data-block-filter]")
			.forEach((button) => {
				button.addEventListener("click", () => {
					const value = button.getAttribute(
						"data-block-filter",
					) as BlockFilter | null;
					if (!value) return;
					this.filter = value;
					// A filter that shrinks the list must not leave the reader on a page
					// that no longer exists.
					this.page = 1;
					GM_setValue(STORAGE_KEYS.stockFilter, value);
					this.render();
				});
			});

		this.container
			.querySelectorAll<HTMLElement>("th[data-sort]")
			.forEach((header) => {
				const activate = () => {
					const key = header.getAttribute("data-sort") as HoldingSortKey | null;
					if (!key) return;
					this.sortKey = key;
					GM_setValue(STORAGE_KEYS.stockSort, key);
					this.render();
				};
				header.addEventListener("click", activate);
				header.addEventListener("keydown", (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						activate();
					}
				});
			});

		this.container
			.querySelectorAll<HTMLElement>("th[data-block-sort]")
			.forEach((header) => {
				const activate = () => {
					const key = header.getAttribute(
						"data-block-sort",
					) as BlockSortKey | null;
					if (!key || !BLOCK_SORT_KEYS.includes(key)) return;
					this.blockSort = key;
					this.page = 1;
					GM_setValue(STORAGE_KEYS.stockBlockSort, key);
					this.render();
				};
				header.addEventListener("click", activate);
				header.addEventListener("keydown", (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						activate();
					}
				});
			});

		this.container
			.querySelector("#btn-block-prev")
			?.addEventListener("click", () => {
				if (this.page > 1) {
					this.page--;
					this.render();
				}
			});

		this.container
			.querySelector("#btn-block-next")
			?.addEventListener("click", () => {
				this.page++;
				this.render();
			});

		this.container
			.querySelector<HTMLSelectElement>("#sel-block-page-size")
			?.addEventListener("change", (event) => {
				const select = event.currentTarget as HTMLSelectElement;
				const size = Number.parseInt(select.value, 10);
				if (!PAGE_SIZES.includes(size)) return;
				this.pageSize = size;
				this.page = 1;
				GM_setValue(STORAGE_KEYS.stockPageSize, size);
				this.render();
			});

		this.container
			.querySelector<HTMLInputElement>("#input-min-yield")
			?.addEventListener("input", (event) => {
				const input = event.currentTarget as HTMLInputElement;
				const parsed = Number.parseFloat(input.value);
				this.minYield = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
				// The typed text is kept verbatim: rendering "12" back over a half-typed
				// "12.5" would fight the reader's keystrokes.
				this.minYieldRaw = input.value;
				this.page = 1;
				GM_setValue(STORAGE_KEYS.stockMinYield, this.minYield);
				this.restoreYieldFocus = true;
				this.render();
			});

		this.container
			.querySelector<HTMLSelectElement>("#sel-yield-basis")
			?.addEventListener("change", (event) => {
				const select = event.currentTarget as HTMLSelectElement;
				this.yieldBasis = select.value === "next" ? "next" : "block";
				this.page = 1;
				GM_setValue(STORAGE_KEYS.stockYieldBasis, this.yieldBasis);
				this.render();
			});

		this.container
			.querySelector("#btn-yield-clear")
			?.addEventListener("click", () => {
				this.minYield = 0;
				this.minYieldRaw = "";
				this.page = 1;
				GM_setValue(STORAGE_KEYS.stockMinYield, 0);
				this.render();
			});

		this.container
			.querySelectorAll<HTMLTableRowElement>("tr.stock-row")
			.forEach((row) => {
				row.addEventListener("click", () => {
					const id = Number(row.getAttribute("data-stock"));
					if (!Number.isFinite(id)) return;
					if (this.expanded.has(id)) {
						this.expanded.delete(id);
					} else {
						this.expanded.add(id);
					}
					this.render();
				});
			});
	}
}
