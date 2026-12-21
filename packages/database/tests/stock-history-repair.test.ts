import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
	capitalMarketCandles,
	db,
	eq,
	findCapitalCandleGaps,
	repairCapitalCandleGaps,
	repairRecentCandleGaps,
} from "../index";

const STOCK = { id: 9_300_777, acronym: "RPR", name: "Repair Test Stock" };
const MINUTE = 60_000;

/** Build tornsy-shaped minute rows for [start, end), optionally omitting one. */
function minuteRows(
	startMs: number,
	endMs: number,
	omitMs?: number,
): Array<[number, number, number]> {
	const rows: Array<[number, number, number]> = [];
	for (let at = startMs; at < endMs; at += MINUTE) {
		if (at === omitMs) continue;
		rows.push([at / 1000, 100, 1_000]);
	}
	return rows;
}

async function seedMinuteCandles(
	startMs: number,
	endMs: number,
	omitMs?: number,
): Promise<void> {
	await db
		.delete(capitalMarketCandles)
		.where(eq(capitalMarketCandles.stockId, STOCK.id));
	const values = minuteRows(startMs, endMs, omitMs).map(
		([timestamp, price]) => ({
			stockId: STOCK.id,
			intervalMinutes: 1,
			bucketStart: new Date(timestamp * 1000),
			open: String(price),
			high: String(price),
			low: String(price),
			close: String(price),
			shares: 1_000,
			samples: 1,
			updatedAt: new Date(),
		}),
	);
	if (values.length > 0) await db.insert(capitalMarketCandles).values(values);
}

function mockHistoryFetch(rows: Array<[number, number, number]>) {
	let tornsyRequests = 0;
	const spy = spyOn(globalThis, "fetch").mockImplementation((async (
		input: string | URL | Request,
	) => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url,
		);
		if (url.hostname === "api.torn.com") {
			return new Response(JSON.stringify({ stocks: [STOCK] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (url.hostname === "tornsy.com") {
			tornsyRequests += 1;
			const interval = url.searchParams.get("interval");
			const to = url.searchParams.get("to");
			const data =
				interval === "m1"
					? rows.filter((row) => to === null || row[0] < Number(to))
					: [];
			return new Response(JSON.stringify({ data }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		throw new Error(`Unexpected fetch: ${url.toString()}`);
	}) as typeof fetch);
	return { spy, requests: () => tornsyRequests };
}

afterEach(async () => {
	await db
		.delete(capitalMarketCandles)
		.where(eq(capitalMarketCandles.stockId, STOCK.id));
});

describe("recent stock history repair", () => {
	test("fills a missed minute candle from the mirror after a restart", async () => {
		const endMs = Math.floor(Date.now() / MINUTE) * MINUTE;
		const startMs = endMs - 120 * MINUTE;
		const missedMs = endMs - 10 * MINUTE;
		await seedMinuteCandles(startMs, endMs, missedMs);

		const mock = mockHistoryFetch(minuteRows(startMs, endMs));
		try {
			const result = await repairRecentCandleGaps({
				tornApiKey: "test-key",
			});
			expect(result.gaps).toBe(1);
			expect(result.inserted).toBe(1);

			const restored = await db
				.select({ bucketStart: capitalMarketCandles.bucketStart })
				.from(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, STOCK.id));
			expect(
				restored.some((row) => row.bucketStart.getTime() === missedMs),
			).toBe(true);
			expect(restored).toHaveLength(120);
			expect(mock.requests()).toBeGreaterThan(0);
		} finally {
			mock.spy.mockRestore();
		}
	});

	test("does no mirror requests when the recent window is complete", async () => {
		const endMs = Math.floor(Date.now() / MINUTE) * MINUTE;
		const startMs = endMs - 120 * MINUTE;
		await seedMinuteCandles(startMs, endMs);

		const mock = mockHistoryFetch(minuteRows(startMs, endMs));
		try {
			const result = await repairRecentCandleGaps({
				tornApiKey: "test-key",
			});
			expect(result.gaps).toBe(0);
			expect(result.inserted).toBe(0);
			expect(mock.requests()).toBe(0);
		} finally {
			mock.spy.mockRestore();
		}
	});

	test("full audit finds and repairs an older hole from the mirror", async () => {
		const endMs = Math.floor(Date.now() / MINUTE) * MINUTE;
		const startMs = endMs - 120 * MINUTE;
		const missedMs = endMs - 10 * MINUTE;
		await seedMinuteCandles(startMs, endMs, missedMs);

		const mock = mockHistoryFetch(minuteRows(startMs, endMs));
		try {
			const gaps = await findCapitalCandleGaps({
				tornApiKey: "test-key",
				intervals: ["m1"],
				now: new Date(endMs),
			});
			expect(gaps).toHaveLength(1);
			expect(gaps[0]?.missing).toBe(1);
			expect(gaps[0]?.firstTs).toBe(missedMs / 1000);
			expect(gaps[0]?.lastTs).toBe(missedMs / 1000);

			const result = await repairCapitalCandleGaps({
				tornApiKey: "test-key",
				intervals: ["m1"],
				now: new Date(endMs),
				apply: true,
			});
			expect(result.inserted).toBe(1);

			const restored = await db
				.select({ bucketStart: capitalMarketCandles.bucketStart })
				.from(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, STOCK.id));
			expect(
				restored.some((row) => row.bucketStart.getTime() === missedMs),
			).toBe(true);
			expect(restored).toHaveLength(120);
		} finally {
			mock.spy.mockRestore();
		}
	});
});
