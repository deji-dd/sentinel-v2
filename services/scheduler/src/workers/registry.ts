import { Logger } from "@sentinel/utils";

import { startFactionMonitoring } from "./bot/monitoring";
import { startVerification } from "./bot/verification";
import { startCapitalAccounting } from "./capital/accounting";
import { startCapitalAlerts, startCapitalDailyDigest } from "./capital/alerts";
import { startCapitalEngine } from "./capital/engine";
import { startCapitalHistory } from "./capital/history";
import { startCapitalMl } from "./capital/ml";
import { startCapitalMlHealth } from "./capital/ml-health";
import { startCapitalMlTrain } from "./capital/ml-train";
import { startCapitalReconcile } from "./capital/reconcile";
import {
	startElimsMemberStatsWorker,
	startElimsTeamTracker,
} from "./elimination";
import { startFactionAttackFeedWorker } from "./merc/faction-attack-feed-worker";
import { startMercAttackValidatorWorker } from "./merc/merc-attack-validator-worker";
import { startMercContractWorker } from "./merc/merc-contract-worker";
import { startPersonalAttackFeedWorker } from "./merc/personal-attack-feed-worker";
import { startLogManager } from "./personal/log-manager";
import { startPersonalReferenceSync } from "./personal/references";
import { startPersonalStateSync } from "./personal/states";
import { startSubversiveBountyFinder } from "./subversive/bounty-finder";
import { startSubversiveChainMonitor } from "./subversive/chain-monitor";
import { startSubversiveFFScouterCrawlerWorker } from "./subversive/ffscouter-target-crawler";
import { startHitCounter } from "./subversive/hit-counter";
import { startSubversiveMembershipAuditor } from "./subversive/membership-auditor";
import { startSubversiveRankedWarWorker } from "./subversive/ranked-war-worker";
import { startSubversiveRecruitmentWorker } from "./subversive/recruitment-worker";
import { startRetalTracker } from "./subversive/retal-tracker";
import { startSubversiveShopliftingAlerts } from "./subversive/shoplifting-alerts";
import { startSubversiveSnapshotIngestionWorker } from "./subversive/snapshot-ingestion-worker";
import { startSubversiveStockAlerts } from "./subversive/stock-alerts";
import { startSubversiveTargetFinderWorker } from "./subversive/target-finder-worker";
import {
	startSystemMaintenance,
	startSystemRetention,
} from "./system/maintenance";
import { startTornAbroadStocks } from "./torn/abroad-stocks";
import { startTornReferences } from "./torn/references";
import { startTornTerritoryActivity } from "./torn/territory-activity";
import { startTornTerritoryData } from "./torn/territory-data";
import { startYabaBackfill, startYabaCharts, startYabaNightly } from "./yaba";

const logger = new Logger("Scheduler", "WorkerRegistry");

export type WorkerStartOptions = {
	initialDelayMs?: number;
};

export type WorkerStarter = (options?: WorkerStartOptions) => void;

export type WorkerDefinition = {
	id: string;
	description: string;
	start: WorkerStarter;
	enabled?: boolean;
};

/**
 * Declarative registry of all background workers.
 */
