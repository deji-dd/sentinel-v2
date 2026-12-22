import type {
	BlastedStocksFund,
	FundFeeCadence,
	StockBlock,
	StockPortfolioResponse,
} from "../types";

/**
 * Putting a benefit block and the Blasted Stocks fund on the same basis.
 *
 * A block's Est. yield is annual income ÷ the cash tied up in the block. The
 * fund publishes a unit-price CAGR: a compounded (effective annual) rate. Those
 * are not the same measure, so subtracting them is not a spread.
 *
 * Both sides are therefore reduced to an effective annual return on the money
 * in question:
 *
 * - BB: compound its simple income yield at its payout frequency. That assumes
 *   a payout is reinvested at the same yield; the no-reinvestment number is the
 *   simpler income yield shown beside it.
 * - Fund: compound the published gross CAGR and then remove the scheduled
 *   payout fee for the cheapest live cadence. The cheapest cadence is the most
 *   favourable fund case, so a BB that clears it clears every fund cadence. The
 *   withdrawal fee is not included here: it applies to profit you take out,
 *   not to profit left invested.
 *
 * The denominator is the capital that has to earn the return, not the next
 * cheque alone. A held block is compared on its current market value. To finish
 * a partly built block or start a fresh one, compare the full block cost: the
 * shares already held toward a partial block are only worth something if it is
 * completed, and the alternative to completing is to sell them and fund the
 * whole block from the proceeds. `nextToBuyYieldPct` answers the narrower
 * question "assuming I keep the partial shares either way, is the remaining
 * cheque worth spending?" and is deliberately NOT used for the fund comparison.
 */

const PERIODS_PER_YEAR: Record<FundFeeCadence, number> = {
	daily: 365,
	weekly: 52,
	monthly: 12,
};

/**
 * Calls closer than this to the fund hurdle are too near the line to act on:
 * a 15-day CAGR is an estimate, and the BB effective yield assumes payouts can
 * be reinvested at the same yield. The table marks them "thin" instead of
 * pretending the direction is certain.
 */
export const THIN_EDGE_PTS = 3;

export interface FundHurdle {
	grossCagrPct: number;
	netCagrPct: number;
	feeFrequency: FundFeeCadence;
	feeBps: number;
	daysRunning: number | null;
	withdrawalPerformanceFeeBps: number;
	withdrawalExitFeeBps: number;
}

/** The effective annual equivalent of a simple income yield, paid `frequencyDays`. */
export function effectiveAnnualYieldPct(
	simpleYieldPct: number | null | undefined,
	frequencyDays: number | null | undefined,
): number | null {
	if (
		typeof simpleYieldPct !== "number" ||
		!Number.isFinite(simpleYieldPct) ||
		typeof frequencyDays !== "number" ||
		!Number.isFinite(frequencyDays) ||
		frequencyDays <= 0
	) {
		return null;
	}
	const periods = 365 / frequencyDays;
	const factor = 1 + simpleYieldPct / 100 / periods;
	if (factor <= 0) return null;
	return (factor ** periods - 1) * 100;
}

/** The simple income yield that compounds to `effectivePct` at `frequencyDays`. */
export function simpleYieldForEffectivePct(
	effectivePct: number,
	frequencyDays: number,
): number | null {
	if (
		!Number.isFinite(effectivePct) ||
		!Number.isFinite(frequencyDays) ||
		frequencyDays <= 0 ||
		effectivePct <= -100
	) {
		return null;
	}
	const periods = 365 / frequencyDays;
	const factor = 1 + effectivePct / 100;
	if (factor <= 0) return null;
	return (factor ** (1 / periods) - 1) * periods * 100;
}

/**
 * The fund's gross unit-price CAGR, net of the scheduled payout fee on its
 * cheapest live cadence. A performance fee is charged only on positive profit,
 * so a loss is left undiminished.
 */
