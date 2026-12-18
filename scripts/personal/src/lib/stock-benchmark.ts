/**
 * The only Blasted Stocks figure the personal script uses: the fund's public
 * unit-price CAGR. It exists to sit beside a benefit block's own return, not to
 * reproduce the fund's website.
 *
 * A block's side of the comparison is its Est. yield: annual income over the
 * block's full cost. The "Next to Buy" yield (annual income over the cash still
 * outstanding) is deliberately not used — the cash on hand is earmarked for
 * Blasted Stocks, so a half-built block should not look better just because
 * less of its cost would come out of that cash today.
 */

/** Est. yield minus the fund's CAGR, in percentage points; null if unknown. */
export function returnVsFundPts(
	estYieldPct: number | null | undefined,
	fundCagrPct: number | null | undefined,
): number | null {
	if (typeof estYieldPct !== "number" || !Number.isFinite(estYieldPct)) {
		return null;
	}
	if (typeof fundCagrPct !== "number" || !Number.isFinite(fundCagrPct)) {
		return null;
	}
	return estYieldPct - fundCagrPct;
}
