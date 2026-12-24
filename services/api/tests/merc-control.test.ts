import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { app } from "../src/app";
import {
	issueMercControlToken,
	MERC_CONTROL_COOKIE,
	MERC_CONTROL_HEADER,
	MERC_CONTROL_TTL_MS,
	verifyMercControlToken,
} from "../src/lib/merc-control";
import {
	cleanupTestSessions,
	createTestSession,
	type TestSession,
} from "./helpers/test-session";

/**
 * Audit M5: the merc contract UUID alone was a bearer capability for
 * pause/resume. Toggle now requires a contract-scoped expiring token (header,
 * HttpOnly cookie, body or query) or an admin/guild-admin session.
 */
describe("merc contract control capability token", () => {
	const previousEncryptionKey = process.env.ENCRYPTION_KEY;
	const MASTER_KEY = "merc-control-test-master-key-0123456789";

	beforeAll(() => {
		process.env.ENCRYPTION_KEY = MASTER_KEY;
	});

	afterAll(() => {
		if (previousEncryptionKey === undefined) {
			delete process.env.ENCRYPTION_KEY;
		} else {
			process.env.ENCRYPTION_KEY = previousEncryptionKey;
		}
	});

	it("issues a contract-scoped token that verifies only for that contract", () => {
		const now = 1_800_000_000_000;
		const contractId = "11111111-1111-4111-8111-111111111111";
		const issued = issueMercControlToken(contractId, now);

		expect(issued).not.toBeNull();
		expect(issued?.token).toMatch(/^mcc_[0-9A-Za-z-]+_\d+_[a-f0-9]{32}$/);
		expect(issued?.expiresAt).toBe(now + MERC_CONTROL_TTL_MS);
		expect(
			issued ? verifyMercControlToken(issued.token, contractId, now) : false,
		).toBe(true);
		expect(
			issued
				? verifyMercControlToken(
						issued.token,
						"22222222-2222-4222-8222-222222222222",
						now,
					)
				: false,
		).toBe(false);
	});

	it("rejects expired and tampered tokens", () => {
		const now = 1_800_000_000_000;
		const contractId = "33333333-3333-4333-8333-333333333333";

		const expired = issueMercControlToken(
			contractId,
			now - MERC_CONTROL_TTL_MS - 1,
		);
		expect(
			expired ? verifyMercControlToken(expired.token, contractId, now) : true,
		).toBe(false);

		const valid = issueMercControlToken(contractId, now);
		if (!valid) throw new Error("expected a token");
		const tampered = `${valid.token.slice(0, -1)}${valid.token.endsWith("0") ? "1" : "0"}`;
		expect(verifyMercControlToken(tampered, contractId, now)).toBe(false);
		expect(verifyMercControlToken("not-a-token", contractId, now)).toBe(false);
		expect(verifyMercControlToken("", contractId, now)).toBe(false);
	});

	it("fails closed without an encryption key", () => {
		const contractId = "44444444-4444-4444-8444-444444444444";
		const previous = process.env.ENCRYPTION_KEY;
		delete process.env.ENCRYPTION_KEY;
		try {
			const issued = issueMercControlToken(contractId);
			expect(issued).toBeNull();
			expect(
				verifyMercControlToken(
					`mcc_${contractId}_${Date.now() + 60_000}_${"a".repeat(32)}`,
					contractId,
				),
			).toBe(false);
		} finally {
			process.env.ENCRYPTION_KEY = previous;
		}
	});
});

