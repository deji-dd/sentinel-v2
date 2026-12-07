import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { SentinelQueue } from "@sentinel/queue";
import { Elysia } from "elysia";

import { app } from "../src/app";
import { env } from "../src/config/env";
import {
	createQueueAdminRoutes,
	isQueueAdminEnabled,
	isQueueAdminHostAllowed,
	isQueueAdminRequestAllowed,
	isQueueAdminUser,
	isValidQueueAdminToken,
	QUEUE_ADMIN_PATH,
	resolveRequestHost,
} from "../src/routes/queue-admin";

/**
 * Auth-gate and read-only-guard coverage for the Bull Board mount.
 *
 * Sessions come from the real demo-login flow against the isolated test
 * database (same pattern as chain-config.test.ts); the queues are fakes,
 * so these tests never touch Redis. Usernames are unique to this suite
 * because demo-login does not update the role of an existing user.
 */

interface FakeJobState {
	id: string;
	state: string;
}

function fakeJob(id: string, state: string, failedReason?: string) {
	const job = {
		id,
		name: "capital_alert",
		state,
		data: { name: "capital_alert", payload: { kind: "test" } },
		failedReason,
		attemptsMade: state === "failed" ? 1 : 0,
		timestamp: 1_700_000_000_000,
		processedOn: 1_700_000_001_000,
		finishedOn: 1_700_000_002_000,
		progress: 0,
		delay: 0,
		stacktrace: failedReason ? [`Error: ${failedReason}`] : [],
		opts: { attempts: 1, jobId: id },
		returnvalue: null,
		retryCalls: [] as string[],
		async getState() {
			return job.state;
		},
		async retry(retryState?: string) {
			job.retryCalls.push(retryState ?? "");
			job.state = "waiting";
		},
		async remove() {
			job.state = "removed";
		},
		toJSON() {
			return {
				id: job.id,
				name: job.name,
				data: job.data,
				failedReason: job.failedReason,
				attemptsMade: job.attemptsMade,
				timestamp: job.timestamp,
				processedOn: job.processedOn,
				finishedOn: job.finishedOn,
				progress: job.progress,
				delay: job.delay,
				stacktrace: job.stacktrace,
				opts: job.opts,
				returnvalue: job.returnvalue,
			};
		},
	};
	return job;
}

type FakeJob = ReturnType<typeof fakeJob>;

function fakeQueue(jobs: FakeJob[]) {
	const queue = {
		name: "bot-events",
		// The Bull Board BullMQAdapter accepts a queue when its
		// `metaValues.version` starts with "bullmq" (its instanceof check
		// fallback for cross-copy class identities).
		metaValues: { version: "bullmq-6.7.13" },
		async getJobs(statuses: string[], start: number, end: number) {
			return jobs
				.filter((job) => statuses.includes(job.state))
				.slice(start, end + 1);
		},
		async getJob(jobId: string) {
			return jobs.find((job) => job.id === jobId);
		},
		async getJobCounts() {
			const counts = {
				waiting: 0,
				active: 0,
				prioritized: 0,
				"waiting-children": 0,
				completed: 0,
				failed: 0,
				delayed: 0,
			};
			for (const job of jobs) {
				if (job.state in counts) {
					counts[job.state as keyof typeof counts] += 1;
				}
			}
			return counts;
		},
		async isPaused() {
			return false;
		},
		async getJobSchedulersCount() {
			return 0;
		},
		async getRateLimitTtl() {
			return 0;
		},
		async getGlobalConcurrency() {
			return null;
		},
		async getJobLogs() {
			return { logs: [] as string[] };
		},
	};
	return queue as unknown as SentinelQueue;
}

async function loginCookie(username: string, role: string): Promise<string> {
	const res = await app.handle(
		new Request("http://localhost/v2/auth/demo-login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username, role }),
		}),
	);
	expect(res.status).toBe(200);
	return res.headers.get("set-cookie") ?? "";
}

