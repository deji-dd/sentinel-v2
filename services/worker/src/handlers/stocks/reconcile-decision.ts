/**
 * Pure share-shortfall decision for the live reconciliation cycle.
 *
 * Torn logs, the fill subscriber and the reconcile worker are separate
 * processes: on 12 Dec the TCP sale executed, reconcile read the pre-sale
 * account balance at 06:00:00 and the matching fill was booked at 06:00:29,
 * raising a false "sale may be unrecorded" issue that then stayed open forever.
 * This module owns the grace window and the auto-resolve rule so both are
 * testable without a database.
 */

/**
 * How long a just-filled trade may leave the fund's shares ahead of Torn's
 * reported account balance before it is treated as a real shortfall.
 *
 * The reconcile runs every 5 minutes, so three cycles is enough for the log
 * match to land while a genuinely unrecorded sale still surfaces.
 */
export const SHORTFALL_GRACE_MINUTES = 15;

export type ShareCheck =
	| { action: "none" }
	| { action: "resolve" }
	| { action: "skip_recent_fill" }
	| { action: "raise" };

/**
 * - `resolve`: an open issue exists but the account now covers the fund (or
 *   the position is gone), so the issue is stale.
 * - `skip_recent_fill`: the fund is ahead, but a live fill inside the grace
 *   window may not be reflected in Torn's balance yet.
 * - `raise`: a real, unexplained shortfall.
 */
export function classifyShareCheck(input: {
	fundShares: number;
	accountShares: number;
	hasOpenIssue: boolean;
	lastFillAt: Date | null;
	now: Date;
	graceMinutes?: number;
}): ShareCheck {
	const { fundShares, accountShares, hasOpenIssue, lastFillAt, now } = input;
	if (fundShares <= accountShares) {
		return hasOpenIssue ? { action: "resolve" } : { action: "none" };
	}
	if (hasOpenIssue) return { action: "none" };
	const graceMs = (input.graceMinutes ?? SHORTFALL_GRACE_MINUTES) * 60_000;
	if (lastFillAt && now.getTime() - lastFillAt.getTime() < graceMs) {
		return { action: "skip_recent_fill" };
	}
	return { action: "raise" };
}
