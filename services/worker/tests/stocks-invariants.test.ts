import { afterEach, describe, expect, test } from "bun:test";

import {
	capitalInvestments,
	capitalPayoutObligations,
	capitalPositions,
	capitalTransactions,
	db,
	eq,
	resetCapitalPaperBook,
	sql,
} from "@sentinel/database";

import { collectCapitalInvariantBreaches } from "../src/handlers/stocks/invariants";

const PAPER_STARTING_CASH = "150000000000";

async function resetBook(): Promise<void> {
	await resetCapitalPaperBook(PAPER_STARTING_CASH, null);
}

describe("capital invariants", () => {
	afterEach(resetBook);

	test("a freshly reset paper book passes every invariant", async () => {
		await resetBook();
		expect(await collectCapitalInvariantBreaches("paper")).toEqual([]);
	});

	test("flags unit movements that do not match the investor lots", async () => {
		await resetBook();
		await db
			.update(capitalInvestments)
			.set({ units: sql`${capitalInvestments.units} + 1` })
			.where(eq(capitalInvestments.book, "paper"));

		const breaches = await collectCapitalInvariantBreaches("paper");
		expect(breaches.map((breach) => breach.kind)).toContain(
			"capital_units_invariant",
		);
	});

	test("flags a transaction that points at a missing investment", async () => {
		await resetBook();
		await db.insert(capitalTransactions).values({
			book: "paper",
			type: "test_orphan",
			investmentId: "missing-investment",
			amount: "0",
			source: "test:invariants",
			occurredAt: new Date(),
		});

		const breaches = await collectCapitalInvariantBreaches("paper");
		expect(breaches.map((breach) => breach.kind)).toContain(
			"capital_links_invariant",
		);
	});

	test("flags a payout obligation whose amounts do not add up", async () => {
		await resetBook();
		const [lot] = await db
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.book, "paper"))
			.limit(1);
		if (!lot) throw new Error("Paper reset did not create an investment.");
		const now = new Date();
		await db.insert(capitalPayoutObligations).values({
			book: "paper",
			investmentId: lot.id,
			investorId: lot.investorId,
			frequency: "weekly",
			periodStart: now,
			periodEnd: now,
			dueAt: now,
			grossAmount: "100",
			feeAmount: "10",
			roundingAmount: "0",
			netAmount: "50",
			paidAmount: "0",
			remainingAmount: "100",
			status: "due",
			highWaterNav: "1",
			navAtCreation: "1",
		});

		const breaches = await collectCapitalInvariantBreaches("paper");
		expect(breaches.map((breach) => breach.kind)).toContain(
			"capital_obligations_invariant",
		);
	});

	test("flags a position with negative shares", async () => {
		await resetBook();
		await db.insert(capitalPositions).values({
			book: "paper",
			stockId: 9_000_011,
			shares: -1,
			costBasis: "0",
		});

		const breaches = await collectCapitalInvariantBreaches("paper");
		expect(breaches.map((breach) => breach.kind)).toContain(
			"capital_positions_invariant",
		);
	});
});
