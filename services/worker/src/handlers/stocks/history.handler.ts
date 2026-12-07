/**
 * Stock history bootstrap.
 *
 * On a fresh deploy the candle store is empty and Torn only exposes the last 60
 * minutes. This worker seeds the store from the public mirror on boot, then goes
 * quiet: once daily/hourly/minute coverage is ready it does nothing but a cheap
 * readiness check each hour. The `stocks:backfill` command remains available for
 * larger manual windows, but it is no longer required.
 *
 * Disable with `CAPITAL_AUTO_BACKFILL=false`.
 */
import {
	capitalHistoryReadiness,
	describeReadiness,
	seedCapitalHistory,
} from "@sentinel/database";
import { Logger } from "@sentinel/utils";

const logger = new Logger("Worker", "StockHistory");
const SEED_BUDGET_MS = 8 * 60_000;
const M1_SEED_DAYS = 7;

let seeding = false;

/** One readiness check and, if something is missing, one bounded seed. */
export async function runStockHistorySeed(): Promise<void> {
	if (seeding) return;
	if (process.env.CAPITAL_AUTO_BACKFILL === "false") return;
	const apiKey = process.env.TORN_API_KEY?.trim();
	if (!apiKey) {
		logger.warn(
			"No TORN_API_KEY; skipping the automatic history seed. Set the key or run stocks:backfill manually.",
		);
		return;
	}

	seeding = true;
	try {
		const readiness = await capitalHistoryReadiness();
		if (readiness.ready && readiness.minute.ready) return;

		const intervals: Array<"d1" | "h1" | "m1"> = [];
		if (!readiness.daily.ready) intervals.push("d1");
		if (!readiness.hourly.ready) intervals.push("h1");
		if (!readiness.minute.ready) intervals.push("m1");
		if (intervals.length === 0) return;

		logger.info(
			`Seeding ${intervals.join(",")} (${describeReadiness(readiness)}).`,
		);
		const result = await seedCapitalHistory({
			intervals,
			m1Days: M1_SEED_DAYS,
			tornApiKey: apiKey,
			deadlineMs: Date.now() + SEED_BUDGET_MS,
			onProgress: (line) => logger.info(line),
		});
		logger.info(
			`History seed wrote ${result.inserted.toLocaleString()} rows in ${Math.round(
				result.elapsedMs / 1000,
			)}s${result.partial ? " (partial; resumes next run)" : ""}.`,
		);
	} finally {
		seeding = false;
	}
}
