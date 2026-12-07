import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";

import { db } from "../../index";
import {
	capitalAuditLog,
	capitalBookConfigs,
	capitalMlHealth,
	type CapitalMlHealthRow,
	type CapitalMlModelRow,
	capitalMlModels,
	type CapitalMlPredictionRow,
	capitalMlPredictions,
	type CapitalMlRunRow,
	capitalMlRuns,
	type NewCapitalMlHealthRow,
	type NewCapitalMlModelRow,
	type NewCapitalMlPredictionRow,
	type NewCapitalMlRunRow,
} from "../schema/capital";

/** The model the engine should use, or null when nothing has been trained. */
export async function getActiveCapitalMlModel(): Promise<CapitalMlModelRow | null> {
	const [row] = await db
		.select()
		.from(capitalMlModels)
		.where(eq(capitalMlModels.active, true))
		.orderBy(desc(capitalMlModels.trainedAt))
		.limit(1);
	return row ?? null;
}

export async function getCapitalMlModel(
	id: string,
): Promise<CapitalMlModelRow | null> {
	const [row] = await db
		.select()
		.from(capitalMlModels)
		.where(eq(capitalMlModels.id, id))
		.limit(1);
	return row ?? null;
}

export async function listCapitalMlModels(
	limit = 10,
): Promise<CapitalMlModelRow[]> {
	return db
		.select()
		.from(capitalMlModels)
		.orderBy(desc(capitalMlModels.trainedAt))
		.limit(limit);
}

/** Inserts a trained model; optionally makes it the only active row. */
export async function insertCapitalMlModel(
	model: NewCapitalMlModelRow,
	options: { activate?: boolean } = {},
): Promise<CapitalMlModelRow> {
	return db.transaction(async (tx) => {
		if (options.activate) {
			await tx
				.update(capitalMlModels)
				.set({ active: false, updatedAt: new Date() })
				.where(eq(capitalMlModels.active, true));
		}
		const [row] = await tx
			.insert(capitalMlModels)
			.values({ ...model, active: options.activate ?? false })
			.returning();
		if (!row) throw new Error("Failed to insert capital ML model.");
		return row;
	});
}

export async function insertCapitalMlPrediction(
	row: NewCapitalMlPredictionRow,
): Promise<CapitalMlPredictionRow> {
	const [created] = await db
		.insert(capitalMlPredictions)
		.values(row)
		.returning();
	if (!created) throw new Error("Failed to insert capital ML prediction.");
	return created;
}

/** Predictions whose horizon has elapsed and whose outcome is not filled yet. */
export async function getPendingCapitalMlPredictions(
	before: Date,
	limit = 200,
): Promise<CapitalMlPredictionRow[]> {
	return db
		.select()
		.from(capitalMlPredictions)
		.where(
			and(
				isNull(capitalMlPredictions.evaluatedAt),
				lt(capitalMlPredictions.createdAt, before),
			),
		)
		.orderBy(capitalMlPredictions.createdAt)
		.limit(limit);
}

export async function completeCapitalMlPrediction(
	id: string,
	outcome: { realizedReturnPct: number; barrierHit: -1 | 0 | 1 },
): Promise<void> {
	await db
		.update(capitalMlPredictions)
		.set({
			evaluatedAt: new Date(),
			realizedReturnPct: outcome.realizedReturnPct,
			barrierHit: outcome.barrierHit,
		})
		.where(eq(capitalMlPredictions.id, id));
}

/** Records an immutable training run for later reproducibility. */
export async function insertCapitalMlRun(
	run: NewCapitalMlRunRow,
): Promise<CapitalMlRunRow> {
	const [row] = await db.insert(capitalMlRuns).values(run).returning();
	if (!row) throw new Error("Failed to insert capital ML run.");
	return row;
}

/**
 * Scored predictions in a trailing window, newest first.
 *
 * `modelId` restricts the window to one model's predictions: a freshly
 * activated model must be judged on its own outcomes, never its
 * predecessor's (for up to a full window after promotion). The limit
 * keeps the NEWEST rows — ordering oldest-first with a limit silently
 * froze the sample at the window's oldest predictions once the table
 * outgrew it.
 */
