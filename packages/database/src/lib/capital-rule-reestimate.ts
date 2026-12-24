/**
 * Persistence and optimistic-concurrency helpers for the automated reversal
 * alpha re-estimation. Mirrors the ML health guard's transaction pattern: a
 * config change, its audit row and the estimate that justified it commit
 * together, and the config update is a compare-and-swap on the row the worker
 * evaluated so a concurrent operator edit is never silently overwritten.
 */
import { and, desc, eq, sql } from "drizzle-orm";

import { db } from "../../index";
import {
	capitalAuditLog,
	capitalBookConfigs,
	type CapitalRuleReestimateRow,
	capitalRuleReestimates,
	type NewCapitalRuleReestimateRow,
} from "../schema/capital";

export async function getLatestCapitalRuleReestimate(
	book: string,
): Promise<CapitalRuleReestimateRow | null> {
	const [row] = await db
		.select()
		.from(capitalRuleReestimates)
		.where(eq(capitalRuleReestimates.book, book))
		.orderBy(desc(capitalRuleReestimates.createdAt))
		.limit(1);
	return row ?? null;
}

export async function insertCapitalRuleReestimate(
	row: NewCapitalRuleReestimateRow,
): Promise<CapitalRuleReestimateRow> {
	const [inserted] = await db
		.insert(capitalRuleReestimates)
		.values(row)
		.returning();
	if (!inserted) throw new Error("Failed to insert capital rule re-estimate.");
	return inserted;
}

/**
 * Apply a winning candidate to the live alpha thresholds and record it beside
 * the estimate. The config update is conditional on the exact `updated_at`
 * the worker read before its multi-second backtest; zero rows means an
 * operator changed the config meanwhile, in which case no audit and no
 * `applied=true` estimate is written.
 */
export async function applyCapitalRuleReestimate(input: {
	book: string;
	expectedUpdatedAt: Date;
	patch: { reversalEntrySigma: number; reversalExitSigma: number };
	estimate: NewCapitalRuleReestimateRow;
	before: Record<string, unknown>;
	after: Record<string, unknown>;
}): Promise<{ applied: boolean; estimate: CapitalRuleReestimateRow }> {
	return db.transaction(async (tx) => {
		const updated = await tx
			.update(capitalBookConfigs)
			.set({
				reversalEntrySigma: input.patch.reversalEntrySigma,
				reversalExitSigma: input.patch.reversalExitSigma,
				updatedAt: new Date(),
				updatedBy: "system:alpha_reestimate",
			})
			.where(
				and(
					eq(capitalBookConfigs.book, input.book),
					sql`date_trunc('milliseconds', ${capitalBookConfigs.updatedAt}) = date_trunc('milliseconds', ${input.expectedUpdatedAt.toISOString()}::timestamptz)`,
				),
			)
			.returning({ book: capitalBookConfigs.book });
		const applied = updated.length > 0;

		if (applied) {
			await tx.insert(capitalAuditLog).values({
				book: input.book,
				actorDiscordId: null,
				action: "capital.alpha.reestimate",
				entityType: "capital_book_config",
				entityId: input.book,
				before: input.before,
				after: input.after,
				note: "Automatic quarterly reversal-alpha re-estimation.",
			});
		}

		const [estimate] = await tx
			.insert(capitalRuleReestimates)
			.values({
				...input.estimate,
				applied,
				decision: applied ? "applied" : "held",
				patch: applied ? input.patch : null,
				winner: applied ? input.estimate.winner : null,
				reasons: applied
					? input.estimate.reasons
					: [
							...(input.estimate.reasons ?? []),
							"config changed concurrently; candidate not applied",
						],
			})
			.returning();
		if (!estimate) {
			throw new Error("Failed to insert capital rule re-estimate.");
		}
		return { applied, estimate };
	});
}
