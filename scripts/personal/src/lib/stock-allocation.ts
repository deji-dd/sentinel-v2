import { CAPITAL_SHORT_TRACK_DAYS } from "../../../../packages/schemas/src/capital";
import type { CapitalPublicOverview, StockBlock } from "../types";

/**
 * The decision surface shared by the BB table and the Blasted Stocks view.
 *
 * A benefit block and a fund stake are different assets, so the comparison uses
 * the closest like-for-like figure both can supply: an annualised return.
 *
 * - BB: annual income from the next block ÷ the cash still needed to complete it
 *   (the `nextToBuyYieldPct` the portfolio already computes).
 * - Blasted Stocks: the fund's unit-price CAGR since inception.
 *
 * This is deliberately a headline-return ranking, not a risk-adjusted score.
 * Personal blocks have no stored volatility or drawdown history, so attaching a
 * Sharpe-style score to them would invent data. The fund's risk statistics are
 * shown alongside the ranking and the UI explains the difference.
 */

export type AllocationKind = "bb" | "fund";

export interface RankedAllocationOption {
	key: string;
	kind: AllocationKind;
	acronym: string;
	name: string;
	/** Annualised return used for the ordering; null when it cannot be computed. */
	annualReturnPct: number | null;
	/** Cash still needed to finish the next BB, or null for the fund / unpriced blocks. */
	costToComplete: number | null;
	/** BB-only details, kept here so the renderer does not need to re-find the block. */
	block: StockBlock | null;
	/** A BB's yield minus the fund CAGR, in percentage points. Null for the fund. */
	returnVsFundPts: number | null;
	/** True when this BB's headline return is above the fund's current CAGR. */
	beatsFund: boolean | null;
	/** Fund-only: whether its annualised figures rest on a short track record. */
	shortTrackRecord: boolean;
	/** Competition rank by annualised return; null when the option has no return. */
	rank: number | null;
}

function finite(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The one block per stock a purchase can advance right now.
 *
 * Held blocks cannot be bought, and later blocks cannot be reached until the
 * previous increment is complete. Choosing the lowest unheld increment makes
 * this independent of the ordering the API happened to return.
 */
export function nextBbBlocks(blocks: readonly StockBlock[]): StockBlock[] {
	const next = new Map<number, StockBlock>();
	for (const block of blocks) {
		if (block.held) continue;
		const current = next.get(block.stockId);
		if (!current || block.increment < current.increment) {
			next.set(block.stockId, block);
		}
	}
	return [...next.values()];
}

/** The public fund's comparison snapshot, with the missing value states kept honest. */
export function fundComparison(fund: CapitalPublicOverview | null): {
	annualReturnPct: number | null;
	daysRunning: number | null;
	shortTrackRecord: boolean;
} {
	const daysRunning = finite(fund?.summary.daysRunning);
	return {
		annualReturnPct: finite(fund?.summary.cagrSinceInceptionPct),
		daysRunning,
		shortTrackRecord:
			daysRunning !== null && daysRunning < CAPITAL_SHORT_TRACK_DAYS,
	};
}

/**
 * One ranked list containing the best next BB from every eligible stock and
 * Blasted Stocks itself.
 *
 * Passive, capped and unpriceable blocks are excluded: they are not income
 * choices today. A null fund is still represented by a row so the UI can say
 * "stats unavailable" without pretending the option does not exist; that row is
 * left unranked rather than sorted to the bottom.
 */
export function rankStockAllocations(
	blocks: readonly StockBlock[],
	fund: CapitalPublicOverview | null,
): RankedAllocationOption[] {
	const comparison = fundComparison(fund);
	const fundReturn = comparison.annualReturnPct;

	const fundOption: RankedAllocationOption = {
		key: "fund",
		kind: "fund",
		acronym: "FUND",
		name: "Blasted Stocks",
		annualReturnPct: fundReturn,
		costToComplete: null,
		block: null,
		returnVsFundPts: null,
		beatsFund: null,
		shortTrackRecord: comparison.shortTrackRecord,
		rank: null,
	};

	const bbOptions: RankedAllocationOption[] = [];
	for (const block of nextBbBlocks(blocks)) {
		if (block.passive || block.capped) continue;
		const annualReturnPct = finite(block.nextToBuyYieldPct);
		if (annualReturnPct === null) continue;
		const returnVsFundPts =
			fundReturn === null ? null : annualReturnPct - fundReturn;
		bbOptions.push({
			key: `bb-${block.stockId}-${block.increment}`,
			kind: "bb",
			acronym: block.acronym,
			name: block.name,
			annualReturnPct,
			costToComplete: finite(block.costRemaining),
			block,
			returnVsFundPts,
			beatsFund: returnVsFundPts === null ? null : returnVsFundPts > 0,
			shortTrackRecord: false,
			rank: null,
		});
	}

	const ordered = [fundOption, ...bbOptions].sort((a, b) => {
		if (a.annualReturnPct === null && b.annualReturnPct === null) {
			return a.kind === b.kind ? 0 : a.kind === "fund" ? -1 : 1;
		}
		if (a.annualReturnPct === null) return 1;
		if (b.annualReturnPct === null) return -1;
		if (b.annualReturnPct !== a.annualReturnPct) {
			return b.annualReturnPct - a.annualReturnPct;
		}
		// A tie is still deterministic: the fund first, then by ticker and block.
		if (a.kind !== b.kind) return a.kind === "fund" ? -1 : 1;
		return (
			a.acronym.localeCompare(b.acronym) ||
			(a.block?.increment ?? 0) - (b.block?.increment ?? 0)
		);
	});

	let rank = 1;
	return ordered.map((option) => ({
		...option,
		rank: option.annualReturnPct === null ? null : rank++,
	}));
}

/** The highest-ranked eligible BB, for the "Personal sleeve" decision card. */
export function bestBbOption(
	ranked: readonly RankedAllocationOption[],
): RankedAllocationOption | null {
	return (
		ranked.find((option) => option.kind === "bb" && option.rank !== null) ??
		null
	);
}
