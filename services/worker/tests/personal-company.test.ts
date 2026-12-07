import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
	apiKeys,
	companyDailyProfits,
	db,
	eq,
	upsertWorkerState,
	WORKER_STATE_IDS,
	workerState,
} from "@sentinel/database";
import { tornApi } from "@sentinel/torn-api";

import { workerEvents } from "../src/lib/events";
import {
	ensureCompanySyncSubscription,
	getCompanySyncState,
	loadCompanySyncState,
	resetCompanySyncState,
	stopCompanySync,
	syncCompanyDailyProfit,
} from "../src/subscribers/personal/company";

describe("Personal Company Sync Worker", () => {
	/** Company sync state now lives in `worker_state`. */
	async function clearCompanyState(): Promise<void> {
		await db
			.delete(workerState)
			.where(eq(workerState.workerId, WORKER_STATE_IDS.companySync));
	}

	let getPersonalSpy: ReturnType<typeof spyOn>;
	const TEST_KEY_ID = "test_personal_company_sync_key";
	const originalEnvKey = process.env.TORN_API_KEY;

	beforeEach(async () => {
		// Clean up fixtures
		await clearCompanyState();
		await db.delete(apiKeys).where(eq(apiKeys.id, TEST_KEY_ID));
		await db.delete(companyDailyProfits);

		// Insert personal API key fixture
		await db.insert(apiKeys).values({
			id: TEST_KEY_ID,
			userId: 99999,
			keyType: "personal",
			apiKeyEncrypted: "test_personal_key_company_sync_123",
			apiKeyHash: "hash_personal_key_company_sync_123",
			isValid: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		resetCompanySyncState();
	});

	afterEach(async () => {
		process.env.TORN_API_KEY = originalEnvKey;
		if (getPersonalSpy) {
			getPersonalSpy.mockRestore();
		}
		stopCompanySync();
		await clearCompanyState();
		await db.delete(apiKeys).where(eq(apiKeys.id, TEST_KEY_ID));
		await db.delete(companyDailyProfits);
	});

	test("initializes default state and loads state from database", async () => {
		const initialState = getCompanySyncState();
		expect(initialState.status).toBe("idle");
		expect(initialState.lastProfit).toBe(0);

		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.companySync,
			init: true,
			status: "completed",
			cursor: 1700000000,
			details: {
				lastInflow: 5000000,
				lastOutflow: 1200000,
				lastProfit: 3800000,
			},
		});

		const loaded = await loadCompanySyncState();
		expect(loaded.status).toBe("completed");
		expect(loaded.lastInflow).toBe(5000000);
		expect(loaded.lastOutflow).toBe(1200000);
		expect(loaded.lastProfit).toBe(3800000);
	});

	test("syncs daily company profit and inserts records into companyDailyProfits", async () => {
		const mockResponse = {
			profile: {
				id: 1234,
				name: "Cyber Security Firm",
				income: {
					daily: 10000000,
				},
				advertisement_budget: 500000,
			},
			employees: [
				{ id: 1, name: "Alice", wage: 100000 },
				{ id: 2, name: "Bob", wage: 150000 },
				{ id: 3, name: "Charlie", wage: 200000 },
			],
		};

		getPersonalSpy = spyOn(tornApi, "getPersonal").mockImplementation((async (
			path: string,
			options?: unknown,
		) => {
			expect(path).toBe("/company");
			const opts = options as { queryParams?: { selections?: string[] } };
			expect(opts?.queryParams?.selections).toEqual(["profile", "employees"]);
			return mockResponse;
		}) as unknown as typeof tornApi.getPersonal);

		const result = await syncCompanyDailyProfit();
		expect(result).not.toBeNull();
		if (!result) return;

		// Inflow: 10,000,000
		// Outflow: 500,000 (ad budget) + 100,000 + 150,000 + 200,000 (wages) = 950,000
		// Profit: 9,050,000
		expect(result.inflow).toBe(10000000);
		expect(result.outflow).toBe(950000);
		expect(result.profit).toBe(9050000);

		// Check state
		const state = getCompanySyncState();
		expect(state.status).toBe("completed");
		expect(state.lastProfit).toBe(9050000);

		// Verify database insertion in companyDailyProfits
		const snapshots = await db.select().from(companyDailyProfits);
		expect(snapshots.length).toBe(1);
		const snapshot = snapshots[0];
		expect(snapshot?.inflow).toBe(10000000);
		expect(snapshot?.outflow).toBe(950000);
		expect(snapshot?.profit).toBe(9050000);
	});

	test("handles loss scenario correctly (outflow > inflow)", async () => {
		const mockResponse = {
			profile: {
				id: 5678,
				name: "Struggling Startup",
				daily_income: 200000,
				advertisement_budget: 300000,
			},
			employees: {
				"101": { id: 101, name: "Dave", wage: 150000 },
			},
		};

		getPersonalSpy = spyOn(tornApi, "getPersonal").mockImplementation(
			(async () => {
				return mockResponse;
			}) as unknown as typeof tornApi.getPersonal,
		);

		const result = await syncCompanyDailyProfit();
		expect(result).not.toBeNull();
		if (!result) return;

		// Inflow: 200,000
		// Outflow: 300,000 + 150,000 = 450,000
		// Profit: -250,000
		expect(result.inflow).toBe(200000);
		expect(result.outflow).toBe(450000);
		expect(result.profit).toBe(-250000);

		const snapshotLosses = await db
			.select()
			.from(companyDailyProfits)
			.where(eq(companyDailyProfits.profit, -250000));
		expect(snapshotLosses.length).toBeGreaterThanOrEqual(1);
	});

	test("handles missing personal key gracefully without throwing", async () => {
		delete process.env.TORN_API_KEY;
		await db.delete(apiKeys).where(eq(apiKeys.id, TEST_KEY_ID));

		const result = await syncCompanyDailyProfit();
		expect(result).toBeNull();
	});

	test("handles API error gracefully without throwing", async () => {
		getPersonalSpy = spyOn(tornApi, "getPersonal").mockImplementation(
			(async () => {
				throw new Error("API rate limit exceeded");
			}) as unknown as typeof tornApi.getPersonal,
		);

		const result = await syncCompanyDailyProfit();
		expect(result).toBeNull();

		const state = getCompanySyncState();
		expect(state.status).toBe("error");
		expect(state.lastError).toContain("API rate limit exceeded");
	});

	test("triggers company sync on logs_inserted with log 6221 (Company employee pay)", async () => {
		getPersonalSpy = spyOn(tornApi, "getPersonal").mockImplementation(
			(async () => {
				return {
					profile: { daily_income: 1000, advertisement_budget: 100 },
					employees: [],
				};
			}) as unknown as typeof tornApi.getPersonal,
		);

		ensureCompanySyncSubscription();

		// Emit live logs stream with log 6221
		workerEvents.emit(
			"logs_inserted",
			[
				{
					id: "test_company_log_6221",
					timestamp: Math.floor(Date.now() / 1000),
					details: {
						id: 6221,
						title: "Company employee pay",
						category: "Company",
					},
					data: {},
					params: {},
				},
			],
			{ source: "forward" },
		);

		// Wait for async event listener to trigger getPersonal (poll up to 3s)
		const start = Date.now();
		while (Date.now() - start < 3000) {
			if (getPersonalSpy.mock.calls.length > 0) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}

		expect(getPersonalSpy).toHaveBeenCalled();
	});

	test("triggers company sync on logs_inserted with log 6222 (Company director pay)", async () => {
		getPersonalSpy = spyOn(tornApi, "getPersonal").mockImplementation(
			(async () => {
				return {
					profile: { daily_income: 500000, advertisement_budget: 50000 },
					employees: [],
				};
			}) as unknown as typeof tornApi.getPersonal,
		);

		ensureCompanySyncSubscription();

		// Emit live logs stream with log 6222
		workerEvents.emit(
			"logs_inserted",
			[
				{
					id: "test_company_log_1",
					timestamp: Math.floor(Date.now() / 1000),
					details: {
						id: 6222,
						title: "Company director pay",
						category: "Company",
					},
					data: {},
					params: {},
				},
			],
			{ source: "forward" },
		);

		const start = Date.now();
		while (Date.now() - start < 3000) {
			if (getPersonalSpy.mock.calls.length > 0) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}

		expect(getPersonalSpy).toHaveBeenCalled();
	});
});
