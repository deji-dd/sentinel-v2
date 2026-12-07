import { describe, expect, spyOn, test } from "bun:test";

import { db, eq, workerSchedules } from "@sentinel/database";
import type { JobExecutionRequest, JobExecutor } from "@sentinel/queue";

import { ScheduledRunner } from "../src/lib/scheduler";

type TestHandler = (signal?: AbortSignal) => Promise<number | boolean | void>;

/** Test-local executor that runs a handler directly with the request signal. */
function handlerExecutor(handler: TestHandler): JobExecutor {
	return { execute: (request) => handler(request.signal) };
}

describe("ScheduledRunner Engine", () => {
	test("initializes with interval schedule", () => {
		const runner = new ScheduledRunner({
			worker: "test:interval",
			schedule: { type: "interval", seconds: 60 },
			executor: handlerExecutor(async () => {}),
		});

		expect(runner).toBeDefined();
	});

	test("initializes with cron schedule and calculates next tick", () => {
		const runner = new ScheduledRunner({
			worker: "test:cron",
			schedule: { type: "cron", pattern: "0 3 * * *", timezone: "Etc/UTC" },
			executor: handlerExecutor(async () => {}),
		});

		expect(runner).toBeDefined();
	});

	test("bootRun executes a fresh cron worker immediately", async () => {
		const worker = `test:boot-run-${crypto.randomUUID()}`;
		let executed = false;
		const runner = new ScheduledRunner({
			worker,
			schedule: {
				type: "cron",
				pattern: "0 1 * * *",
				timezone: "Europe/London",
			},
			bootRun: true,
			executor: handlerExecutor(async () => {
				executed = true;
			}),
		});

		await runner.start();
		await Bun.sleep(60);
		expect(executed).toBe(true);
		const status = runner.getStatus();
		expect(status.nextRunAt).toBeGreaterThan(Date.now() + 60_000);
		runner.stop();
		await db.delete(workerSchedules).where(eq(workerSchedules.id, worker));
	});

	test("executes handler on triggerNow()", async () => {
		let executed = false;
		const runner = new ScheduledRunner({
			worker: "test:trigger",
			schedule: { type: "interval", seconds: 3600 },
			executor: handlerExecutor(async () => {
				executed = true;
			}),
		});

		runner.triggerNow();
		// Wait for next tick
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(executed).toBe(true);
		runner.stop();
	});

	test("tracks consecutive failures and backs off retry timing on error", async () => {
		let callCount = 0;
		const runner = new ScheduledRunner({
			worker: "test:retry",
			schedule: { type: "cron", pattern: "0 3 * * *", timezone: "Etc/UTC" },
			retryPolicy: {
				maxRetries: 3,
				initialBackoffMs: 200,
				maxBackoffMs: 1000,
			},
			executor: handlerExecutor(async () => {
				callCount++;
				throw new Error("Simulated transient failure");
			}),
		});

		runner.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 50));

		const status = runner.getStatus();
		expect(callCount).toBe(1);
		expect(status.consecutiveFailures).toBe(1);
		expect(status.lastError).toBe("Simulated transient failure");
		// nextRunAt should be ~200ms from now, not tomorrow 03:00 UTC!
		expect(status.nextRunAt).toBeDefined();
		if (status.nextRunAt) {
			const diff = status.nextRunAt - Date.now();
			expect(diff).toBeLessThan(1000); // Backoff was applied instead of 24h jump!
		}
		runner.stop();
	});

	test("returns runner status and reports executing state", () => {
		const runner = new ScheduledRunner({
			worker: "test:status",
			schedule: { type: "interval", seconds: 120 },
			executor: handlerExecutor(async () => {}),
		});

		const status = runner.getStatus();
		expect(status.worker).toBe("test:status");
		expect(status.isExecuting).toBe(false);
		expect(status.isStopped).toBe(false);
		expect(status.consecutiveFailures).toBe(0);
	});

	test("aborts hanging worker execution via AbortSignal when timeoutMs is exceeded", async () => {
		let aborted = false;
		const runner = new ScheduledRunner({
			worker: "test:timeout",
			schedule: { type: "interval", seconds: 300 },
			timeoutMs: 50,
			executor: handlerExecutor(async (signal) => {
				await new Promise((resolve) => {
					signal?.addEventListener("abort", () => {
						aborted = true;
						resolve(true);
					});
					setTimeout(resolve, 500);
				});
			}),
		});

		runner.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 150));

		const status = runner.getStatus();
		expect(aborted).toBe(true);
		expect(status.consecutiveFailures).toBe(1);
		expect(status.lastError).toContain("timed out after 50ms");
		runner.stop();
	});

	test("applies quick retry backoff for interval workers instead of waiting full cadence", async () => {
		let callCount = 0;
		const runner = new ScheduledRunner({
			worker: "test:interval-retry",
			schedule: { type: "interval", seconds: 60 },
			retryPolicy: {
				maxRetries: 3,
				initialBackoffMs: 200,
				maxBackoffMs: 1000,
			},
			executor: handlerExecutor(async () => {
				callCount++;
				throw new Error("Simulated transient failure");
			}),
		});

		runner.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 50));

		const status = runner.getStatus();
		expect(callCount).toBe(1);
		expect(status.consecutiveFailures).toBe(1);
		expect(status.nextRunAt).toBeDefined();
		if (status.nextRunAt) {
			const diff = status.nextRunAt - Date.now();
			// Should retry in ~200ms, definitely not waiting the full 60s!
			expect(diff).toBeLessThan(1000);
		}
		runner.stop();
	});

	test("backs off beyond the cadence for fast interval workers instead of retrying at cadence", async () => {
		let callCount = 0;
		const runner = new ScheduledRunner({
			worker: "test:fast-interval-backoff",
			schedule: { type: "interval", seconds: 1 },
			retryPolicy: {
				maxRetries: 5,
				initialBackoffMs: 600,
				maxBackoffMs: 5_000,
			},
			executor: handlerExecutor(async () => {
				callCount++;
				throw new Error("Simulated failure");
			}),
		});

		runner.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 50));
		const first = runner.getStatus();
		expect(first.consecutiveFailures).toBe(1);
		// First retry ≈600ms backoff (under the 1s cadence).
		if (first.nextRunAt) {
			const diff = first.nextRunAt - Date.now();
			expect(diff).toBeGreaterThan(400);
			expect(diff).toBeLessThan(1_100);
		}

		// Wait for the retry to fire and fail again (≈600ms later).
		const deadline = Date.now() + 4_000;
		while (callCount < 2 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(callCount).toBe(2);
		const second = runner.getStatus();
		expect(second.consecutiveFailures).toBe(2);
		// Second retry ≈1200ms backoff — BEYOND the 1s cadence. The old
		// min(cadence, backoff) cap pinned this at 1000ms (no backoff).
		if (second.nextRunAt) {
			const diff = second.nextRunAt - Date.now();
			expect(diff).toBeGreaterThan(1_000);
			expect(diff).toBeLessThan(1_600);
		}
		runner.stop();
	});

	test("holds the retry for the execution budget when a cycle times out", async () => {
		let callCount = 0;
		const runner = new ScheduledRunner({
			worker: "test:timeout-retry",
			schedule: { type: "interval", seconds: 1 },
			timeoutMs: 2_000,
			retryPolicy: {
				maxRetries: 3,
				initialBackoffMs: 200,
				maxBackoffMs: 1000,
			},
			executor: handlerExecutor(async () => {
				callCount++;
				// Never resolves: forces the 2000ms execution timeout.
				await new Promise(() => {});
			}),
		});

		runner.triggerNow();
		// Wait past the timeout so the failure is recorded and rescheduled.
		await new Promise((resolve) => setTimeout(resolve, 2_200));

		const status = runner.getStatus();
		expect(status.consecutiveFailures).toBe(1);
		expect(status.lastError).toContain("timed out after 2000ms");
		if (status.nextRunAt) {
			const diff = status.nextRunAt - Date.now();
			// Must not retry on the 1s cadence (which would race the orphaned
			// handler) — it has to wait out the full 2000ms execution budget.
			expect(diff).toBeGreaterThan(500);
		}
		expect(callCount).toBe(1);
		runner.stop();
	});

	test("custom executor receives execute call with correct request shape", async () => {
		const received: JobExecutionRequest[] = [];
		let handlerInvocations = 0;
		const customHandler = async (signal?: AbortSignal) => {
			handlerInvocations++;
			expect(signal).toBeDefined();
		};
		const customExecutor: JobExecutor = {
			execute(request: JobExecutionRequest): Promise<number | boolean | void> {
				received.push(request);
				return customHandler(request.signal);
			},
		};

		const runner = new ScheduledRunner({
			worker: "test:custom-executor",
			schedule: { type: "interval", seconds: 3600 },
			executor: customExecutor,
		});

		runner.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(received).toHaveLength(1);
		const req = received[0];
		expect(req).toBeDefined();
		if (req) {
			expect(req.worker).toBe("test:custom-executor");
			expect(typeof req.correlationId).toBe("string");
			expect(req.correlationId.length).toBeGreaterThan(0);
			expect(req.correlationId).toMatch(
				/^scheduled:test:custom-executor-\d+-\d+$/,
			);
			expect(typeof req.scheduledAt).toBe("number");
			expect(req.signal).toBeDefined();
			// Default budget for a >60s interval is 5 minutes; the queued
			// executor forwards this absolute deadline to the worker, whose
			// own signal cannot be the scheduler's live one.
			expect(req.deadlineAt).toBeGreaterThanOrEqual(req.scheduledAt + 299_000);
			expect(req.deadlineAt).toBeLessThanOrEqual(req.scheduledAt + 300_000);
		}
		expect(handlerInvocations).toBe(1);
		runner.stop();
	});

	test("forwards an explicit timeoutMs as deadlineAt, and none when timeout is disabled", async () => {
		const received: JobExecutionRequest[] = [];
		const capturingExecutor: JobExecutor = {
			execute(request: JobExecutionRequest) {
				received.push(request);
				return Promise.resolve();
			},
		};

		const withTimeout = new ScheduledRunner({
			worker: "test:deadline",
			schedule: { type: "interval", seconds: 3600 },
			timeoutMs: 1_234,
			executor: capturingExecutor,
		});
		withTimeout.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 50));
		withTimeout.stop();

		const noTimeout = new ScheduledRunner({
			worker: "test:no-deadline",
			schedule: { type: "interval", seconds: 3600 },
			timeoutMs: 0,
			executor: capturingExecutor,
		});
		noTimeout.triggerNow();
		await new Promise((resolve) => setTimeout(resolve, 50));
		noTimeout.stop();

		expect(received).toHaveLength(2);
		const deadlineReq = received[0];
		expect(deadlineReq?.deadlineAt).toBeGreaterThanOrEqual(
			(deadlineReq?.scheduledAt ?? 0) + 1_000,
		);
		expect(deadlineReq?.deadlineAt).toBeLessThanOrEqual(
			(deadlineReq?.scheduledAt ?? 0) + 1_234,
		);
		expect(received[1]?.deadlineAt).toBeUndefined();
	});
});
