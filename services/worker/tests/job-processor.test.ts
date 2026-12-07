import { describe, expect, test } from "bun:test";

import { runQueuedJobHandler } from "../src/job-processor";

describe("runQueuedJobHandler", () => {
	test("passes a live, un-aborted signal and returns the handler result", async () => {
		let seenSignal: AbortSignal | undefined;
		const result = await runQueuedJobHandler({
			name: "test:ok",
			deadlineAt: Date.now() + 60_000,
			handler: async (signal) => {
				seenSignal = signal;
				return 42;
			},
		});

		expect(result.ok).toBe(true);
		expect(result.data).toBe(42);
		expect(seenSignal).toBeInstanceOf(AbortSignal);
		expect(seenSignal?.aborted).toBe(false);
		expect(result.durationMs).toBeGreaterThanOrEqual(0);
	});

	test("still passes a (never-firing) signal when there is no deadline", async () => {
		let seenSignal: AbortSignal | undefined;
		const result = await runQueuedJobHandler({
			name: "test:no-deadline",
			handler: async (signal) => {
				seenSignal = signal;
			},
		});

		expect(result.ok).toBe(true);
		expect(seenSignal).toBeInstanceOf(AbortSignal);
		expect(seenSignal?.aborted).toBe(false);
	});

	test("aborts the signal when the deadline passes mid-flight", async () => {
		let aborted = false;
		const result = await runQueuedJobHandler({
			name: "test:deadline",
			deadlineAt: Date.now() + 20,
			handler: async (signal) => {
				await new Promise((resolve) => {
					signal?.addEventListener("abort", () => {
						aborted = true;
						resolve(true);
					});
					setTimeout(resolve, 5_000);
				});
			},
		});

		expect(aborted).toBe(true);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("exceeded its deadline");
	});

	test("reports a deadline failure when a handler ignores the signal and finishes late", async () => {
		const result = await runQueuedJobHandler({
			name: "test:ignores-signal",
			deadlineAt: Date.now() + 10,
			handler: async () => {
				await Bun.sleep(60);
				return 42;
			},
		});

		expect(result.ok).toBe(false);
		expect(result.data).toBeUndefined();
		expect(result.error).toContain("exceeded its deadline");
	});

	test("does not invoke the handler when the deadline already passed at pickup", async () => {
		let invoked = false;
		const result = await runQueuedJobHandler({
			name: "test:stale",
			deadlineAt: Date.now() - 1_000,
			handler: async () => {
				invoked = true;
			},
		});

		expect(invoked).toBe(false);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("exceeded its deadline");
	});

	test("returns handler failures as ok:false and reports them to onError", async () => {
		const errors: unknown[] = [];
		const result = await runQueuedJobHandler({
			name: "test:fails",
			deadlineAt: Date.now() + 60_000,
			handler: async () => {
				throw new Error("handler exploded");
			},
			onError: (error) => errors.push(error),
		});

		expect(result.ok).toBe(false);
		expect(result.error).toBe("handler exploded");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(Error);
	});

	// WP1/gate G1: scheduler-origin failures throw so BullMQ attempts/
	// backoff/`failed` fire; the queued executor maps the rejection back
	// to JobResultError. Non-origin jobs keep the ok:false return value.
	test("throws handler failures for scheduler-origin jobs instead of returning ok:false", async () => {
		const errors: unknown[] = [];
		await expect(
			runQueuedJobHandler({
				name: "test:scheduler-origin-fails",
				schedulerOrigin: true,
				deadlineAt: Date.now() + 60_000,
				handler: async () => {
					throw new Error("handler exploded downstream");
				},
				onError: (error) => errors.push(error),
			}),
		).rejects.toThrow("handler exploded downstream");
		// onError still fired exactly once (no double-report on throw).
		expect(errors).toHaveLength(1);
	});

	// M2 regression: the synthetic finish() throw for the expected
	// deadline path must not land in the handler catch and fire
	// onError (spurious ERROR log) before being thrown again.
	test("does not fire onError for an aborted-then-returned scheduler-origin job", async () => {
		const errors: unknown[] = [];
		await expect(
			runQueuedJobHandler({
				name: "test:scheduler-origin-aborted-return",
				schedulerOrigin: true,
				deadlineAt: Date.now() + 20,
				handler: async (signal) => {
					await new Promise((resolve) => {
						signal?.addEventListener("abort", () => resolve(true));
						setTimeout(resolve, 5_000);
					});
					// Bailed out cooperatively after the deadline.
					return 42;
				},
				onError: (error) => errors.push(error),
			}),
		).rejects.toThrow("exceeded its deadline");
		expect(errors).toHaveLength(0);
	});

	test("does not fire onError when a handler throws the abort reason after the deadline", async () => {
		const errors: unknown[] = [];
		const result = await runQueuedJobHandler({
			name: "test:aborted-throws-reason",
			deadlineAt: Date.now() + 20,
			handler: async (signal) => {
				await new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve(true));
					setTimeout(resolve, 5_000);
				});
				throw signal?.reason;
			},
			onError: (error) => errors.push(error),
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("exceeded its deadline");
		expect(errors).toHaveLength(0);
	});

	test("throws deadline failures for scheduler-origin jobs", async () => {
		let invoked = false;
		await expect(
			runQueuedJobHandler({
				name: "test:scheduler-origin-stale",
				schedulerOrigin: true,
				deadlineAt: Date.now() - 1_000,
				handler: async () => {
					invoked = true;
				},
			}),
		).rejects.toThrow("exceeded its deadline");
		expect(invoked).toBe(false);
	});

	// WP2/gate G2: with no envelope deadline, the shared timeout budget
	// derives one from pickup time and a cooperative handler's signal
	// fires at that budget.
	test("derives a deadline from the timeout budget when the envelope has none", async () => {
		let aborted = false;
		const result = await runQueuedJobHandler({
			name: "test:wp2-derived-deadline",
			timeoutBudgetMs: 25,
			processedOn: Date.now(),
			handler: async (signal) => {
				await new Promise((resolve) => {
					signal?.addEventListener("abort", () => {
						aborted = true;
						resolve(true);
					});
					setTimeout(resolve, 5_000);
				});
			},
		});

		expect(aborted).toBe(true);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("exceeded its deadline");
	});

	test("does not invoke the handler when the derived deadline already passed at pickup", async () => {
		let invoked = false;
		const result = await runQueuedJobHandler({
			name: "test:wp2-derived-stale",
			timeoutBudgetMs: 10,
			processedOn: Date.now() - 60_000,
			handler: async () => {
				invoked = true;
			},
		});

		expect(invoked).toBe(false);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("exceeded its deadline");
	});

	test("prefers the envelope deadline over the derived budget", async () => {
		let invoked = false;
		const result = await runQueuedJobHandler({
			name: "test:wp2-envelope-wins",
			// Envelope already past; derived budget would still be live.
			deadlineAt: Date.now() - 1_000,
			timeoutBudgetMs: 60_000,
			processedOn: Date.now(),
			handler: async () => {
				invoked = true;
			},
		});

		expect(invoked).toBe(false);
		expect(result.ok).toBe(false);
	});

	test("treats a non-finite deadline as no deadline", async () => {
		const result = await runQueuedJobHandler({
			name: "test:invalid-deadline",
			deadlineAt: Number.POSITIVE_INFINITY,
			handler: async () => 7,
		});

		expect(result.ok).toBe(true);
		expect(result.data).toBe(7);
	});
});
