import { describe, expect, it, mock, spyOn } from "bun:test";

import { TornApiClient } from "../src/client";
import { TornError } from "../src/types";

describe("TornApiClient", () => {
	it("triggers onInvalidKey callback when error code 2 is returned", async () => {
		// Fix 1: Use mock() for standalone callbacks (1 argument)
		const onInvalidKeyMock = mock(async () => {});
		const client = new TornApiClient({ onInvalidKey: onInvalidKeyMock });

		// Fix 2: Cast mock implementation through unknown to satisfy Bun's fetch type
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 2, error: "Incorrect key" } }),
				)) as unknown as typeof fetch,
		);

		try {
			await client.get("/user", { apiKey: "invalidkey123456" });
		} catch (err: unknown) {
			expect(err).toBeInstanceOf(TornError);
			if (err instanceof TornError) {
				expect(err.code).toBe(2);
			}
		}

		expect(onInvalidKeyMock).toHaveBeenCalledWith("invalidkey123456", 2);

		// Restore original fetch implementation
		fetchSpy.mockRestore();
	});

	it("triggers onInvalidKey callback when error code 13 (Key temporarily disabled) is returned", async () => {
		const onInvalidKeyMock = mock(async () => {});
		const client = new TornApiClient({ onInvalidKey: onInvalidKeyMock });

		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({
						error: { code: 13, error: "Key temporarily disabled" },
					}),
				)) as unknown as typeof fetch,
		);

		try {
			await client.get("/user", { apiKey: "tempdisabledkey" });
		} catch (err: unknown) {
			expect(err).toBeInstanceOf(TornError);
			if (err instanceof TornError) {
				expect(err.code).toBe(13);
			}
		}

		expect(onInvalidKeyMock).toHaveBeenCalledWith("tempdisabledkey", 13);
		fetchSpy.mockRestore();
	});

	it("includes comment=Sentinel flag in API v2 request URL", async () => {
		let requestedUrl = "";
		const client = new TornApiClient();

		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			url: string | URL,
		) => {
			requestedUrl = url.toString();
			return new Response(JSON.stringify({ success: true }));
		}) as unknown as typeof fetch);

		await client.get("/user", { apiKey: "test_key" });

		const parsedUrl = new URL(requestedUrl);
		expect(parsedUrl.searchParams.get("comment")).toBe("Sentinel");

		fetchSpy.mockRestore();
	});

	it("includes comment=Sentinel flag in API v1 raw request URL", async () => {
		let requestedUrl = "";
		const client = new TornApiClient();

		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			url: string | URL,
		) => {
			requestedUrl = url.toString();
			return new Response(JSON.stringify({ success: true }));
		}) as unknown as typeof fetch);

		await client.getRaw("user/", { apiKey: "test_key" });

		const parsedUrl = new URL(requestedUrl);
		expect(parsedUrl.searchParams.get("comment")).toBe("Sentinel");

		fetchSpy.mockRestore();
	});

	it("opts into real HTTP status codes on API v2 but not on v1", async () => {
		const seen: Array<RequestInit["headers"]> = [];
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			_url: string | URL,
			init?: RequestInit,
		) => {
			seen.push(init?.headers);
			return new Response(JSON.stringify({ success: true }));
		}) as unknown as typeof fetch);

		try {
			const client = new TornApiClient();
			await client.get("/user", { apiKey: "test_key" });
			await client.getRaw("user/", { apiKey: "test_key" });

			const v2Headers = seen[0] as unknown as
				Record<string, string> | undefined;
			const v1Headers = seen[1] as unknown as
				Record<string, string> | undefined;
			expect(v2Headers?.["X-Http-Status-Codes"]).toBe("true");
			expect(v1Headers?.["X-Http-Status-Codes"]).toBeUndefined();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("produces a TornError from a real HTTP 401 error body", async () => {
		const onInvalidKeyMock = mock(async () => {});
		const client = new TornApiClient({ onInvalidKey: onInvalidKeyMock });
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 2, error: "Incorrect key" } }),
					{
						status: 401,
						headers: { "Content-Type": "application/json" },
					},
				)) as unknown as typeof fetch,
		);

		try {
			let captured: unknown = null;
			try {
				await client.get("/user", { apiKey: "invalidkey123456" });
			} catch (err: unknown) {
				captured = err;
			}
			expect(captured).toBeInstanceOf(TornError);
			if (captured instanceof TornError) {
				expect(captured.code).toBe(2);
			}
			expect(onInvalidKeyMock).toHaveBeenCalledWith("invalidkey123456", 2);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("produces a rate-limit TornError from a real HTTP 429 body", async () => {
		const client = new TornApiClient({ maxAttempts: 1 });
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
					{
						status: 429,
						headers: { "Content-Type": "application/json" },
					},
				)) as unknown as typeof fetch,
		);

		try {
			await expect(
				client.get("/user", { apiKey: "test_key" }),
			).rejects.toMatchObject({ code: 5, message: "Too many requests" });
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("retries a non-JSON gateway error page instead of failing immediately", async () => {
		const client = new TornApiClient({ maxAttempts: 2 });
		let calls = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () => {
				calls += 1;
				if (calls === 1) {
					return new Response("<html>502 Bad Gateway</html>", { status: 502 });
				}
				return new Response(JSON.stringify({ success: true }));
			}) as unknown as typeof fetch,
		);

		try {
			const result = await client.get("/user", { apiKey: "test_key" });
			expect(result as unknown).toEqual({ success: true });
			expect(calls).toBe(2);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});
