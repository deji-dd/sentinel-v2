import {
	and,
	capitalFills,
	capitalPositions,
	capitalReconciliationIssues,
	capitalTransactions,
	createCapitalIssue,
	db,
	eq,
	getWorkerState,
	inArray,
	resolveCapitalIssue,
	sql,
	upsertWorkerState,
	userStocks,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type { CapitalAlertPayload } from "@sentinel/schemas";
import { formatMoney, Logger, parseMoney } from "@sentinel/utils";

import { syncUserStocks } from "../../subscribers/personal/stocks";
import {
	CAPITAL_INVARIANT_KINDS,
	type CapitalInvariantBreach,
	type CapitalInvariantKind,
	collectCapitalInvariantBreaches,
} from "./invariants";
import {
	classifyCashOverdraft,
	classifyShareCheck,
} from "./reconcile-decision";
import { stockDisplayLabel } from "./stock-display";

const logger = new Logger("Worker", "StockReconcile");

/** Existing open shortfall issues, so a stale one can be auto-resolved. */
async function openShortfallIssues(): Promise<Map<number, string>> {
	const rows = await db
		.select({
			id: capitalReconciliationIssues.id,
			stockId: capitalReconciliationIssues.stockId,
		})
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, "live"),
				eq(capitalReconciliationIssues.status, "open"),
				eq(capitalReconciliationIssues.kind, "share_shortfall"),
			),
		);
	const byStock = new Map<number, string>();
	for (const row of rows) {
		if (row.stockId !== null) byStock.set(row.stockId, row.id);
	}
	return byStock;
}

/**
 * When each still-unexplained mismatch was first seen, persisted in the
 * worker state so a deploy or restart cannot reset the grace window.
 */
async function firstSeenByStock(): Promise<Map<number, Date>> {
	const state = await getWorkerState(WORKER_STATE_IDS.capitalReconciliation);
	const stored = (
		state?.details as { shortfallFirstSeen?: Record<string, unknown> } | null
	)?.shortfallFirstSeen;
	const byStock = new Map<number, Date>();
	if (!stored || typeof stored !== "object") return byStock;
	for (const [stockId, value] of Object.entries(stored)) {
		const id = Number.parseInt(stockId, 10);
		if (!Number.isInteger(id) || typeof value !== "string") continue;
		const parsed = new Date(value);
		if (!Number.isNaN(parsed.getTime())) byStock.set(id, parsed);
	}
	return byStock;
}

/** Latest live fill time per stock; a fill inside the grace window defers. */
async function lastFillByStock(): Promise<Map<number, Date>> {
	const rows = await db
		.select({
			stockId: capitalFills.stockId,
			lastAt: sql<string>`MAX(${capitalFills.occurredAt})`,
		})
		.from(capitalFills)
		.where(eq(capitalFills.book, "live"))
		.groupBy(capitalFills.stockId);
	const byStock = new Map<number, Date>();
	for (const row of rows) {
		const parsed = new Date(row.lastAt);
		if (!Number.isNaN(parsed.getTime())) byStock.set(row.stockId, parsed);
	}
	return byStock;
}

function broadcastAlert(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital alert:", err),
	);
}

/** All open cash-overdraft issues for the live book (normally at most one). */
async function openOverdraftIssueIds(): Promise<string[]> {
	const rows = await db
		.select({ id: capitalReconciliationIssues.id })
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, "live"),
				eq(capitalReconciliationIssues.status, "open"),
				eq(capitalReconciliationIssues.kind, "cash_overdraft"),
			),
		);
	return rows.map((row) => row.id);
}

/** Open invariant issues, grouped by kind, so a cleared breach can resolve. */
async function openInvariantIssueIds(): Promise<
	Map<CapitalInvariantKind, string[]>
> {
	const rows = await db
		.select({
			id: capitalReconciliationIssues.id,
			kind: capitalReconciliationIssues.kind,
		})
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, "live"),
				eq(capitalReconciliationIssues.status, "open"),
				inArray(capitalReconciliationIssues.kind, [...CAPITAL_INVARIANT_KINDS]),
			),
		);
	const byKind = new Map<CapitalInvariantKind, string[]>();
	for (const row of rows) {
		const kind = row.kind as CapitalInvariantKind;
		const ids = byKind.get(kind) ?? [];
		ids.push(row.id);
		byKind.set(kind, ids);
	}
	return byKind;
}

/**
 * Raises one issue per broken invariant, and resolves any open invariant
 * issue whose check now passes. Never repairs data itself.
 */
async function reconcileInvariantIssues(
	breaches: CapitalInvariantBreach[],
): Promise<void> {
	const byKind = new Map(breaches.map((breach) => [breach.kind, breach]));
	const openByKind = await openInvariantIssueIds();

	for (const [kind, ids] of openByKind) {
		if (byKind.has(kind)) continue;
		for (const issueId of ids) {
			await resolveCapitalIssue(
				issueId,
				"resolved",
				"reconcile-worker",
				"Ledger invariant now passes again.",
			);
		}
	}

	for (const breach of breaches) {
		if (openByKind.has(breach.kind)) continue;
		await createIssue({
			kind: breach.kind,
			title: breach.title,
			detail: breach.detail,
			details: breach.details,
		});
	}
}

