/**
 * Payout calendar arithmetic.
 *
 * All schedules are UTC. `daily` and `weekly` are fixed millisecond offsets;
 * `monthly` is a calendar month with day clamping, so a lot opened on the 31st
 * pays on the last day of a shorter month rather than silently skipping it.
 *
 * The accounting day is `[00:00, 00:00)` UTC (see `capitalDayStart`). Torn City
 * Time is UTC, so this is also the game's day: market daily candles, the
 * dividend cron and every stocks schedule roll at the same instant.
 */

import type { CapitalPayoutFrequency } from "../../schemas/src/capital";

export const DAY_MS = 86_400_000;

/**
 * Start of the accounting day (00:00 UTC) containing `at`.
 *
 * This is the single day boundary for the stocks system: payout schedules,
 * the daily-loss/drawdown baseline, daily returns and per-day dedupe keys all
 * derive from it, so no two formulas can disagree about where a day begins.
 */
export function capitalDayStart(at: Date): Date {
	return new Date(
		Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
	);
}

/** `YYYY-MM-DD` key of the accounting day containing `at`. */
export function capitalDayKey(at: Date): string {
	return capitalDayStart(at).toISOString().slice(0, 10);
}

/** Whether two instants fall in the same accounting day. */
export function sameCapitalDay(a: Date, b: Date): boolean {
	return capitalDayStart(a).getTime() === capitalDayStart(b).getTime();
}

