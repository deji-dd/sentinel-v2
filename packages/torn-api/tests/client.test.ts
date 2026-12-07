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

	it("reports code 5 to the tracker's breach hook under the rateLimitKey", async () => {
		const recordRateLimitBreach = mock(async () => {});
		const client = new TornApiClient({
			maxAttempts: 1,
			rateLimitTracker: {
				waitIfNeeded: async () => {},
				recordRequest: async () => {},
				recordRateLimitBreach,
			},
		});
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
					{ status: 429 },
				)) as unknown as typeof fetch,
		);

		try {
			await expect(
				client.get("/user", { apiKey: "test_key", rateLimitKey: 4242 }),
			).rejects.toMatchObject({ code: 5 });
			expect(recordRateLimitBreach).toHaveBeenCalledTimes(1);
			expect(recordRateLimitBreach).toHaveBeenCalledWith("4242");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("reports code 5 to onRateLimitBreach when no tracker is configured", async () => {
		const onRateLimitBreach = mock(async () => {});
		const client = new TornApiClient({ maxAttempts: 1, onRateLimitBreach });
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
					{ status: 429 },
				)) as unknown as typeof fetch,
		);

		try {
			await expect(
				client.get("/user", { apiKey: "test_key", rateLimitKey: 777 }),
			).rejects.toMatchObject({ code: 5 });
			expect(onRateLimitBreach).toHaveBeenCalledWith("777");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("reports code 5 breaches from getRaw as well", async () => {
		const onRateLimitBreach = mock(async () => {});
		// maxAttempts: 1 pins the single-attempt path this assertion is
		// about; getRaw now retries rate-limit errors like `get` does.
		const client = new TornApiClient({ maxAttempts: 1, onRateLimitBreach });
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
				)) as unknown as typeof fetch,
		);

		try {
			await expect(
				client.getRaw("user/", { apiKey: "test_key", rateLimitKey: 31337 }),
			).rejects.toMatchObject({ code: 5 });
			expect(onRateLimitBreach).toHaveBeenCalledWith("31337");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("retries transient getRaw failures like get does", async () => {
		const client = new TornApiClient({ maxAttempts: 3 });
		let calls = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () => {
				calls += 1;
				if (calls === 1) throw new TypeError("fetch failed");
				return new Response(JSON.stringify({ ok: true }));
			}) as unknown as typeof fetch,
		);

		try {
			const data = await client.getRaw<{ ok: boolean }>("user/", {
				apiKey: "test_key",
			});
			expect(data).toEqual({ ok: true });
			expect(calls).toBe(2);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("does not report breaches for non-rate-limit errors", async () => {
		const onRateLimitBreach = mock(async () => {});
		const client = new TornApiClient({ maxAttempts: 1, onRateLimitBreach });
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 2, error: "Incorrect key" } }),
					{ status: 401 },
				)) as unknown as typeof fetch,
		);

		try {
			await expect(
				client.get("/user", { apiKey: "test_key" }),
			).rejects.toMatchObject({ code: 2 });
			expect(onRateLimitBreach).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("swallows breach-hook failures so the TornError still surfaces", async () => {
		const client = new TornApiClient({
			maxAttempts: 1,
			onRateLimitBreach: async () => {
				throw new Error("instrumentation exploded");
			},
		});
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
					{ status: 429 },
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

	it("runs the rate-limit wait inside every retry attempt, not just the first", async () => {
		const waitIfNeeded = mock(async () => {});
		const recordRequest = mock(async () => {});
		const client = new TornApiClient({
			maxAttempts: 3,
			rateLimitTracker: { waitIfNeeded, recordRequest },
		});
		let calls = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () => {
				calls += 1;
				if (calls < 3) {
					return new Response("<html>502 Bad Gateway</html>", {
						status: 502,
					});
				}
				return new Response(JSON.stringify({ success: true }));
			}) as unknown as typeof fetch,
		);

		try {
			await client.get("/user", { apiKey: "test_key", rateLimitKey: 4242 });
			// Each of the 3 attempts (2 failures + success) is admitted by
			// the limiter; previously only the first was, so retries spent
			// Torn quota untracked.
			expect(waitIfNeeded).toHaveBeenCalledTimes(3);
			// Second argument is the caller's deadline signal (undefined
			// here — this call site passes none).
			expect(waitIfNeeded).toHaveBeenCalledWith("4242", undefined);
			expect(recordRequest).toHaveBeenCalledTimes(1);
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

	// Cooperative deadlines: a caller's signal (a queued job's handler
	// signal) must reach the fetch itself and the retry loop — an
	// already-aborted signal never fetches, and a mid-flight abort
	// cancels the request without retrying it as a transient failure.
	it("honours a caller abort signal instead of fetching past the deadline", async () => {
		const client = new TornApiClient({ maxAttempts: 3 });
		let calls = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () => {
				calls += 1;
				return new Response(JSON.stringify({ success: true }));
			}) as unknown as typeof fetch,
		);

		try {
			const controller = new AbortController();
			const reason = new Error("job deadline exceeded");
			controller.abort(reason);
			await expect(
				client.get("/user", { apiKey: "test_key", signal: controller.signal }),
			).rejects.toBe(reason);
			await expect(
				client.getRaw("user/", {
					apiKey: "test_key",
					signal: controller.signal,
				}),
			).rejects.toBe(reason);
			expect(calls).toBe(0);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("cancels an in-flight fetch on caller abort and does not retry it", async () => {
		// Short per-attempt timeout so a regression here fails fast
		// instead of hanging on the default 30s fetch timeout.
		const client = new TornApiClient({ maxAttempts: 3, timeout: 1_000 });
		let calls = 0;
		let seenSignal: AbortSignal | undefined;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			_url: string | URL,
			init?: RequestInit,
		) => {
			calls += 1;
			seenSignal = init?.signal ?? undefined;
			return await new Promise<Response>((_resolve, reject) => {
				seenSignal?.addEventListener(
					"abort",
					() => reject(seenSignal?.reason),
					{ once: true },
				);
			});
		}) as unknown as typeof fetch);

		try {
			const controller = new AbortController();
			const reason = new Error("job deadline exceeded");
			const pending = client.get("/user", {
				apiKey: "test_key",
				signal: controller.signal,
			});
			// Let the attempt reach fetch, then fire the deadline.
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(seenSignal).toBeDefined();
			controller.abort(reason);
			await expect(pending).rejects.toBe(reason);
			// AbortError is normally retryable; a caller abort is not.
			expect(calls).toBe(1);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});
