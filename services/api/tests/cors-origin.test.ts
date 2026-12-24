import { describe, expect, it } from "bun:test";

import { app } from "../src/app";
import {
	isAllowedOrigin,
	isTrustedMutationOrigin,
} from "../src/middleware/cors";

/**
 * Audit M3: the previous CORS policy trusted every subdomain of
 * blasted-labs.tech and ayodeji.name.ng with credentials. The policy is now an
 * exact-origin allowlist plus loopback-only dev origins.
 */
describe("exact-origin CORS allowlist", () => {
	it("keeps the known app origins working", () => {
		for (const origin of [
			"https://dashboard.blasted-labs.tech",
			"https://sentinel.blasted-labs.tech",
			"https://api.blasted-labs.tech",
			"https://tt-selector.blasted-labs.tech",
			"https://stocks.blasted-labs.tech",
			"https://elims.blasted-labs.tech",
			"https://api.elims.blasted-labs.tech",
			"https://subversive.blasted-labs.tech",
		]) {
			expect(`${origin} -> ${isAllowedOrigin(origin)}`).toBe(
				`${origin} -> true`,
			);
		}
	});

	it("does not trust arbitrary subdomains anymore", () => {
		for (const origin of [
			"https://evil.blasted-labs.tech",
			"https://staging.blasted-labs.tech",
			"https://blasted-labs.tech",
			"https://evil.ayodeji.name.ng",
			"https://ayodeji.name.ng",
			"https://dashboard.blasted-labs.tech.evil.example",
			"https://evil.example",
		]) {
			expect(`${origin} -> ${isAllowedOrigin(origin)}`).toBe(
				`${origin} -> false`,
			);
		}
	});

	it("rejects malformed and normalised-away origins", () => {
		for (const origin of [
			"",
			"not a url",
			"https://dashboard.blasted-labs.tech/",
			"https://dashboard.blasted-labs.tech/path",
			"https://user:pass@dashboard.blasted-labs.tech",
			"javascript:alert(1)",
			"null",
		]) {
			expect(`${origin} -> ${isAllowedOrigin(origin)}`).toBe(
				`${origin} -> false`,
			);
		}
	});

	it("allows loopback origins on any port outside production only", () => {
		expect(isAllowedOrigin("http://localhost:4321")).toBe(true);
		expect(isAllowedOrigin("http://127.0.0.1:9999")).toBe(true);
		expect(isAllowedOrigin("http://localhost.evil.example")).toBe(false);
		expect(isAllowedOrigin("https://localhost.evil.example")).toBe(false);
		expect(isAllowedOrigin("http://127.0.0.1.evil.example")).toBe(false);
	});
});

describe("CSRF origin assertion for cookie-auth mutations", () => {
	it("accepts the API's own origin and exact allowlisted dashboards", () => {
		expect(
			isTrustedMutationOrigin(
				"https://api.blasted-labs.tech",
				"https://api.blasted-labs.tech/v2/elims/teams",
			),
		).toBe(true);
		expect(
			isTrustedMutationOrigin(
				"https://dashboard.blasted-labs.tech",
				"https://api.blasted-labs.tech/v2/elims/teams",
			),
		).toBe(true);
	});

	it("rejects missing, opaque and cross-site origins", () => {
		for (const origin of [
			null,
			undefined,
			"",
			"null",
			"https://evil.example",
			"https://evil.blasted-labs.tech",
			"https://dashboard.blasted-labs.tech.evil.example",
		]) {
			expect(
				`${String(origin)} -> ${isTrustedMutationOrigin(
					origin,
					"https://api.blasted-labs.tech/v2/elims/teams",
				)}`,
			).toBe(`${String(origin)} -> false`);
		}
	});
});

describe("CORS preflight reflects only allowed origins", () => {
	it("answers an allowlisted origin with its exact ACAO", async () => {
		const res = await app.handle(
			new Request("https://api.blasted-labs.tech/v2/elims/users", {
				method: "OPTIONS",
				headers: {
					origin: "https://dashboard.blasted-labs.tech",
					"access-control-request-method": "POST",
					"access-control-request-headers": "content-type",
				},
			}),
		);
		expect(res.headers.get("access-control-allow-origin")).toBe(
			"https://dashboard.blasted-labs.tech",
		);
	});

	it("does not reflect a sibling subdomain or an unrelated origin", async () => {
		for (const origin of [
			"https://evil.blasted-labs.tech",
			"https://evil.example",
		]) {
			const res = await app.handle(
				new Request("https://api.blasted-labs.tech/v2/elims/users", {
					method: "OPTIONS",
					headers: {
						origin,
						"access-control-request-method": "POST",
					},
				}),
			);
			expect(
				`${origin} -> ${res.headers.get("access-control-allow-origin")}`,
			).toBe(`${origin} -> null`);
		}
	});
});
