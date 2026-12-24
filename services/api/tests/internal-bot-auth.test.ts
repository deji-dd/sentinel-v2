import { afterEach, describe, expect, it } from "bun:test";

import { db, eq, subversiveDibsMessages } from "@sentinel/database";

import { app } from "../src/app";
import { dibsMessageStore } from "../src/lib/dibs-message-store";
import {
	INTERNAL_BOT_TOKEN_ENV,
	INTERNAL_BOT_TOKEN_HEADER,
	isInternalBotRequest,
	isValidInternalBotToken,
} from "../src/lib/internal-bot-auth";

/**
 * Audit H5: the Discord-identity ("bot") writes must not be callable by anyone
 * who merely knows a Discord user id. Every route below is guarded by the
 * shared BOT_INTERNAL_TOKEN credential.
 */
const BOT_ONLY_ROUTES: Array<{ path: string; body: Record<string, unknown> }> =
	[
		{
			path: "/v2/subversive/dibs/request-discord",
			body: {
				discordUserId: "100000000000000001",
				discordUsername: "bot-target",
				factionId: 2013,
			},
		},
		{
			path: "/v2/subversive/dibs/request/cancel-discord",
			body: {
				discordUserId: "100000000000000001",
				factionId: 2013,
			},
		},
		{
			path: "/v2/subversive/dibs/claim-discord",
			body: {
				targetId: 900000001,
				discordUserId: "100000000000000001",
				discordUsername: "bot-target",
			},
		},
		{
			path: "/v2/subversive/dibs/release-discord",
			body: {
				targetId: 900000001,
				discordUserId: "100000000000000001",
			},
		},
		{
			path: "/v2/subversive/dibs/record-message",
			body: {
				targetId: 900000001,
				channelId: "900000000000000001",
				messageId: "900000000000000002",
			},
		},
		{
			path: "/v2/merc/targets/claim-discord",
			body: {
				contractId: "00000000-0000-4000-8000-000000000000",
				targetId: 900000001,
				discordUserId: "100000000000000001",
				discordUsername: "bot-target",
			},
		},
		{
			path: "/v2/merc/targets/release-discord",
			body: {
				contractId: "00000000-0000-4000-8000-000000000000",
				targetId: 900000001,
				discordUserId: "100000000000000001",
			},
		},
	];

const previousBotToken = process.env[INTERNAL_BOT_TOKEN_ENV];

afterEach(() => {
	if (previousBotToken === undefined) {
		delete process.env[INTERNAL_BOT_TOKEN_ENV];
	} else {
		process.env[INTERNAL_BOT_TOKEN_ENV] = previousBotToken;
	}
});

async function postBotRoute(
	path: string,
	body: Record<string, unknown>,
	headers: Record<string, string> = {},
): Promise<Response> {
	return app.handle(
		new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		}),
	);
}

describe("internal bot token validation", () => {
	it("fails closed when BOT_INTERNAL_TOKEN is unset or blank", () => {
		delete process.env[INTERNAL_BOT_TOKEN_ENV];
		expect(isValidInternalBotToken("anything")).toBe(false);
		expect(isValidInternalBotToken("")).toBe(false);
		expect(
			isInternalBotRequest({ [INTERNAL_BOT_TOKEN_HEADER]: "anything" }),
		).toBe(false);

		process.env[INTERNAL_BOT_TOKEN_ENV] = "   ";
		expect(isValidInternalBotToken("   ")).toBe(false);
		expect(isValidInternalBotToken("anything")).toBe(false);
	});

	it("accepts only the exact configured token, timing-safe", () => {
		process.env[INTERNAL_BOT_TOKEN_ENV] = "test-internal-bot-token-value";
		expect(isValidInternalBotToken("test-internal-bot-token-value")).toBe(true);
		expect(isValidInternalBotToken("test-internal-bot-token-valu")).toBe(false);
		expect(isValidInternalBotToken("x")).toBe(false);
		expect(isValidInternalBotToken("")).toBe(false);
		expect(isValidInternalBotToken(undefined)).toBe(false);
	});

	it("reads the token header case-insensitively from Headers and plain objects", () => {
		process.env[INTERNAL_BOT_TOKEN_ENV] = "header-read-token";
		expect(
			isInternalBotRequest(
				new Headers({ "X-Internal-Bot-Token": "header-read-token" }),
			),
		).toBe(true);
		expect(
			isInternalBotRequest({ "x-internal-bot-token": "header-read-token" }),
		).toBe(true);
		expect(
			isInternalBotRequest({ "x-internal-bot-token": "wrong-token" }),
		).toBe(false);
		expect(isInternalBotRequest({})).toBe(false);
		expect(isInternalBotRequest(undefined)).toBe(false);
	});
});

describe("Discord-identity bot routes require the internal bot credential", () => {
	it("rejects every bot-only route with 401 when BOT_INTERNAL_TOKEN is unset", async () => {
		delete process.env[INTERNAL_BOT_TOKEN_ENV];

		for (const route of BOT_ONLY_ROUTES) {
			const res = await postBotRoute(route.path, route.body);
			expect(`${route.path} -> ${res.status}`).toBe(`${route.path} -> 401`);
			const json = (await res.json()) as { error?: string };
			expect(json.error ?? "").toContain("internal bot credential");
		}
	});

	it("rejects every bot-only route with 401 when the token is wrong", async () => {
		process.env[INTERNAL_BOT_TOKEN_ENV] = "configured-internal-token";

		for (const route of BOT_ONLY_ROUTES) {
			const res = await postBotRoute(route.path, route.body, {
				"x-internal-bot-token": "different-token",
			});
			expect(`${route.path} -> ${res.status}`).toBe(`${route.path} -> 401`);
		}
	});

	it("does not write the dibs message ledger when unauthenticated", async () => {
		delete process.env[INTERNAL_BOT_TOKEN_ENV];
		const messageId = `unauth-msg-${crypto.randomUUID()}`;

		const res = await postBotRoute("/v2/subversive/dibs/record-message", {
			targetId: 900000011,
			channelId: "900000000000000011",
			messageId,
		});
		expect(res.status).toBe(401);
		await dibsMessageStore.flush();

		const rows = await db
			.select({ messageId: subversiveDibsMessages.messageId })
			.from(subversiveDibsMessages)
			.where(eq(subversiveDibsMessages.messageId, messageId));
		expect(rows.length).toBe(0);
	});

	it("lets the configured bot token through to the handler", async () => {
		process.env[INTERNAL_BOT_TOKEN_ENV] = "configured-internal-token";
		const messageId = `auth-msg-${crypto.randomUUID()}`;

		try {
			const res = await postBotRoute(
				"/v2/subversive/dibs/record-message",
				{
					targetId: 900000012,
					channelId: "900000000000000012",
					messageId,
				},
				{ "x-internal-bot-token": "configured-internal-token" },
			);
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ success: true });

			await dibsMessageStore.flush();
			const rows = await db
				.select({ messageId: subversiveDibsMessages.messageId })
				.from(subversiveDibsMessages)
				.where(eq(subversiveDibsMessages.messageId, messageId));
			expect(rows.length).toBe(1);
		} finally {
			await dibsMessageStore.flush();
			await db
				.delete(subversiveDibsMessages)
				.where(eq(subversiveDibsMessages.messageId, messageId));
		}
	});
});
