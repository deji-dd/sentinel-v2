// Logger from the leaf package: importing the utils barrel here recreated
// the database → utils → database cycle (utils' oil-rig modules import
// this package). See packages/utils/src/logger.ts.
import { Logger } from "@sentinel/logger";

import {
	db,
	inArray,
	lt,
	type PgColumn,
	type PgTable,
	type SQL,
} from "../../index";
import {
	capitalMlHealth,
	elimsTeamAttacks,
	elimsTeamSnapshots,
	factionAttackLogs,
	systemMetrics,
	verificationLogs,
	warLedgers,
} from "../schema";

const logger = new Logger("Scheduler", "Maintenance");

/**
 * Rows deleted per retention batch.
 *
 * Retention used to run as a single unbounded `DELETE ... RETURNING id` per
 * table, which (a) seq-scanned the table, (b) held one long transaction while
 * the 5-10s attack feed was writing, and (c) materialised every deleted id in
 * this process purely to log a count. Batching bounds each transaction and keeps
 * the process memory flat.
 */
export const RETENTION_DELETE_CHUNK = 10_000;

/**
 * Deletes rows matching `cutoffFilter` in bounded batches, checking the abort
 * signal between batches so a shutdown or timeout stops promptly instead of
 * leaving an orphaned handler running.
 */
export async function deleteInBatches(
	table: PgTable,
	idColumn: PgColumn,
	cutoffFilter: SQL,
	signal?: AbortSignal,
): Promise<number> {
	let total = 0;
	for (;;) {
		if (signal?.aborted) break;

		const rows = await db
			.select({ id: idColumn })
			.from(table)
			.where(cutoffFilter)
			.limit(RETENTION_DELETE_CHUNK);

		if (rows.length === 0) break;

		await db.delete(table).where(
			inArray(
				idColumn,
				rows.map((row) => row.id),
			),
		);
		total += rows.length;

		if (rows.length < RETENTION_DELETE_CHUNK) break;
	}
	return total;
}

/**
 * Daily system cleanup and retention manager.
 * Retains 90 days of completed WarLedger data and 30 days of VerificationLogs,
 * and executes off-peak historical ledger reconciliations for stocks, crimes, and battlestats.
 */
export async function executeRetentionSweeps(
	signal?: AbortSignal,
): Promise<void> {
	const finishSync = logger.time();

	try {
		const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

		// 1. Retain 90 days of completed WarLedger records (prune older finished wars)
		// `end_time < cutoff` alone already excludes NULL (open) wars, so the
		// redundant IS NOT NULL predicate is dropped.
		const prunedWars = await deleteInBatches(
			warLedgers,
			warLedgers.id,
			lt(warLedgers.endTime, ninetyDaysAgo),
			signal,
		);

		if (prunedWars > 0) {
			logger.info(
				`Pruned ${prunedWars} finished WarLedger records older than 90 days.`,
			);
		}

		// 2. Prune VerificationLogs older than 30 days
		const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
		const prunedLogs = await deleteInBatches(
			verificationLogs,
			verificationLogs.id,
			lt(verificationLogs.createdAt, thirtyDaysAgo),
			signal,
		);

		if (prunedLogs > 0) {
			logger.info(
				`Pruned ${prunedLogs} VerificationLog records older than 30 days.`,
			);
		}

		// 3. Prune faction attack logs older than 7 days. These back the shared
		//    /faction/attacks feed; the retal window is only 5 minutes and merc hit
		//    dedupe is per-contract, so anything older than a week is dead weight.
		const factionAttackCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
		const prunedAttacks = await deleteInBatches(
			factionAttackLogs,
			factionAttackLogs.id,
			lt(factionAttackLogs.createdAt, factionAttackCutoff),
			signal,
		);

		if (prunedAttacks > 0) {
			logger.info(
				`Pruned ${prunedAttacks} faction attack log records older than 7 days.`,
			);
		}

		// 4. Prune system telemetry metrics older than 7 days
		const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
		const prunedMetrics = await deleteInBatches(
			systemMetrics,
			systemMetrics.id,
			lt(systemMetrics.createdAt, sevenDaysAgo),
			signal,
		);

		if (prunedMetrics > 0) {
			logger.info(
				`Pruned ${prunedMetrics} SystemMetrics records older than 7 days.`,
			);
		}

		// 4b. Prune elimination tournament history older than 90 days. Neither
		//     table had any retention: snapshots had accumulated 500k+ rows
		//     (~100MB) and attacks ~690k rows (~188MB), both still read by the
		//     dashboard. 90 days matches the WarLedger window.
		const prunedElimSnapshots = await deleteInBatches(
			elimsTeamSnapshots,
			elimsTeamSnapshots.id,
			lt(elimsTeamSnapshots.capturedAt, ninetyDaysAgo),
			signal,
		);

		if (prunedElimSnapshots > 0) {
			logger.info(
				`Pruned ${prunedElimSnapshots} ElimsTeamSnapshot records older than 90 days.`,
			);
		}

		const prunedElimAttacks = await deleteInBatches(
			elimsTeamAttacks,
			elimsTeamAttacks.id,
			lt(elimsTeamAttacks.detectedAt, ninetyDaysAgo),
			signal,
		);

		if (prunedElimAttacks > 0) {
			logger.info(
				`Pruned ${prunedElimAttacks} ElimsTeamAttack records older than 90 days.`,
			);
		}

		// 4c. Prune capital ML health snapshots older than 90 days. The
		// hourly health cycle writes one row per armed book even when
		// nothing breached, so without a sweep the table grows forever.
		const prunedMlHealth = await deleteInBatches(
			capitalMlHealth,
			capitalMlHealth.id,
			lt(capitalMlHealth.createdAt, ninetyDaysAgo),
			signal,
		);

		if (prunedMlHealth > 0) {
			logger.info(
				`Pruned ${prunedMlHealth} CapitalMlHealth records older than 90 days.`,
			);
		}

		finishSync();
	} catch (error) {
		logger.error("Error executing retention sweeps:", error);
		throw error;
	}
}
