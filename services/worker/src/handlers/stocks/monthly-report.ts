import type {
	CapitalMonthlyReport,
	CapitalMonthlyReportMonth,
	CapitalMonthlyReportTrade,
} from "@sentinel/schemas";
import {
	cagrFromParPct,
	capitalDayKey,
	capitalDaysBetween,
	capitalDayStart,
	formatNavPerUnit,
	maxDrawdownPct,
	moneyToNumber,
	navReturnFromParPct,
	parseMoney,
	sharpeFromValues,
} from "@sentinel/utils";

/**
 * Builds the monthly report payload the bot draws as the forum image.
 *
 * Everything here is public-safe by construction: unit prices, percentages,
 * ratios, completed-term returns and the public fee schedule. Cash balances,
 * AUM, position sizes, open positions and target weights never enter the
 * report. The same 24-hour disclosure delay as the public page is applied to
 * closed trades, so the report cannot reveal a term before the site does.
 */

/** Latest daily close per accounting day, as stored by the accounting worker. */
export interface MonthlyDailyPoint {
	capturedAt: Date;
	navPerUnit: string;
	investorCount: number | null;
}

/** One fully closed trade term replayed from the fill ledger. */
export interface MonthlyClosedTerm {
	stockId: number;
	acronym: string;
	name: string;
	openedAt: Date;
	closedAt: Date;
	holdingDays: number;
	realizedPct: number | null;
}

export interface MonthlyReportInput {
	monthKey: string;
	monthLabel: string;
	periodStart: Date;
	periodEnd: Date;
	generatedAt: Date;
	feeSchedule: Array<{ label: string; feeBps: number }>;
	withdrawalPerformanceFeeBps: number;
	exitFeeBps: number;
	/** All daily points strictly before `periodEnd`, ascending is not required. */
	daily: MonthlyDailyPoint[];
	firstBuyAt: Date | null;
	closedTerms: MonthlyClosedTerm[];
	/** Public disclosure cutoff; null disables the delay (paper/tests). */
	disclosureCutoff: Date | null;
}

const MONTH_LABELS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

/** The last complete calendar month relative to `now`, in UTC. */
export function monthlyReportWindow(now: Date): {
	monthKey: string;
	monthLabel: string;
	periodStart: Date;
	periodEnd: Date;
} {
	const periodStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
	);
	const periodEnd = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);
	const monthKey = capitalDayKey(periodStart).slice(0, 7);
	const monthLabel = new Intl.DateTimeFormat("en-US", {
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	}).format(periodStart);
	return { monthKey, monthLabel, periodStart, periodEnd };
}

function monthKeyOf(at: Date): string {
	return capitalDayKey(at).slice(0, 7);
}

function shortMonthLabel(monthKey: string): string {
	const month = Number.parseInt(monthKey.slice(5, 7), 10);
	return MONTH_LABELS[month - 1] ?? monthKey;
}

function pctChange(current: bigint, previous: bigint): number | null {
	if (previous <= 0n) return null;
	return (
		((moneyToNumber(current) - moneyToNumber(previous)) /
			moneyToNumber(previous)) *
		100
	);
}

/**
 * Returns null when the month has no daily closes (a fresh or broken book):
 * a report with invented zeros would be worse than no report at all.
 */
