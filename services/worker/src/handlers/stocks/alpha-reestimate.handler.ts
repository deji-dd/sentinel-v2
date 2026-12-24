/**
 * Quarterly automatic re-estimation of the deterministic reversal alpha.
 *
 * The ML retrain already re-measures the rule on fresh data every 30 days.
 * This worker owns the missing half: re-checking the edge and, only when a
 * pre-registered candidate clears the conservative both-window gates, moving
 * the two configurable signal thresholds (`reversal_entry_sigma`,
 * `reversal_exit_sigma`) through the audited config path. It never enables
 * the ML overlay, never changes the score weights or the risk policy, and
 * never runs more than once per 90 days per operating book.
 *
 * The estimate and its exact candidate grid are persisted as an immutable
 * `capital_rule_reestimates` row on every run (applied or held), so a failed
 * or inconclusive pass is still visible rather than silent.
 */
import {
	applyCapitalRuleReestimate,
	capitalMarketCandles,
	capitalOperatingBooks,
	db,
	eq,
	getCapitalConfig,
	getLatestCapitalRuleReestimate,
	insertCapitalRuleReestimate,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type { CapitalAlertPayload } from "@sentinel/schemas";
import {
	CAPITAL_ENTRY_STOP,
	CAPITAL_EXIT,
	CAPITAL_SIZING,
	CAPITAL_TOP_UP,
	type CapitalCandle,
	type CapitalRuleVariant,
	Logger,
	reestimateCapitalRule,
	RULE_REESTIMATE_INTERVAL_DAYS,
} from "@sentinel/utils";

const logger = new Logger("Worker", "CapitalAlphaReestimate");

let reestimating = false;

const DAY_MS = 86_400_000;

/** Build the same variant shape the research ladder backtest uses from live config. */
export function incumbentVariant(
	config: Awaited<ReturnType<typeof getCapitalConfig>>,
): CapitalRuleVariant {
	return {
		name: "incumbent",
		stopAtrMultiplier: config.stopAtrMultiplier,
		stopMinPct: config.stopMinPct,
		stopMaxPct: CAPITAL_ENTRY_STOP.maxPct,
		targetR: CAPITAL_ENTRY_STOP.targetR,
		scaleOutR: config.scaleOutR,
		scaleOutFraction: config.scaleOutFraction,
		trailingTriggerR: config.trailingTriggerR,
		trailingAtrMultiplier: config.trailingAtrMultiplier,
		trailingPct: config.trailingPct,
		tightenTrailPct: config.tightenTrailPct,
		timeStopDays: config.timeStopDays,
		reversalExitSigma: config.reversalExitSigma,
		zExitMinR: CAPITAL_EXIT.zExitMinR,
		entrySigma: config.reversalEntrySigma,
		strategy: "reversal",
		signalMode: config.signalMode === "momentum" ? "momentum" : "reversal",
		minEntryScore: config.minEntryScore,
		confidence: true,
		confidenceRescale: false,
		maxPositions: null,
		maxStockWeightPct: CAPITAL_SIZING.maxStockWeightPct,
		maxEquityPct: CAPITAL_SIZING.maxEquityPct,
		minCashReservePct: CAPITAL_SIZING.minCashReservePct,
		topUp: CAPITAL_TOP_UP.mode,
		topUpMinGapPct: CAPITAL_TOP_UP.minGapPct,
		depositEveryDays: null,
		depositPctOfNav: 0,
		riskPerTradePct: CAPITAL_SIZING.riskPerTradePct,
	};
}

export async function loadDailyCandles(): Promise<
	Map<number, CapitalCandle[]>
> {
	// Only daily bars are relevant; filtering in SQL avoids reading every
	// interval from the candles table on the quarterly run.
	const rows = await db
		.select({
			stockId: capitalMarketCandles.stockId,
			bucketStart: capitalMarketCandles.bucketStart,
			open: capitalMarketCandles.open,
			high: capitalMarketCandles.high,
			low: capitalMarketCandles.low,
			close: capitalMarketCandles.close,
			shares: capitalMarketCandles.shares,
		})
		.from(capitalMarketCandles)
		.where(eq(capitalMarketCandles.intervalMinutes, 1_440))
		.orderBy(capitalMarketCandles.bucketStart);
	const byStock = new Map<number, CapitalCandle[]>();
	for (const row of rows) {
		const list = byStock.get(row.stockId) ?? [];
		list.push({
			timestamp: row.bucketStart.getTime() / 1000,
			open: Number(row.open),
			high: Number(row.high),
			low: Number(row.low),
			close: Number(row.close),
			shares: row.shares === null ? null : Number(row.shares),
		});
		byStock.set(row.stockId, list);
	}
	return byStock;
}

function notify(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((error) =>
		logger.warn("Could not enqueue capital alpha alert:", error),
	);
}

/** Run the guarded re-estimate for each operating book (prod has only `live`). */
export async function runCapitalAlphaReestimate(): Promise<void> {
	if (reestimating) return;
	if (process.env.CAPITAL_AUTO_ALPHA_REESTIMATE === "false") return;
	reestimating = true;
	try {
		const byStock = await loadDailyCandles();
		if (byStock.size === 0) {
			logger.warn("No daily candles; skipping alpha re-estimate.");
			return;
		}
		for (const book of capitalOperatingBooks()) {
			const latest = await getLatestCapitalRuleReestimate(book);
			if (
				latest &&
				Date.now() - latest.createdAt.getTime() <
					RULE_REESTIMATE_INTERVAL_DAYS * DAY_MS
			) {
				continue;
			}
			const config = await getCapitalConfig(book);
			if (config.signalMode !== "reversal") {
				logger.info(
					`Alpha re-estimate skipped: ${book} is in ${config.signalMode} mode.`,
				);
				continue;
			}
			const variant = incumbentVariant(config);
			const outcome = reestimateCapitalRule({ byStock, incumbent: variant });
			const candidateSummary = outcome.candidates.map((candidate) => ({
				label: candidate.label,
				entrySigma: candidate.entrySigma,
				reversalExitSigma: candidate.reversalExitSigma,
				recent: candidate.recent,
				prior: candidate.prior,
				passes: candidate.passes,
				reasons: candidate.reasons,
			}));
			const incumbentSummary = {
				entrySigma: outcome.incumbent.entrySigma,
				reversalExitSigma: outcome.incumbent.reversalExitSigma,
				recent: outcome.incumbent.recent,
				prior: outcome.incumbent.prior,
			};
			const reasons = [
				...outcome.decayReasons,
				...(outcome.winner
					? []
					: ["no candidate cleared the both-window gates"]),
			];
			const winner = outcome.winner
				? {
						label: outcome.winner.label,
						entrySigma: outcome.winner.entrySigma,
						reversalExitSigma: outcome.winner.reversalExitSigma,
						recent: outcome.winner.recent,
						prior: outcome.winner.prior,
					}
				: null;
			const baseEstimate = {
				book,
				asOf: new Date(outcome.asOf),
				incumbent: incumbentSummary,
				candidates: candidateSummary,
				decayed: outcome.decayed,
				reasons,
			};

			if (outcome.winner) {
				const patch = {
					reversalEntrySigma: outcome.winner.entrySigma,
					reversalExitSigma: outcome.winner.reversalExitSigma,
				};
				const result = await applyCapitalRuleReestimate({
					book,
					expectedUpdatedAt: config.updatedAt,
					patch,
					estimate: {
						...baseEstimate,
						winner,
						applied: true,
						decision: "applied",
						patch,
					},
					before: {
						reversalEntrySigma: config.reversalEntrySigma,
						reversalExitSigma: config.reversalExitSigma,
					},
					after: patch,
				});
				if (result.applied) {
					logger.info(
						`Alpha re-estimate applied on ${book}: entry -${patch.reversalEntrySigma}σ / exit +${patch.reversalExitSigma}σ (${outcome.winner.label}); recent CAGR ${outcome.winner.recent.cagrPct.toFixed(2)}%, prior ${outcome.winner.prior.cagrPct.toFixed(2)}%.`,
					);
					notify({
						kind: "risk",
						book,
						title: `Reversal alpha re-estimated on ${book}`,
						body: `Applied ${outcome.winner.label}: entry sigma ${config.reversalEntrySigma} → ${patch.reversalEntrySigma}, exit sigma ${config.reversalExitSigma} → ${patch.reversalExitSigma}. Both trailing 12-month windows passed the pre-registered gates.`,
						fields: [
							{
								name: "Recent CAGR",
								value: `${outcome.winner.recent.cagrPct.toFixed(2)}% (was ${outcome.incumbent.recent.cagrPct.toFixed(2)}%)`,
							},
							{
								name: "Prior-year CAGR",
								value: `${outcome.winner.prior.cagrPct.toFixed(2)}% (was ${outcome.incumbent.prior.cagrPct.toFixed(2)}%)`,
							},
						],
						link: "/desk",
					});
				} else {
					logger.warn(
						`Alpha re-estimate candidate was not applied on ${book}: config changed while it was running.`,
					);
				}
			} else {
				await insertCapitalRuleReestimate({
					...baseEstimate,
					winner: null,
					patch: null,
					applied: false,
					decision: "held",
				});
				logger.info(
					`Alpha re-estimate held on ${book}: recent CAGR ${outcome.incumbent.recent.cagrPct.toFixed(2)}%, Sharpe ${outcome.incumbent.recent.sharpe.toFixed(2)}; ${outcome.decayed ? `decay: ${outcome.decayReasons.join("; ")}` : "no decay flag"}; no candidate passed.`,
				);
			}

			if (outcome.decayed) {
				notify({
					kind: "risk",
					book,
					title: `Reversal alpha decay detected on ${book}`,
					body: `Quarterly re-estimation flagged the current rule: ${outcome.decayReasons.join("; ")}.${outcome.winner ? " A new threshold pair was applied automatically." : " No candidate cleared the gates — the current thresholds were kept."}`,
					fields: [
						{
							name: "Recent 12m CAGR",
							value: `${outcome.incumbent.recent.cagrPct.toFixed(2)}%`,
						},
						{
							name: "Prior 12m CAGR",
							value: `${outcome.incumbent.prior.cagrPct.toFixed(2)}%`,
						},
					],
					link: "/desk",
				});
			}
		}
	} catch (error) {
		logger.error(
			`Alpha re-estimate failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	} finally {
		reestimating = false;
	}
}
