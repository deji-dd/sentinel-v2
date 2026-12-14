import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as queueModule from "@sentinel/queue";

import {
	notifySchedulerForceRun,
	requestBattlestatsLedgerReinitialize,
	requestCrimeLedgerReinitialize,
	sendCapitalTestAlert,
} from "../src/lib/service-client";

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
				jobId: `oneoff-${jobName}`,
				attempts: 1,
				removeOnComplete: true,
				removeOnFail: true,
			});
		});
	}

	test("sendCapitalTestAlert DMs the requesting user through the personal alert path", async () => {
		const botCalls: Array<{ action: string; data: unknown }> = [];
		spies.push(
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(
				async (action, data) => {
					botCalls.push({ action, data });
					return {} as never;
				},
			),
		);

		const result = await sendCapitalTestAlert("discord-user-1");

		expect(result).toEqual({ success: true });
		expect(botCalls).toHaveLength(1);
		expect(botCalls[0]?.action).toBe("capital_personal_alert");
		const payload = botCalls[0]?.data as Record<string, unknown>;
		expect(payload.kind).toBe("test");
		expect(payload.book).toBe("live");
		expect(payload.recipientDiscordId).toBe("discord-user-1");
	});

	test("sendCapitalTestAlert propagates enqueue failures", async () => {
		spies.push(
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(async () => {
				throw new Error("redis down");
			}),
		);

		await expect(sendCapitalTestAlert("discord-user-1")).rejects.toThrow(
			"redis down",
		);
	});
});
