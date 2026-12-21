/**
 * Audit and repair historical stock candle holes.
 *
 * The scheduler keeps the live series current and the recent-window repair
 * covers the last 48h of minutes / 30 days of hours / 365 days of daily bars.
 * This command finds gaps anywhere in the stored history (e.g. from an old
 * multi-hour outage) and, with --apply, fills them from the tornsy mirror.
 * Existing candles are never overwritten.
 *
 * Usage:
 *   TORN_API_KEY=... bun run scripts/stock-history-gaps.ts
 *   TORN_API_KEY=... bun run scripts/stock-history-gaps.ts --apply
 *   TORN_API_KEY=... bun run scripts/stock-history-gaps.ts --intervals=m1 --apply
 *
 * `TORN_API_KEY` is only used for the stock acronym list; the history itself
 * comes from tornsy.com. Repair respects the normal database env config.
 */
import {
	type BackfillInterval,
	closeDatabase,
	repairCapitalCandleGaps,
} from "../packages/database";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const intervalsArg = args
	.find((arg) => arg.startsWith("--intervals="))
	?.slice("--intervals=".length);
const validIntervals = new Set<BackfillInterval>(["m1", "h1", "d1"]);
const intervals = intervalsArg
	? (intervalsArg
			.split(",")
			.map((value) => value.trim())
			.filter((value) => value.length > 0) as BackfillInterval[])
	: undefined;
if (intervals && intervals.some((interval) => !validIntervals.has(interval))) {
	console.error("--intervals accepts a comma-separated subset of m1,h1,d1");
	process.exit(1);
}

const tornApiKey = process.env.TORN_API_KEY?.trim();
if (!tornApiKey) {
	console.error("TORN_API_KEY is required to resolve the current stock list.");
	process.exit(1);
}

console.log(
	apply
		? "Auditing the full stored history and repairing holes…"
		: "Auditing the full stored history (read-only; pass --apply to repair)…",
);

const result = await repairCapitalCandleGaps({
	tornApiKey,
	intervals,
	apply,
	onProgress: (line) => console.log(`  ${line}`),
});

if (result.gaps.length === 0) {
	console.log("No missing candles found.");
} else {
	const missing = result.gaps.reduce((sum, gap) => sum + gap.missing, 0);
	console.log(
		`Found ${missing.toLocaleString()} missing bucket(s) across ${result.gaps.length} stock/interval range(s):`,
	);
	for (const gap of result.gaps) {
		console.log(
			`  ${gap.acronym.padEnd(4)} ${gap.interval.padEnd(2)} ${gap.missing.toLocaleString().padStart(9)} missing  ${new Date(gap.firstTs * 1000).toISOString()} → ${new Date(gap.lastTs * 1000).toISOString()}`,
		);
	}
	if (apply) {
		console.log(
			`Repaired ${result.inserted.toLocaleString()} row(s)${result.partial ? " (stopped at the deadline; run again to continue)" : ""}.`,
		);
	} else {
		console.log("Re-run with --apply to fill these from tornsy.");
	}
}

await closeDatabase();
