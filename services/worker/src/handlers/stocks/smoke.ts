import {
	capitalSmokeReports,
	db,
	getCapitalConfig,
	getCapitalState,
	resetCapitalPaperBook,
} from "@sentinel/database";
import type { CapitalSmokeReport } from "@sentinel/schemas";
import { computeNav, formatMoney, Logger } from "@sentinel/utils";

import {
	beginPoolCallRecording,
	endPoolCallRecording,
	type PoolCallRecord,
} from "../../lib/pool-key-request";
import { runCapitalEngineCycle } from "./engine.handler";

const logger = new Logger("Worker", "CapitalSmoke");

/**
 * Runs one full paper smoke test in the worker: resets the paper book, runs
 * a real engine cycle against it, records the Torn calls the cycle made,
 * and persists the report.
 *
 * This used to execute in the scheduler via its IPC handler, bypassing the
 * queue, this process, and its concurrency bound. The scheduler now relays
 * the request over worker RPC (see `stocks_smoke_test` in worker-rpc.ts)
 * and only broadcasts the returned report. The engine step is protected by
 * the same cross-process advisory lock as scheduled/manual cycles, so the
 * smoke cycle stays mutually exclusive with them wherever it runs.
 *
 * The report is persisted before it is returned, so a dropped reply still
 * leaves an auditable record. Failures return a `failed` report rather than
 * throwing, matching the former IPC handler; only a failure to even build
 * that report propagates.
 */
export async function runCapitalSmokeTest(
	requestedCash: string | null,
): Promise<CapitalSmokeReport> {
	const startedAt = new Date();
	const steps: CapitalSmokeReport["steps"] = [];
	const errors: string[] = [];
	const warnings: string[] = [];
	let apiCalls: PoolCallRecord[] = [];
	let report: CapitalSmokeReport;

	beginPoolCallRecording();
	try {
		const config = await getCapitalConfig("paper");
		const startingCash = requestedCash ?? config.paperStartingCash;

		const resetStart = Date.now();
		await resetCapitalPaperBook(startingCash, null);
		steps.push({
			id: "reset",
			label: "Reset paper book",
			status: "completed",
			durationMs: Date.now() - resetStart,
			detail: `Seeded ${startingCash} of virtual cash.`,
			error: null,
		});

		const engineStart = Date.now();
		const result = await runCapitalEngineCycle({
			books: ["paper"],
			trigger: "smoke",
		});
		apiCalls = endPoolCallRecording();
		steps.push({
			id: "engine",
			label: "Engine cycle",
			status: result.errors.length > 0 ? "failed" : "completed",
			durationMs: Date.now() - engineStart,
			detail: `${result.stocksPolled} stocks polled, ${result.stocksScored} scored, ${result.recommendations} orders, ${result.paperFills} paper fills.`,
			error: result.errors[0] ?? null,
		});
		errors.push(...result.errors);
		if (result.stocksScored === 0) {
			warnings.push(
				"No stock had enough recorded history to score; run the smoke test again after a few market polls.",
			);
		}
		if (result.recommendations === 0) {
			warnings.push(
				"No entry or exit met the configured criteria. Early history (under 7 days) is the usual reason; the paper book keeps recording candles.",
			);
		}

		const reportId = crypto.randomUUID();
		const paperState = await getCapitalState("paper");
		const paperNav = computeNav({
			cash: paperState.cash,
			units: paperState.units,
			positions: paperState.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});

		report = {
			id: reportId,
			book: "paper",
			startedAtIso: startedAt.toISOString(),
			finishedAtIso: new Date().toISOString(),
			status: errors.length > 0 ? "failed" : "completed",
			steps,
			apiCalls,
			dataAgeSeconds: result.dataAgeSeconds,
			stocksScored: result.stocksScored,
			recommendations: result.recommendations,
			simulatedFills: result.paperFills,
			navPerUnit: formatMoney(paperNav.navPerUnit),
			cash: formatMoney(paperNav.cash),
			errors,
			warnings,
			trigger: "manual",
		};

		await db.insert(capitalSmokeReports).values({
			id: report.id,
			book: "paper",
			startedAt: startedAt,
			finishedAt: new Date(),
			status: report.status,
			trigger: "manual",
			report: report as unknown as Record<string, unknown>,
		});
	} catch (error) {
		apiCalls = endPoolCallRecording();
		const messageText = error instanceof Error ? error.message : String(error);
		logger.error("Capital smoke test failed:", error);
		report = {
			id: crypto.randomUUID(),
			book: "paper",
			startedAtIso: startedAt.toISOString(),
			finishedAtIso: new Date().toISOString(),
			status: "failed",
			steps,
			apiCalls,
			dataAgeSeconds: null,
			stocksScored: 0,
			recommendations: 0,
			simulatedFills: 0,
			navPerUnit: null,
			cash: null,
			errors: [messageText],
			warnings,
			trigger: "manual",
		};
	}

	return report;
}
