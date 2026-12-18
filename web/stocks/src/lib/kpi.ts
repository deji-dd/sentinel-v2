import {
	CAPITAL_CALMAR_MIN_DRAWDOWN_PCT,
	type CapitalSummary,
} from "@sentinel/schemas";

export type KpiTone = "default" | "success" | "warning" | "danger";

export interface KpiBandThresholds {
	/** At or above this is decent; below it is weak. */
	decent: number;
	/** At or above this is good. */
	good: number;
	/** At or above this is excellent. */
	excellent: number;
}

/**
 * Bands calibrated to the strategy's 5.5-year ladder backtest (see
 * docs/backtests/2026-12-18-capital-ladder.md), not to real-world funds. The
 * viable reversal/flow variants span 11.3–20.4% CAGR, 3.28–6.07 Sharpe and
 * 5.6–19.9 Calmar; the live no-cap variant is 19.94% / 5.57 / 17.2. The
 * equal-weight index alone has a Sharpe of ~3.5, so a real-world "1 is decent"
 * cutoff would call a below-index result good.
 *
 * The research note warns that the backtest is an upper bound, so these bands
 * describe where a live result sits relative to that test — not a promise that
 * live performance will reach it. A short track record still overrides the
 * tone to warning: a week of drift can print a Sharpe above 10.
 */
export const CAGR_BANDS: KpiBandThresholds = {
	decent: 10,
	good: 15,
	excellent: 20,
};

export const SHARPE_BANDS: KpiBandThresholds = {
	decent: 3,
	good: 4.5,
	excellent: 6,
};

export const CALMAR_BANDS: KpiBandThresholds = {
	decent: 5,
	good: 10,
	excellent: 15,
};

export type KpiBand = "weak" | "decent" | "good" | "excellent";

export function kpiBand(
	value: number | null,
	thresholds: KpiBandThresholds,
): KpiBand | null {
	if (value === null) return null;
	if (value < thresholds.decent) return "weak";
	if (value < thresholds.good) return "decent";
	if (value < thresholds.excellent) return "good";
	return "excellent";
}

export function kpiBandTone(
	value: number | null,
	shortTrackRecord: boolean,
	thresholds: KpiBandThresholds,
): KpiTone {
	if (value === null) return "default";
	if (shortTrackRecord) return "warning";
	if (value < 0) return "danger";
	const band = kpiBand(value, thresholds);
	return band === "good" || band === "excellent" ? "success" : "warning";
}

/** Calmar value to display; null (a dash) until the drawdown is meaningful. */
export function calmarDisplay(summary: CapitalSummary): number | null {
	if ((summary.maxDrawdownPct ?? 0) < CAPITAL_CALMAR_MIN_DRAWDOWN_PCT) {
		return null;
	}
	return summary.calmarSinceInception;
}
