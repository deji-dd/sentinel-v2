import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as queueModule from "@sentinel/queue";
import type { CapitalSmokeReport } from "@sentinel/schemas";

import {
	notifySchedulerForceRun,
	requestBattlestatsLedgerReinitialize,
	requestCapitalSmokeTest,
	requestCrimeLedgerReinitialize,
	sendCapitalTestAlert,
} from "../src/lib/service-client";

const REPORT: CapitalSmokeReport = {
	id: "report-1",
	book: "paper",
	startedAtIso: "2026-01-01T00:00:00.000Z",
	finishedAtIso: "2026-01-01T00:00:05.000Z",
	status: "completed",
	steps: [],
	apiCalls: [],
	dataAgeSeconds: 7,
	stocksScored: 4,
	recommendations: 2,
	simulatedFills: 1,
	navPerUnit: "1.01",
	cash: "9000",
	errors: [],
	warnings: [],
	trigger: "manual",
};

type AddCall = {
	name: string;
	envelope: {
		name: string;
		correlationId: string;
		payload: unknown;
		enqueuedAt: number;
	};
	options: {
		jobId: string;
		attempts: number;
		removeOnComplete: boolean;
		removeOnFail: boolean;
	};
};

describe("service-client queue dispatches", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	test("notifySchedulerForceRun enqueues a force_run_worker scheduler event", async () => {
		const calls: Array<{ action: string; data: unknown }> = [];
		spies.push(
			spyOn(queueModule, "enqueueSchedulerEvent").mockImplementation(
				async (action, data) => {
					calls.push({ action, data });
					return {} as never;
				},
			),
		);

		const delivered = await notifySchedulerForceRun("stocks:engine");

		expect(delivered).toBe(true);
		expect(calls).toEqual([
			{ action: "force_run_worker", data: { workerName: "stocks:engine" } },
		]);
	});

	const ledgerCases = [
		["crime", requestCrimeLedgerReinitialize, "reinitialize_crime_ledger"],
		[
			"battlestats",
			requestBattlestatsLedgerReinitialize,
			"reinitialize_battlestats_ledger",
		],
	] as const;

	for (const [label, request, jobName] of ledgerCases) {
		test(`request${label}LedgerReinitialize enqueues a deduped one-off slow-lane job`, async () => {
			const addCalls: AddCall[] = [];
			spies.push(
				spyOn(queueModule, "getSlowQueue").mockImplementation(
					() =>
						({
							add: async (
								name: string,
								envelope: AddCall["envelope"],
								options: AddCall["options"],
							) => {
								addCalls.push({ name, envelope, options });
							},
						}) as never,
				),
			);

			const enqueued = await request();

			expect(enqueued).toBe(true);
			expect(addCalls).toHaveLength(1);
			expect(addCalls[0]?.name).toBe(jobName);
			expect(addCalls[0]?.envelope.name).toBe(jobName);
			expect(addCalls[0]?.envelope.payload).toEqual({});
			expect(typeof addCalls[0]?.envelope.correlationId).toBe("string");
			expect(addCalls[0]?.options).toEqual({
				jobId: `oneoff:${jobName}`,
				attempts: 1,
				removeOnComplete: true,
				removeOnFail: true,
			});
		});
	}

	test("requestCapitalSmokeTest delegates to the worker via RPC and queues the paper alert", async () => {
		const rpcCalls: Array<Record<string, unknown>> = [];
		const botCalls: Array<{ action: string; data: unknown }> = [];
		spies.push(
			spyOn(queueModule, "requestFromWorker").mockImplementation(
				async (action, payload, options) => {
					rpcCalls.push({ action, payload, options });
					return REPORT as never;
				},
			),
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(
				async (action, data) => {
					botCalls.push({ action, data });
					return {} as never;
				},
			),
		);

		const report = await requestCapitalSmokeTest("5000");

		expect(report).toBe(REPORT);
		expect(rpcCalls).toEqual([
			{
				action: "stocks_smoke_test",
				payload: { startingCash: "5000" },
				options: { timeoutMs: 180_000, retries: 0 },
			},
		]);
		expect(botCalls).toHaveLength(1);
		expect(botCalls[0]?.action).toBe("capital_paper_alert");
		const alert = botCalls[0]?.data as Record<string, unknown>;
		expect(alert.reportId).toBe("report-1");
		expect(alert.success).toBe(true);
	});

	test("requestCapitalSmokeTest synthesizes a failed report when the worker is unreachable (RPC resolves null)", async () => {
		const botCalls: Array<{ action: string; data: unknown }> = [];
		spies.push(
			spyOn(queueModule, "requestFromWorker").mockImplementation(
				async () => null as never,
			),
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(
				async (action, data) => {
					botCalls.push({ action, data });
					return {} as never;
				},
			),
		);

		const report = await requestCapitalSmokeTest(null);

		expect(report.status).toBe("failed");
		expect(report.errors).toEqual([
			"Worker unreachable or smoke test timed out.",
		]);
		expect(botCalls).toHaveLength(1);
		const alert = botCalls[0]?.data as Record<string, unknown>;
		expect(alert.success).toBe(false);
		expect(alert.reportId).toBe(report.id);
	});

	test("sendCapitalTestAlert enqueues a test capital_alert and returns the route result", async () => {
		const botCalls: Array<{ action: string; data: unknown }> = [];
		spies.push(
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(
				async (action, data) => {
					botCalls.push({ action, data });
					return {} as never;
				},
			),
		);

		const result = await sendCapitalTestAlert("paper");

		expect(result).toEqual({ success: true, book: "paper" });
		expect(botCalls).toHaveLength(1);
		expect(botCalls[0]?.action).toBe("capital_alert");
		const payload = botCalls[0]?.data as Record<string, unknown>;
		expect(payload.kind).toBe("test");
		expect(payload.book).toBe("paper");
	});

	test("sendCapitalTestAlert propagates enqueue failures", async () => {
		spies.push(
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(async () => {
				throw new Error("redis down");
			}),
		);

		await expect(sendCapitalTestAlert("paper")).rejects.toThrow("redis down");
	});
});
