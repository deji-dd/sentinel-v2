import { afterEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";

import { app } from "../src/app";
import {
	isAllowedPostLoginOrigin,
	sanitizeReturnTo,
	signOAuthState,
	verifyOAuthState,
} from "../src/routes/v2/auth";
import { createTestSessionCookie } from "./helpers/test-session";

/**
 * Audit C1 / M1 regression coverage.
 *
 * C1: POST /v2/auth/demo-login must not exist at all (not merely be guarded
 * by a comment or a NODE_ENV check). The production check runs the real app
 * import in a child process with NODE_ENV=production.
 *
 * M1: OAuth state must be HMAC-signed, expiry-checked, bound to an HttpOnly
 * nonce cookie, and post-login redirects must be limited to allowlisted
 * origins. Forged/legacy/unsigned state must be rejected before any token
 * exchange with Discord happens.
 */

const TEST_SECRET = "test-oauth-state-secret-not-for-production";
const NONCE = "0123456789abcdef0123456789abcdef";
const FIXED_NOW_MS = 1_800_000_000_000;
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const APP_ENTRY = resolve(import.meta.dir, "../src/app.ts");

const originalDiscordClientSecret = process.env.DISCORD_CLIENT_SECRET;
const originalEncryptionKey = process.env.ENCRYPTION_KEY;

function restoreOAuthEnv(): void {
	if (originalDiscordClientSecret === undefined) {
		delete process.env.DISCORD_CLIENT_SECRET;
	} else {
		process.env.DISCORD_CLIENT_SECRET = originalDiscordClientSecret;
	}
	if (originalEncryptionKey === undefined) {
		delete process.env.ENCRYPTION_KEY;
	} else {
		process.env.ENCRYPTION_KEY = originalEncryptionKey;
	}
}

afterEach(() => {
	restoreOAuthEnv();
});

function requireState(
	params: { returnTo: string; redirectUri: string; clientOrigin?: string },
	options: { secret?: string; now?: number; nonce?: string } = {},
) {
	const signed = signOAuthState(params, {
		secret: TEST_SECRET,
		nonce: NONCE,
		now: FIXED_NOW_MS,
		...options,
	});
	if (!signed) throw new Error("expected signOAuthState to return a state");
	return signed;
}

describe("demo-login removal (audit C1)", () => {
	it("POST /v2/auth/demo-login is 404, even with a valid-looking body", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/auth/demo-login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					username: "removed_demo_user",
					role: "owner",
				}),
			}),
		);

		expect(response.status).toBe(404);
	});

	it("POST /v2/auth/demo-login is 404 for a schema-invalid body too", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/auth/demo-login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
		);

		expect(response.status).toBe(404);
	});

	it("registers no demo-login route at all", () => {
		const routes = (app as unknown as { routes: Array<{ path?: string }> })
			.routes;
		expect(
			routes.some((route) => String(route.path ?? "").includes("demo-login")),
		).toBe(false);
	});

	it("keeps demo-login and swagger absent/disabled in a NODE_ENV=production process", async () => {
		const script = [
			`const { app } = await import(${JSON.stringify(APP_ENTRY)});`,
			`const demo = await app.handle(new Request("http://localhost/v2/auth/demo-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "x", role: "owner" }) }));`,
			`const swagger = await app.handle(new Request("http://localhost/swagger/json"));`,
			`const routes = (app).routes ?? [];`,
			`console.log("RESULT " + JSON.stringify({ demoLoginStatus: demo.status, swaggerStatus: swagger.status, hasDemoLoginRoute: routes.some((r) => String(r.path ?? "").includes("demo-login")) }));`,
			`process.exit(0);`,
		].join("\n");

		const proc = Bun.spawn(["bun", "-e", script], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				NODE_ENV: "production",
				SWAGGER_ENABLED: "",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, , exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(exitCode).toBe(0);
		const line = stdout
			.split("\n")
			.find((candidate) => candidate.startsWith("RESULT "));
		expect(line).toBeDefined();
		const result = JSON.parse(
			(line ?? "RESULT {}").slice("RESULT ".length),
		) as {
			demoLoginStatus: number;
			swaggerStatus: number;
			hasDemoLoginRoute: boolean;
		};
		expect(result.demoLoginStatus).toBe(404);
		expect(result.hasDemoLoginRoute).toBe(false);
		// Audit M7: Swagger is opt-in in production (SWAGGER_ENABLED=true).
		expect(result.swaggerStatus).toBe(404);
	}, 30_000);
});

