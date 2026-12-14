import {
	and,
	capitalFills,
	capitalPositions,
	capitalReconciliationIssues,
	capitalTransactions,
	createCapitalIssue,
	db,
	eq,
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
import { classifyShareCheck } from "./reconcile-decision";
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

async function hasOpenIssue(
	kind: string,
	stockId: number | null,
): Promise<boolean> {
	const filters = [
		eq(capitalReconciliationIssues.book, "live"),
		eq(capitalReconciliationIssues.status, "open"),
		eq(capitalReconciliationIssues.kind, kind),
	];
	if (stockId !== null) {
		filters.push(eq(capitalReconciliationIssues.stockId, stockId));
	}
	const [existing] = await db
		.select({ id: capitalReconciliationIssues.id })
		.from(capitalReconciliationIssues)
		.where(and(...filters))
		.limit(1);
	return Boolean(existing);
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
		const now = new Date();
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
			const decision = classifyShareCheck({
				fundShares,
				accountShares,
				hasOpenIssue: Boolean(openIssueId),
				lastFillAt: lastFills.get(stockId) ?? null,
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
		if (cash < 0n && !(await hasOpenIssue("cash_overdraft", null))) {
			await createIssue({
				kind: "cash_overdraft",
				title: "The live book is overdrawn",
				detail: `Recorded cash is ${formatMoney(cash)}. A deposit or correction is required before new buys.`,
				amount: formatMoney(cash),
			});
		}

		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.capitalReconciliation,
			status: "idle",
			lastError: null,
			lastRunAt: new Date(),
			details: {
				lastSuccessAt: new Date().toISOString(),
				fundPositions: fundPositions.length,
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
