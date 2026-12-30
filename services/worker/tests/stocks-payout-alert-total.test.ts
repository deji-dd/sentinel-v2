import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
	capitalInvestments,
	capitalInvestors,
	capitalPayoutObligations,
	db,
	eq,
	workerState,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";
import type { CapitalPersonalAlertPayload } from "@sentinel/schemas";

import { runCapitalPersonalAlertsCycle } from "../src/handlers/stocks/personal-alerts";

const PAPER_PAYOUT_STATE = "capital:personal-alerts:payouts:paper";
const LIVE_PAYOUT_STATE = "capital:personal-alerts:payouts:live";
const OWNER_ID = `payout-alert-test-owner-${crypto.randomUUID()}`;

let previousOwner: string | undefined;
let previousPaperCursor: number | null = null;
let previousLiveCursor: number | null = null;
const createdInvestorIds: string[] = [];

async function setCursor(
	workerId: string,
	cursor: number | null,
): Promise<void> {
	if (cursor === null) {
		await db.delete(workerState).where(eq(workerState.workerId, workerId));
		return;
	}
	await db
		.insert(workerState)
		.values({ workerId, cursor, lastRunAt: new Date() })
		.onConflictDoUpdate({
			target: workerState.workerId,
			set: { cursor, lastRunAt: new Date() },
		});
}

async function getCursor(workerId: string): Promise<number | null> {
	const [row] = await db
		.select({ cursor: workerState.cursor })
		.from(workerState)
		.where(eq(workerState.workerId, workerId))
		.limit(1);
	return row?.cursor ?? null;
}

beforeAll(async () => {
	previousPaperCursor = await getCursor(PAPER_PAYOUT_STATE);
	previousLiveCursor = await getCursor(LIVE_PAYOUT_STATE);
	previousOwner = process.env.DISCORD_USER_ID;
	process.env.DISCORD_USER_ID = OWNER_ID;
});

afterAll(async () => {
	for (const id of createdInvestorIds) {
		await db
			.delete(capitalPayoutObligations)
			.where(eq(capitalPayoutObligations.investorId, id));
		await db
			.delete(capitalInvestments)
			.where(eq(capitalInvestments.investorId, id));
		await db.delete(capitalInvestors).where(eq(capitalInvestors.id, id));
	}
	await setCursor(PAPER_PAYOUT_STATE, previousPaperCursor);
	await setCursor(LIVE_PAYOUT_STATE, previousLiveCursor);
	if (previousOwner === undefined) delete process.env.DISCORD_USER_ID;
	else process.env.DISCORD_USER_ID = previousOwner;
});

async function makeObligation(
	investorId: string,
	amount: { gross: string; fee: string; net: string },
	stamp: Date,
) {
	const [lot] = await db
		.insert(capitalInvestments)
		.values({
			book: "paper",
			investorId,
			frequency: "weekly",
			principal: "1000",
			units: "1000",
			navAtDeposit: "1",
			highWaterNav: "1",
			openedAt: stamp,
		})
		.returning();
	if (!lot) throw new Error("lot not created");
	return db
		.insert(capitalPayoutObligations)
		.values({
			book: "paper",
			investmentId: lot.id,
			investorId,
			frequency: "weekly",
			periodStart: invoiceStart(stamp),
			periodEnd: stamp,
			dueAt: stamp,
			grossAmount: amount.gross,
			feeAmount: amount.fee,
			netAmount: amount.net,
			remainingAmount: amount.gross,
			status: "due",
			highWaterNav: "1",
			navAtCreation: "1",
		})
		.returning();
}

function invoiceStart(stamp: Date): Date {
	return new Date(stamp.getTime() - 7 * 86_400_000);
}

describe("personal payout alert totals", () => {
	test("keeps one alert per lot and adds the combined total", async () => {
		const now = new Date(Date.now() + 1000);
		await setCursor(PAPER_PAYOUT_STATE, now.getTime() - 60_000);
		await setCursor(LIVE_PAYOUT_STATE, now.getTime());

		const [investor] = await db
			.insert(capitalInvestors)
			.values({
				book: "paper",
				kind: "test",
				displayName: "Payout Total Test",
				frequency: "weekly",
				payoutMode: "cash",
			})
			.returning();
		if (!investor) throw new Error("investor not created");
		createdInvestorIds.push(investor.id);

		const obligationA = await makeObligation(
			investor.id,
			{ gross: "100", fee: "15", net: "85" },
			now,
		);
		const obligationB = await makeObligation(
			investor.id,
			{ gross: "200", fee: "30", net: "170" },
			now,
		);
		expect(obligationA[0]?.id).toBeTruthy();
		expect(obligationB[0]?.id).toBeTruthy();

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
			await runCapitalPersonalAlertsCycle(now);
		} finally {
			spy.mockRestore();
		}

		const mine = calls.filter((call) => call.investorId === investor.id);
		expect(mine).toHaveLength(2);
		const totals = mine.map(
			(call) => call.fields?.find((field) => field.name === "Total")?.value,
		);
		expect(totals).toEqual([
			"$255.00 net across 2 lots",
			"$255.00 net across 2 lots",
		]);
		const nets = mine.map(
			(call) => call.fields?.find((field) => field.name === "Net")?.value,
		);
		expect(nets.sort()).toEqual(["$170.00", "$85.00"]);
		const lots = mine.map(
			(call) => call.fields?.find((field) => field.name === "Lot")?.value,
		);
		expect(new Set(lots).size).toBe(2);
		expect(mine.every((call) => call.kind === "payout_due")).toBe(true);
	});
});
