import { describe, expect, test } from "bun:test";

import {
	applyCapitalRuleReestimate,
	capitalAuditLog,
	capitalRuleReestimates,
	db,
	eq,
	getCapitalConfig,
	inArray,
	updateCapitalConfig,
} from "@sentinel/database";

const estimateFields = {
	book: "live",
	asOf: new Date(),
	incumbent: { entrySigma: 1.25, reversalExitSigma: 1 },
	candidates: [],
	decayed: false,
	reasons: [],
	winner: { entrySigma: 1.0, reversalExitSigma: 1.0 },
};

describe("capital rule re-estimate application", () => {
	test("CAS refuses a stale config and commits config + audit + estimate on a match", async () => {
		const before = await getCapitalConfig("live");
		const originalEntry = before.reversalEntrySigma;
		const originalExit = before.reversalExitSigma;
		const createdIds: string[] = [];
		try {
			const stale = await applyCapitalRuleReestimate({
				book: "live",
				expectedUpdatedAt: new Date(0),
				patch: { reversalEntrySigma: 1.0, reversalExitSigma: 1.0 },
				estimate: { ...estimateFields, applied: true, decision: "applied" },
				before: {},
				after: {},
			});
			createdIds.push(stale.estimate.id);
			expect(stale.applied).toBe(false);
			expect(stale.estimate.decision).toBe("held");
			expect((await getCapitalConfig("live")).reversalEntrySigma).toBe(
				originalEntry,
			);

			const applied = await applyCapitalRuleReestimate({
				book: "live",
				expectedUpdatedAt: before.updatedAt,
				patch: { reversalEntrySigma: 1.0, reversalExitSigma: 1.0 },
				estimate: { ...estimateFields, applied: true, decision: "applied" },
				before: { reversalEntrySigma: originalEntry },
				after: { reversalEntrySigma: 1.0 },
			});
			createdIds.push(applied.estimate.id);
			expect(applied.applied).toBe(true);
			expect(applied.estimate.decision).toBe("applied");
			const after = await getCapitalConfig("live");
			expect(after.reversalEntrySigma).toBe(1.0);
			expect(after.reversalExitSigma).toBe(1.0);

			const audits = await db
				.select()
				.from(capitalAuditLog)
				.where(eq(capitalAuditLog.action, "capital.alpha.reestimate"));
			expect(audits.length).toBeGreaterThan(0);
		} finally {
			if (createdIds.length > 0) {
				await db
					.delete(capitalRuleReestimates)
					.where(inArray(capitalRuleReestimates.id, createdIds));
			}
			await updateCapitalConfig(
				"live",
				{ reversalEntrySigma: originalEntry, reversalExitSigma: originalExit },
				null,
			);
		}
	});
});
