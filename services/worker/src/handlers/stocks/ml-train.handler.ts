/**
 * Capital ML auto-retrain.
 *
 * The model is retrained on a fixed cadence, not online. Daily, this worker
 * checks whether an active model exists and is younger than 30 days; if not,
 * and the history store is ready, it trains and activates the result for shadow
 * logging. Before rotating, the outgoing model must also have accumulated the
 * same evaluated sample the health guard requires, otherwise a 20-day-label
 * model would be replaced before 200 outcomes could ever accrue.
 * No operator command is required after a deploy.
 *
 * Training is CPU-bound for ~10 seconds, so the recurring run is at 03:17 UTC;
 * on boot it also runs once after the history seed has had time to finish.
 * Disable with `CAPITAL_AUTO_ML_TRAIN=false`.
 */
import {
	capitalHistoryReadiness,
	capitalOperatingBooks,
	getActiveCapitalMlModel,
	getCapitalConfig,
	getEvaluatedCapitalMlPredictions,
	trainCapitalMlModel,
} from "@sentinel/database";
import { Logger } from "@sentinel/utils";

import { MIN_EVALUATIONS, WINDOW_DAYS } from "./ml-health.handler";

const logger = new Logger("Worker", "StockMlTrain");
export const RETRAIN_AFTER_DAYS = 30;

/**
 * A model may be rotated only once it is old enough AND its own shadow record
 * is large enough to judge. Without the sample gate the 20-day label horizon
 * and the 30-day retrain clock keep the health guard permanently under 200
 * evaluated predictions (the guard counts only the current active model).
 *
 * Never rotate while ML is enabled: the health guard only counts the active
 * model's own evaluated predictions, so a new model would start at 0/200 and
 * the kill switch would be unable to arm until it had accumulated a fresh
 * sample. Disable ML first; the new model can then earn its sample in shadow.
 */
export function canRotateActiveMlModel(input: {
	ageMs: number | null;
	evaluatedCount: number;
	mlEnabled?: boolean;
}): boolean {
	if (input.ageMs === null) return true;
	if (input.mlEnabled === true) return false;
	return (
		input.ageMs >= RETRAIN_AFTER_DAYS * 86_400_000 &&
		input.evaluatedCount >= MIN_EVALUATIONS
	);
}

let training = false;

/** Trains only when the store is ready and the active model is missing or old. */
export async function runStockMlTraining(): Promise<void> {
	if (training) return;
	if (process.env.CAPITAL_AUTO_ML_TRAIN === "false") return;
	// Give a boot-time history seed time to finish before the first run.
	const readiness = await capitalHistoryReadiness();
	if (!readiness.daily.ready) return;
	const active = await getActiveCapitalMlModel();
	if (
		active &&
		Date.now() - active.trainedAt.getTime() < RETRAIN_AFTER_DAYS * 86_400_000
	) {
		return;
	}
	if (active) {
		const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
		const books = capitalOperatingBooks();
		const [configs, evaluatedCounts] = await Promise.all([
			Promise.all(books.map((book) => getCapitalConfig(book))),
			Promise.all(
				books.map(async (book) => {
					const predictions = await getEvaluatedCapitalMlPredictions(
						book,
						since,
						{ modelId: active.id },
					);
					return predictions.length;
				}),
			),
		]);
		const evaluatedCount = Math.max(0, ...evaluatedCounts);
		const mlEnabled = configs.some((config) => config.mlEnabled);
		if (
			!canRotateActiveMlModel({
				ageMs: Date.now() - active.trainedAt.getTime(),
				evaluatedCount,
				mlEnabled,
			})
		) {
			logger.info(
				mlEnabled
					? `Holding active ML model ${active.id}: ML is enabled, and rotating would reset its ${MIN_EVALUATIONS}-evaluation health-guard sample. Disable ML to rotate.`
					: `Holding active ML model ${active.id}: ${evaluatedCount}/${MIN_EVALUATIONS} evaluated in the last ${WINDOW_DAYS} days; not retraining yet.`,
			);
			return;
		}
	}

	training = true;
	try {
		logger.info(
			active
				? `Retraining ML model (last trained ${active.trainedAt.toISOString()}).`
				: "No active ML model; training one for shadow logging.",
		);
		const result = await trainCapitalMlModel({
			activate: true,
			onProgress: (line) => logger.info(line),
		});
		logger.info(
			`ML model ${result.modelId} active (test AUC ${result.metrics.testAuc.toFixed(3)}, calibration ${result.metrics.calibrationError.toFixed(3)}, ${result.gates.calibration ? "calibrated" : "shadow only"}).`,
		);
	} catch (error) {
		// A failed gate or a thin dataset must not take the worker down; the
		// previous model (if any) stays active.
		logger.warn(
			`ML training skipped: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		training = false;
	}
}
