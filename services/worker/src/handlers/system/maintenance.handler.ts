import {
	executeRetentionSweeps,
	reconcileTargetGuildsAndModules,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import { Logger } from "@sentinel/utils";

import { reconcileHistoricalBattlestatsLogs } from "../../subscribers/personal/battlestats";
import { reconcileHistoricalCrimeLogs } from "../../subscribers/personal/crimes";
import { reconcileHistoricalStockLogs } from "../../subscribers/personal/stocks";

const logger = new Logger("Worker", "Maintenance");

/**
 * Off-peak, low-frequency system sweeps that are not retention.
 *
 * These are the slow, unbounded parts: guild/module reconciliation plus the
 * historical ledger reconciliations, each of which loads an entire missing
 * backlog into memory. Kept separate from retention so a slow or failing sweep
 * here can never delay or block the bounded retention deletes.
 */
export async function runSystemMaintenanceCycle(
	signal?: AbortSignal,
): Promise<void> {
	const finishSync = logger.time();

	try {
		if (signal?.aborted) return;

		// 1. Personal ledger historical reconciliation sweeps
		try {
			const stockResult = await reconcileHistoricalStockLogs();
			if (stockResult.replayed > 0) {
				logger.info(
					`Reconciled ${stockResult.replayed} historical stock ledger records during maintenance.`,
				);
			}
		} catch (err) {
			logger.error(
				"Error reconciling historical stock logs during maintenance:",
				err,
			);
		}

		try {
			const crimeResult = await reconcileHistoricalCrimeLogs();
			if (crimeResult.replayed > 0) {
				logger.info(
					`Reconciled ${crimeResult.replayed} historical crime ledger records during maintenance.`,
				);
			}
		} catch (err) {
			logger.error(
				"Error reconciling historical crime logs during maintenance:",
				err,
			);
		}

		try {
			const bsResult = await reconcileHistoricalBattlestatsLogs();
			if (bsResult.replayed > 0) {
				logger.info(
					`Reconciled ${bsResult.replayed} historical battlestats ledger records during maintenance.`,
				);
			}
		} catch (err) {
			logger.error(
				"Error reconciling historical battlestats logs during maintenance:",
				err,
			);
		}

		if (signal?.aborted) return;

		// 2. Guild configuration & module cleanup sweep (reconciles against current env settings)
		try {
			const cleanupResult = await reconcileTargetGuildsAndModules();
			if (cleanupResult.deauthorizedGuilds.length > 0) {
				logger.warn(
					`Maintenance: Deauthorized ${cleanupResult.deauthorizedGuilds.length} stale guild(s) and disabled ${cleanupResult.deactivatedModulesCount} orphaned module(s): [${cleanupResult.deauthorizedGuilds.join(", ")}]`,
				);
			} else {
				logger.info(
					`Maintenance: Verified ${cleanupResult.reconciledGuilds.length} target guild(s) - all active modules aligned with current environment.`,
				);
			}
		} catch (err) {
			logger.error(
				"Error reconciling guild configurations during maintenance:",
				err,
			);
		}

		// 3. Trigger bot to clean up 1-week-old archived mercenary channels
		try {
			void enqueueBotEvent("cleanup_archived_merc_channels", {
				maxAgeDays: 7,
			}).catch((err) =>
				logger.warn("Error enqueueing archived merc channel cleanup:", err),
			);
		} catch (mercErr) {
			logger.warn("Error enqueueing archived merc channel cleanup:", mercErr);
		}

		finishSync();
	} catch (error) {
		logger.error("Error executing system maintenance sweeps:", error);
		throw error;
	}
}

/**
 * Full maintenance pass: retention sweeps followed by the off-peak system sweeps.
 *
 * Retained as the single entry point for callers that want everything, but
 * both halves now run as independent queued jobs — retention as a queued
 * `system:retention` job and these sweeps as a queued `system:maintenance`
 * job — so that neither can block or fail the other, and so retention can run
 * far more often than the expensive daily reconciliations.
 */
export async function executeMaintenance(signal?: AbortSignal): Promise<void> {
	await executeRetentionSweeps(signal);
	await runSystemMaintenanceCycle(signal);
}
