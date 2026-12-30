import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
	and,
	capitalInvestments,
	capitalInvestors,
	capitalTransactions,
	db,
	eq,
	getCapitalState,
	getWorkerState,
	workerState,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";
import type { CapitalAlertPayload } from "@sentinel/schemas";
import {
	computeNav,
	formatUsdWithCommas,
	parseMoney,
	parseUnits,
	valueOfUnits,
} from "@sentinel/utils";

import { sendDailyDigest } from "../src/handlers/stocks/alerts.handler";

const ALERTS_STATE = "capital:alerts";
const PRINCIPAL = parseMoney("1000.50");

let previousAlertsState: Awaited<ReturnType<typeof getWorkerState>>;
const createdInvestorIds: string[] = [];
const createdTransactionIds: string[] = [];

function fieldValue(payload: CapitalAlertPayload, name: string): string {
	return payload.fields?.find((field) => field.name === name)?.value ?? "";
}

beforeAll(async () => {
	previousAlertsState = await getWorkerState(ALERTS_STATE);
});

afterAll(async () => {
	for (const id of createdTransactionIds) {
		await db.delete(capitalTransactions).where(eq(capitalTransactions.id, id));
	}
	for (const id of createdInvestorIds) {
		await db
			.delete(capitalInvestments)
			.where(eq(capitalInvestments.investorId, id));
		await db.delete(capitalInvestors).where(eq(capitalInvestors.id, id));
	}
	if (previousAlertsState) {
		await db
			.insert(workerState)
			.values(previousAlertsState)
			.onConflictDoUpdate({
				target: workerState.workerId,
				set: {
					init: previousAlertsState.init,
					status: previousAlertsState.status,
					lastError: previousAlertsState.lastError,
					cursor: previousAlertsState.cursor,
					lastRunAt: previousAlertsState.lastRunAt,
					details: previousAlertsState.details,
					createdAt: previousAlertsState.createdAt,
					updatedAt: previousAlertsState.updatedAt,
				},
			});
	} else {
		await db.delete(workerState).where(eq(workerState.workerId, ALERTS_STATE));
	}
});

describe("daily book digest", () => {
	test("reports current capital and profit", async () => {
		const now = new Date(Date.now() + 1000);
		await db.delete(workerState).where(eq(workerState.workerId, ALERTS_STATE));

		const [investor] = await db
			.insert(capitalInvestors)
			.values({
				book: "paper",
				kind: "test",
				displayName: "Book Digest Test",
				frequency: "weekly",
				payoutMode: "cash",
			})
			.returning();
		if (!investor) throw new Error("investor not created");
		createdInvestorIds.push(investor.id);

		const stateBefore = await getCapitalState("paper");
		const navBefore = computeNav({
			cash: stateBefore.cash,
			units: stateBefore.units,
			positions: stateBefore.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		const lotUnits = parseUnits("1000.50");
		const totalUnits = parseUnits(stateBefore.units) + lotUnits;
		// Pin the book's unit price at 1.25 so capital exceeds invested principal.
		const cashAdjustment =
			valueOfUnits(parseMoney("1.25"), totalUnits) - navBefore.totalValue;
		const [transaction] = await db
			.insert(capitalTransactions)
			.values({
				book: "paper",
				type: "deposit",
				amount: cashAdjustment.toString(),
				source: "test",
				occurredAt: now,
			})
			.returning({ id: capitalTransactions.id });
		if (transaction) createdTransactionIds.push(transaction.id);

		await db.insert(capitalInvestments).values({
			book: "paper",
			investorId: investor.id,
			frequency: "weekly",
			principal: "1000.50",
			units: "1000.50",
			navAtDeposit: "1",
			highWaterNav: "1",
			openedAt: new Date(now.getTime() - 10 * 86_400_000),
		});

		const calls: CapitalAlertPayload[] = [];
		const spy = spyOn(queueModule, "enqueueBotEvent").mockImplementation(
			async (action, data) => {
				if (action === "capital_alert") {
					calls.push(data as CapitalAlertPayload);
				}
				return {} as never;
			},
		);
		try {
			await sendDailyDigest("paper", now);
		} finally {
			spy.mockRestore();
		}

		const digest = calls.find(
			(call) => call.title === "TEST Daily book digest",
		);
		expect(digest).toBeDefined();
		if (!digest) throw new Error("digest not emitted");

		const state = await getCapitalState("paper");
		const nav = computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		const activeLots = await db
			.select({ principal: capitalInvestments.principal })
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, "paper"),
					eq(capitalInvestments.status, "active"),
				),
			);
		const investedCapital = activeLots.reduce(
			(total, lot) => total + parseMoney(lot.principal),
			0n,
		);

		expect(fieldValue(digest, "Capital")).toBe(
			formatUsdWithCommas(nav.totalValue),
		);
		expect(fieldValue(digest, "Profit")).toBe(
			formatUsdWithCommas(nav.totalValue - investedCapital),
		);
		expect(fieldValue(digest, "Profit")).not.toBe("$0.00");
	});
});