describe("merc contract toggle-pause route guard", () => {
	const previousEncryptionKey = process.env.ENCRYPTION_KEY;
	const MASTER_KEY = "merc-toggle-route-test-master-key-0123456789";
	const sessions: TestSession[] = [];

	beforeAll(() => {
		process.env.ENCRYPTION_KEY = MASTER_KEY;
	});

	afterAll(async () => {
		await cleanupTestSessions(sessions);
		if (previousEncryptionKey === undefined) {
			delete process.env.ENCRYPTION_KEY;
		} else {
			process.env.ENCRYPTION_KEY = previousEncryptionKey;
		}
	});

	const randomContractId = (): string => crypto.randomUUID();

	async function toggle(
		contractId: string,
		options: {
			headers?: Record<string, string>;
			body?: Record<string, unknown>;
		} = {},
	): Promise<Response> {
		const hasBody = options.body !== undefined;
		return app.handle(
			new Request(
				`http://localhost/v2/merc/contracts/${contractId}/receipt/toggle-pause`,
				{
					method: "POST",
					headers: {
						...(hasBody ? { "content-type": "application/json" } : {}),
						...options.headers,
					},
					...(hasBody ? { body: JSON.stringify(options.body) } : {}),
				},
			),
		);
	}

	it("rejects a UUID-only caller with 401", async () => {
		const res = await toggle(randomContractId());
		expect(res.status).toBe(401);
		const json = (await res.json()) as { error?: string };
		expect(json.error ?? "").toContain("contract control token");
	});

	it("rejects invalid, expired and contract-mismatched tokens before DB lookup", async () => {
		const contractId = randomContractId();
		const otherContractId = randomContractId();
		const expired = issueMercControlToken(
			contractId,
			Date.now() - MERC_CONTROL_TTL_MS - 1_000,
		);
		const validForOther = issueMercControlToken(otherContractId);
		if (!expired || !validForOther) throw new Error("expected tokens");

		const cases: Array<[string, string]> = [
			["garbage", "not-a-token"],
			["expired", expired.token],
			["mismatched", validForOther.token],
			[
				"tampered",
				`${validForOther.token.slice(0, -1)}${validForOther.token.endsWith("0") ? "1" : "0"}`,
			],
		];

		for (const [label, token] of cases) {
			const res = await toggle(contractId, {
				headers: { [MERC_CONTROL_HEADER]: token },
			});
			expect(`${label} -> ${res.status}`).toBe(`${label} -> 401`);
		}
	});

	it("accepts a valid control token via header and reaches the handler (404 unknown contract)", async () => {
		const contractId = randomContractId();
		const issued = issueMercControlToken(contractId);
		if (!issued) throw new Error("expected token");

		const res = await toggle(contractId, {
			headers: { [MERC_CONTROL_HEADER]: issued.token },
		});
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Contract not found." });
	});

	it("accepts a valid control token from the HttpOnly receipt cookie on a trusted origin", async () => {
		const contractId = randomContractId();
		const issued = issueMercControlToken(contractId);
		if (!issued) throw new Error("expected token");

		const res = await toggle(contractId, {
			headers: {
				cookie: `${MERC_CONTROL_COOKIE}=${issued.token}`,
				origin: "https://dashboard.blasted-labs.tech",
			},
		});
		expect(res.status).toBe(404);
	});

	it("rejects the control cookie from an untrusted or missing Origin (CSRF)", async () => {
		const contractId = randomContractId();
		const issued = issueMercControlToken(contractId);
		if (!issued) throw new Error("expected token");
		const cookie = `${MERC_CONTROL_COOKIE}=${issued.token}`;

		for (const headers of [
			{ cookie },
			{ cookie, origin: "https://evil.example" },
			{ cookie, origin: "https://evil.blasted-labs.tech" },
		] as Array<Record<string, string>>) {
			const res = await toggle(contractId, { headers });
			expect(`${headers.origin ?? "missing"} -> ${res.status}`).toBe(
				`${headers.origin ?? "missing"} -> 403`,
			);
			expect(await res.json()).toEqual({
				error: "Forbidden: untrusted request origin",
			});
		}
	});

	it("accepts a valid control token in the request body", async () => {
		const contractId = randomContractId();
		const issued = issueMercControlToken(contractId);
		if (!issued) throw new Error("expected token");

		const res = await toggle(contractId, {
			body: { controlToken: issued.token },
		});
		expect(res.status).toBe(404);
	});

	it("still accepts an admin session", async () => {
		const session = await createTestSession(
			`merc-toggle-admin-${crypto.randomUUID()}`,
			"admin",
		);
		sessions.push(session);

		const res = await toggle(randomContractId(), {
			headers: {
				cookie: session.cookie,
				origin: "https://dashboard.blasted-labs.tech",
			},
		});
		expect(res.status).toBe(404);

		// A session cookie from a cross-site/absent Origin is rejected as CSRF.
		const csrf = await toggle(randomContractId(), {
			headers: { cookie: session.cookie, origin: "https://evil.example" },
		});
		expect(csrf.status).toBe(403);
	});
});
