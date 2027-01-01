import { beforeAll, describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { parseMoney } from "../../utils/src/capital-money";
import {
	capitalAuditLog,
	capitalTransactions,
	db,
	ensureCapitalBooks,
	eq,
} from "../index";

/** Drizzle wraps the Postgres error; the trigger message is on its cause. */
function errorText(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = (error as Error & { cause?: unknown }).cause;
	return `${error.message} ${cause instanceof Error ? cause.message : String(cause ?? "")}`;
}

/**
 * The 0121 migration makes live money records append-only. Each test inserts a
 * synthetic live row inside a transaction that is rolled back by the failed
 * statement, so the isolated test database is never left with the fixture.
 */
const liveTransaction = {
	book: "live",
	type: "adjustment",
	amount: "0",
	source: "test:immutability",
	occurredAt: new Date(),
};

describe("capital ledger immutability", () => {
	beforeAll(async () => {
		await ensureCapitalBooks();
	});

	test("blocks UPDATE of a live capital transaction", async () => {
		let error: unknown;
		try {
			await db.transaction(async (tx) => {
				const [row] = await tx
					.insert(capitalTransactions)
					.values(liveTransaction)
					.returning({ id: capitalTransactions.id });
				await tx
					.update(capitalTransactions)
					.set({ amount: "1" })
					.where(eq(capitalTransactions.id, row!.id));
			});
		} catch (caught) {
			error = caught;
		}
		expect(errorText(error)).toContain("append-only");
	});

	test("blocks DELETE of a live capital transaction", async () => {
		let error: unknown;
		try {
			await db.transaction(async (tx) => {
				const [row] = await tx
					.insert(capitalTransactions)
					.values(liveTransaction)
					.returning({ id: capitalTransactions.id });
				await tx
					.delete(capitalTransactions)
					.where(eq(capitalTransactions.id, row!.id));
			});
		} catch (caught) {
			error = caught;
		}
		expect(errorText(error)).toContain("append-only");
	});

	test("blocks TRUNCATE while a live transaction exists", async () => {
		let error: unknown;
		try {
			await db.transaction(async (tx) => {
				await tx.insert(capitalTransactions).values(liveTransaction);
				await tx.execute(sql`TRUNCATE capital_transactions`);
			});
		} catch (caught) {
			error = caught;
		}
		expect(errorText(error)).toContain("cannot be truncated");
	});

	test("blocks UPDATE of a live audit row", async () => {
		let error: unknown;
		try {
			await db.transaction(async (tx) => {
				const [row] = await tx
					.insert(capitalAuditLog)
					.values({
						book: "live",
						action: "test_immutability",
						entityType: "test",
						entityId: "test-immutability",
					})
					.returning({ id: capitalAuditLog.id });
				await tx
					.update(capitalAuditLog)
					.set({ note: "edited" })
					.where(eq(capitalAuditLog.id, row!.id));
			});
		} catch (caught) {
			error = caught;
		}
		expect(errorText(error)).toContain("append-only");
	});

	test("keeps the paper fixture mutable for resets", async () => {
		const updated = await db.transaction(async (tx) => {
			const [row] = await tx
				.insert(capitalTransactions)
				.values({ ...liveTransaction, book: "paper" })
				.returning({ id: capitalTransactions.id });
			const [changed] = await tx
				.update(capitalTransactions)
				.set({ amount: "1" })
				.where(eq(capitalTransactions.id, row!.id))
				.returning({ amount: capitalTransactions.amount });
			await tx
				.delete(capitalTransactions)
				.where(eq(capitalTransactions.id, row!.id));
			return changed?.amount;
		});
		expect(parseMoney(updated ?? "0")).toBe(parseMoney("1"));
	});
});
