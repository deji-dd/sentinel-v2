import { runBulkVerificationJob } from "./handlers/bot/bulk-verification";
import { runFactionMonitoringCycle } from "./handlers/bot/monitoring.handler";
import { runVerificationCycle } from "./handlers/bot/verification.handler";
import { runElimsMemberStatsCycle } from "./handlers/elimination/member-stats.handler";
import { runElimsTrackingCycle } from "./handlers/elimination/team-tracker.handler";
import { runLogSyncCycle } from "./handlers/personal/log-manager.handler";
import { runPersonalReferenceCycle } from "./handlers/personal/references.handler";
import { runPersonalStateCycle } from "./handlers/personal/state.handler";
import { runStockAccountingCycle } from "./handlers/stocks/accounting.handler";
import {
	runStockAlertsCycle,
	runStockDailyDigest,
	runStockMonthlyReport,
} from "./handlers/stocks/alerts.handler";
import { runCapitalAlphaReestimate } from "./handlers/stocks/alpha-reestimate.handler";
import { runStockEngineCycle } from "./handlers/stocks/engine.handler";
import { runStockHistorySeed } from "./handlers/stocks/history.handler";
import { runCapitalMlHealthCycles } from "./handlers/stocks/ml-health.handler";
import { runStockMlTraining } from "./handlers/stocks/ml-train.handler";
import { runStockMlCycle } from "./handlers/stocks/ml.handler";
import { runStockReconcileCycle } from "./handlers/stocks/reconcile.handler";
import { runAttackValidatorCycle } from "./handlers/subversive/attack-validator.handler";
import { runBountyFinderCycle } from "./handlers/subversive/bounty-finder.handler";
import { runChainMonitorCycle } from "./handlers/subversive/chain-monitor.handler";
import { runMercContractTrackingCycle } from "./handlers/subversive/contract.handler";
import { runFactionAttackFeedCycle } from "./handlers/subversive/faction-attack-feed.handler";
import { runFFScouterCrawlerCycle } from "./handlers/subversive/ffscouter-crawler.handler";
import { runHitCounterCycle } from "./handlers/subversive/hit-counter.handler";
import { runMembershipAuditorCycle } from "./handlers/subversive/membership-auditor.handler";
import { runPersonalAttackFeedCycle } from "./handlers/subversive/personal-attack-feed.handler";
import { runRankedWarTrackingCycle } from "./handlers/subversive/ranked-war.handler";
import { runSubversiveRecruitmentCycle } from "./handlers/subversive/recruitment.handler";
import { runRetalTrackerCycle } from "./handlers/subversive/retal-tracker.handler";
import { runShopliftingAlertsCycle } from "./handlers/subversive/shoplifting-alerts.handler";
import { runSnapshotIngestionCycle } from "./handlers/subversive/snapshot-ingestion.handler";
import { runStockAlertsCycle as runSubversiveStockAlertsCycle } from "./handlers/subversive/stock-alerts.handler";
import { runTargetFinderCycle } from "./handlers/subversive/target-finder.handler";
import { runSystemMaintenanceCycle } from "./handlers/system/maintenance.handler";
import { runRetentionCycle } from "./handlers/system/retention.handler";
import { runReferenceSyncCycle } from "./handlers/torn/reference-sync.handler";
import { executeActivityEngine } from "./handlers/torn/territory-activity.handler";
import { runTerritoryDataCycle } from "./handlers/torn/territory-data.handler";
import { reinitializeBattlestatsLedger } from "./subscribers/personal/battlestats";
import { reinitializeCrimeLedger } from "./subscribers/personal/crimes";
import { reinitializeStocksLedger } from "./subscribers/personal/stocks";

/**
 * A registered handler receives a per-job abort signal: armed by the worker
 * from the job envelope's `deadlineAt` (the scheduler's timeout budget,
 * forwarded because its own signal cannot cross Redis), or never firing when
 * the job carries no deadline. See `runQueuedJobHandler`.
 */
export type JobHandler = (
	signal?: AbortSignal,
	payload?: unknown,
) => Promise<number | boolean | void>;