export const REGISTERED_WORKERS: WorkerDefinition[] = [
	{
		id: "system:maintenance",
		description:
			"Daily 04:00 UTC off-peak sweeps: personal ledger historical reconciliations and guild/module reconciliation",
		start: startSystemMaintenance,
	},
	{
		id: "system:retention",
		description:
			"Six-hourly bounded table retention pruning (war ledgers, verification logs, faction attacks, elims history, metrics, travel stock history)",
		start: startSystemRetention,
	},
	{
		id: "torn:territory_data",
		description: "Daily territory blueprints extraction via Torn API",
		start: startTornTerritoryData,
	},
	{
		id: "torn:references",
		description:
			"Daily static reference sync (items, crimes, properties, gyms, stocks)",
		start: startTornReferences,
	},
	{
		id: "torn:abroad_stocks",
		description:
			"5-minute YATA abroad stock export poll and 24h history updater",
		start: startTornAbroadStocks,
	},
	{
		id: "torn:territory_activity",
		description: "15-second high-frequency territory and war assault monitor",
		start: startTornTerritoryActivity,
	},
	{
		id: "bot:verification",
		description: "Hourly target guild verification and Discord role sync",
		start: startVerification,
	},
	{
		id: "bot:monitoring",
		description: "1-minute faction member hospital and state monitor",
		start: startFactionMonitoring,
	},
	{
		id: "personal:log_manager",
		description:
			"1-minute continuous personal log ingestion and backfill engine",
		start: startLogManager,
	},
	{
		id: "personal:state_sync",
		description: "5-minute personal states, cooldowns, and travel monitor",
		start: startPersonalStateSync,
	},
	{
		id: "personal:reference_sync",
		description: "Daily personal perks and gym unlock calculation",
		start: startPersonalReferenceSync,
	},
	{
		id: "elims:team_tracker",
		description: "30-second live elimination team score and attack poller",
		start: startElimsTeamTracker,
	},
	{
		id: "elims:member_stats_worker",
		description: "15-minute elimination team member attack stat calculator",
		start: startElimsMemberStatsWorker,
	},
	{
		id: "subversive:recruitment_worker",
		description:
			"5-minute ranked war recruitment scanner and termed war filtering engine",
		start: startSubversiveRecruitmentWorker,
	},
	{
		id: "subversive:bounty_finder",
		description:
			"5-minute Subversive Alliance bounty target finder with FF filtering and hospital monitor",
		start: startSubversiveBountyFinder,
	},
	{
		id: "subversive:membership_auditor",
		description:
			"15-minute Subversive family membership auditor (2013 Subversive Alliance, 27312 SA Succession) against each user's own faction roster",
		start: startSubversiveMembershipAuditor,
	},
	{
		id: "subversive:target_finder_worker",
		description:
			"15-minute Subversive Alliance target maintenance, expired hospital status cleaner and stat enricher",
		start: startSubversiveTargetFinderWorker,
	},
	{
		id: "subversive:ffscouter_crawler_worker",
		description:
			"Adaptive (15s active / 60s idle) continuous target discovery crawler via FFScouter get-targets API (PAUSED FOR RANKED WAR)",
		start: startSubversiveFFScouterCrawlerWorker,
	},
	{
		id: "subversive:ranked_war_worker",
		description:
			"30-second per-faction ranked war state auditor and monitoring engine (tracks the ranked war of every Subversive family faction concurrently)",
		start: startSubversiveRankedWarWorker,
	},
	{
		id: "subversive:snapshot_ingestion_worker",
		description:
			"Daily Torn active players snapshot CSV ingestion and filtering engine",
		start: startSubversiveSnapshotIngestionWorker,
	},
	{
		id: "capital:engine",
		description:
			"60-second Sentinel Capital market poll, share-level signal engine, paper auto-fill and owner recommendations",
		start: startCapitalEngine,
	},
	{
		id: "capital:history",
		description:
			"Hourly check that seeds missing stock history once on a fresh deploy (daily/hourly full, one week of minutes), then idles",
		start: startCapitalHistory,
	},
	{
		id: "capital:ml",
		description:
			"Hourly outcome scoring for shadow ML predictions (fills realized return and barrier outcome; never trades)",
		start: startCapitalMl,
	},
	{
		id: "capital:ml:train",
		description:
			"Daily check that retrains and shadow-activates the ML meta-label when the active model is older than 30 days",
		start: startCapitalMlTrain,
	},
	{
		id: "capital:ml:health",
		description:
			"Hourly health check on scored ML predictions that auto-disables the overlay on IC, calibration, drawdown or drift breaches",
		start: startCapitalMlHealth,
	},
	{
		id: "capital:accounting",
		description:
			"5-minute Sentinel Capital NAV snapshots, payout obligations and reserve checks",
		start: startCapitalAccounting,
	},
	{
		id: "capital:alerts",
		description:
			"1-minute Sentinel Capital unit-price insights: new highs/lows, 1h/1d moves, hourly trends, return and drawdown milestones, and exposure alerts (both books)",
		start: startCapitalAlerts,
	},
	{
		id: "capital:daily-digest",
		description:
			"Fixed 07:00 UTC Sentinel Capital book digest for both books (no boot run, deduped across restarts)",
		start: startCapitalDailyDigest,
	},
	{
		id: "capital:reconcile",
		description:
			"5-minute Sentinel Capital live account position and cash reconciliation",
		start: startCapitalReconcile,
	},
	{
		id: "subversive:stock_alerts",
		description:
			"5-minute Torn stock market scanner: 24-hour and all-time highs/lows plus significant price moves for the Subversive family factions",
		start: startSubversiveStockAlerts,
	},
	{
		id: "subversive:shoplifting_alerts",
		description:
			"1-minute Torn shoplifting security monitor: DMs users when cameras, guards or all security at a shop are disabled",
		start: startSubversiveShopliftingAlerts,
	},
	{
		id: "subversive:chain_monitor",
		description:
			"Adaptive (idle / 5s active) per-faction chain monitor: warns a configured role when a chain's timer is low, with three low-stat okay targets",
		start: startSubversiveChainMonitor,
	},
	{
		id: "merc:contract_worker",
		description:
			"1-second continuous mercenary contract target monitoring, dibs alerts, and hospital lead tracker",
		start: startMercContractWorker,
	},
	{
		id: "subversive:faction_attack_feed",
		description:
			"10-second shared /v2/faction/attacks ingester for the Subversive family factions (single source of truth for merc hit validation and Retal tracking)",
		start: startFactionAttackFeedWorker,
	},
	{
		id: "subversive:personal_attack_feed",
		description:
			"Owner personal-key /v2/user/attacks feed that records mercenary hits while the owner is between Subversive family factions",
		start: startPersonalAttackFeedWorker,
	},
	{
		id: "subversive:retal_tracker",
		description:
			"Event-driven Retal badge tracker: opponents that struck a family member within the last 5 minutes, scoped to the current ranked war",
		start: startRetalTracker,
	},
	{
		id: "subversive:hit_counter",
		description:
			"Event-driven ranked war hit counter tracking each member's landed hits this war, consumed by the userscript scorecard",
		start: startHitCounter,
	},
	{
		id: "merc:attack_validator",
		description:
			"Event-driven mercenary hit validation engine consuming the shared faction attack feed",
		start: startMercAttackValidatorWorker,
	},
	{
		id: "yaba:nightly",
		description:
			"01:00 UK nightly YABA faction activity collection (immediate first run), ranking snapshots and chart dispatch",
		start: startYabaNightly,
	},
	{
		id: "yaba:backfill",
		description:
			"03:00 UK historical 90/30/7/1-day personal-stat anchor backfill for YABA members",
		start: startYabaBackfill,
	},
	{
		id: "yaba:charts",
		description: "07:00 UK top-10 YABA faction and player chart posts",
		start: startYabaCharts,
	},
];

const DEFAULT_STAGGER_MS = 500;

function getDisabledWorkerIds(): Set<string> {
	const raw = process.env.DISABLED_WORKERS?.trim();
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

/**
 * Starts all registered background workers with a staggered boot delay
 * to prevent initial CPU and memory spikes.
 */
export async function startRegisteredWorkers(options?: {
	staggerMs?: number;
}): Promise<number> {
	const staggerMs = options?.staggerMs ?? DEFAULT_STAGGER_MS;
	const disabledIds = getDisabledWorkerIds();

	const activeWorkers = REGISTERED_WORKERS.filter((worker) => {
		if (worker.enabled === false || disabledIds.has(worker.id)) {
			logger.warn(`Worker '${worker.id}' is disabled. Skipping boot.`);
			return false;
		}
		return true;
	});

	if (activeWorkers.length === 0) {
		logger.info("No background workers currently active in worker registry.");
		return 0;
	}

	logger.info(
		`Starting ${activeWorkers.length} workers with ${staggerMs}ms stagger delay...`,
	);

	let started = 0;
	for (const worker of activeWorkers) {
		const initialDelayMs = started * staggerMs;
		worker.start({ initialDelayMs });
		started++;
	}

	return started;
}
