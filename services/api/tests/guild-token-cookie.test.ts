import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";

import { app } from "../src/app";
import { env } from "../src/config/env";
import * as discordAuth from "../src/lib/discord-auth";
import {
	cleanupTestSessions,
	createTestSession,
	type TestSession,
} from "./helpers/test-session";

/**
 * Audit M2 cross-file regression: auth.ts now stores the Discord OAuth access
 * token in the HttpOnly, host-only `discord_access` cookie and leaves only
 * `{ avatar }` in the JS-readable `discord_meta` cookie. `GET /v2/guilds` must
 * read the new cookie (the shared reader also accepts legacy `discord_meta`
 * JSON as a fallback) or fresh logins lose the user-guild list.
 */

function legacyMeta(value: Record<string, unknown>): string {
	return `discord_meta=${encodeURIComponent(JSON.stringify(value))}`;
}

interface DiscordCall {
	endpoint: string;
	authorization: string;
}

describe("GET /v2/guilds Discord access-token cookie (audit M2)", () => {
	let session: TestSession;
	let previousBotToken: string;

	beforeAll(async () => {
		session = await createTestSession("guild_token_cookie_user", "user");
		previousBotToken = env.DISCORD_TOKEN;
	});

	afterAll(async () => {
		env.DISCORD_TOKEN = previousBotToken;
		await cleanupTestSessions([session]);
	});

	async function listGuilds(
		extraCookies: string,
	): Promise<{ status: number; calls: DiscordCall[] }> {
		const calls: DiscordCall[] = [];
		env.DISCORD_TOKEN = "test-bot-token";

		const fetchSpy = spyOn(discordAuth, "fetchDiscordApi").mockImplementation(
			(async (endpoint: string, authorization: string) => {
				calls.push({ endpoint, authorization });
				return null;
			}) as unknown as typeof discordAuth.fetchDiscordApi,
		);
		const botSpy = spyOn(discordAuth, "getBotGuilds").mockResolvedValue([]);

		try {
			const response = await app.handle(
				new Request("http://localhost/v2/guilds", {
					headers: { cookie: `${session.cookie}; ${extraCookies}` },
				}),
			);
			return { status: response.status, calls };
		} finally {
			fetchSpy.mockRestore();
			botSpy.mockRestore();
			env.DISCORD_TOKEN = previousBotToken;
		}
	}

	it("uses the HttpOnly discord_access cookie instead of discord_meta", async () => {
		const { status, calls } = await listGuilds(
			`discord_access=fresh-access-token; ${legacyMeta({ avatar: "https://cdn.example/a.png" })}`,
		);

		expect(status).toBe(200);
		expect(
			calls.some(
				(call) =>
					call.endpoint === "/users/@me/guilds" &&
					call.authorization === "Bearer fresh-access-token",
			),
		).toBe(true);
	});

	it("prefers discord_access over a stale legacy token", async () => {
		const { calls } = await listGuilds(
			`discord_access=preferred-token; ${legacyMeta({ accessToken: "stale-legacy-token" })}`,
		);

		expect(
			calls.some(
				(call) =>
					call.endpoint === "/users/@me/guilds" &&
					call.authorization === "Bearer preferred-token",
			),
		).toBe(true);
		expect(
			calls.some((call) => call.authorization === "Bearer stale-legacy-token"),
		).toBe(false);
	});

	it("still accepts the legacy discord_meta accessToken fallback", async () => {
		const { status, calls } = await listGuilds(
			legacyMeta({ accessToken: "legacy-access-token", avatar: null }),
		);

		expect(status).toBe(200);
		expect(
			calls.some(
				(call) =>
					call.endpoint === "/users/@me/guilds" &&
					call.authorization === "Bearer legacy-access-token",
			),
		).toBe(true);
	});

	it("does not attempt the user-guild lookup when only an avatar-only discord_meta cookie exists", async () => {
		const { status, calls } = await listGuilds(
			legacyMeta({ avatar: "https://cdn.example/a.png" }),
		);

		expect(status).toBe(200);
		expect(calls.some((call) => call.endpoint === "/users/@me/guilds")).toBe(
			false,
		);
	});
});