/**
 * Worker-service handlers keyed by the immutable worker ID. Only migrated
 * workers belong here; other IDs are genuinely unknown to this process.
 */
export const HANDLERS: Record<string, JobHandler> = {
	"bot:monitoring": runFactionMonitoringCycle,
	"bot:verification": runVerificationCycle,
	"elims:member_stats": runElimsMemberStatsCycle,
	"elims:team_tracker": runElimsTrackingCycle,
	"personal:log_manager": runLogSyncCycle,
	"personal:reference_sync": runPersonalReferenceCycle,
	"personal:state": runPersonalStateCycle,
	"stocks:accounting": runStockAccountingCycle,
	"stocks:alpha_reestimate": runCapitalAlphaReestimate,
	"stocks:alerts": runStockAlertsCycle,
	"stocks:daily_digest": async () => {
		await runStockDailyDigest();
	},
	"stocks:monthly_report": async () => {
		await runStockMonthlyReport();
	},
	"stocks:engine": runStockEngineCycle,
	"stocks:history": runStockHistorySeed,
	"stocks:ml": runStockMlCycle,
	"stocks:ml:train": runStockMlTraining,
	"stocks:ml_health": runCapitalMlHealthCycles,
	"stocks:reconcile": runStockReconcileCycle,
	"subversive:attack_validator": runAttackValidatorCycle,
	"subversive:bounty_finder": runBountyFinderCycle,
	"subversive:contract": runMercContractTrackingCycle,
	"subversive:chain_monitor": runChainMonitorCycle,
	"subversive:faction_attack_feed": runFactionAttackFeedCycle,
	"subversive:ffscouter_crawler": runFFScouterCrawlerCycle,
	"subversive:hit_counter": runHitCounterCycle,
	"subversive:membership_auditor": runMembershipAuditorCycle,
	"subversive:personal_attack_feed": runPersonalAttackFeedCycle,
	"subversive:ranked_war": runRankedWarTrackingCycle,
	"subversive:recruitment": runSubversiveRecruitmentCycle,
	"subversive:retal_tracker": runRetalTrackerCycle,
	"subversive:shoplifting_alerts": runShopliftingAlertsCycle,
	"subversive:snapshot_ingestion": runSnapshotIngestionCycle,
	"subversive:stock_alerts": runSubversiveStockAlertsCycle,
	"subversive:target_finder": runTargetFinderCycle,
	"system:maintenance": runSystemMaintenanceCycle,
	"system:retention": runRetentionCycle,
	"torn:references": runReferenceSyncCycle,
	"torn:territory_activity": executeActivityEngine,
	"torn:territory_data": runTerritoryDataCycle,
	// One-off jobs: no schedule, enqueued on demand on the slow lane (see
	// ONE_OFF_JOB_NAMES). Ledger wipe-and-rebuilds and bulk verifications
	// are long-running, so they belong on the slow lane (concurrency 1)
	// rather than blocking the single-concurrency RPC/event consumers — and
	// rather than running in the scheduler, as they did when its IPC
	// handlers imported the worker subscribers directly.
	reinitialize_crime_ledger: async () => {
		await reinitializeCrimeLedger();
	},
	reinitialize_battlestats_ledger: async () => {
		await reinitializeBattlestatsLedger();
	},
	reinitialize_stocks_ledger: async () => {
		await reinitializeStocksLedger();
	},
	// `/verifyall`: long-running like the ledger rebuilds, but its progress
	// streams back to the bot over bot-events (see bulk-verification.ts).
	bulk_verification_request: async (_signal, payload) => {
		await runBulkVerificationJob(payload);
	},
};

/**
 * Job names in {@link HANDLERS} that are one-off jobs rather than scheduled
 * workers: nothing enqueues them on a cadence (they have no registry entry);
 * producers enqueue them on demand. Keep in sync with the one-off entries
 * above — the scheduler registry test asserts HANDLERS keys are exactly the
 * queued worker IDs plus these names.
 */
export const ONE_OFF_JOB_NAMES = [
	"reinitialize_crime_ledger",
	"reinitialize_battlestats_ledger",
	"reinitialize_stocks_ledger",
	"bulk_verification_request",
] as const;
