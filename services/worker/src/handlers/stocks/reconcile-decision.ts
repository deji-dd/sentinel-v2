/**
 * Pure share-shortfall decision for the live reconciliation cycle.
 *
 * Torn logs, the fill subscriber and the reconcile worker are separate
 * processes: on 12 Dec the TCP sale executed, reconcile read the pre-sale
 * account balance at 06:00:00 and the matching fill was booked at 06:00:29,
 * raising a false "sale may be unrecorded" issue that then stayed open forever.
 * The same race raised a WSU issue on 14 Dec (reconcile 15:25:00, fill
 * 15:25:29). This module owns the grace window and the auto-resolve rule so
 * both are testable without a database.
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
	| { action: "defer" }
	| { action: "raise" };

/**
 * - `resolve`: an open issue exists but the account now covers the fund (or
 *   the position is gone), so the issue is stale.
 * - `skip_recent_fill`: the fund is ahead, but a live fill inside the grace
 *   window may not be reflected in Torn's balance yet.
 * - `defer`: the fund is ahead and no fill explains it yet, but the mismatch
 *   has not survived the grace window. Torn can report the account before the
 *   matching fill log is ingested, so first sight is not proof.
 * - `raise`: a real, unexplained shortfall.
 *
 * `firstSeenAt` is when the caller first observed this same mismatch (null on
 * first sight). The caller persists it across cycles; this function only
 * decides.
 */
export function classifyShareCheck(input: {
	fundShares: number;
	accountShares: number;
	hasOpenIssue: boolean;
	lastFillAt: Date | null;
	firstSeenAt: Date | null;
	now: Date;
	graceMinutes?: number;
}): ShareCheck {
	const {
		fundShares,
		accountShares,
		hasOpenIssue,
		lastFillAt,
		firstSeenAt,
		now,
	} = input;
	if (fundShares <= accountShares) {
		return hasOpenIssue ? { action: "resolve" } : { action: "none" };
	}
	if (hasOpenIssue) return { action: "none" };
	const graceMs = (input.graceMinutes ?? SHORTFALL_GRACE_MINUTES) * 60_000;
	if (lastFillAt && now.getTime() - lastFillAt.getTime() < graceMs) {
		return { action: "skip_recent_fill" };
	}
	if (!firstSeenAt || now.getTime() - firstSeenAt.getTime() < graceMs) {
		return { action: "defer" };
	}
	return { action: "raise" };
}

export type CashOverdraftCheck = "none" | "raise" | "resolve";

/**
 * Cash-overdraft issue lifecycle. A negative ledger opens one issue; once the
 * recorded cash is non-negative again the stale issue auto-resolves, so the
 * public open-issue count doesn't stay stuck on an overdraft that was fixed.
 */
export function classifyCashOverdraft(input: {
	cash: bigint;
	hasOpenIssue: boolean;
}): CashOverdraftCheck {
	if (input.cash < 0n) return input.hasOpenIssue ? "none" : "raise";
	return input.hasOpenIssue ? "resolve" : "none";
}
