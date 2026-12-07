import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import type { QueueEvents } from "bullmq";

import {
	closeRpc,
	closeWorkerRpc,
	getRpcStats,
	type JobEnvelope,
	type JobResult,
	requestFromBot,
	requestFromWorker,
	resetRpcStats,
	type SentinelQueue,
} from "../index";

type AddCall = {
	name: string;
	envelope: JobEnvelope;
	options: {
		jobId: string;
		attempts: number;
		removeOnComplete?: { count: number };
		removeOnFail?: { count: number };
	};
};

/**
 * Fake queue in the style of `executors.test.ts`: each `add` records the
 * call and hands back a job whose `waitUntilFinished` mirrors BullMQ —
 * it registers `completed:<jobId>`/`failed:<jobId>` listeners on the
 * events emitter, arms the ttl timer when a truthy ttl is passed,
 * settles with the next queued result, and removes its listeners on
 * every settle. A `"hang"` result is only ever settled by the ttl, so
 * a TTL expiry that leaves listeners behind shows up in
 * `listenerCount`.
 */
function createFakeQueue(
	results: Array<JobResult | Error | "hang"> = [{ ok: true, data: null }],
) {
	const addCalls: AddCall[] = [];
	const waitCalls: QueueEvents[] = [];
	const waitTtls: Array<number | undefined> = [];
	const queueEventsEmitter = new EventEmitter();
	const queueEvents = queueEventsEmitter as unknown as QueueEvents;
	let callIndex = 0;

	const queue = {
		async add(
			name: string,
			envelope: JobEnvelope,
			options: AddCall["options"],
		) {
			addCalls.push({ name, envelope, options });
			const result = results[Math.min(callIndex++, results.length - 1)];
			const jobId = options.jobId;
			return {
				async waitUntilFinished(events: QueueEvents, ttl?: number) {
					waitCalls.push(events);
					waitTtls.push(ttl);
					const emitter = events as unknown as EventEmitter;
					return await new Promise<JobResult>((resolve, reject) => {
						let timer: ReturnType<typeof setTimeout> | undefined;
						function removeListeners() {
							if (timer) clearTimeout(timer);
							emitter.removeListener(`completed:${jobId}`, onCompleted);
							emitter.removeListener(`failed:${jobId}`, onFailed);
						}
						function onCompleted() {
							removeListeners();
							resolve(result as JobResult);
						}
						function onFailed(error: Error) {
							removeListeners();
							reject(error);
						}
						emitter.on(`completed:${jobId}`, onCompleted);
						emitter.on(`failed:${jobId}`, onFailed);
						if (ttl) {
							timer = setTimeout(
								() =>
									onFailed(
										new Error(
											`Job wait timed out before finishing, no finish notification arrived after ${ttl}ms (id=${jobId})`,
										),
									),
								ttl,
							);
						}
						if (result === "hang") return;
						if (result instanceof Error) {
							onFailed(result);
						} else {
							onCompleted();
						}
					});
				},
			};
		},
	} as unknown as SentinelQueue;

	return {
		queue,
		queueEvents,
		queueEventsEmitter,
		addCalls,
		waitCalls,
		waitTtls,
	};
}

function rpcOptions(fake: ReturnType<typeof createFakeQueue>) {
	return {
		createQueue: () => fake.queue,
		createQueueEvents: () => fake.queueEvents,
	};
}

describe("RPC stats counters", () => {
	beforeEach(() => {
		resetRpcStats();
	});

	test("count requests, attempts, retries, failures and successes", async () => {
		const failing = createFakeQueue([new Error("queue exploded")]);
		const result = await requestFromBot(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 0, ...rpcOptions(failing) },
		);
		expect(result).toBeNull();
		expect(getRpcStats()).toEqual({
			requests: 1,
			attempts: 1,
			retries: 0,
			failures: 1,
			successes: 0,
		});

		const flaky = createFakeQueue([
			{ ok: false, error: "not yet" },
			{ ok: true, data: "done" },
		]);
		const ok = await requestFromBot<string>(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 1, ...rpcOptions(flaky) },
		);
		expect(ok).toBe("done");
		expect(getRpcStats()).toEqual({
			requests: 2,
			attempts: 3,
			retries: 1,
			failures: 1,
			successes: 1,
		});
	});
});

