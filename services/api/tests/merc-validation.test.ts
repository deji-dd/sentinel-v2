import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import { app } from "../src/app";

describe("Merc faction validation - Torn v2 HTTP status codes", () => {
	let fetchSpy: ReturnType<typeof spyOn>;
	let previousKey: string | undefined;

	beforeEach(() => {
		previousKey = process.env.TORN_API_KEY;
		process.env.TORN_API_KEY = "test-torn-key";
	});

	afterEach(() => {
		if (previousKey === undefined) {
			delete process.env.TORN_API_KEY;
		} else {
			process.env.TORN_API_KEY = previousKey;
		}
		fetchSpy?.mockRestore();
	});

	let capturedHeaders: RequestInit["headers"];

	function mockTorn(status: number, body: string): void {
		fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			_url: string | URL,
			init?: RequestInit,
		) => {
			capturedHeaders = init?.headers;
			return new Response(body, {
				status,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch);
	}

	function validateFaction(): Promise<Response> {
		return app.handle(
			new Request("http://localhost/v2/merc/factions/validate?factionId=12345"),
		);
	}

	it("surfaces Torn's structured error body when it returns HTTP 401", async () => {
		mockTorn(
			401,
			JSON.stringify({ error: { code: 2, error: "Incorrect key" } }),
		);

		const response = await validateFaction();
		const body = (await response.json()) as { valid: boolean; error?: string };

		expect(body.valid).toBe(false);
		expect(body.error).toBe("Incorrect key");
		const headers = capturedHeaders as unknown as Record<string, string>;
		expect(headers?.["X-Http-Status-Codes"]).toBe("true");
	});

	it("surfaces Torn's rate-limit message when it returns HTTP 429", async () => {
		mockTorn(
			429,
			JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
		);

		const response = await validateFaction();
		const body = (await response.json()) as { valid: boolean; error?: string };

		expect(body.valid).toBe(false);
		expect(body.error).toBe("Too many requests");
	});

	it("falls back to the HTTP status for a non-JSON error response", async () => {
		mockTorn(502, "<html>Bad Gateway</html>");

		const response = await validateFaction();
		const body = (await response.json()) as { valid: boolean; error?: string };

		expect(body.valid).toBe(false);
		expect(body.error).toBe("Torn API request failed with status 502");
	});
});
