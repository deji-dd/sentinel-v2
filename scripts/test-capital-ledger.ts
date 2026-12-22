import { type CapitalTx, db, sql } from "../packages/database";

/**
 * Test-only fixture cleanup for the live capital ledger.
 *
 * The 0121 migration deliberately makes live `capital_transactions` and
 * `capital_audit_log` rows append-only, so a test cannot remove the fixtures it
 * seeded with a plain DELETE. The table owner can disable triggers, so do that
 * in the same transaction as the cleanup: if the cleanup fails, the rollback
 * restores the guards along with the rows; if it succeeds, both guards are
 * re-enabled before the commit so later tests still see the invariant.
 *
 * Never use this from application code — a live correction belongs in a new,
 * compensating transaction.
 */
export async function cleanupCapitalLedgerFixtures(
	fn: (tx: CapitalTx) => Promise<void>,
): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.execute(
			sql`ALTER TABLE capital_transactions DISABLE TRIGGER USER`,
		);
		await tx.execute(sql`ALTER TABLE capital_audit_log DISABLE TRIGGER USER`);
		await fn(tx);
		await tx.execute(sql`ALTER TABLE capital_transactions ENABLE TRIGGER USER`);
		await tx.execute(sql`ALTER TABLE capital_audit_log ENABLE TRIGGER USER`);
	});
}