describe("queue-admin request allowlist (pure)", () => {
	it("allows reads and single-job retry only", () => {
		const allowed: Array<[string, string]> = [
			["GET", `${QUEUE_ADMIN_PATH}/`],
			["GET", `${QUEUE_ADMIN_PATH}/api/queues`],
			["GET", `${QUEUE_ADMIN_PATH}/api/queues/bot-events`],
			["GET", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1`],
			["HEAD", `${QUEUE_ADMIN_PATH}/static/css/main.css`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/retry`],
			[
				"PUT",
				`${QUEUE_ADMIN_PATH}/api/queues/sentinel-standard/scheduled%3Aworker%3Afoo/retry`,
			],
		];
		for (const [method, path] of allowed) {
			expect(isQueueAdminRequestAllowed(method, path)).toBe(true);
		}
	});

	it("refuses every other Bull Board mutation", () => {
		const refused: Array<[string, string]> = [
			// Retry-all, pause/resume, clean, promote, empty, obliterate.
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/retry/failed`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/pause`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/resume`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/pause`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/resume`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/clean/failed`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/promote`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/empty`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/obliterate`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/concurrency`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/rate-limit`],
			// Per-job mutations other than retry.
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/clean`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/promote`],
			["PATCH", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/update-data`],
			["PATCH", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/delay`],
			["PATCH", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/priority`],
			// Adding jobs / job schedulers.
			["POST", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/add`],
			["POST", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-schedulers`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-schedulers/x/run`],
			// Retry in the wrong shape or with the wrong method.
			["POST", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/retry`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/retry/extra`],
			["DELETE", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-1/retry`],
		];
		for (const [method, path] of refused) {
			expect(isQueueAdminRequestAllowed(method, path)).toBe(false);
		}
	});

	it("applies the existing admin predicate", () => {
		expect(isQueueAdminUser(null)).toBe(false);
		expect(isQueueAdminUser({ role: "user", discordId: "someone-else" })).toBe(
			false,
		);
		expect(isQueueAdminUser({ role: "admin", discordId: null })).toBe(true);
		expect(isQueueAdminUser({ role: "owner", discordId: null })).toBe(true);
		if (env.DISCORD_USER_ID) {
			expect(
				isQueueAdminUser({ role: "user", discordId: env.DISCORD_USER_ID }),
			).toBe(true);
		}
	});

	it("validates Basic/Bearer token credentials", () => {
		const creds = { token: "s3cret-token", username: "admin" };
		const basic = (value: string) =>
			`Basic ${Buffer.from(value).toString("base64")}`;

		expect(isValidQueueAdminToken(basic("admin:s3cret-token"), creds)).toBe(
			true,
		);
		expect(isValidQueueAdminToken(basic("admin:wrong"), creds)).toBe(false);
		expect(isValidQueueAdminToken(basic("root:s3cret-token"), creds)).toBe(
			false,
		);
		expect(isValidQueueAdminToken(basic("no-colon"), creds)).toBe(false);
		expect(isValidQueueAdminToken("Bearer s3cret-token", creds)).toBe(true);
		expect(isValidQueueAdminToken("Bearer wrong", creds)).toBe(false);
		expect(isValidQueueAdminToken(null, creds)).toBe(false);
		expect(isValidQueueAdminToken("", creds)).toBe(false);
		// Empty configured token disables token auth entirely.
		expect(
			isValidQueueAdminToken(basic("admin:"), { token: "", username: "admin" }),
		).toBe(false);
		expect(
			isValidQueueAdminToken("Bearer ", { token: "", username: "admin" }),
		).toBe(false);
	});

	it("gates serving by configured host", () => {
		expect(isQueueAdminHostAllowed("bull.ayodeji.name.ng", "")).toBe(true);
		expect(
			isQueueAdminHostAllowed("bull.ayodeji.name.ng", "bull.ayodeji.name.ng"),
		).toBe(true);
		expect(
			isQueueAdminHostAllowed("BULL.Ayodeji.Name.NG", "bull.ayodeji.name.ng"),
		).toBe(true);
		expect(
			isQueueAdminHostAllowed("api.blasted-labs.tech", "bull.ayodeji.name.ng"),
		).toBe(false);
		expect(isQueueAdminHostAllowed("localhost", "bull.ayodeji.name.ng")).toBe(
			false,
		);

		expect(
			resolveRequestHost(new Request("http://localhost/admin/queues/")),
		).toBe("localhost");
		// No explicit Host header on a constructed Request, so the
		// forwarded host (host-level proxy) wins over the URL hostname.
		expect(
			resolveRequestHost(
				new Request("http://internal/admin/queues/", {
					headers: { "x-forwarded-host": "bull.ayodeji.name.ng" },
				}),
			),
		).toBe("bull.ayodeji.name.ng");
	});
});

