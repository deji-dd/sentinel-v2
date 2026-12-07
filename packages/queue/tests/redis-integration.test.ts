import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import {
	createQueue,
	createQueueEvents,
	createWorker,
	obliterateQueue,
	QueuedExecutor,
	type SentinelWorker,
} from "../index";

const SOCKET_PATH = "/tmp/redis.sock";

// Local-only: runs when the socket from the README/dev setup is present,
// otherwise skipped so CI without Redis stays green.
const integrationTest = existsSync(SOCKET_PATH) ? test : test.skip;

integrationTest(
	"round-trips a cycle through a real Redis queue",
	async () => {
		const previousSocket = process.env.REDIS_SOCKET_PATH;
		const previousPassword = process.env.REDIS_PASSWORD;
		process.env.REDIS_SOCKET_PATH = SOCKET_PATH;
		delete process.env.REDIS_PASSWORD;

		const queueName = `sentinel-integration-${crypto.randomUUID()}`;
		let worker: SentinelWorker | undefined;
		let executor: QueuedExecutor | undefined;
		let executorQueue: ReturnType<typeof createQueue> | undefined;
		let queueEvents: ReturnType<typeof createQueueEvents> | undefined;
		let workerSawDeadlineAbort = false;

		try {
			executor = new QueuedExecutor({
				createQueue: () => (executorQueue ??= createQueue(queueName)),
				createQueueEvents: () => (queueEvents ??= createQueueEvents(queueName)),
			});

			// Test-only handler: no HTTP, no database.
			worker = createWorker(async (job) => {
				if (job.name === "test:fail") {
					return { ok: false, error: "simulated failure", durationMs: 1 };
				}
				if (job.name === "test:deadline") {
					// Mirror the real worker processor: arm an AbortController
					// from the envelope deadline and report whether it fired.
					const controller = new AbortController();
					const timer =
						job.data.deadlineAt !== undefined
							? setTimeout(
									() => controller.abort(),
									Math.max(0, job.data.deadlineAt - Date.now()),
								)
							: null;
					try {
						await new Promise((resolve) => {
							controller.signal.addEventListener("abort", resolve, {
								once: true,
							});
							setTimeout(resolve, 5_000);
						});
						workerSawDeadlineAbort = controller.signal.aborted;
						return { ok: true, data: controller.signal.aborted, durationMs: 1 };
					} finally {
						if (timer) clearTimeout(timer);
					}
				}
				return { ok: true, data: 77, durationMs: 1 };
			}, queueName);

			const result = await executor.execute({
				worker: "test:cycle",
				correlationId: `scheduled:test:cycle-${Date.now()}-0`,
				scheduledAt: Date.now(),
			});
			expect(result).toBe(77);

			// Every factory attaches a Redis error handler at construction, so a
			// backend outage re-emitted as `error` can never become an
			// uncaughtException on the producer, event stream, or worker.
			expect(executorQueue?.listenerCount("error")).toBeGreaterThanOrEqual(1);
			expect(queueEvents?.listenerCount("error")).toBeGreaterThanOrEqual(1);
			expect(worker?.listenerCount("error")).toBeGreaterThanOrEqual(1);

			await expect(
				executor.execute({
					worker: "test:fail",
					correlationId: `scheduled:test:fail-${Date.now()}-0`,
					scheduledAt: Date.now(),
				}),
			).rejects.toThrow("simulated failure");

			// The deadline (the serializable AbortSignal) crosses Redis in
			// the envelope and fires the worker-side signal at the right
			// time. The executor derives its wait TTL from the same
			// deadline, so it expires at the deadline itself — before the
			// worker's post-abort report can land — and the abort is
			// therefore observed via the handler-side flag above.
			const deadlineStartedAt = Date.now();
			await expect(
				executor.execute({
					worker: "test:deadline",
					correlationId: `scheduled:test:deadline-${Date.now()}-0`,
					scheduledAt: Date.now(),
					deadlineAt: Date.now() + 100,
				}),
			).rejects.toThrow("timed out");
			for (
				let attempts = 0;
				attempts < 200 && !workerSawDeadlineAbort;
				attempts++
			) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(workerSawDeadlineAbort).toBe(true);
			expect(Date.now() - deadlineStartedAt).toBeLessThan(2_000);
		} finally {
			await worker?.close();
			await executor?.close();
			await obliterateQueue(queueName);

			if (previousSocket === undefined) {
				delete process.env.REDIS_SOCKET_PATH;
			} else {
				process.env.REDIS_SOCKET_PATH = previousSocket;
			}
			if (previousPassword === undefined) {
				delete process.env.REDIS_PASSWORD;
			} else {
				process.env.REDIS_PASSWORD = previousPassword;
			}
		}
	},
	30_000,
);
