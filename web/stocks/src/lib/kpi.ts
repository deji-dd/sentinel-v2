import {
	CAPITAL_CALMAR_MIN_DRAWDOWN_PCT,
	type CapitalSummary,
} from "@sentinel/schemas";

export type KpiTone = "default" | "success" | "warning" | "danger";

/**
 * Tone for the Sharpe/Calmar cards.
 *
 * A short track record is never presented as success: a week of drift with
 * almost no down days can print a Sharpe above 10, and the long-run bands in
 * the help text (1 decent, 3 excellent) are meant for a real sample.
 */
export function riskRatioTone(
	value: number | null,
	shortTrackRecord: boolean,
): KpiTone {
	if (value === null) return "default";
	if (shortTrackRecord) return "warning";
	if (value >= 1) return "success";
	return value < 0 ? "danger" : "warning";
}

/** Calmar value to display; null (a dash) until the drawdown is meaningful. */
export function calmarDisplay(summary: CapitalSummary): number | null {
	if ((summary.maxDrawdownPct ?? 0) < CAPITAL_CALMAR_MIN_DRAWDOWN_PCT) {
		return null;
	}
	return summary.calmarSinceInception;
}