describe("OAuth state signing and expiry (audit M1)", () => {
	it("round-trips a valid signed state", () => {
		const signed = requireState({
			returnTo: "https://dashboard.blasted-labs.tech/#/guilds/123",
			redirectUri: "https://api.blasted-labs.tech/v2/auth/discord/callback",
			clientOrigin: "https://dashboard.blasted-labs.tech",
		});

		expect(signed.state).toContain(".");
		expect(signed.nonce).toBe(NONCE);
		const verified = verifyOAuthState(signed.state, {
			secret: TEST_SECRET,
			now: FIXED_NOW_MS + 1000,
		});
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(verified.payload.returnTo).toBe(
			"https://dashboard.blasted-labs.tech/#/guilds/123",
		);
		expect(verified.payload.redirectUri).toBe(
			"https://api.blasted-labs.tech/v2/auth/discord/callback",
		);
		expect(verified.payload.clientOrigin).toBe(
			"https://dashboard.blasted-labs.tech",
		);
		expect(verified.payload.nonce).toBe(NONCE);
		expect(verified.payload.exp).toBe(
			Math.floor(FIXED_NOW_MS / 1000) + 10 * 60,
		);
	});

	it("generates a fresh random nonce for every flow by default", () => {
		const first = signOAuthState(
			{ returnTo: "/", redirectUri: "https://api.example/cb" },
			{ secret: TEST_SECRET },
		);
		const second = signOAuthState(
			{ returnTo: "/", redirectUri: "https://api.example/cb" },
			{ secret: TEST_SECRET },
		);
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(first?.nonce).not.toBe(second?.nonce);
		expect(first?.state).not.toBe(second?.state);
	});

	it("rejects a tampered payload even when the signature is kept", () => {
		const signed = requireState({
			returnTo: "https://dashboard.blasted-labs.tech/",
			redirectUri: "https://api.blasted-labs.tech/v2/auth/discord/callback",
		});
		const [encodedPayload, signature] = signed.state.split(".");
		const payload = JSON.parse(
			Buffer.from(encodedPayload ?? "", "base64url").toString("utf-8"),
		) as Record<string, unknown>;
		payload.returnTo = "https://evil.example/steal";
		payload.clientOrigin = "https://evil.example";
		const tampered = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;

		const verified = verifyOAuthState(tampered, { secret: TEST_SECRET });
		expect(verified.ok).toBe(false);
		if (!verified.ok) expect(verified.reason).toBe("bad_signature");
	});

	it("rejects the old unsigned base64url JSON state", () => {
		const legacy = Buffer.from(
			JSON.stringify({
				returnTo: "https://evil.example/steal",
				redirectUri: "https://evil.example/callback",
				clientOrigin: "https://evil.example",
			}),
		).toString("base64url");

		const verified = verifyOAuthState(legacy, { secret: TEST_SECRET });
		expect(verified.ok).toBe(false);
		if (!verified.ok) expect(verified.reason).toBe("malformed");
	});

	it("rejects a state signed with a different secret", () => {
		const signed = requireState({
			returnTo: "/",
			redirectUri: "https://api.blasted-labs.tech/v2/auth/discord/callback",
		});
		const verified = verifyOAuthState(signed.state, {
			secret: "some-other-secret",
		});
		expect(verified.ok).toBe(false);
		if (!verified.ok) expect(verified.reason).toBe("bad_signature");
	});

	it("rejects an expired state", () => {
		const signed = requireState({
			returnTo: "/",
			redirectUri: "https://api.blasted-labs.tech/v2/auth/discord/callback",
		});
		const justBeforeExpiry = verifyOAuthState(signed.state, {
			secret: TEST_SECRET,
			now: FIXED_NOW_MS + (10 * 60 - 1) * 1000,
		});
		expect(justBeforeExpiry.ok).toBe(true);

		const expired = verifyOAuthState(signed.state, {
			secret: TEST_SECRET,
			now: FIXED_NOW_MS + 10 * 60 * 1000,
		});
		expect(expired.ok).toBe(false);
		if (!expired.ok) expect(expired.reason).toBe("expired");
	});

	it("rejects missing, malformed, and future-issued states", () => {
		expect(verifyOAuthState(undefined, { secret: TEST_SECRET })).toEqual({
			ok: false,
			reason: "missing",
		});
		expect(
			verifyOAuthState("not-a-signed-state", { secret: TEST_SECRET }),
		).toEqual({ ok: false, reason: "malformed" });

		const future = requireState(
			{
				returnTo: "/",
				redirectUri: "https://api.blasted-labs.tech/v2/auth/discord/callback",
			},
			{ now: FIXED_NOW_MS + 10 * 60 * 1000 },
		);
		const verified = verifyOAuthState(future.state, {
			secret: TEST_SECRET,
			now: FIXED_NOW_MS,
		});
		expect(verified.ok).toBe(false);
		if (!verified.ok) expect(verified.reason).toBe("malformed");
	});
});

