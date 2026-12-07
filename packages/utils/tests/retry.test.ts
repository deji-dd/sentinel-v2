import { describe, expect, it } from "bun:test";

import { withRetry } from "../src/retry";

function recorder() {
	const sleeps: number[] = [];
	return {
		sleeps,
		sleep: async (ms: number) => {
			sleeps.push(ms);
		},
	};
}

describe("withRetry", () => {
	it("returns the first success without sleeping", async () => {
		const { sleeps, sleep } = recorder();
		let calls = 0;
		const result = await withRetry(
			async (attempt) => {
				calls += 1;
				expect(attempt).toBe(1);
				return "ok";
			},
			{ sleep },
		);
		expect(result).toBe("ok");
		expect(calls).toBe(1);
		expect(sleeps).toEqual([]);
	});

	it("retries with exponential backoff and rethrows the last error", async () => {
		const { sleeps, sleep } = recorder();
		const boom = new Error("boom");
		let calls = 0;
		let caught: unknown;
		try {
			await withRetry(
				async () => {
					calls += 1;
					throw boom;
				},
				{
					retries: 2,
					initialDelayMs: 100,
					maxDelayMs: 150,
					sleep,
				},
			);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBe(boom);
		expect(calls).toBe(3);
		expect(sleeps).toEqual([100, 150]);
	});

	it("shouldRetry=false stops immediately", async () => {
		const { sleep } = recorder();
		let calls = 0;
		await expect(
			withRetry(
				async () => {
					calls += 1;
					throw new Error("fatal");
				},
				{ retries: 5, shouldRetry: () => false, sleep },
			),
		).rejects.toThrow("fatal");
		expect(calls).toBe(1);
	});

	it("error.retryAfterMs overrides the formula; delayMs overrides both", async () => {
		const { sleeps, sleep } = recorder();
		const rateLimited = Object.assign(new Error("429"), {
			retryAfterMs: 700,
		});
		let calls = 0;
		await withRetry(
			async () => {
				calls += 1;
				if (calls < 3) throw rateLimited;
				return "ok";
			},
			{ retries: 3, initialDelayMs: 100, sleep },
		);
		expect(sleeps).toEqual([700, 700]);

		sleeps.length = 0;
		calls = 0;
		await withRetry(
			async () => {
				calls += 1;
				if (calls < 2) throw rateLimited;
				return "ok";
			},
			{
				retries: 1,
				sleep,
				delayMs: (attempt) => attempt * 10,
			},
		);
		expect(sleeps).toEqual([10]);
	});

	it("jitter stays within the configured bound", async () => {
		const { sleeps, sleep } = recorder();
		let calls = 0;
		await withRetry(
			async () => {
				calls += 1;
				if (calls < 4) throw new Error("x");
				return "ok";
			},
			{
				retries: 3,
				initialDelayMs: 100,
				maxDelayMs: 1_000_000,
				jitterMs: 50,
				sleep,
			},
		);
		expect(sleeps).toHaveLength(3);
		for (const [i, delay] of sleeps.entries()) {
			const base = 100 * 2 ** i;
			expect(delay).toBeGreaterThanOrEqual(base);
			expect(delay).toBeLessThan(base + 50);
		}
	});

	it("caps an error-carried Retry-After at maxDelayMs", async () => {
		const { sleeps, sleep } = recorder();
		// A pathological upstream header (24h) must not park the caller.
		const rateLimited = Object.assign(new Error("429"), {
			retryAfterMs: 86_400_000,
		});
		let calls = 0;
		await withRetry(
			async () => {
				calls += 1;
				if (calls < 2) throw rateLimited;
				return "ok";
			},
			{ retries: 1, maxDelayMs: 30_000, sleep },
		);
		expect(sleeps).toEqual([30_000]);
	});

	it("an aborted signal stops before the next attempt and surfaces the abort reason", async () => {
		const controller = new AbortController();
		let calls = 0;
		const reason = new Error("deadline exceeded");
		await expect(
			withRetry(
				async () => {
					calls += 1;
					controller.abort(reason);
					throw new Error("attempt failed");
				},
				{ retries: 5, signal: controller.signal },
			),
		).rejects.toBe(reason);
		expect(calls).toBe(1);
	});

	it("an abort during the backoff sleep rejects immediately instead of sleeping through", async () => {
		const controller = new AbortController();
		const startedAt = Date.now();
		const promise = withRetry(
			async () => {
				throw new Error("boom");
			},
			{
				retries: 3,
				initialDelayMs: 60_000,
				signal: controller.signal,
			},
		);
		setTimeout(() => controller.abort(), 20);
		await expect(promise).rejects.toMatchObject({ name: "AbortError" });
		expect(Date.now() - startedAt).toBeLessThan(5_000);
	});

	it("onRetry observes error, attempt and delay", async () => {
		const { sleep } = recorder();
		const seen: Array<{ attempt: number; delayMs: number }> = [];
		let calls = 0;
		await withRetry(
			async () => {
				calls += 1;
				if (calls < 3) throw new Error(`fail ${calls}`);
				return "ok";
			},
			{
				retries: 3,
				initialDelayMs: 10,
				sleep,
				onRetry: ({ attempt, delayMs }) => seen.push({ attempt, delayMs }),
			},
		);
		expect(seen.map((s) => s.attempt)).toEqual([1, 2]);
		expect(seen.map((s) => s.delayMs)).toEqual([10, 20]);
	});
});