describe("Bull Board mount auth gate", () => {
	let boardApp: Elysia;
	let jobs: FakeJob[];
	let adminCookie: string;
	let userCookie: string;

	beforeAll(async () => {
		jobs = [
			fakeJob("job-failed", "failed", "discord 503"),
			fakeJob("job-done", "completed"),
		];
		boardApp = new Elysia().use(
			await createQueueAdminRoutes({
				queues: { "bot-events": fakeQueue(jobs) },
			}),
		);
		adminCookie = await loginCookie("queue_admin_admin", "admin");
		userCookie = await loginCookie("queue_admin_user", "user");
	});

	afterAll(() => {
		// Fakes are in-memory; sessions/users are left in the test DB like
		// the other demo-login suites (unique usernames above).
	});

	function handle(path: string, init: RequestInit = {}): Promise<Response> {
		return boardApp.handle(new Request(`http://localhost${path}`, init));
	}

	const RETRY_FAILED = `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-failed/retry`;
	const retryInit = (cookie?: string): RequestInit => ({
		method: "PUT",
		headers: {
			"content-type": "application/json",
			// Browsers always send Origin on a PUT/fetch; session-authenticated
			// retries without one are refused (CSRF guard).
			origin: "http://localhost",
			...(cookie ? { cookie } : {}),
		},
		body: "{}",
	});

	it("rejects unauthenticated reads with 401", async () => {
		expect((await handle(`${QUEUE_ADMIN_PATH}/`)).status).toBe(401);
		expect((await handle(`${QUEUE_ADMIN_PATH}/api/queues`)).status).toBe(401);
		expect(
			(await handle(`${QUEUE_ADMIN_PATH}/queue/bot-events/job-failed`)).status,
		).toBe(401);
	});

	it("rejects unauthenticated retry without touching the job", async () => {
		const before = jobs[0]?.retryCalls.length ?? -1;
		const res = await handle(RETRY_FAILED, retryInit());
		expect(res.status).toBe(401);
		expect(jobs[0]?.retryCalls).toHaveLength(before);
	});

	it("rejects non-admin sessions with 403", async () => {
		expect(
			(
				await handle(`${QUEUE_ADMIN_PATH}/`, {
					headers: { cookie: userCookie },
				})
			).status,
		).toBe(403);
		const res = await handle(RETRY_FAILED, retryInit(userCookie));
		expect(res.status).toBe(403);
		expect(jobs[0]?.retryCalls).toEqual([]);
	});

	it("serves the board and queue list to an admin", async () => {
		const entry = await handle(`${QUEUE_ADMIN_PATH}/`, {
			headers: { cookie: adminCookie },
		});
		expect(entry.status).toBe(200);
		const html = await entry.text();
		expect(html).toContain("<title>Sentinel Queues</title>");
		expect(html).toContain(`<base href="${QUEUE_ADMIN_PATH}/" />`);

		const queuesRes = await handle(`${QUEUE_ADMIN_PATH}/api/queues`, {
			headers: { cookie: adminCookie },
		});
		expect(queuesRes.status).toBe(200);
		const body = (await queuesRes.json()) as {
			queues: Array<{ name: string; counts: { failed: number } }>;
		};
		expect(body.queues[0]?.name).toBe("bot-events");
		expect(body.queues[0]?.counts.failed).toBe(1);
	});

	it("inspects a failed job for an admin", async () => {
		const res = await handle(
			`${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-failed`,
			{ headers: { cookie: adminCookie } },
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			job: { id: string; failedReason: string };
		};
		expect(body.job.id).toBe("job-failed");
		expect(body.job.failedReason).toBe("discord 503");
	});

	it("retries a failed job for an admin", async () => {
		const res = await handle(RETRY_FAILED, retryInit(adminCookie));
		expect(res.status).toBe(204);
		expect(jobs[0]?.retryCalls).toEqual(["failed"]);
	});

	it("refuses a session-authenticated retry with no Origin (403, no mutation)", async () => {
		const job = jobs[0];
		if (job) job.state = "failed";
		const res = await handle(RETRY_FAILED, {
			method: "PUT",
			headers: {
				"content-type": "application/json",
				cookie: adminCookie,
			},
			body: "{}",
		});
		expect(res.status).toBe(403);
		expect(job?.retryCalls).toEqual(["failed"]);
	});

	it("refuses to retry a completed job (409, no mutation)", async () => {
		const res = await handle(
			`${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-done/retry`,
			retryInit(adminCookie),
		);
		expect(res.status).toBe(409);
		expect(jobs[1]?.retryCalls).toEqual([]);
	});

	it("refuses retry for a missing job or unknown queue (404)", async () => {
		const missing = await handle(
			`${QUEUE_ADMIN_PATH}/api/queues/bot-events/ghost/retry`,
			retryInit(adminCookie),
		);
		expect(missing.status).toBe(404);
		const unknownQueue = await handle(
			`${QUEUE_ADMIN_PATH}/api/queues/not-a-queue/job-failed/retry`,
			retryInit(adminCookie),
		);
		expect(unknownQueue.status).toBe(404);
	});

	it("refuses cross-origin retry (403, no mutation)", async () => {
		// job-failed was retried above and is now waiting in the fake, so
		// re-fail it to isolate the origin check from the state check.
		const job = jobs[0];
		if (job) job.state = "failed";
		const res = await handle(RETRY_FAILED, {
			method: "PUT",
			headers: {
				"content-type": "application/json",
				cookie: adminCookie,
				origin: "https://evil.example",
			},
			body: "{}",
		});
		expect(res.status).toBe(403);
		expect(job?.retryCalls).toEqual(["failed"]);
	});

	it("blocks dangerous Bull Board mutations even for admins (403)", async () => {
		const mutations: Array<[string, string]> = [
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/obliterate`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/empty`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/pause`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/clean/failed`],
			["PUT", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-failed/clean`],
			["POST", `${QUEUE_ADMIN_PATH}/api/queues/bot-events/add`],
		];
		for (const [method, path] of mutations) {
			const res = await handle(path, {
				method,
				headers: { "content-type": "application/json", cookie: adminCookie },
				body: "{}",
			});
			expect(res.status).toBe(403);
		}
		expect(jobs[0]?.state).toBe("failed");
	});
});

describe("Bull Board mount token auth + host gate", () => {
	const TOKEN = "test-token-123";
	const basic = (value: string) =>
		`Basic ${Buffer.from(value).toString("base64")}`;

	let tokenJobs: FakeJob[];
	let tokenApp: Elysia;
	let hostedApp: Elysia;

	beforeAll(async () => {
		tokenJobs = [
			fakeJob("job-failed", "failed", "discord 503"),
			fakeJob("job-done", "completed"),
		];
		tokenApp = new Elysia().use(
			await createQueueAdminRoutes({
				queues: { "bot-events": fakeQueue(tokenJobs) },
				token: TOKEN,
				username: "admin",
			}),
		);
		hostedApp = new Elysia().use(
			await createQueueAdminRoutes({
				queues: { "bot-events": fakeQueue(tokenJobs) },
				token: TOKEN,
				username: "admin",
				host: "bull.ayodeji.name.ng",
			}),
		);
	});

	function handle(
		app: Elysia,
		path: string,
		init: RequestInit = {},
	): Promise<Response> {
		return app.handle(new Request(`http://localhost${path}`, init));
	}

	it("rejects missing/wrong credentials with a Basic challenge", async () => {
		const missing = await handle(tokenApp, `${QUEUE_ADMIN_PATH}/`);
		expect(missing.status).toBe(401);
		expect(missing.headers.get("www-authenticate")).toContain("Basic");

		const wrong = await handle(tokenApp, `${QUEUE_ADMIN_PATH}/`, {
			headers: { authorization: basic("admin:wrong") },
		});
		expect(wrong.status).toBe(401);

		const wrongUser = await handle(tokenApp, `${QUEUE_ADMIN_PATH}/`, {
			headers: { authorization: basic("root:test-token-123") },
		});
		expect(wrongUser.status).toBe(401);
	});

	it("serves reads with correct Basic or Bearer credentials", async () => {
		const viaBasic = await handle(tokenApp, `${QUEUE_ADMIN_PATH}/`, {
			headers: { authorization: basic("admin:test-token-123") },
		});
		expect(viaBasic.status).toBe(200);

		const viaBearer = await handle(tokenApp, `${QUEUE_ADMIN_PATH}/api/queues`, {
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect(viaBearer.status).toBe(200);
	});

	it("retries a failed job with token auth, still read-only otherwise", async () => {
		const retry = await handle(
			tokenApp,
			`${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-failed/retry`,
			{
				method: "PUT",
				headers: {
					"content-type": "application/json",
					authorization: basic("admin:test-token-123"),
				},
				body: "{}",
			},
		);
		expect(retry.status).toBe(204);
		expect(tokenJobs[0]?.retryCalls).toEqual(["failed"]);

		const obliterate = await handle(
			tokenApp,
			`${QUEUE_ADMIN_PATH}/api/queues/bot-events/obliterate`,
			{
				method: "PUT",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${TOKEN}`,
				},
				body: "{}",
			},
		);
		expect(obliterate.status).toBe(403);
	});

	it("answers 404 on the wrong host even with valid credentials", async () => {
		// Requests here target http://localhost, not the configured host.
		const res = await handle(hostedApp, `${QUEUE_ADMIN_PATH}/`, {
			headers: { authorization: basic("admin:test-token-123") },
		});
		expect(res.status).toBe(404);

		// The same request arriving on the configured host is served.
		const onHost = await hostedApp.handle(
			new Request(`http://bull.ayodeji.name.ng${QUEUE_ADMIN_PATH}/`, {
				headers: { authorization: basic("admin:test-token-123") },
			}),
		);
		expect(onHost.status).toBe(200);

		const retry = await handle(
			hostedApp,
			`${QUEUE_ADMIN_PATH}/api/queues/bot-events/job-done/retry`,
			{
				method: "PUT",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${TOKEN}`,
				},
				body: "{}",
			},
		);
		expect(retry.status).toBe(404);
		expect(tokenJobs[1]?.retryCalls).toEqual([]);
	});

	it("redirects the board-host root to the board, other hosts untouched", async () => {
		// Mounted after a catch-all to prove the global onRequest fires
		// ahead of it (the real app registers the SPA fallback last, but
		// mount order must not matter).
		const withFallback = new Elysia()
			.get("*", () => "spa-fallback")
			.use(
				await createQueueAdminRoutes({
					queues: { "bot-events": fakeQueue(tokenJobs) },
					token: TOKEN,
					username: "admin",
					host: "bull.ayodeji.name.ng",
				}),
			);

		const root = await withFallback.handle(
			new Request("http://bull.ayodeji.name.ng/"),
		);
		expect(root.status).toBe(302);
		expect(root.headers.get("location")).toBe(`${QUEUE_ADMIN_PATH}/`);

		const slashless = await withFallback.handle(
			new Request(`http://bull.ayodeji.name.ng${QUEUE_ADMIN_PATH}`),
		);
		expect(slashless.status).toBe(302);
		expect(slashless.headers.get("location")).toBe(`${QUEUE_ADMIN_PATH}/`);

		// Other hosts keep their existing `/` behaviour exactly.
		const elsewhere = await withFallback.handle(
			new Request("http://localhost/"),
		);
		expect(elsewhere.status).toBe(200);
		expect(await elsewhere.text()).toBe("spa-fallback");
	});
});

describe("queue-admin disabled by default", () => {
	it("is not enabled without QUEUE_ADMIN_ENABLED=true", () => {
		expect(isQueueAdminEnabled()).toBe(false);
	});

	it("main app mounts no board routes (retry PUT is 404, not 401/204)", async () => {
		const res = await app.handle(
			new Request(
				"http://localhost/admin/queues/api/queues/bot-events/job-1/retry",
				{ method: "PUT" },
			),
		);
		expect(res.status).toBe(404);
	});
});
