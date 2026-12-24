import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { app } from "../src/app";
import {
	cleanupTestSessions,
	createTestSession,
	type TestSession,
} from "./helpers/test-session";

const KEYS_URL = "http://localhost/v2/system/keys";

describe("Elysia API Server - System admin guard", () => {
	let adminSession: TestSession;
	let userSession: TestSession;

	beforeAll(async () => {
		adminSession = await createTestSession("system_admin", "admin");
		userSession = await createTestSession("system_user", "user");
	});

	afterAll(async () => {
		await cleanupTestSessions([adminSession, userSession]);
	});

	it("rejects unauthenticated system-key reads with 401", async () => {
		const response = await app.handle(new Request(KEYS_URL));
		expect(response.status).toBe(401);
	});

	it("rejects authenticated non-admin system-key requests with 403", async () => {
		const read = await app.handle(
			new Request(KEYS_URL, {
				headers: { cookie: userSession.cookie },
			}),
		);
		expect(read.status).toBe(403);

		const write = await app.handle(
			new Request("http://localhost/v2/system/keys/nonexistent", {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					cookie: userSession.cookie,
				},
				body: JSON.stringify({ isValid: false }),
			}),
		);
		expect(write.status).toBe(403);
	});

	it("rejects an invalid session cookie with 401", async () => {
		const response = await app.handle(
			new Request(KEYS_URL, {
				headers: { cookie: "session=not-a-real-session" },
			}),
		);
		expect(response.status).toBe(401);
	});

	it("does not let a forged legacy sentinel_session cookie through", async () => {
		const response = await app.handle(
			new Request(KEYS_URL, {
				headers: { cookie: "sentinel_session=not-a-real-session" },
			}),
		);
		expect(response.status).toBe(401);
	});

	it("accepts an admin session set by the real `session` login cookie", async () => {
		const response = await app.handle(
			new Request(KEYS_URL, {
				headers: { cookie: adminSession.cookie },
			}),
		);
		expect(response.status).toBe(200);
		const data = (await response.json()) as { keys: Array<unknown> };
		expect(Array.isArray(data.keys)).toBe(true);
	});

	it("does not re-introduce a development-mode bypass", async () => {
		const previous = process.env.NODE_ENV;
		process.env.NODE_ENV = "development";
		try {
			const response = await app.handle(new Request(KEYS_URL));
			expect(response.status).toBe(401);
		} finally {
			if (previous === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = previous;
			}
		}
	});

	it("requires auth for system-key writes", async () => {
		const response = await app.handle(
			new Request(KEYS_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ apiKey: "1234567890abcdef" }),
			}),
		);
		expect(response.status).toBe(401);
	});
});
