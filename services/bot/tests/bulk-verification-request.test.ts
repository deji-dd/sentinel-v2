import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as queueModule from "@sentinel/queue";
import type { BulkVerificationProgressData } from "@sentinel/schemas";

import {
	handleBulkVerificationProgress,
	streamBulkVerificationRequest,
} from "../src/lib/worker-requests";

function progress(
	overrides: Partial<BulkVerificationProgressData>,
): BulkVerificationProgressData {
	return {
		guildId: "g1",
		processed: 5,
		total: 10,
		updated: 2,
		errors: 0,
		status: "running",
		...overrides,
	};
}

describe("streamBulkVerificationRequest (bot side)", () => {
	let queueSpy: ReturnType<typeof spyOn> | undefined;
	let addCalls: Array<Record<string, unknown>> = [];

	afterEach(() => {
		queueSpy?.mockRestore();
		queueSpy = undefined;
		addCalls = [];
	});

	function mockMainQueue() {
		queueSpy = spyOn(queueModule, "getSlowQueue").mockImplementation(
			() =>
				({
					add: async (
						name: string,
						envelope: Record<string, unknown>,
						options: Record<string, unknown>,
					) => {
						addCalls.push({ name, envelope, options });
					},
				}) as never,
		);
	}

	test("enqueues a bulk_verification_request job and resolves on the completed progress event", async () => {
		mockMainQueue();
		const seen: BulkVerificationProgressData[] = [];
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1", triggeredBy: "admin" },
			(p) => {
				seen.push(p);
			},
			60_000,
		);

		expect(addCalls).toHaveLength(1);
		expect(addCalls[0]?.name).toBe("bulk_verification_request");
		const envelope = addCalls[0]?.envelope as {
			name: string;
			correlationId: string;
			payload: { requestId: string; guildId: string };
		};
		const requestId = envelope.payload.requestId;
		expect(envelope.correlationId).toBe(requestId);
		expect(envelope.payload.guildId).toBe("g1");
		expect(addCalls[0]?.options).toEqual({
			// Unified one-off job ID: the dedupe key is the requestId.
			jobId: `oneoff-${requestId}`,
			attempts: 1,
			removeOnComplete: true,
			removeOnFail: true,
		});

		expect(await handleBulkVerificationProgress(requestId, progress({}))).toBe(
			true,
		);
		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ processed: 10, status: "completed" }),
			),
		).toBe(true);

		await expect(promise).resolves.toEqual({
			guildId: "g1",
			processed: 10,
			total: 10,
			updated: 2,
			errors: 0,
		});
		expect(seen.map((p) => p.status)).toEqual(["running", "completed"]);
		// The pending request is gone once resolved.
		expect(await handleBulkVerificationProgress(requestId, progress({}))).toBe(
			false,
		);
	});

	test("rejects on a failed progress event", async () => {
		mockMainQueue();
		const promise = streamBulkVerificationRequest({ guildId: "g1" });
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ status: "failed", message: "guild config missing" }),
			),
		).toBe(true);
		await expect(promise).rejects.toThrow("guild config missing");
	});

	test("unknown requestIds are not handled", async () => {
		expect(await handleBulkVerificationProgress("nope", progress({}))).toBe(
			false,
		);
	});

	test("terminal events await onProgress before resolving the request", async () => {
		mockMainQueue();
		const order: string[] = [];
		let releaseProgress!: () => void;
		const progressGate = new Promise<void>((resolve) => {
			releaseProgress = resolve;
		});
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1" },
			async (p) => {
				if (p.status === "completed") {
					await progressGate;
					order.push("onProgress");
				}
			},
			60_000,
		);
		void promise.then(() => {
			order.push("caller");
		});
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		const handled = handleBulkVerificationProgress(
			requestId,
			progress({ processed: 10, status: "completed" }),
		);
		// The callback is still in flight: the terminal promise must not have
		// settled ahead of it (the old fire-and-forget race).
		expect(order).toEqual([]);

		releaseProgress();
		await expect(handled).resolves.toBe(true);
		await expect(promise).resolves.toEqual({
			guildId: "g1",
			processed: 10,
			total: 10,
			updated: 2,
			errors: 0,
		});
		expect(order).toEqual(["onProgress", "caller"]);
	});

	// A1 regression: the bot-events worker is concurrency-1, so a running
	// event must not be awaited on its (slow, Discord-bound) callback —
	// and the inactivity timer must be armed before any await so a hung
	// callback still times the request out instead of wedging the queue.
	test("a hung running callback does not block dispatch and still times out", async () => {
		mockMainQueue();
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1" },
			async () => {
				await new Promise<void>(() => {});
			},
			30,
		);
		const assertion = expect(promise).rejects.toThrow("timed out");
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		const handled = handleBulkVerificationProgress(requestId, progress({}));
		const winner = await Promise.race([
			handled.then(() => "handled"),
			new Promise<string>((resolve) =>
				setTimeout(() => resolve("blocked"), 500),
			),
		]);
		expect(winner).toBe("handled");

		await assertion;
	});

	// Terminal leg: the terminal callback is awaited, but raced against
	// the separate drain budget — a hung terminal callback settles as a
	// timeout and frees the worker instead of blocking it forever.
	test("a hung terminal callback is raced against the drain timeout", async () => {
		mockMainQueue();
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1" },
			async () => {
				await new Promise<void>(() => {});
			},
			30,
			30,
		);
		const assertion = expect(promise).rejects.toThrow("timed out");
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		const handled = handleBulkVerificationProgress(
			requestId,
			progress({ processed: 10, status: "completed" }),
		);
		const winner = await Promise.race([
			handled.then(() => "handled"),
			new Promise<string>((resolve) =>
				setTimeout(() => resolve("blocked"), 500),
			),
		]);
		expect(winner).toBe("handled");

		await assertion;
	});

	// Terminal-race regression: the worker already sent `completed`, so a
	// callback backlog that legitimately drains for longer than one
	// inactivity window must NOT be reported as a worker timeout. The
	// inactivity window (30ms) is far shorter than the drain (120ms);
	// under the old single-timer race this rejected as "timed out".
	test("a terminal callback backlog outliving the inactivity window still resolves", async () => {
		mockMainQueue();
		const seen: string[] = [];
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1" },
			async (p) => {
				seen.push(p.status);
				if (p.status === "running") {
					// Slow sequential Discord edits draining behind `completed`.
					await new Promise((resolve) => setTimeout(resolve, 120));
				}
			},
			30,
			5_000,
		);
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		expect(await handleBulkVerificationProgress(requestId, progress({}))).toBe(
			true,
		);
		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ processed: 10, status: "completed" }),
			),
		).toBe(true);

		await expect(promise).resolves.toEqual({
			guildId: "g1",
			processed: 10,
			total: 10,
			updated: 2,
			errors: 0,
		});
		expect(seen).toEqual(["running", "completed"]);
	});

	// Terminal-race regression (orphan leg): when the drain budget does
	// expire, the caller settles as timed out AND queued callbacks that
	// have not started yet are cancelled via the settled flag — the
	// orphaned chain must not keep applying edits behind a second run.
	test("queued callbacks are cancelled after a drain timeout settles the request", async () => {
		mockMainQueue();
		const seen: number[] = [];
		let releaseGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1" },
			async (p) => {
				seen.push(p.processed);
				if (p.processed === 1) await gate;
			},
			60_000,
			30,
		);
		// Record the rejection via a plain catch flag (attaching
		// `expect(promise).rejects` up-front stalls Bun's runner until
		// the promise settles, which here is gated on the handles below).
		const rejectionBox: { error: Error | null } = { error: null };
		void promise.catch((err: unknown) => {
			rejectionBox.error = err instanceof Error ? err : new Error(String(err));
		});
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		// First running callback hangs on the gate; the second queues
		// behind it on the serialized chain.
		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ processed: 1 }),
			),
		).toBe(true);
		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ processed: 2 }),
			),
		).toBe(true);
		// Terminal event: drain waits on the hung chain, budget expires.
		// The dispatcher no longer awaits the drain (detached settle, so
		// the concurrency-1 bot-events worker is not blocked), so the
		// rejection lands when the 30ms drain timer fires, not when
		// `handleBulkVerificationProgress` returns.
		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ processed: 10, status: "completed" }),
			),
		).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(rejectionBox.error?.message).toContain("timed out");

		// The request is gone (guard released for a fresh run)...
		expect(await handleBulkVerificationProgress(requestId, progress({}))).toBe(
			false,
		);

		// ...and releasing the hung callback lets the chain advance, but
		// the queued second callback (and the terminal callback) must be
		// cancelled by the settled flag, not invoked.
		releaseGate();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(seen).toEqual([1]);
	});

	test("a throwing onProgress callback does not mask the terminal outcome", async () => {
		mockMainQueue();
		const promise = streamBulkVerificationRequest(
			{ guildId: "g1" },
			async () => {
				throw new Error("final edit exploded");
			},
		);
		const requestId = (
			addCalls[0]?.envelope as { payload: { requestId: string } }
		).payload.requestId;

		expect(
			await handleBulkVerificationProgress(
				requestId,
				progress({ status: "failed", message: "guild config missing" }),
			),
		).toBe(true);
		await expect(promise).rejects.toThrow("guild config missing");
	});
});
