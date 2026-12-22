/**
 * A Discord "record as fund trade" decision books an unmatched Torn buy. The
 * fill must be stamped with the trade time carried on the issue, not with the
 * moment the owner clicked the button.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
	and,
	capitalFills,
	capitalPositions,
	capitalReconciliationIssues,
	capitalTransactions,
	db,
	eq,
	sql,
} from "@sentinel/database";

import { cleanupCapitalLedgerFixtures } from "../../../scripts/test-capital-ledger";
import { handleCapitalTradeButton } from "../src/lib/capital-alert-distributor";

const STOCK_ID = 900022;
const LOG_ID = `test-decision-fill-${crypto.randomUUID().slice(0, 8)}`;
const OWNER = `capital-decision-owner-${crypto.randomUUID()}`;
const previousDirectorId = process.env.DISCORD_USER_ID;

async function cleanup(): Promise<void> {
	await db.delete(capitalFills).where(eq(capitalFills.sourceLogId, LOG_ID));
	await cleanupCapitalLedgerFixtures(async (tx) => {
		await tx
			.delete(capitalTransactions)
			.where(
				and(
					eq(capitalTransactions.book, "live"),
					eq(capitalTransactions.stockId, STOCK_ID),
				),
			);
	});
	await db
		.delete(capitalPositions)
		.where(
			and(
				eq(capitalPositions.book, "live"),
				eq(capitalPositions.stockId, STOCK_ID),
			),
		);
	await db
		.delete(capitalReconciliationIssues)
		.where(sql`${capitalReconciliationIssues.details}->>'logId' = ${LOG_ID}`);
}

describe("capital trade decision fill", () => {
	beforeAll(async () => {
		process.env.DISCORD_USER_ID = OWNER;
		await cleanup();
	});

	afterAll(async () => {
		await cleanup();
		if (previousDirectorId === undefined) {
			delete process.env.DISCORD_USER_ID;
		} else {
			process.env.DISCORD_USER_ID = previousDirectorId;
		}
	});

	test("books the fill at the Torn trade time carried on the issue", async () => {
		const boughtAt = new Date(
			Math.floor((Date.now() - 12 * 60_000) / 1000) * 1000,
		);
		const [issue] = await db
			.insert(capitalReconciliationIssues)
			.values({
				book: "live",
				kind: "unmatched_buy",
				title: "Unmatched buy: TEST",
				detail: "Test unmatched buy.",
				stockId: STOCK_ID,
				amount: "50000",
				details: {
					logId: LOG_ID,
					stockId: STOCK_ID,
					side: "buy",
					shares: 500,
					price: 100,
					fees: 0,
					timestamp: Math.floor(boughtAt.getTime() / 1000),
				},
			})
			.returning();
		if (!issue) throw new Error("fixture issue failed");

		const interaction = {
			isButton: () => true,
			user: { id: OWNER },
			customId: `capital_trade:${issue.id}:fund`,
			reply: async () => {},
			update: async () => {},
			followUp: async () => {},
		} as never;

		await handleCapitalTradeButton(interaction);

		const [fill] = await db
			.select()
			.from(capitalFills)
			.where(eq(capitalFills.sourceLogId, LOG_ID));
		expect(fill).toBeDefined();
		expect(fill?.source).toBe("decision");
		expect(fill?.shares).toBe(500);
		expect(fill?.occurredAt.getTime()).toBe(boughtAt.getTime());
		expect(fill?.occurredAt.getTime()).toBeLessThan(Date.now() - 11 * 60_000);

		const [tx] = await db
			.select()
			.from(capitalTransactions)
			.where(
				and(
					eq(capitalTransactions.book, "live"),
					eq(capitalTransactions.stockId, STOCK_ID),
					eq(capitalTransactions.type, "buy"),
				),
			);
		expect(tx?.occurredAt.getTime()).toBe(boughtAt.getTime());

		const [position] = await db
			.select()
			.from(capitalPositions)
			.where(
				and(
					eq(capitalPositions.book, "live"),
					eq(capitalPositions.stockId, STOCK_ID),
				),
			);
		expect(position?.openedAt?.getTime()).toBe(boughtAt.getTime());

		const [resolved] = await db
			.select()
			.from(capitalReconciliationIssues)
			.where(eq(capitalReconciliationIssues.id, issue.id));
		expect(resolved?.status).toBe("resolved");
	});
});
