import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
	getBotGuilds,
	resetBotGuildsCacheForTests,
} from "../src/lib/discord-auth";

const GUILDS = [
	{ id: "111", name: "Guild One", icon: null, owner: false, permissions: "0" },
];

describe("getBotGuilds stale-on-error fallback", () => {
	let fetchMode: "ok" | "fail" | "hang" = "ok";
	let fetchCalls = 0;
	let releaseHang: (() => void) | undefined;
	let spies: Array<{ mockRestore: () => void }> = [];

	beforeEach(() => {
		// The cache/last-good/in-flight state is module singleton: reset it
		// so no test depends on (or leaks into) another test's priming.
		resetBotGuildsCacheForTests();
		fetchMode = "ok";
		fetchCalls = 0;
		releaseHang = undefined;
		spies = [
			spyOn(globalThis, "fetch").mockImplementation((async () => {
				fetchCalls += 1;
				if (fetchMode === "hang") {
					// Park until the test releases the refresh, then fail it.
					await new Promise<void>((resolve) => {
						releaseHang = resolve;
					});
					return new Response("discord unavailable", { status: 500 });
				}
				return fetchMode === "ok"
					? new Response(JSON.stringify(GUILDS), { status: 200 })
					: new Response("discord unavailable", { status: 500 });
			}) as unknown as typeof fetch),
		];
	});

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();
		spies = [];
		resetBotGuildsCacheForTests();
	});

	test("serves the cached list within the TTL without refetching", async () => {
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);
		expect(fetchCalls).toBe(1);
	});

	// H1 regression: `TtlCache.get()` prunes expired entries, so the
	// stale value must be captured (peek) BEFORE the refresh attempt.
	// Peeking only after a failed refresh found an empty cache once
	// the 60s TTL passed, and a transient Discord failure returned []
	// — which could deny login in verifyUserSharesGuildWithBot.
	test("serves the stale list after TTL expiry when the refresh fails", async () => {
		// Prime the cache with a good list.
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);

		const realNow = Date.now();
		spies.push(spyOn(Date, "now").mockImplementation(() => realNow + 61_000));

		fetchMode = "fail";
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);
	});

	// Concurrent mid-refresh: the first caller past TTL starts a refresh and
	// its `get()` prunes the expired entry, so a second caller arriving while
	// that refresh is in flight can no longer peek the stale list from the
	// TTL cache. Both callers must still get the stale list when the shared
	// refresh fails — and the waiter must join the in-flight refresh rather
	// than launching a second Discord fetch of its own.
	test("serves the stale list to a caller arriving mid-refresh when the refresh fails", async () => {
		// Prime the cache, then expire it.
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);

		const realNow = Date.now();
		spies.push(spyOn(Date, "now").mockImplementation(() => realNow + 61_000));

		fetchMode = "hang";
		const first = getBotGuilds("bot-token");
		// Let the first caller start (and park on) the refresh fetch.
		await new Promise((r) => setTimeout(r, 0));
		const second = getBotGuilds("bot-token");
		await new Promise((r) => setTimeout(r, 0));

		releaseHang?.();

		expect(await first).toEqual(GUILDS);
		expect(await second).toEqual(GUILDS);
		// One priming fetch + one shared refresh — no waiter-started refetch.
		expect(fetchCalls).toBe(2);
	});

	// The last-good fallback is age-bound (~1h): a list fetched long ago
	// must not be served stale on a failed refresh — the bot may have
	// been removed from those guilds during the outage.
	test("does not serve a last-good list older than the age bound on refresh failure", async () => {
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);

		const realNow = Date.now();
		spies.push(
			spyOn(Date, "now").mockImplementation(() => realNow + 61 * 60_000),
		);

		fetchMode = "fail";
		expect(await getBotGuilds("bot-token")).toEqual([]);
	});

	test("reset seam drops the cached list so the next call refetches", async () => {
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);
		resetBotGuildsCacheForTests();
		expect(await getBotGuilds("bot-token")).toEqual(GUILDS);
		expect(fetchCalls).toBe(2);
	});
});
