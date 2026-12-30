import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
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
import type { CapitalPersonalAlertPayload } from "@sentinel/schemas";
import {
	allocateValue,
	computeNav,
	formatUsdWithCommas,
	parseMoney,
	parseUnits,
	valueOfUnits,
} from "@sentinel/utils";

import { runCapitalInvestorDigests } from "../src/handlers/stocks/personal-alerts";

const DIGEST_STATE = "capital:personal-alerts:digest:paper";
const OWNER_ID = `portfolio-digest-test-owner-${crypto.randomUUID()}`;

let previousOwner: string | undefined;
let previousDigestState: Awaited<ReturnType<typeof getWorkerState>> | undefined;
const createdInvestorIds: string[] = [];
const createdTransactionIds: string[] = [];

function usdField(call: CapitalPersonalAlertPayload, name: string): string {
	return call.fields?.find((field) => field.name === name)?.value ?? "";
}

beforeAll(async () => {
	previousDigestState = await getWorkerState(DIGEST_STATE);
	previousOwner = process.env.DISCORD_USER_ID;
	process.env.DISCORD_USER_ID = OWNER_ID;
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
	if (previousDigestState) {
		await db
			.insert(workerState)
			.values(previousDigestState)
			.onConflictDoUpdate({
				target: workerState.workerId,
				set: {
					init: previousDigestState.init,
					status: previousDigestState.status,
					lastError: previousDigestState.lastError,
					cursor: previousDigestState.cursor,
					lastRunAt: previousDigestState.lastRunAt,
					details: previousDigestState.details,
					createdAt: previousDigestState.createdAt,
					updatedAt: previousDigestState.updatedAt,
				},
			});
	} else {
		await db.delete(workerState).where(eq(workerState.workerId, DIGEST_STATE));
	}
	if (previousOwner === undefined) delete process.env.DISCORD_USER_ID;
	else process.env.DISCORD_USER_ID = previousOwner;
});

describe("daily portfolio digest", () => {
	test("reports profit as your value minus principal instead of unit price", async () => {
		const now = new Date(Date.now() + 1000);
		await db.delete(workerState).where(eq(workerState.workerId, DIGEST_STATE));

		const [investor] = await db
			.insert(capitalInvestors)
			.values({
				book: "paper",
				kind: "test",
				displayName: "Portfolio Digest Test",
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
		// Pin the book's unit price at 1.25 so the lot has a real, nonzero profit.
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
			cumulativePayouts: "25",
			openedAt: new Date(now.getTime() - 10 * 86_400_000),
		});

		const calls: CapitalPersonalAlertPayload[] = [];
		const spy = spyOn(queueModule, "enqueueBotEvent").mockImplementation(
			async (action, data) => {
				if (action === "capital_personal_alert") {
					calls.push(data as CapitalPersonalAlertPayload);
				}
				return {} as never;
			},
		);
		try {
			await runCapitalInvestorDigests(now);
		} finally {
			spy.mockRestore();
		}

		const mine = calls.filter(
			(call) =>
				call.investorId === investor.id &&
				call.title === "Your daily portfolio digest",
		);
		expect(mine).toHaveLength(1);
		const digest = mine[0];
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
		const currentValue = allocateValue(
			nav.totalValue,
			nav.units,
			parseUnits("1000.50"),
		);
		expect(usdField(digest, "Your value")).toBe(
			formatUsdWithCommas(currentValue),
		);
		expect(usdField(digest, "Profit")).toBe(
			formatUsdWithCommas(currentValue - parseMoney("1000.50")),
		);
		expect(usdField(digest, "Profit")).not.toBe("$0.00");
		expect(digest.fields?.some((field) => field.name === "Unit price")).toBe(
			false,
		);
	});
});
