import { afterEach, describe, expect, test } from "bun:test";

import {
	clearQueueHealthCache,
	createHealthServer,
	getQueueHealthCounts,
	isQueueHealthAttentionNeeded,
	isQueueHealthDegraded,
	type SentinelQueue,
} from "../index";

type FakeFailedJob = { finishedOn?: number; timestamp?: number };

function fakeQueue(
	getJobCounts: () => Promise<Record<string, number>>,
	getJobs?: (types: string[], start: number, end: number) => Promise<unknown[]>,
) {
	return {
		getJobCounts,
		...(getJobs ? { getJobs } : {}),
	} as unknown as SentinelQueue;
}

const ZERO_COUNTS = {
	waiting: 0,
	active: 0,
	completed: 0,
	failed: 0,
	delayed: 0,
};

describe("getQueueHealthCounts", () => {
	test("returns per-queue counts including failed", async () => {
		const counts = await getQueueHealthCounts({
			"bot-events": fakeQueue(async () => ({ ...ZERO_COUNTS, failed: 3 })),
			sentinel: fakeQueue(async () => ({ ...ZERO_COUNTS, waiting: 2 })),
		});

		// No getJobs -> recency unknown (never silently "proven old").
		expect(counts["bot-events"]).toEqual({
			...ZERO_COUNTS,
			failed: 3,
			recentFailedUnknown: 3,
		});
		expect(counts.sentinel).toEqual({ ...ZERO_COUNTS, waiting: 2 });
	});

	// M5 regression: a throwing recency scan must keep the good counts
	// and mark recency unknown (attention), not discard the counts or
	// silently pass as not-recent.
	test("scan failure keeps counts and marks recency unknown", async () => {
		const counts = await getQueueHealthCounts({
			"bot-events": fakeQueue(
				async () => ({ ...ZERO_COUNTS, failed: 2 }),
				async () => {
					throw new Error("scan blew up");
				},
			),
		});

		expect(counts["bot-events"]).toEqual({
			...ZERO_COUNTS,
			failed: 2,
			recentFailedUnknown: 2,
		});
		expect(isQueueHealthAttentionNeeded(counts)).toBe(true);
		expect(isQueueHealthDegraded(counts)).toBe(false);
	});

	// M5 regression: a slow/hanging recency scan runs under its own
	// timeout and must not consume the counts budget (which previously
	// nulled the counts and paradoxically 503'd the service).
	test("slow recency scan times out separately and keeps the counts", async () => {
		const counts = await getQueueHealthCounts(
			{
				"bot-events": fakeQueue(
					async () => ({ ...ZERO_COUNTS, failed: 1 }),
					() => new Promise<unknown[]>(() => {}),
				),
			},
			{ timeoutMs: 1_000, recencyTimeoutMs: 20 },
		);

		expect(counts["bot-events"]).toEqual({
			...ZERO_COUNTS,
			failed: 1,
			recentFailedUnknown: 1,
		});
		expect(isQueueHealthAttentionNeeded(counts)).toBe(true);
		expect(isQueueHealthDegraded(counts)).toBe(false);
	});

	test("annotates recentFailed from finishedOn within the window", async () => {
		const now = 1_000_000;
		const counts = await getQueueHealthCounts(
			{
				"bot-events": fakeQueue(
					async () => ({ ...ZERO_COUNTS, failed: 3 }),
					async () =>
						[
							{ finishedOn: now - 1_000 },
							{ finishedOn: now - 60 * 60_000 },
							{ timestamp: now - 2_000 },
						] as FakeFailedJob[],
				),
			},
			{ now, recentFailureWindowMs: 15 * 60_000 },
		);

		expect(counts["bot-events"]).toEqual({
			...ZERO_COUNTS,
			failed: 3,
			recentFailed: 2,
		});
	});

	// B2 regression: /health is unauthenticated on a published port, so
	// repeat hits must not re-run the counts + failed-job recency scans.
	// Within the TTL the memoised result (single-flight for concurrent
	// hits) is served; explicit fetch-option overrides bypass it.
	test("memoises counts per queue within the TTL (single-flight)", async () => {
		let calls = 0;
		const queue = fakeQueue(async () => {
			calls += 1;
			return { ...ZERO_COUNTS, waiting: calls };
		});
		try {
			const [first, second] = await Promise.all([
				getQueueHealthCounts({ sentinel: queue }),
				getQueueHealthCounts({ sentinel: queue }),
			]);
			expect(first.sentinel?.waiting).toBe(1);
			expect(second.sentinel?.waiting).toBe(1);
			expect(calls).toBe(1);

			const third = await getQueueHealthCounts({ sentinel: queue });
			expect(third.sentinel?.waiting).toBe(1);
			expect(calls).toBe(1);

			// Explicit overrides (the `now` test seam) bypass the cache.
			await getQueueHealthCounts({ sentinel: queue }, { now: Date.now() });
			expect(calls).toBe(2);
		} finally {
			clearQueueHealthCache();
		}

		const afterClear = await getQueueHealthCounts({ sentinel: queue });
		expect(afterClear.sentinel?.waiting).toBe(3);
		clearQueueHealthCache();
	});

	test("maps queues that throw or hang past the timeout to null", async () => {
		const counts = await getQueueHealthCounts(
			{
				ok: fakeQueue(async () => ({ ...ZERO_COUNTS })),
				boom: fakeQueue(async () => {
					throw new Error("redis down");
				}),
				hang: fakeQueue(() => new Promise<Record<string, number>>(() => {})),
			},
			{ timeoutMs: 20 },
		);

		expect(counts.ok).toEqual(ZERO_COUNTS);
		expect(counts.boom).toBeNull();
		expect(counts.hang).toBeNull();
	});
});