export function fundHurdleFrom(
	fund: BlastedStocksFund | null | undefined,
): FundHurdle | null {
	if (
		!fund ||
		typeof fund.cagrPct !== "number" ||
		!Number.isFinite(fund.cagrPct) ||
		fund.cagrPct <= -100
	) {
		return null;
	}
	const schedule = Array.isArray(fund.feeSchedule) ? fund.feeSchedule : [];
	const entries = schedule
		.filter(
			(entry) =>
				entry &&
				entry.frequency in PERIODS_PER_YEAR &&
				Number.isFinite(entry.feeBps) &&
				entry.feeBps >= 0,
		)
		.sort((a, b) => a.feeBps - b.feeBps);
	const cheapest = entries[0];
	if (!cheapest) return null;

	const periods = PERIODS_PER_YEAR[cheapest.frequency];
	const grossFactor = 1 + fund.cagrPct / 100;
	const grossPeriod = grossFactor ** (1 / periods) - 1;
	const netPeriod =
		grossPeriod - Math.max(0, grossPeriod) * (cheapest.feeBps / 10000);
	const netCagrPct = ((1 + netPeriod) ** periods - 1) * 100;
	if (!Number.isFinite(netCagrPct)) return null;

	return {
		grossCagrPct: fund.cagrPct,
		netCagrPct,
		feeFrequency: cheapest.frequency,
		feeBps: cheapest.feeBps,
		daysRunning:
			typeof fund.daysRunning === "number" && Number.isFinite(fund.daysRunning)
				? fund.daysRunning
				: null,
		withdrawalPerformanceFeeBps:
			typeof fund.withdrawalPerformanceFeeBps === "number" &&
			Number.isFinite(fund.withdrawalPerformanceFeeBps)
				? fund.withdrawalPerformanceFeeBps
				: 0,
		withdrawalExitFeeBps:
			typeof fund.withdrawalExitFeeBps === "number" &&
			Number.isFinite(fund.withdrawalExitFeeBps)
				? fund.withdrawalExitFeeBps
				: 0,
	};
}

/** Effective annual BB yield on a block minus the fund's net hurdle, in points. */
export function effectiveYieldEdgePts(
	simpleYieldPct: number | null | undefined,
	frequencyDays: number | null | undefined,
	hurdle: FundHurdle,
): number | null {
	const effective = effectiveAnnualYieldPct(simpleYieldPct, frequencyDays);
	return effective === null ? null : effective - hurdle.netCagrPct;
}

export type FundDecisionVerdict = "hold" | "sell" | "buy" | "skip";

export interface FundDecisionRow {
	key: string;
	kind: "held" | "next";
	stockId: number;
	acronym: string;
	name: string;
	increment: number;
	/** Current block value for a held block; full block cost for a next buy. */
	capital: number;
	annualIncome: number;
	simpleYieldPct: number;
	effectiveYieldPct: number;
	edgePts: number;
	verdict: FundDecisionVerdict;
	/** |edge| is inside THIN_EDGE_PTS: too close to call on the numbers alone. */
	isThin: boolean;
	valuationKind: StockBlock["benefit"]["valuation"]["kind"];
	/**
	 * For a non-cash priced payout: the percent of today's payout mark at which
	 * the BB would merely tie the fund. Null for cash and for unpriced blocks.
	 */
	payoutFloorPct: number | null;
}

export interface LiquidateAllRow {
	/** Every dollar the personal stock book would sell for today. */
	capital: number;
	/** Income covered by priced, complete blocks. */
	annualIncome: number;
	coveredCapital: number;
	/** Share of book value whose income can actually be priced. */
	coveragePct: number | null;
	simpleYieldPct: number | null;
	effectiveYieldPct: number | null;
	edgePts: number | null;
	verdict: "hold" | "sell" | null;
}

export interface FundDecisions {
	hurdle: FundHurdle;
	held: FundDecisionRow[];
	next: FundDecisionRow[];
	liquidateAll: LiquidateAllRow;
	/** Share of the whole book whose income comes from item valuations. */
	itemValueSharePct: number | null;
}

