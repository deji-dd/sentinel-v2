import { afterAll, describe, expect, it } from "bun:test";

import { app } from "../src/app";
import {
	cleanupTestSessions,
	createTestSession,
	type TestSession,
} from "./helpers/test-session";

/**
 * Audit M3: cookie-authenticated elims mutations must come from a trusted
 * origin. A form/fetch CSRF from an arbitrary site carries that site's Origin
 * and is rejected before the handler runs; the dashboard's exact origin is
 * still accepted.
 */
describe("elims CSRF origin assertion on cookie-auth mutations", () => {
	const sessions: TestSession[] = [];

	afterAll(async () => {
		await cleanupTestSessions(sessions);
	});

	async function postVerifyAccess(
		headers: Record<string, string>,
	): Promise<Response> {
		return app.handle(
			new Request("http://localhost/v2/elims/verify-access", {
				method: "POST",
				headers,
			}),
		);
	}

	it("rejects a cookie-auth POST with no Origin and with a cross-site Origin", async () => {
		const session = await createTestSession(
			`elims-csrf-user-${crypto.randomUUID()}`,
			"user",
		);
		sessions.push(session);

		for (const headers of [
			{ cookie: session.cookie },
			{ cookie: session.cookie, origin: "https://evil.example" },
			{ cookie: session.cookie, origin: "https://evil.blasted-labs.tech" },
			{ cookie: session.cookie, origin: "null" },
		] as Array<Record<string, string>>) {
			const res = await postVerifyAccess(headers);
			expect(`${headers.origin ?? "missing"} -> ${res.status}`).toBe(
				`${headers.origin ?? "missing"} -> 403`,
			);
			expect(await res.json()).toEqual({
				error: "Forbidden: untrusted request origin",
			});
		}
	});

	it("accepts an allowlisted dashboard Origin", async () => {
		const session = await createTestSession(
			`elims-csrf-good-${crypto.randomUUID()}`,
			"user",
		);
		sessions.push(session);

		const res = await postVerifyAccess({
			cookie: session.cookie,
			origin: "https://dashboard.blasted-labs.tech",
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as { success?: boolean };
		expect(json.success).toBe(true);
	});

	it("does not turn unauthenticated bearer-style calls into a 403", async () => {
		// No session cookie -> the CSRF rule does not apply; the handler itself
		// still rejects the unauthenticated caller with 401.
		const res = await postVerifyAccess({ origin: "https://evil.example" });
		expect(res.status).toBe(401);
	});
});