describe("post-login redirect allowlist (audit M1)", () => {
	it("allows only exact configured origins", () => {
		expect(
			isAllowedPostLoginOrigin("https://dashboard.blasted-labs.tech"),
		).toBe(true);
		expect(isAllowedPostLoginOrigin("https://stocks.blasted-labs.tech")).toBe(
			true,
		);
		expect(isAllowedPostLoginOrigin("https://evil.example")).toBe(false);
		expect(
			isAllowedPostLoginOrigin(
				"https://dashboard.blasted-labs.tech.evil.example",
			),
		).toBe(false);
		// userinfo trick must resolve to evil.example, not the allowlisted host
		expect(
			isAllowedPostLoginOrigin(
				"https://dashboard.blasted-labs.tech@evil.example",
			),
		).toBe(false);
		expect(isAllowedPostLoginOrigin("not a url")).toBe(false);
	});

	it("sanitizes redirect_to to a relative path or an allowlisted absolute URL", () => {
		expect(sanitizeReturnTo("/guilds/123")).toBe("/guilds/123");
		expect(sanitizeReturnTo("/#/guilds/123")).toBe("/#/guilds/123");
		expect(
			sanitizeReturnTo("https://dashboard.blasted-labs.tech/#/guilds/123"),
		).toBe("https://dashboard.blasted-labs.tech/#/guilds/123");

		for (const unsafe of [
			"https://evil.example/steal",
			"//evil.example/steal",
			"/\\evil.example/steal",
			"https://dashboard.blasted-labs.tech.evil.example/",
			"javascript:alert(1)",
			"/guilds/123\r\nLocation: https://evil.example",
			"",
			undefined,
			null,
		]) {
			expect(sanitizeReturnTo(unsafe)).toBe("/");
		}
	});
});

describe("logout clears Discord cookie state (audit M2)", () => {
	it("expires session, discord_meta and the HttpOnly discord_access token cookie", async () => {
		const cookie = await createTestSessionCookie("logout_cookie_user", "user");
		const response = await app.handle(
			new Request("http://localhost/v2/auth/logout", {
				method: "POST",
				headers: { cookie },
			}),
		);

		expect(response.status).toBe(200);
		const setCookies =
			typeof response.headers.getSetCookie === "function"
				? response.headers.getSetCookie()
				: [response.headers.get("set-cookie") ?? ""];
		const joined = setCookies.join("\n").toLowerCase();
		expect(joined).toContain("session=");
		expect(joined).toContain("discord_meta=");
		expect(joined).toContain("discord_access=");
		expect(joined).toContain("max-age=0");
	});
});