async function createIssue(input: {
	kind: string;
	title: string;
	detail: string;
	stockId?: number | null;
	amount?: string | null;
	details?: Record<string, unknown>;
}): Promise<void> {
	const issue = await createCapitalIssue({
		book: "live",
		kind: input.kind,
		title: input.title,
		detail: input.detail,
		stockId: input.stockId ?? null,
		amount: input.amount ?? null,
		details: input.details ?? {},
	});
	broadcastAlert({
		kind: "reconciliation",
		book: "live",
		title: issue.title,
		body: issue.detail,
		fields: [{ name: "Kind", value: issue.kind, inline: true }],
		link: "https://stocks.blasted-labs.tech/desk",
	});
}

/**
 * Live-only sanity check.
 *
 * The fund keeps its own virtual sub-position; the account is the custody
 * location. If Torn reports fewer shares than the fund believes it owns, a sell
 * went unrecorded (or shares moved), and the only safe response is an issue for
 * the owner. An excess is personal stock and is deliberately ignored.
 */
export async function runStockReconcileCycle(): Promise<void> {
	try {
		await syncUserStocks();

		const fundPositions = await db
			.select()
			.from(capitalPositions)
			.where(eq(capitalPositions.book, "live"));
		const account = await db.select().from(userStocks);
		const accountByStock = new Map(
			account.map((row) => [Number.parseInt(row.id, 10), row.shares]),
		);

		const openShortfalls = await openShortfallIssues();
		const lastFills = await lastFillByStock();
		const previousFirstSeen = await firstSeenByStock();
		const now = new Date();
		const nextFirstSeen: Record<string, string> = {};
		const fundSharesByStock = new Map(
			fundPositions.map((position) => [position.stockId, position.shares]),
		);
		// Every held stock plus every open shortfall, so a cleared issue whose
		// position is gone is still visited.
		const stockIds = new Set([
			...fundSharesByStock.keys(),
			...openShortfalls.keys(),
		]);

		for (const stockId of stockIds) {
			const fundShares = fundSharesByStock.get(stockId) ?? 0;
			const accountShares = accountByStock.get(stockId) ?? 0;
			const openIssueId = openShortfalls.get(stockId);
			const firstSeenAt = previousFirstSeen.get(stockId) ?? null;
			const decision = classifyShareCheck({
				fundShares,
				accountShares,
				hasOpenIssue: Boolean(openIssueId),
				lastFillAt: lastFills.get(stockId) ?? null,
				firstSeenAt,
				now,
			});

			if (decision.action === "resolve" && openIssueId) {
				await resolveCapitalIssue(
					openIssueId,
					"resolved",
					"reconcile-worker",
					fundShares > 0
						? "Account shares caught up with the fund position."
						: "Fund position no longer held; shortfall cleared.",
				);
				continue;
			}
			if (decision.action === "defer") {
				// Torn reported the account before the matching fill log was
				// ingested. Remember when this mismatch was first seen and only
				// alert once it survives the grace window.
				nextFirstSeen[String(stockId)] = (firstSeenAt ?? now).toISOString();
				continue;
			}
			if (decision.action !== "raise") continue;

			// Look up the stock name for a more helpful alert
			const stockDisplay = await stockDisplayLabel(stockId);

			await createIssue({
				kind: "share_shortfall",
				title: `Fund position exceeds the account: ${stockDisplay}`,
				detail: `Fund holds ${fundShares.toLocaleString()} shares but Torn reports ${accountShares.toLocaleString()}. A sale may be unrecorded.`,
				stockId,
				details: {
					fundShares,
					accountShares,
				},
			});
		}

		const [cashRow] = await db
			.select({
				cash: sql<string>`COALESCE(SUM(${capitalTransactions.amount}), 0)`,
			})
			.from(capitalTransactions)
			.where(eq(capitalTransactions.book, "live"));
		const cash = parseMoney(String(cashRow?.cash ?? "0"));
		const overdraftIssueIds = await openOverdraftIssueIds();
		const overdraftAction = classifyCashOverdraft({
			cash,
			hasOpenIssue: overdraftIssueIds.length > 0,
		});
		if (overdraftAction === "raise") {
			await createIssue({
				kind: "cash_overdraft",
				title: "The live book is overdrawn",
				detail: `Recorded cash is ${formatMoney(cash)}. A deposit or correction is required before new buys.`,
				amount: formatMoney(cash),
			});
		}
		if (overdraftAction === "resolve") {
			for (const issueId of overdraftIssueIds) {
				await resolveCapitalIssue(
					issueId,
					"resolved",
					"reconcile-worker",
					`Recorded cash is non-negative again (${formatMoney(cash)}); overdraft cleared.`,
				);
			}
		}

		const invariantBreaches = await collectCapitalInvariantBreaches("live");
		await reconcileInvariantIssues(invariantBreaches);

		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.capitalReconciliation,
			status: "idle",
			lastError: null,
			lastRunAt: new Date(),
			details: {
				lastSuccessAt: new Date().toISOString(),
				fundPositions: fundPositions.length,
				invariantBreaches: invariantBreaches.length,
				shortfallFirstSeen: nextFirstSeen,
			},
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error("Capital reconciliation failed:", error);
		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.capitalReconciliation,
			status: "error",
			lastError: message,
			lastRunAt: new Date(),
		});
	}
}
