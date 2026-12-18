import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";

import * as queueModule from "@sentinel/queue";

import { app } from "../src/app";

describe("Elysia API Server - Health & In-House Session Auth", () => {
	// The health route surfaces per-queue job counts from Redis; stub every
	// queue getter with a fake whose counts this suite controls.
	const queueCounts: Record<string, number> = {
		waiting: 0,
		active: 0,
		completed: 0,
		failed: 0,
		delayed: 0,
	};
	let queueSpies: Array<ReturnType<typeof spyOn>> = [];
	// finishedOn timestamps for the retained failed jobs the fake queue
	// reports via getJobs (drives the recent-failure degraded path).
	let failedJobFinishedOn: number[] = [];

	beforeAll(() => {
		const fakeQueue = {
			getJobCounts: async () => ({ ...queueCounts }),
			getJobs: async () =>
				failedJobFinishedOn.map((finishedOn) => ({ finishedOn })),
		} as never;
		for (const getter of [
			"getApiEventQueue",
			"getBotBackgroundEventQueue",
			"getBotEventQueue",
			"getWorkerEventQueue",
			"getWorkerRpcQueue",
			"getSchedulerEventQueue",
			"getFastQueue",
			"getStandardQueue",
			"getSlowQueue",
		] as const) {
			queueSpies.push(
				spyOn(queueModule, getter).mockImplementation(() => fakeQueue),
			);
		}
	});

	afterAll(() => {
		for (const spy of queueSpies) spy.mockRestore();
		queueSpies = [];
	});

	beforeEach(() => {
		// Queue-health counts are memoised for a few seconds (unauthenticated
		// /health must stay cheap); these tests mutate the fake counts
		// between cases, so drop the memo between them.
		queueModule.clearQueueHealthCache();
	});

	it("GET /api/health returns 200 OK with system status", async () => {
		const response = await app.handle(
			new Request("http://localhost/api/health"),
		);

		expect(response.status).toBe(200);

		const data = (await response.json()) as Record<string, unknown>;
		expect(data.status).toBe("ok");
		expect(typeof data.timestamp).toBe("string");
		expect(typeof data.uptime).toBe("number");
		// Published-port payload carries no fingerprinting fields.
		expect(data).not.toHaveProperty("environment");
		expect(data).not.toHaveProperty("host");
		expect(data).not.toHaveProperty("platform");
		expect(data).not.toHaveProperty("arch");
		expect(data).not.toHaveProperty("bunVersion");
		expect(data.attentionNeeded).toBe(false);

		const tornRateLimit = data.tornRateLimit as {
			totals: {
				requests: number;
				waits: number;
				totalWaitMs: number;
				breaches: number;
			};
		};
		// The published-port payload is aggregate-only: no pid/hostname/
		// startedAt and no per-user counters leak from the full snapshot.
		expect(tornRateLimit).not.toHaveProperty("pid");
		expect(tornRateLimit).not.toHaveProperty("hostname");
		expect(tornRateLimit).not.toHaveProperty("startedAt");
		expect(tornRateLimit).not.toHaveProperty("users");
		expect(typeof tornRateLimit.totals.requests).toBe("number");
		expect(typeof tornRateLimit.totals.waits).toBe("number");
		expect(typeof tornRateLimit.totals.totalWaitMs).toBe("number");
		expect(typeof tornRateLimit.totals.breaches).toBe("number");
	});

	it("GET /api/health stays live (200 + attentionNeeded) for retained old failures", async () => {
		queueCounts.failed = 3;
		failedJobFinishedOn = [Date.now() - 60 * 60_000];
		try {
			const response = await app.handle(
				new Request("http://localhost/api/health"),
			);

			// Liveness/attention split: retained failures that are not recent
			// must not degrade the service (bot-events keeps its last 100).
			expect(response.status).toBe(200);
			const data = (await response.json()) as {
				status: string;
				attentionNeeded: boolean;
				queues: Record<
					string,
					{ failed: number; recentFailed?: number } | null
				>;
			};
			expect(data.status).toBe("ok");
			expect(data.attentionNeeded).toBe(true);
			expect(data.queues["bot-events"]?.failed).toBe(3);
			expect(data.queues["bot-events"]?.recentFailed).toBe(0);
		} finally {
			queueCounts.failed = 0;
			failedJobFinishedOn = [];
		}
	});

	it("GET /api/health degrades to 503 on recent failures", async () => {
		queueCounts.failed = 1;
		failedJobFinishedOn = [Date.now() - 1_000];
		try {
			const response = await app.handle(
				new Request("http://localhost/api/health"),
			);

			expect(response.status).toBe(503);
			const data = (await response.json()) as {
				status: string;
				queues: Record<
					string,
					{ failed: number; recentFailed?: number } | null
				>;
			};
			expect(data.status).toBe("degraded");
			expect(data.queues["bot-events"]?.failed).toBe(1);
			expect(data.queues["bot-events"]?.recentFailed).toBe(1);
		} finally {
			queueCounts.failed = 0;
			failedJobFinishedOn = [];
		}
	});

	it("GET / serves index.html static SPA asset", async () => {
		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain("<title>Sentinel - Dashboard</title>");
	});

	it("GET bundled JS asset returns 200 OK with javascript content-type", async () => {
		const htmlResponse = await app.handle(new Request("http://localhost/"));
		const html = await htmlResponse.text();
		const jsMatch = html.match(/src="(?:\.\/|\/)?([^"]+\.js)"/);
		const jsFile = jsMatch ? jsMatch[1] : "";
		expect(jsFile).not.toBe("");

		const jsResponse = await app.handle(
			new Request(`http://localhost/${jsFile}`),
		);
		expect(jsResponse.status).toBe(200);
		const contentType = jsResponse.headers.get("content-type") ?? "";
		expect(contentType).toContain("javascript");
	});

	it("GET /v2/auth/me returns 200 OK with unauthenticated state", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/auth/me"),
		);

		expect(response.status).toBe(200);

		const data = (await response.json()) as Record<string, unknown>;
		expect(data.authenticated).toBe(false);
		expect(data.user).toBeNull();
	});

	it("GET /api/v1/auth/me returns 404 (retired v1 endpoint)", async () => {
		const response = await app.handle(
			new Request("http://localhost/api/v1/auth/me"),
		);

		expect(response.status).toBe(404);
	});

	it("performs full in-house database session lifecycle (login -> me -> logout)", async () => {
		// 1. Login via /v2/auth/demo-login
		const loginResponse = await app.handle(
			new Request("http://localhost/v2/auth/demo-login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					username: "test_sentinel_admin",
					role: "admin",
				}),
			}),
		);

		expect(loginResponse.status).toBe(200);

		const setCookie = loginResponse.headers.get("set-cookie");
		expect(setCookie).not.toBeNull();
		expect(setCookie).toContain("session=");

		const cookieHeader = setCookie?.split(";")[0] ?? "";

		// 2. Fetch /me with session cookie
		const meResponse = await app.handle(
			new Request("http://localhost/v2/auth/me", {
				headers: {
					Cookie: cookieHeader,
				},
			}),
		);

		expect(meResponse.status).toBe(200);
		const meData = (await meResponse.json()) as {
			authenticated: boolean;
			user: { username: string; role: string } | null;
		};

		expect(meData.authenticated).toBe(true);
		expect(meData.user?.username).toBe("test_sentinel_admin");
		expect(meData.user?.role).toBe("admin");

		// 3. Logout via /v2/auth/logout with session cookie
		const logoutResponse = await app.handle(
			new Request("http://localhost/v2/auth/logout", {
				method: "POST",
				headers: {
					cookie: cookieHeader,
				},
			}),
		);

		expect(logoutResponse.status).toBe(200);

		// 4. Verify /me is now unauthenticated
		const postLogoutResponse = await app.handle(
			new Request("http://localhost/v2/auth/me", {
				headers: {
					cookie: cookieHeader,
				},
			}),
		);

		expect(postLogoutResponse.status).toBe(200);
		const postLogoutData = (await postLogoutResponse.json()) as {
			authenticated: boolean;
		};

		expect(postLogoutData.authenticated).toBe(false);
	});

	it("identifies dashboard client context from origin", async () => {
		const response = await app.handle(
			new Request("https://dashboard.blasted-labs.tech/health", {
				headers: {
					origin: "https://dashboard.blasted-labs.tech",
					host: "dashboard.blasted-labs.tech",
				},
			}),
		);

		expect(response.status).toBe(200);
	});

	it("identifies bot-dashboard client context from origin", async () => {
		const response = await app.handle(
			new Request("https://sentinel.blasted-labs.tech/api/health", {
				headers: {
					origin: "https://sentinel.blasted-labs.tech",
				},
			}),
		);

		expect(response.status).toBe(200);
	});

	it("identifies elims-dashboard client context from origin and host", async () => {
		const response = await app.handle(
			new Request("https://elims.blasted-labs.tech/api/health", {
				headers: {
					origin: "https://elims.blasted-labs.tech",
				},
			}),
		);

		expect(response.status).toBe(200);
	});

	it("GET / serves dashboard static SPA when Host contains elims", async () => {
		const response = await app.handle(
			new Request("http://localhost/", {
				headers: {
					host: "elims.blasted-labs.tech",
				},
			}),
		);

		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain('id="root"');
	});

	it("identifies subversive-dashboard client context from origin and host", async () => {
		const response = await app.handle(
			new Request("https://subversive.blasted-labs.tech/api/health", {
				headers: {
					origin: "https://subversive.blasted-labs.tech",
				},
			}),
		);

		expect(response.status).toBe(200);
	});

	it("GET / serves dashboard static SPA when Host contains subversive", async () => {
		const response = await app.handle(
			new Request("http://localhost/", {
				headers: {
					host: "subversive.blasted-labs.tech",
				},
			}),
		);

		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain('id="root"');
	});
});