describe("requestFromBot", () => {
	test("enqueues with attempts: 1 and unwraps data on ok: true", async () => {
		const members = [
			{ discordId: "123", currentRoleIds: [], currentNickname: null },
		];
		const fake = createFakeQueue([{ ok: true, data: members }]);

		const result = await requestFromBot(
			"guild_members_request",
			{
				guildId: "guild-1",
			},
			{ retries: 0, ...rpcOptions(fake) },
		);

		expect(result).toEqual(members);
		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("guild_members_request");
		expect(call?.envelope.name).toBe("guild_members_request");
		expect(call?.envelope.payload).toEqual({ guildId: "guild-1" });
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
		expect(call?.options.jobId).toBe(call?.envelope.correlationId);
		expect(call?.options.attempts).toBe(1);
		// RPC jobs keep the last 100 completed/failed (previous queue defaults).
		expect(call?.options.removeOnComplete).toEqual({ count: 100 });
		expect(call?.options.removeOnFail).toEqual({ count: 100 });
		expect(fake.waitCalls[0]).toBe(fake.queueEvents);
	});

	test("uses a fresh jobId per retry and succeeds on a later attempt", async () => {
		const fake = createFakeQueue([
			{ ok: false, error: "Guild guild-1 not found on Discord client." },
			{ ok: true, data: ["member-1"] },
		]);

		const result = await requestFromBot<string[]>(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 1, ...rpcOptions(fake) },
		);

		expect(result).toEqual(["member-1"]);
		expect(fake.addCalls).toHaveLength(2);
		expect(fake.addCalls[0]?.options.jobId).toBeTruthy();
		expect(fake.addCalls[1]?.options.jobId).toBeTruthy();
		expect(fake.addCalls[0]?.options.jobId).not.toBe(
			fake.addCalls[1]?.options.jobId,
		);
		expect(fake.addCalls[0]?.envelope.correlationId).toBe(
			fake.addCalls[0]?.options.jobId,
		);
		expect(fake.addCalls[1]?.envelope.correlationId).toBe(
			fake.addCalls[1]?.options.jobId,
		);
		for (const call of fake.addCalls) {
			expect(call?.options.attempts).toBe(1);
		}
	});

	test("returns null on ok: false", async () => {
		const fake = createFakeQueue([
			{ ok: false, error: "Guild guild-1 not found on Discord client." },
		]);

		const result = await requestFromBot(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 0, ...rpcOptions(fake) },
		);

		expect(result).toBeNull();
		expect(fake.addCalls).toHaveLength(1);
		expect(fake.addCalls[0]?.options.attempts).toBe(1);
	});

	test("passes timeoutMs as the waitUntilFinished TTL and does not leak QueueEvents listeners after it expires", async () => {
		const fake = createFakeQueue(["hang"]);

		const pending = requestFromBot(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 0, timeoutMs: 25, ...rpcOptions(fake) },
		);
		// Let the (fake) enqueue resolve and BullMQ register its listeners.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const jobId = fake.addCalls[0]?.options.jobId;
		expect(jobId).toBeTruthy();
		expect(fake.waitTtls[0]).toBe(25);
		expect(fake.queueEventsEmitter.listenerCount(`completed:${jobId}`)).toBe(1);
		expect(fake.queueEventsEmitter.listenerCount(`failed:${jobId}`)).toBe(1);

		await expect(pending).resolves.toBeNull();

		// The ttl settle must have removed the listeners BullMQ registered
		// on the shared event stream, not left them behind per attempt.
		expect(fake.queueEventsEmitter.listenerCount(`completed:${jobId}`)).toBe(0);
		expect(fake.queueEventsEmitter.listenerCount(`failed:${jobId}`)).toBe(0);
	});

	test("returns null on timeout", async () => {
		const fake = createFakeQueue(["hang"]);

		const result = await requestFromBot(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 0, timeoutMs: 10, ...rpcOptions(fake) },
		);

		expect(result).toBeNull();
		expect(fake.addCalls).toHaveLength(1);
	});

	test("returns null when the job throws", async () => {
		const fake = createFakeQueue([new Error("queue exploded")]);

		const result = await requestFromBot(
			"guild_members_request",
			{ guildId: "guild-1" },
			{ retries: 0, ...rpcOptions(fake) },
		);

		expect(result).toBeNull();
	});

	test("closeRpc is safe when nothing was opened", async () => {
		await expect(closeRpc()).resolves.toBeUndefined();
	});
});

