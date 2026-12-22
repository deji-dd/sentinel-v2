export interface CrimeCategoryAnalytics {
	crimeId: number;
	crimeName: string;
	count: number;
	nerve: number;
	value: number;
	efficiency: number;
	percentage: number;
}

export interface DailyCrimeTimeline {
	date: string;
	count: number;
	nerve: number;
	value: number;
	efficiency: number;
}

export interface HourlyDistribution {
	hour: number;
	count: number;
	nerve: number;
}

export interface TopLootEvent {
	id: string;
	action: string;
	crimeId: number;
	crimeName: string;
	nerve: number;
	value: number;
	timestamp: string | number;
}

export interface CrimeLedgerState {
	status: "idle" | "running" | "completed" | "error";
	totalIndexedCrimes: number;
	lastProcessedTimestamp: number | null;
	lastError: string | null;
	updatedAt: string;
	totalInDb: number;
	totalNerveSpent: number;
	totalLootValue: number;
	distinctCrimesCount: number;
	totalPersonalLogsCrimes: number;
	dbOldestDate: string | null;
	dbNewestDate: string | null;
	topProfitCategory?: CrimeCategoryAnalytics | null;
	topEfficientCategory?: CrimeCategoryAnalytics | null;
	allTimeCategories?: CrimeCategoryAnalytics[];
}

export interface CrimeAnalyticsResponse {
	kpis: {
		totalCrimes: number;
		totalNerve: number;
		totalValue: number;
		overallEfficiency: number;
		avgNervePerCrime: number;
		avgValuePerCrime: number;
	};
	timeline: DailyCrimeTimeline[];
	categories: CrimeCategoryAnalytics[];
	hourlyDistribution?: HourlyDistribution[];
	topLootEvents?: TopLootEvent[];
}

export interface CrimeDefinition {
	id: number;
	name: string;
}

export interface ScriptSettings {
	apiUrl: string;
	apiKey: string;
	panelOpen: boolean;
	persistOpen: boolean;
	activeTab: "crimes" | "stocks" | "battlestats" | "settings";
	timeframe: "7d" | "30d" | "90d" | "all";
	chartMetric: "financials" | "activity";
	position: { x: number; y: number };
	showBadges: boolean;
	ratioType: "baldr" | "hank";
	mainStat: "strength" | "defense" | "speed" | "dexterity";
}

export type StatType = "strength" | "defense" | "speed" | "dexterity";
export type RatioType = "baldr" | "hank";

export interface DailyBattlestatsTimeline {
	date: string;
	strength: number;
	defense: number;
	speed: number;
	dexterity: number;
	totalGained: number;
	trains: number;
	energyUsed: number;
	count: number;
}

export interface StatCategoryAnalytics {
	statType: string;
	count: number;
	gained: number;
	trains: number;
	energy: number;
	efficiency: number;
	percentage: number;
}

export interface StatSourceAnalytics {
	source: "gym" | "item" | "book" | "company";
	count: number;
	gained: number;
	trains: number;
	energy: number;
	percentage: number;
}

export interface BattlestatsAnalyticsResponse {
	summary: {
		totalGained: number;
		totalTrains: number;
		totalEnergyUsed: number;
		totalLogs: number;
		avgGainPerTrain: number;
		avgGainPerEnergy: number;
	};
	statBreakdown: StatCategoryAnalytics[];
	sourceBreakdown?: StatSourceAnalytics[];
	timeline: DailyBattlestatsTimeline[];
}

export interface BattlestatsLedgerState {
	status: "idle" | "running" | "completed" | "error";
	totalIndexedLogs: number;
	lastProcessedTimestamp: number | null;
	lastError: string | null;
	updatedAt: string;
	totals?: {
		totalInDb: number;
		totalStatGained: number;
		totalTrains: number;
		totalEnergyUsed: number;
		avgGainPerTrain: number;
		avgGainPerEnergy: number;
		matchingPersonalLogs: number;
		minTimestamp: number | null;
		maxTimestamp: number | null;
	};
	allTimeStats?: StatCategoryAnalytics[];
}

export interface ActiveGymData {
	id: string;
	name: string;
	cost: number;
	energy: number;
	strength: number;
	speed: number;
	defense: number;
	dexterity: number;
}

export interface EfficiencyDataPayload {
	stats: {
		strength: number;
		defense: number;
		speed: number;
		dexterity: number;
	};
	maxHappy: number;
	perks: {
		strength: number;
		defense: number;
		speed: number;
		dexterity: number;
	};
	activeGyms: {
		strength: ActiveGymData | null;
		defense: ActiveGymData | null;
		speed: ActiveGymData | null;
		dexterity: ActiveGymData | null;
	};
}

/**
 * Company / Oil Rig API payloads.
 *
 * These are re-exported from the shared contract in `packages/schemas` that the
 * API itself is typed against, so the dashboard, the in-page badges and the
 * Discord briefing cannot drift apart. This is a type-only import: nothing from
 * the schemas package (or its dependencies) reaches the userscript bundle.
 */
export type {
	CompanyCapacityAction,
	CompanyCapacityActionKind,
	CompanyCapacityRebalance,
	CompanyDirectives,
	CompanyEmployee,
	CompanyHistoryEntry,
	CompanyHistoryResponse,
	CompanyInventoryState,
	CompanyKPIs,
	CompanyProfile,
	CompanyQuotaShift,
	CompanyRehabTier,
	CompanyRoleTransfer,
	CompanySellThroughResponse,
	CompanySellThroughVerdict,
	CompanyStateResponse,
	CompanyStockVerdict,
	CompanyUpgradeAdvice,
	CompanyUpgradeCategory,
	CompanyUpgradePriority,
	CompanyUpgradeRecommendation,
	CompanyUpgradeStep,
	CompanyWeeklyLogsResponse,
	WeeklyLogEntry,
	WeeklyTotals,
} from "../../../packages/schemas/src/company";
/**
 * Stock portfolio payloads, re-exported from the shared contract the API is typed
 * against. Type-only, so nothing from the schemas package reaches the bundle.
 */
export type {
	StockBenefit,
	StockBenefitKind,
	StockBenefitProgress,
	StockBenefitValuation,
	StockBlock,
	StockClosedTerm,
	StockHolding,
	StockPortfolioResponse,
	StockPortfolioTotals,
	StockReconciliation,
	StockResourceUnit,
	StocksLedgerState,
	StockTerm,
	StockTermDividend,
	StockTermLot,
	StockTermSell,
} from "../../../packages/schemas/src/stocks";

export type FundFeeCadence = "daily" | "weekly" | "monthly";

/**
 * The Blasted Stocks inputs the personal script compares a benefit block
 * against: the public unit-price CAGR plus the live fee schedule needed to turn
 * that gross figure into a hurdle a BB yield can honestly be compared with.
 * Everything else about the fund stays on its website.
 */
export interface BlastedStocksFund {
	success: boolean;
	cagrPct: number | null;
	/** Whole UTC accounting days since the first buy fill. */
	daysRunning: number | null;
	/** Live scheduled-payout fee rates, in basis points of profit. */
	feeSchedule: Array<{ frequency: FundFeeCadence; feeBps: number }>;
	/** Flat fee on the profit portion of a withdrawal, in basis points. */
	withdrawalPerformanceFeeBps: number;
	/** Explicit exit fee on a withdrawal, in basis points. */
	withdrawalExitFeeBps: number;
}