function lastDayOfMonthUtc(year: number, monthIndex: number): number {
	return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Adds one payout interval to `from`.
 *
 * `monthly` clamps the day to the target month's last day; it never rolls into
 * the following month.
 */
export function addPayoutInterval(
	from: Date,
	frequency: CapitalPayoutFrequency,
): Date {
	const next = new Date(from.getTime());

	if (frequency === "daily") {
		next.setUTCDate(next.getUTCDate() + 1);
		return next;
	}

	if (frequency === "weekly") {
		next.setUTCDate(next.getUTCDate() + 7);
		return next;
	}

	const desiredDay = next.getUTCDate();
	next.setUTCDate(1);
	next.setUTCMonth(next.getUTCMonth() + 1);
	const maxDay = lastDayOfMonthUtc(next.getUTCFullYear(), next.getUTCMonth());
	next.setUTCDate(Math.min(desiredDay, maxDay));
	return next;
}

/** The next payout after `from`; null for `none`-style lots is not modelled. */
export function nextPayoutAt(
	from: Date,
	frequency: CapitalPayoutFrequency,
): Date {
	return addPayoutInterval(from, frequency);
}

/** Whole days between two instants, floored and never negative. */
export function daysBetween(from: Date, to: Date): number {
	const delta = to.getTime() - from.getTime();
	if (!Number.isFinite(delta) || delta <= 0) return 0;
	return Math.floor(delta / DAY_MS);
}

/**
 * Whole accounting days between two instants.
 *
 * Unlike `daysBetween`, which counts elapsed 24-hour periods from the exact
 * timestamp, this rolls at 00:00 UTC. Use it for the fund's "days running"
 * and CAGR track record so they agree with the daily snapshots, payout
 * calendar and every other accounting-day boundary.
 */
export function capitalDaysBetween(from: Date, to: Date): number {
	const delta = capitalDayStart(to).getTime() - capitalDayStart(from).getTime();
	if (!Number.isFinite(delta) || delta <= 0) return 0;
	return Math.floor(delta / DAY_MS);
}

/** Clamps an arbitrary timestamp into a UTC bucket boundary. */
export function floorToUtcBucket(at: Date, bucketMinutes: number): Date {
	if (!Number.isFinite(bucketMinutes) || bucketMinutes <= 0) {
		return new Date(at.getTime());
	}
	const bucketMs = bucketMinutes * 60_000;
	const floored = Math.floor(at.getTime() / bucketMs) * bucketMs;
	return new Date(floored);
}

/** True when `at` is at or after the due instant. */
export function isDue(at: Date, dueAt: Date): boolean {
	return at.getTime() >= dueAt.getTime();
}

/**
 * The next shared payout instant for a cadence.
 *
 * All lots with the same cadence pay on the same schedule: daily at 00:00 UTC,
 * weekly on Monday 00:00 UTC, monthly on the 1st at 00:00 UTC. Aligning dates
 * this way makes the payout queue one batch per cadence instead of one date per
 * deposit, which is materially easier to operate and to explain.
 */
export function nextAlignedPayoutAt(
	from: Date,
	frequency: CapitalPayoutFrequency,
): Date {
	const year = from.getUTCFullYear();
	const month = from.getUTCMonth();
	const day = from.getUTCDate();

	if (frequency === "daily") {
		return new Date(Date.UTC(year, month, day + 1, 0, 0, 0, 0));
	}

	if (frequency === "weekly") {
		const startOfDay = Date.UTC(year, month, day, 0, 0, 0, 0);
		const weekday = new Date(startOfDay).getUTCDay();
		let daysUntilMonday = (8 - weekday) % 7;
		if (daysUntilMonday === 0) daysUntilMonday = 7;
		return new Date(startOfDay + daysUntilMonday * DAY_MS);
	}

	return new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
}

/**
 * Fraction of a cadence a period must accrue before its payout is eligible.
 *
 * Alignment alone would let a lot opened moments before a boundary pay a stub
 * period: a monthly deposit on the 31st would settle on the 1st, a daily
 * deposit at 23:59 would settle one minute later. Requiring half a cadence
 * fixes that while keeping the payout calendar shared across investors.
 * Raise to `1` for a strict "one full period" rule.
 */
export const MIN_PAYOUT_ACCRUAL_FRACTION = 0.5;

/**
 * The first aligned payout a period may settle on.
 *
 * `accrualStart` is when value began accruing (a lot's `openedAt`, or the
 * moment a prior payout reset its high-water mark). The returned boundary is
 * still a shared cadence boundary, so batching is unchanged; it simply skips
 * boundaries that arrive before the period has accrued the minimum fraction.
 *
 * `now` lets a backdated lot keep its *next* boundary in the future: the
 * minimum is measured from `accrualStart`, but the first candidate is the next
 * boundary at or after `now`.
 */
export function nextEligiblePayoutAt(
	accrualStart: Date,
	frequency: CapitalPayoutFrequency,
	now: Date = accrualStart,
): Date {
	const cadenceMs =
		addPayoutInterval(accrualStart, frequency).getTime() -
		accrualStart.getTime();
	const minimumMs = cadenceMs * MIN_PAYOUT_ACCRUAL_FRACTION;
	const base = now.getTime() > accrualStart.getTime() ? now : accrualStart;
	let next = nextAlignedPayoutAt(base, frequency);

	while (next.getTime() - accrualStart.getTime() < minimumMs) {
		next = nextAlignedPayoutAt(next, frequency);
	}

	return next;
}

/**
 * Next payout date when an investor changes cadence.
 *
 * The new cadence takes effect at the later of the lot's already-scheduled
 * payout and the first boundary eligible under the new cadence. That means a
 * change never pulls a payout earlier than it was already scheduled, and it
 * never settles a period shorter than the new cadence's minimum accrual. A lot
 * without a future `nextPayoutAt` simply moves to the new cadence's next
 * eligible boundary.
 */
export function cadenceChangeNextPayoutAt(
	currentNextPayoutAt: Date | null | undefined,
	accrualStart: Date,
	frequency: CapitalPayoutFrequency,
	now: Date = new Date(),
): Date {
	const eligibleAt = nextEligiblePayoutAt(accrualStart, frequency, now);
	if (
		currentNextPayoutAt &&
		currentNextPayoutAt.getTime() > now.getTime() &&
		currentNextPayoutAt.getTime() > eligibleAt.getTime()
	) {
		return currentNextPayoutAt;
	}
	return eligibleAt;
}
