import type { BlastedStocksFund } from "../types";

/**
 * Putting a benefit block's Est. yield and the Blasted Stocks fund on the same
 * basis.
 *
 * A block's Est. yield is annual income ÷ the block's full cost. The fund
 * publishes a unit-price CAGR: a compounded (effective annual) rate. Those are
 * not the same measure, so subtracting them is not a spread.
 *
 * A block's side compounds at its payout frequency. That assumes a payout is
 * reinvested at the same yield; the no-reinvestment number is the simpler
 * income yield shown beside it.
 *
 * The fund side is the published gross unit-price CAGR. The operator's lots are
 * fee-free — scheduled payouts never charge them and operator withdrawals waive
 * the performance and exit fees — and fees charged to other investors are
 * reinvested into the operator's fee lot. So the gross CAGR is the operator's
 * return, not a figure to haircut; fee income from other investors is upside on
 * top. Do not net an investor's fee schedule here.
 *
 * The block's whole cost is the denominator, not the cash still outstanding:
 * Next to Buy answers a narrower question and is deliberately NOT used for the
 * fund comparison.
 */

export interface FundHurdle {
	/** The public unit-price CAGR, which is also the operator's fee-free return. */
	cagrPct: number;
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

/**
 * The operator's fund hurdle: the published gross unit-price CAGR, unadjusted.
 * Operator lots are fee-free, and other investors' fees go to the operator's
 * fee lot rather than reducing the operator's return.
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

	return { cagrPct: fund.cagrPct };
}