describe("isQueueHealthDegraded", () => {
	test("healthy when every queue fetched with zero failures", () => {
		expect(
			isQueueHealthDegraded({
				"bot-events": { ...ZERO_COUNTS },
				sentinel: { ...ZERO_COUNTS, waiting: 5 },
			}),
		).toBe(false);
	});

	test("not degraded by retained failures that are not recent (attention only)", () => {
		// bot-events deliberately retains its last 100 failures: a stale
		// undelivered message must not keep the service 503 forever.
		const counts = {
			"bot-events": { ...ZERO_COUNTS, failed: 1, recentFailed: 0 },
			sentinel: { ...ZERO_COUNTS },
		};
		expect(isQueueHealthDegraded(counts)).toBe(false);
		expect(isQueueHealthAttentionNeeded(counts)).toBe(true);
	});

	test("not degraded when recency is unknown (attention only)", () => {
		// Both shapes mean "not proven old": the explicit marker and
		// the legacy absent-field form are attention, never silence.
		for (const counts of [
			{ "bot-events": { ...ZERO_COUNTS, failed: 1 } },
			{
				"bot-events": {
					...ZERO_COUNTS,
					failed: 1,
					recentFailedUnknown: 1,
				},
			},
		]) {
			expect(isQueueHealthDegraded(counts)).toBe(false);
			expect(isQueueHealthAttentionNeeded(counts)).toBe(true);
		}
	});

	test("degraded when any queue has recent failures", () => {
		expect(
			isQueueHealthDegraded({
				"bot-events": { ...ZERO_COUNTS, failed: 3, recentFailed: 1 },
				sentinel: { ...ZERO_COUNTS },
			}),
		).toBe(true);
	});

	test("degraded when any queue's counts are unavailable", () => {
		expect(
			isQueueHealthDegraded({
				"bot-events": { ...ZERO_COUNTS },
				sentinel: null,
			}),
		).toBe(true);
	});

	test("attention-needed is false with no failures or only recent failures", () => {
		expect(
			isQueueHealthAttentionNeeded({
				"bot-events": { ...ZERO_COUNTS },
			}),
		).toBe(false);
		expect(
			isQueueHealthAttentionNeeded({
				"bot-events": { ...ZERO_COUNTS, failed: 2, recentFailed: 2 },
			}),
		).toBe(false);
	});
});

describe("createHealthServer liveness/attention split", () => {
	let server: ReturnType<typeof createHealthServer> | undefined;
	afterEach(() => {
		server?.stop();
		server = undefined;
	});

	async function fetchHealth(queue: SentinelQueue) {
		server = createHealthServer({
			port: 0,
			service: "test-sentinel",
			queues: { "bot-events": queue },
		});
		return await fetch(`http://127.0.0.1:${server.port}/health`);
	}

	test("200 with attentionNeeded for retained old failures", async () => {
		const now = Date.now();
		const response = await fetchHealth(
			fakeQueue(
				async () => ({ ...ZERO_COUNTS, failed: 1 }),
				async () => [{ finishedOn: now - 60 * 60_000 }] as FakeFailedJob[],
			),
		);

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			status: string;
			attentionNeeded: boolean;
		};
		expect(data.status).toBe("ok");
		expect(data.attentionNeeded).toBe(true);
	});

	test("200 with attentionNeeded and recentFailedUnknown when the recency scan fails", async () => {
		const response = await fetchHealth(
			fakeQueue(
				async () => ({ ...ZERO_COUNTS, failed: 1 }),
				async () => {
					throw new Error("scan down");
				},
			),
		);

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			status: string;
			attentionNeeded: boolean;
			queues: Record<
				string,
				{ failed: number; recentFailedUnknown?: number } | null
			>;
		};
		expect(data.status).toBe("ok");
		expect(data.attentionNeeded).toBe(true);
		expect(data.queues["bot-events"]?.recentFailedUnknown).toBe(1);
	});

	test("503 for recent failures", async () => {
		const response = await fetchHealth(
			fakeQueue(
				async () => ({ ...ZERO_COUNTS, failed: 1 }),
				async () => [{ finishedOn: Date.now() - 1_000 }] as FakeFailedJob[],
			),
		);

		expect(response.status).toBe(503);
		const data = (await response.json()) as { status: string };
		expect(data.status).toBe("degraded");
	});
});