describe("OAuth redirect endpoint sets signed state + nonce cookie", () => {
	it("binds the signed state to an HttpOnly, path-scoped nonce cookie", async () => {
		process.env.DISCORD_CLIENT_SECRET = TEST_SECRET;
		const returnTo = "https://dashboard.blasted-labs.tech/#/guilds/123";
		const response = await app.handle(
			new Request(
				`http://localhost/v2/auth/discord?redirect_to=${encodeURIComponent(returnTo)}`,
			),
		);

		expect(response.status).toBe(302);
		const location = response.headers.get("location") ?? "";
		const state = new URL(location).searchParams.get("state") ?? "";
		const setCookie = response.headers.get("set-cookie") ?? "";

		expect(state).toContain(".");
		expect(setCookie).toContain("sentinel_oauth_nonce=");
		expect(setCookie.toLowerCase()).toContain("httponly");
		expect(setCookie.toLowerCase()).toContain("path=/v2/auth");

		const nonce = decodeURIComponent(
			/sentinel_oauth_nonce=([^;]+)/.exec(setCookie)?.[1] ?? "",
		);
		const verified = verifyOAuthState(state, { secret: TEST_SECRET });
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(verified.payload.nonce).toBe(nonce);
		expect(verified.payload.returnTo).toBe(returnTo);
		expect(verified.payload.clientOrigin).toBe(
			"https://dashboard.blasted-labs.tech",
		);
	});

	it("drops a non-allowlisted redirect_to instead of signing it", async () => {
		process.env.DISCORD_CLIENT_SECRET = TEST_SECRET;
		const response = await app.handle(
			new Request(
				`http://localhost/v2/auth/discord?redirect_to=${encodeURIComponent("https://evil.example/steal")}`,
			),
		);

		expect(response.status).toBe(302);
		const state = new URL(
			response.headers.get("location") ?? "",
		).searchParams.get("state");
		const verified = verifyOAuthState(state, { secret: TEST_SECRET });
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(verified.payload.returnTo).toBe("/");
		expect(verified.payload.clientOrigin).not.toBe("https://evil.example");
	});

	it("fails closed (500) when no OAuth state signing secret is configured", async () => {
		delete process.env.DISCORD_CLIENT_SECRET;
		delete process.env.ENCRYPTION_KEY;
		const response = await app.handle(
			new Request("http://localhost/v2/auth/discord"),
		);

		expect(response.status).toBe(500);
	});
});

describe("OAuth callback rejects forged/unsigned state before token exchange", () => {
	it("rejects the old unsigned base64url state", async () => {
		const legacy = Buffer.from(
			JSON.stringify({
				returnTo: "https://evil.example/steal",
				redirectUri: "https://evil.example/callback",
				clientOrigin: "https://evil.example",
			}),
		).toString("base64url");
		const response = await app.handle(
			new Request(
				`http://localhost/v2/auth/discord/callback?code=test-code&state=${encodeURIComponent(legacy)}`,
			),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location") ?? "").toContain(
			"error=invalid_state",
		);
	});

	it("rejects a valid state when the nonce cookie is missing or mismatched", async () => {
		process.env.DISCORD_CLIENT_SECRET = TEST_SECRET;
		const signed = requireState(
			{
				returnTo: "/",
				redirectUri: "http://localhost:3000/v2/auth/discord/callback",
			},
			{ now: Date.now() },
		);
		const url = `http://localhost/v2/auth/discord/callback?code=test-code&state=${encodeURIComponent(signed.state)}`;

		const noCookie = await app.handle(new Request(url));
		expect(noCookie.status).toBe(302);
		expect(noCookie.headers.get("location") ?? "").toContain(
			"error=invalid_state",
		);

		const wrongCookie = await app.handle(
			new Request(url, {
				headers: { cookie: `sentinel_oauth_nonce=${"f".repeat(32)}` },
			}),
		);
		expect(wrongCookie.status).toBe(302);
		expect(wrongCookie.headers.get("location") ?? "").toContain(
			"error=invalid_state",
		);
	});

	it("accepts a matching state+nonce pair (reaches the Discord error path without a token exchange)", async () => {
		process.env.DISCORD_CLIENT_SECRET = TEST_SECRET;
		const signed = requireState(
			{
				returnTo: "/",
				redirectUri: "http://localhost:3000/v2/auth/discord/callback",
			},
			{ now: Date.now() },
		);
		const response = await app.handle(
			new Request(
				`http://localhost/v2/auth/discord/callback?error=access_denied&state=${encodeURIComponent(signed.state)}`,
				{ headers: { cookie: `sentinel_oauth_nonce=${NONCE}` } },
			),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location") ?? "").toContain(
			"#/login?error=access_denied",
		);
		const setCookie = (response.headers.get("set-cookie") ?? "").toLowerCase();
		expect(setCookie).toContain("sentinel_oauth_nonce=");
		expect(setCookie).toContain("max-age=0");
	});
});