describe("requestFromWorker", () => {
	test("enqueues with attempts: 1 and unwraps data on ok: true", async () => {
		const fake = createFakeQueue([
			{ ok: true, data: { success: true, reason: undefined } },
		]);

		const result = await requestFromWorker(
			"merc_claim_target",
			{
				contractId: "contract-1",
				targetId: 123,
				claimant: { discordId: "user-1", discordTag: "Merc#1" },
			},
			{ retries: 0, ...rpcOptions(fake) },
		);

		expect(result).toEqual({ success: true, reason: undefined });
		expect(fake.addCalls).toHaveLength(1);
		const call = fake.addCalls[0];
		expect(call?.name).toBe("merc_claim_target");
		expect(call?.envelope.name).toBe("merc_claim_target");
		expect(call?.envelope.payload).toEqual({
			contractId: "contract-1",
			targetId: 123,
			claimant: { discordId: "user-1", discordTag: "Merc#1" },
		});
		expect(call?.envelope.enqueuedAt).toBeGreaterThan(0);
		expect(call?.options.jobId).toBe(call?.envelope.correlationId);
		expect(call?.options.attempts).toBe(1);
		expect(fake.waitCalls[0]).toBe(fake.queueEvents);
	});

	test("uses a fresh jobId per retry and succeeds on a later attempt", async () => {
		const fake = createFakeQueue([
			{ ok: false, error: "Worker unreachable" },
			{ ok: true, data: { success: false, reason: "Target not found" } },
		]);

		const result = await requestFromWorker<{
			success: boolean;
			reason?: string;
		}>(
			"merc_claim_target",
			{ contractId: "contract-1", targetId: 123, claimant: {} },
			{ retries: 1, ...rpcOptions(fake) },
		);

		expect(result).toEqual({ success: false, reason: "Target not found" });
		expect(fake.addCalls).toHaveLength(2);
		expect(fake.addCalls[0]?.options.jobId).toBeTruthy();
		expect(fake.addCalls[1]?.options.jobId).toBeTruthy();
		expect(fake.addCalls[0]?.options.jobId).not.toBe(
			fake.addCalls[1]?.options.jobId,
		);
		expect(fake.addCalls[0]?.envelope.correlationId).toBe(
			fake.addCalls[0]?.options.jobId,
		);
		expect(fake.addCalls[1]?.envelope.correlationId).toBe(
			fake.addCalls[1]?.options.jobId,
		);
		for (const call of fake.addCalls) {
			expect(call?.options.attempts).toBe(1);
		}
	});

	test("returns null on ok: false", async () => {
		const fake = createFakeQueue([
			{ ok: false, error: "Unknown worker RPC action: nope" },
		]);

		const result = await requestFromWorker(
			"merc_claim_target",
			{ contractId: "contract-1", targetId: 123 },
			{ retries: 0, ...rpcOptions(fake) },
		);

		expect(result).toBeNull();
		expect(fake.addCalls).toHaveLength(1);
		expect(fake.addCalls[0]?.options.attempts).toBe(1);
	});

	test("returns null on timeout", async () => {
		const fake = createFakeQueue(["hang"]);

		const result = await requestFromWorker(
			"merc_claim_target",
			{ contractId: "contract-1", targetId: 123 },
			{ retries: 0, timeoutMs: 10, ...rpcOptions(fake) },
		);

		expect(result).toBeNull();
		expect(fake.addCalls).toHaveLength(1);
	});

	test("returns null when the job throws", async () => {
		const fake = createFakeQueue([new Error("queue exploded")]);

		const result = await requestFromWorker(
			"merc_claim_target",
			{ contractId: "contract-1", targetId: 123 },
			{ retries: 0, ...rpcOptions(fake) },
		);

		expect(result).toBeNull();
	});

	test("closeWorkerRpc is safe when nothing was opened", async () => {
		await expect(closeWorkerRpc()).resolves.toBeUndefined();
	});
});
