import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as queueModule from "@sentinel/queue";

import { runBulkVerificationJob } from "../src/handlers/bot/bulk-verification";
import * as verificationModule from "../src/lib/verification";

describe("runBulkVerificationJob (main-queue one-off)", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	test("streams progress to bot-events tagged with the requestId", async () => {
		const botCalls: Array<{ action: string; data: unknown }> = [];
		const bulkCalls: Array<Record<string, unknown>> = [];
		spies.push(
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(
				async (action, data) => {
					botCalls.push({ action, data });
					return {} as never;
				},
			),
			spyOn(verificationModule, "runBulkGuildVerification").mockImplementation(
				async (guildId, triggeredBy, onProgress) => {
					bulkCalls.push({ guildId, triggeredBy });
					await onProgress?.({
						guildId: guildId as string,
						processed: 1,
						total: 1,
						updated: 1,
						errors: 0,
						status: "completed",
					});
					return { processed: 1, total: 1, updated: 1, errors: 0 };
				},
			),
		);

		await runBulkVerificationJob({
			requestId: "req-1",
			guildId: "g1",
			members: [{ discordId: "u1", currentRoleIds: [], currentNickname: null }],
		});

		expect(bulkCalls).toEqual([{ guildId: "g1", triggeredBy: "admin" }]);
		expect(botCalls).toEqual([
			{
				action: "bulk_verification_progress",
				data: {
					requestId: "req-1",
					guildId: "g1",
					processed: 1,
					total: 1,
					updated: 1,
					errors: 0,
					status: "completed",
				},
			},
		]);
	});

	test("a payload without a guildId throws without side effects", async () => {
		let bulkCalled = false;
		spies.push(
			spyOn(queueModule, "enqueueBotEvent").mockImplementation(async () => {
				return {} as never;
			}),
			spyOn(verificationModule, "runBulkGuildVerification").mockImplementation(
				async () => {
					bulkCalled = true;
					return { processed: 0, total: 0, updated: 0, errors: 0 };
				},
			),
		);

		await expect(
			runBulkVerificationJob({ requestId: "req-1" }),
		).rejects.toThrow("guildId is required");

		expect(bulkCalled).toBe(false);
	});

	test("malformed members throw without running the sweep", async () => {
		let bulkCalled = false;
		spies.push(
			spyOn(verificationModule, "runBulkGuildVerification").mockImplementation(
				async () => {
					bulkCalled = true;
					return { processed: 0, total: 0, updated: 0, errors: 0 };
				},
			),
		);

		await expect(
			runBulkVerificationJob({
				requestId: "req-1",
				guildId: "g1",
				members: [{ discordId: 42 }],
			}),
		).rejects.toThrow("members must be guild member inputs");
		expect(bulkCalled).toBe(false);
	});
});