function makeDecisionRow(
	block: StockBlock,
	kind: "held" | "next",
	hurdle: FundHurdle,
): FundDecisionRow | null {
	const simple = block.dividendYieldPct;
	const effective = effectiveAnnualYieldPct(simple, block.frequencyDays);
	if (
		simple === null ||
		effective === null ||
		block.cost === null ||
		block.annualIncome === null
	) {
		return null;
	}
	const edgePts = effective - hurdle.netCagrPct;
	const valuationKind = block.benefit.valuation.kind;
	let payoutFloorPct: number | null = null;
	if (valuationKind !== "cash" && simple > 0) {
		const floor = simpleYieldForEffectivePct(
			hurdle.netCagrPct,
			block.frequencyDays ?? 0,
		);
		if (floor !== null) payoutFloorPct = (floor / simple) * 100;
	}
	return {
		key: `${kind}-${block.stockId}-${block.increment}`,
		kind,
		stockId: block.stockId,
		acronym: block.acronym,
		name: block.name,
		increment: block.increment,
		capital: block.cost,
		annualIncome: block.annualIncome,
		simpleYieldPct: simple,
		effectiveYieldPct: effective,
		edgePts,
		verdict:
			kind === "held"
				? edgePts >= 0
					? "hold"
					: "sell"
				: edgePts >= 0
					? "buy"
					: "skip",
		isThin: Math.abs(edgePts) < THIN_EDGE_PTS,
		valuationKind,
		payoutFloorPct,
	};
}

/**
 * Every live decision the fund comparison can make from the portfolio payload:
 * one row per held increment, one row per stock's actionable next block, and
 * the "sell the whole book and fund it" test.
 */
export function buildFundDecisions(
	portfolio: StockPortfolioResponse,
	fund: BlastedStocksFund | null | undefined,
): FundDecisions | null {
	const hurdle = fundHurdleFrom(fund);
	if (!hurdle) return null;

	const held: FundDecisionRow[] = [];
	const next: FundDecisionRow[] = [];

	for (const block of portfolio.blocks) {
		if (block.held) {
			const row = makeDecisionRow(block, "held", hurdle);
			if (row) held.push(row);
			continue;
		}
		// Only the first unbought increment is a live purchase choice. The
		// payload marks exactly that block with nextToBuyYieldPct.
		if (block.nextToBuyYieldPct === null) continue;
		const row = makeDecisionRow(block, "next", hurdle);
		if (row) next.push(row);
	}

	held.sort((a, b) => a.edgePts - b.edgePts);
	next.sort((a, b) => b.edgePts - a.edgePts);

	const coveredCapital = held.reduce((sum, row) => sum + row.capital, 0);
	const coveredIncome = held.reduce((sum, row) => sum + row.annualIncome, 0);
	const effectiveYieldPct =
		coveredCapital > 0
			? held.reduce(
					(sum, row) => sum + row.effectiveYieldPct * row.capital,
					0,
				) / coveredCapital
			: null;
	const totalMarketValue = portfolio.totals.marketValue;
	const coveragePct =
		totalMarketValue > 0 ? (coveredCapital / totalMarketValue) * 100 : null;
	const edgePts =
		effectiveYieldPct === null ? null : effectiveYieldPct - hurdle.netCagrPct;
	const itemCapital = held
		.filter((row) => row.valuationKind === "item")
		.reduce((sum, row) => sum + row.capital, 0);

	return {
		hurdle,
		held,
		next,
		liquidateAll: {
			capital: totalMarketValue,
			annualIncome: coveredIncome,
			coveredCapital,
			coveragePct,
			simpleYieldPct:
				coveredCapital > 0 ? (coveredIncome / coveredCapital) * 100 : null,
			effectiveYieldPct,
			edgePts,
			verdict: edgePts === null ? null : edgePts >= 0 ? "hold" : "sell",
		},
		itemValueSharePct:
			totalMarketValue > 0 ? (itemCapital / totalMarketValue) * 100 : null,
	};
}
