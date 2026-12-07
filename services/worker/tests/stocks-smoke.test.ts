import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as databaseModule from "@sentinel/database";

import * as engineModule from "../src/handlers/stocks/engine.handler";
import { runCapitalSmokeTest } from "../src/handlers/stocks/smoke";

const ENGINE_OK = {
	stocksPolled: 12,
	stocksScored: 4,
	recommendations: 2,
	paperFills: 1,
	dataAgeSeconds: 7,
	errors: [] as string[],
};

describe("runCapitalSmokeTest (worker)", () => {
	let spies: Array<ReturnType<typeof spyOn>> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
	});

	function mockColdPath(engineImpl: () => Promise<typeof ENGINE_OK>) {
		const persisted: Array<Record<string, unknown>> = [];
		const resetCalls: Array<{ cash: string; actor: string | null }> = [];

		spies.push(
			spyOn(databaseModule, "getCapitalConfig").mockImplementation(
				async () => ({ paperStartingCash: "10000" }) as never,
			),
			spyOn(databaseModule, "resetCapitalPaperBook").mockImplementation(
				async (cash: string, actor: string | null) => {
					resetCalls.push({ cash, actor });
				},
			),
			spyOn(databaseModule, "getCapitalState").mockImplementation(
				async () => ({ cash: "9000", units: "10000", positions: [] }) as never,
			),
			spyOn(databaseModule.db, "insert").mockImplementation(
				() =>
					({
						values: async (row: Record<string, unknown>) => {
							persisted.push(row);
						},
					}) as never,
			),
			spyOn(engineModule, "runCapitalEngineCycle").mockImplementation(
				engineImpl as never,
			),
		);

		return { persisted, resetCalls };
	}

	test("resets the paper book, runs the engine cycle, and persists the report", async () => {
		const { persisted, resetCalls } = mockColdPath(async () => ENGINE_OK);

		const report = await runCapitalSmokeTest("5000");

		expect(resetCalls).toEqual([{ cash: "5000", actor: null }]);
		expect(report.status).toBe("completed");
		expect(report.steps.map((s) => s.id)).toEqual(["reset", "engine"]);
		expect(report.steps[0]?.detail).toContain("Seeded 5000");
		expect(report.stocksScored).toBe(4);
		expect(report.recommendations).toBe(2);
		expect(report.simulatedFills).toBe(1);
		expect(report.dataAgeSeconds).toBe(7);
		expect(report.navPerUnit).not.toBeNull();
		expect(report.cash).not.toBeNull();
		expect(report.errors).toEqual([]);

		expect(persisted).toHaveLength(1);
		expect(persisted[0]?.id).toBe(report.id);
		expect(persisted[0]?.book).toBe("paper");
		expect(persisted[0]?.status).toBe("completed");
		expect(persisted[0]?.trigger).toBe("manual");
	});

	test("falls back to the configured paper starting cash", async () => {
		const { resetCalls } = mockColdPath(async () => ENGINE_OK);

		await runCapitalSmokeTest(null);

		expect(resetCalls).toEqual([{ cash: "10000", actor: null }]);
	});

	test("returns a failed report (and persists nothing) when the engine throws", async () => {
		const { persisted } = mockColdPath(async () => {
			throw new Error("torn api down");
		});

		const report = await runCapitalSmokeTest("5000");

		expect(report.status).toBe("failed");
		expect(report.errors).toEqual(["torn api down"]);
		expect(report.steps.map((s) => s.id)).toEqual(["reset"]);
		expect(report.navPerUnit).toBeNull();
		expect(persisted).toHaveLength(0);
	});
});