export async function getEvaluatedCapitalMlPredictions(
	book: string,
	since: Date,
	options: { limit?: number; modelId?: string } = {},
) {
	// Column projection on purpose: the health cycle needs only the
	// probability/label/return/createdAt columns, and selecting whole
	// rows drags the `features` jsonb of up to 2000 rows hourly per book.
	return db
		.select({
			probability: capitalMlPredictions.probability,
			barrierHit: capitalMlPredictions.barrierHit,
			realizedReturnPct: capitalMlPredictions.realizedReturnPct,
			createdAt: capitalMlPredictions.createdAt,
		})
		.from(capitalMlPredictions)
		.where(
			and(
				eq(capitalMlPredictions.book, book),
				gte(capitalMlPredictions.createdAt, since),
				gte(capitalMlPredictions.evaluatedAt, since),
				options.modelId !== undefined
					? eq(capitalMlPredictions.modelId, options.modelId)
					: undefined,
			),
		)
		.orderBy(desc(capitalMlPredictions.createdAt))
		.limit(options.limit ?? 2000);
}

/** Records an hourly health snapshot for the auto-disable guard. */
export async function insertCapitalMlHealth(
	health: NewCapitalMlHealthRow,
): Promise<CapitalMlHealthRow> {
	const [row] = await db.insert(capitalMlHealth).values(health).returning();
	if (!row) throw new Error("Failed to insert capital ML health row.");
	return row;
}

/**
 * Most recent health snapshot for one book and model, or null.
 * `since` bounds recency: the ML health guard's persistence rule must
 * only ever look at the immediately preceding cycle, never a stale row
 * from before a re-enable or an outage.
 */
export async function getLatestCapitalMlHealth(
	book: string,
	modelId: string,
	options: { since?: Date } = {},
): Promise<CapitalMlHealthRow | null> {
	const [row] = await db
		.select()
		.from(capitalMlHealth)
		.where(
			and(
				eq(capitalMlHealth.book, book),
				eq(capitalMlHealth.modelId, modelId),
				options.since !== undefined
					? gte(capitalMlHealth.createdAt, options.since)
					: undefined,
			),
		)
		.orderBy(desc(capitalMlHealth.createdAt))
		.limit(1);
	return row ?? null;
}

/**
 * Atomically disables ML on a book for a health breach: the conditional
 * config update, the audit row and the health snapshot commit together
 * or not at all, so the audit/health trail can never claim "disabled"
 * for a config change that did not land.
 *
 * The update is conditional on ML still being enabled with the kill
 * switch armed (`mlEnabled = true AND mlKillSwitchEnabled = true`): if
 * an operator changed the config after the health cycle read it, the
 * update matches zero rows, nothing is disabled or audited as disabled,
 * and the health snapshot records `action: "none"`. When
 * `expectedUpdatedAt` is supplied it joins the WHERE as a
 * compare-and-swap on the exact config row the cycle evaluated, so an
 * operator edit that leaves both flags true (disable→re-enable, other
 * patches bumping `updated_at`) also matches zero rows instead of
 * disabling a config this cycle never saw. Returns whether ML was
 * actually disabled by this call.
 */
export async function disableCapitalMlOnHealthBreach(input: {
	book: string;
	reason: string;
	health: NewCapitalMlHealthRow;
	expectedUpdatedAt?: Date;
}): Promise<boolean> {
	return db.transaction(async (tx) => {
		const updated = await tx
			.update(capitalBookConfigs)
			.set({
				mlEnabled: false,
				mlDisabledAt: new Date(),
				mlDisabledReason: input.reason,
				updatedAt: new Date(),
				updatedBy: null,
			})
			.where(
				and(
					eq(capitalBookConfigs.book, input.book),
					eq(capitalBookConfigs.mlEnabled, true),
					eq(capitalBookConfigs.mlKillSwitchEnabled, true),
					input.expectedUpdatedAt !== undefined
						? // Truncate DB-side to milliseconds: a JS Date is
							// ms-precision, but rows seeded by DB defaultNow()
							// carry microsecond fractions that read back
							// truncated — a plain equality would then never
							// match and the CAS would fail every cycle. The
							// expected value travels as an ISO string (the
							// postgres driver cannot bind a raw Date inside
							// a sql`` template).
							sql`date_trunc('milliseconds', ${capitalBookConfigs.updatedAt}) = date_trunc('milliseconds', ${input.expectedUpdatedAt.toISOString()}::timestamptz)`
						: undefined,
				),
			)
			.returning({ book: capitalBookConfigs.book });
		const disabled = updated.length > 0;

		if (disabled) {
			await tx.insert(capitalAuditLog).values({
				book: input.book,
				actorDiscordId: null,
				action: "capital.ml.kill_switch",
				entityType: "capital_book_config",
				entityId: input.book,
				before: { mlEnabled: true },
				after: { mlEnabled: false, reason: input.reason },
				note: "Automatic ML disable on health drift.",
			});
		}

		await tx.insert(capitalMlHealth).values({
			...input.health,
			action: disabled ? "disabled" : "none",
		});
		return disabled;
	});
}
