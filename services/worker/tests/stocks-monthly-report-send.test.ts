import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
	capitalNavSnapshots,
	db,
	getWorkerState,
	inArray,
	workerState,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";
import type { CapitalAlertPayload } from "@sentinel/schemas";

import { sendMonthlyReport } from "../src/handlers/stocks/alerts.handler";

const inserted: string[] = [];
let previous: Awaited<ReturnType<typeof getWorkerState>>;

function row(iso: string, nav: string, investorCount: number) {
	return {
		book: "paper",
		capturedAt: new Date(iso),
		granularity: "daily",
		cash: "0",
		positionsValue: "100",
		totalValue: "100",
		unitsOutstanding: "100",
		navPerUnit: nav,
		investedCapital: "100",
		cumulativePayouts: "0",
		cumulativeFees: "0",
		investorCount,
		returnPct: 0,
	};
}

beforeAll(async () => {
	previous = await getWorkerState("capital:alerts");
});

afterAll(async () => {
	if (inserted.length) {
		await db
			.delete(capitalNavSnapshots)
			.where(inArray(capitalNavSnapshots.id, inserted));
	}
	if (previous) {
		await db
			.insert(workerState)
			.values(previous)
			.onConflictDoUpdate({
				target: workerState.workerId,
				set: { details: previous.details, lastRunAt: previous.lastRunAt },
			});
	} else {
		await db
			.delete(workerState)
			.where(inArray(workerState.workerId, ["capital:alerts"]));
	}
});

describe("sendMonthlyReport e2e", () => {
	test("loads DB rows and emits one monthly payload per month", async () => {
		const rows = [
			row("2001-11-30T00:00:00.000Z", "1.000000000000", 3),
			row("2001-12-05T00:00:00.000Z", "1.020000000000", 4),
			row("2001-12-31T00:00:00.000Z", "1.050000000000", 4),
		];
		for (const values of rows) {
			const [created] = await db
				.insert(capitalNavSnapshots)
				.values(values)
				.returning({ id: capitalNavSnapshots.id });
			if (created) inserted.push(created.id);
		}
		await db
			.delete(workerState)
			.where(inArray(workerState.workerId, ["capital:alerts"]));

		const calls: CapitalAlertPayload[] = [];
		const spy = spyOn(queueModule, "enqueueBotEvent").mockImplementation(
			async (action, data) => {
				if (action === "capital_alert") calls.push(data as CapitalAlertPayload);
				return {} as never;
			},
		);
		try {
			await sendMonthlyReport("paper", new Date("2002-01-02T08:00:00.000Z"));
			await sendMonthlyReport("paper", new Date("2002-01-02T09:00:00.000Z"));
		} finally {
			spy.mockRestore();
		}
		expect(calls).toHaveLength(1);
		const report = calls[0]?.monthlyReport;
		expect(calls[0]?.kind).toBe("monthly_report");
		expect(report?.monthKey).toBe("2001-12");
		expect(report?.unitPriceOpen).toBe("1.000000");
		expect(report?.unitPriceClose).toBe("1.050000");
		expect(report?.monthReturnPct).toBeCloseTo(5, 6);
		expect(report?.investorCount).toBe(4);
		expect(report?.series.length).toBeGreaterThanOrEqual(3);
	});
});