export function buildCapitalMonthlyReport(
	input: MonthlyReportInput,
): CapitalMonthlyReport | null {
	const points = [...input.daily]
		.filter((point) => point.capturedAt.getTime() < input.periodEnd.getTime())
		.sort((a, b) => a.capturedAt.getTime() - b.capturedAt.getTime());
	const beforeMonth: MonthlyDailyPoint[] = [];
	const inMonth: MonthlyDailyPoint[] = [];
	for (const point of points) {
		if (point.capturedAt.getTime() < input.periodStart.getTime()) {
			beforeMonth.push(point);
		} else {
			inMonth.push(point);
		}
	}
	const openingRow = beforeMonth[beforeMonth.length - 1];
	const closingRow = inMonth[inMonth.length - 1];
	if (!closingRow) return null;
	// The launch month has no prior close: anchor the opening at par, the same
	// inception anchor the public return and CAGR use.
	const openingFromPar = !openingRow;

	const opening = openingFromPar
		? parseMoney("1")
		: parseMoney(openingRow.navPerUnit);
	const closing = parseMoney(closingRow.navPerUnit);

	const series = [
		{
			capturedAtIso:
				openingRow?.capturedAt.toISOString() ?? input.periodStart.toISOString(),
			navPerUnit: moneyToNumber(opening),
		},
		...inMonth.map((point) => ({
			capturedAtIso: point.capturedAt.toISOString(),
			navPerUnit: moneyToNumber(parseMoney(point.navPerUnit)),
		})),
	];

	// Day returns run from the opening mark through each daily close.
	const dayReturns: number[] = [];
	let previous = opening;
	for (const point of inMonth) {
		const current = parseMoney(point.navPerUnit);
		const change = pctChange(current, previous);
		if (change !== null) dayReturns.push(change);
		previous = current;
	}
	const bestDayPct = dayReturns.length ? Math.max(...dayReturns) : null;
	const worstDayPct = dayReturns.length ? Math.min(...dayReturns) : null;
	const positiveDays = dayReturns.filter((value) => value > 0).length;

	const inMonthValues = inMonth.map((point) =>
		moneyToNumber(parseMoney(point.navPerUnit)),
	);
	const monthDrawdown = maxDrawdownPct([
		moneyToNumber(opening),
		...inMonthValues,
	]);
	const firstTrackAt = input.firstBuyAt ?? points[0]?.capturedAt ?? null;
	// The public page anchors its drawdown/Sharpe series at the first buy: the
	// flat par snapshots written before any position was opened would otherwise
	// add zero-return days and understate volatility. Use the same anchor.
	const trackAnchor = firstTrackAt ? capitalDayStart(firstTrackAt) : null;
	const trackValues = points
		.filter(
			(point) =>
				!trackAnchor || point.capturedAt.getTime() >= trackAnchor.getTime(),
		)
		.map((point) => moneyToNumber(parseMoney(point.navPerUnit)));

	const days = firstTrackAt
		? capitalDaysBetween(firstTrackAt, input.periodEnd)
		: 0;
	const cagrPct = days > 0 ? cagrFromParPct(closing, days) : null;
	const maxDrawdown = maxDrawdownPct(trackValues);
	const sharpe = sharpeFromValues(trackValues);
	const calmar =
		cagrPct !== null && maxDrawdown !== null && maxDrawdown > 0
			? cagrPct / maxDrawdown
			: null;

	const eligibleTerms = input.closedTerms
		.filter((term) => {
			const closedAt = term.closedAt.getTime();
			if (closedAt < input.periodStart.getTime()) return false;
			if (closedAt >= input.periodEnd.getTime()) return false;
			if (
				input.disclosureCutoff &&
				closedAt > input.disclosureCutoff.getTime()
			) {
				return false;
			}
			return true;
		})
		.sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
	const scoredTerms = eligibleTerms.filter((term) => term.realizedPct !== null);
	const wins = scoredTerms.filter((term) => (term.realizedPct ?? 0) > 0).length;
	const averageClosedPct = scoredTerms.length
		? scoredTerms.reduce((sum, term) => sum + (term.realizedPct ?? 0), 0) /
			scoredTerms.length
		: null;
	const averageHoldingDays = eligibleTerms.length
		? eligibleTerms.reduce((sum, term) => sum + term.holdingDays, 0) /
			eligibleTerms.length
		: null;
	const closedTrades: CapitalMonthlyReportTrade[] = eligibleTerms
		.slice(-50)
		.map((term) => ({
			stockId: term.stockId,
			acronym: term.acronym,
			name: term.name,
			openedAtIso: term.openedAt.toISOString(),
			closedAtIso: term.closedAt.toISOString(),
			holdingDays: term.holdingDays,
			realizedPct: term.realizedPct,
		}));

	// Month-by-month unit-price returns from the same daily series.
	const monthCloses = new Map<string, bigint>();
	for (const point of points) {
		monthCloses.set(monthKeyOf(point.capturedAt), parseMoney(point.navPerUnit));
	}
	const monthKeys = [...monthCloses.keys()].sort();
	const history: CapitalMonthlyReportMonth[] = [];
	const inceptionMonthKey = firstTrackAt ? monthKeyOf(firstTrackAt) : null;
	let priorClose: bigint | null = openingFromPar ? parseMoney("1") : null;
	for (const key of monthKeys) {
		const close = monthCloses.get(key);
		if (!close) continue;
		// Keep the prior close so the first shown month's return is still
		// measured against it, but do not show pre-inception months.
		if (!inceptionMonthKey || key >= inceptionMonthKey) {
			history.push({
				monthKey: key,
				label: shortMonthLabel(key),
				returnPct: priorClose !== null ? pctChange(close, priorClose) : null,
			});
		}
		priorClose = close;
	}

	return {
		monthKey: input.monthKey,
		monthLabel: input.monthLabel,
		periodStartIso: input.periodStart.toISOString(),
		periodEndIso: input.periodEnd.toISOString(),
		generatedAtIso: input.generatedAt.toISOString(),
		unitPriceOpen: formatNavPerUnit(opening),
		unitPriceClose: formatNavPerUnit(closing),
		monthReturnPct: pctChange(closing, opening),
		openingFromPar,
		bestDayPct,
		worstDayPct,
		positiveDays,
		observedDays: dayReturns.length,
		monthMaxDrawdownPct: monthDrawdown,
		series,
		closedTradeCount: eligibleTerms.length,
		winRatePct:
			scoredTerms.length > 0 ? (wins / scoredTerms.length) * 100 : null,
		averageClosedPct,
		averageHoldingDays,
		closedTrades,
		sinceInception: {
			unitPrice: formatNavPerUnit(closing),
			returnPct: navReturnFromParPct(closing),
			days,
			cagrPct,
			maxDrawdownPct: maxDrawdown,
			sharpe,
			calmar,
		},
		monthlyHistory: history.slice(-6),
		feeSchedule: input.feeSchedule,
		withdrawalPerformanceFeeBps: input.withdrawalPerformanceFeeBps,
		exitFeeBps: input.exitFeeBps,
		investorCount: closingRow.investorCount,
	};
}
