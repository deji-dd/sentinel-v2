import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";

import { app } from "../src/app";
import * as schedulerIpc from "../src/lib/service-client";
import {
	cleanupTestSessions,
	createTestSession,
	type TestSession,
} from "./helpers/test-session";

const STATE_URL = "http://localhost/v2/system/battlestats-ledger/state";
const RECONCILE_URL = "http://localhost/v2/system/battlestats-ledger/reconcile";

describe("Elysia API Server - Battlestats Ledger Routes", () => {
	let adminSession: TestSession;
	let userSession: TestSession;

	beforeAll(async () => {
		adminSession = await createTestSession("battlestats_admin", "admin");
		userSession = await createTestSession("battlestats_user", "user");
	});

	afterAll(async () => {
		await cleanupTestSessions([adminSession, userSession]);
	});

	it("GET /v2/system/battlestats-ledger/state returns state object", async () => {
		const response = await app.handle(
			new Request(STATE_URL, { headers: { cookie: adminSession.cookie } }),
		);

		expect(response.status).toBe(200);
		const data = (await response.json()) as Record<string, unknown>;
		expect(typeof data.status).toBe("string");
		expect(typeof data.totalIndexedLogs).toBe("number");
	});

	it("GET /v2/system/battlestats-ledger/logs returns paginated records", async () => {
		const response = await app.handle(
			new Request(
				"http://localhost/v2/system/battlestats-ledger/logs?page=1&pageSize=10",
				{ headers: { cookie: adminSession.cookie } },
			),
		);

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			items: Array<unknown>;
			pagination: {
				total: number;
				page: number;
				pageSize: number;
				totalPages: number;
			};
		};
		expect(Array.isArray(data.items)).toBe(true);
		expect(typeof data.pagination.total).toBe("number");
		expect(data.pagination.page).toBe(1);
		expect(data.pagination.pageSize).toBe(10);
	});

	it("GET /v2/system/battlestats-ledger/logs supports from and to date range parameters", async () => {
		const response = await app.handle(
			new Request(
				"http://localhost/v2/system/battlestats-ledger/logs?from=2026-01-01&to=2026-12-31&page=1&pageSize=5",
				{ headers: { cookie: adminSession.cookie } },
			),
		);

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			items: Array<unknown>;
			pagination: {
				total: number;
			};
		};
		expect(Array.isArray(data.items)).toBe(true);
		expect(typeof data.pagination.total).toBe("number");
	});

	it("GET /v2/system/battlestats-ledger/analytics returns KPIs, timeline, stat breakdown, hourly distribution", async () => {
		const response = await app.handle(
			new Request(
				"http://localhost/v2/system/battlestats-ledger/analytics?days=30",
				{ headers: { cookie: adminSession.cookie } },
			),
		);

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			summary: {
				totalGained: number;
				totalTrains: number;
				totalEnergyUsed: number;
				totalLogs: number;
				avgGainPerTrain: number;
				avgGainPerEnergy: number;
			};
			timeline: Array<{
				date: string;
				strength: number;
				defense: number;
				speed: number;
				dexterity: number;
				totalGained: number;
			}>;
			statBreakdown: Array<{
				statType: string;
				gained: number;
			}>;
			sourceBreakdown: Array<{
				source: string;
				gained: number;
			}>;
			hourly: Array<{
				hour: number;
				count: number;
			}>;
		};
		expect(typeof data.summary.totalGained).toBe("number");
		expect(typeof data.summary.totalTrains).toBe("number");
		expect(typeof data.summary.totalEnergyUsed).toBe("number");
		expect(Array.isArray(data.timeline)).toBe(true);
		expect(Array.isArray(data.statBreakdown)).toBe(true);
		expect(Array.isArray(data.sourceBreakdown)).toBe(true);
		expect(Array.isArray(data.hourly)).toBe(true);
		expect(data.hourly.length).toBe(24);
	});

	it("POST /v2/system/battlestats-ledger/reconcile dispatches re-initialization to scheduler", async () => {
		const spy = spyOn(
			schedulerIpc,
			"requestBattlestatsLedgerReinitialize",
		).mockResolvedValue(true);

		const response = await app.handle(
			new Request(RECONCILE_URL, {
				method: "POST",
				headers: { cookie: adminSession.cookie },
			}),
		);

		expect(response.status).toBe(200);
		const result = (await response.json()) as {
			success: boolean;
			message: string;
		};
		expect(result.success).toBe(true);
		expect(spy).toHaveBeenCalled();
		spy.mockRestore();
	});

	// --- Authorization regressions (audit H3) -------------------------------

	it("rejects unauthenticated reads with 401", async () => {
		for (const path of [
			"/v2/system/battlestats-ledger/state",
			"/v2/system/battlestats-ledger/logs",
			"/v2/system/battlestats-ledger/analytics",
			"/v2/system/battlestats-ledger/efficiency-data",
			"/v2/system/battlestats-ledger/preferences",
		]) {
			const response = await app.handle(new Request(`http://localhost${path}`));
			expect(response.status).toBe(401);
		}
	});

	it("rejects unauthenticated writes with 401 before touching the scheduler or preferences", async () => {
		const spy = spyOn(
			schedulerIpc,
			"requestBattlestatsLedgerReinitialize",
		).mockResolvedValue(true);

		const reconcile = await app.handle(
			new Request(RECONCILE_URL, { method: "POST" }),
		);
		expect(reconcile.status).toBe(401);
		expect(spy).not.toHaveBeenCalled();

		const preferences = await app.handle(
			new Request("http://localhost/v2/system/battlestats-ledger/preferences", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ratioType: "hank", mainStat: "strength" }),
			}),
		);
		expect(preferences.status).toBe(401);

		spy.mockRestore();
	});

	it("rejects an authenticated non-admin session with 403", async () => {
		const read = await app.handle(
			new Request(STATE_URL, { headers: { cookie: userSession.cookie } }),
		);
		expect(read.status).toBe(403);

		const spy = spyOn(
			schedulerIpc,
			"requestBattlestatsLedgerReinitialize",
		).mockResolvedValue(true);
		const write = await app.handle(
			new Request(RECONCILE_URL, {
				method: "POST",
				headers: { cookie: userSession.cookie },
			}),
		);
		expect(write.status).toBe(403);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it("rejects an invalid API key with 401", async () => {
		const response = await app.handle(
			new Request(STATE_URL, {
				headers: { "x-api-key": "definitely-not-a-valid-personal-key" },
			}),
		);
		expect(response.status).toBe(401);
	});

	it("still accepts the personal API key the sibling ledgers accept", async () => {
		const previous = process.env.PERSONAL_API_KEY;
		process.env.PERSONAL_API_KEY = "test-battlestats-personal-key";
		try {
			const response = await app.handle(
				new Request(STATE_URL, {
					headers: { "x-api-key": "test-battlestats-personal-key" },
				}),
			);
			expect(response.status).toBe(200);
		} finally {
			if (previous === undefined) {
				delete process.env.PERSONAL_API_KEY;
			} else {
				process.env.PERSONAL_API_KEY = previous;
			}
		}
	});

	it("does not regress the sibling ledgers' own guards", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/system/stocks-ledger/state", {
				headers: { "x-api-key": "definitely-not-a-valid-personal-key" },
			}),
		);
		expect(response.status).toBe(401);
	});
});
