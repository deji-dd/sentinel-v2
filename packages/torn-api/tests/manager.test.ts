import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
	apiKeys,
	db,
	eq,
	guildApiKeys,
	inArray,
	subversiveApiKeys,
	subversiveTargetFinderUsers,
} from "../../database";
import {
	clearGuildKeyPoolCache,
	clearSystemKeyPoolCache,
	getGuildKeyPool,
	getNextSystemKey,
	getPersonalKey,
	getSubversiveKeyPool,
	getSystemKeyPool,
	hashApiKey,
	isKeyUnavailable,
	KeyHealthManager,
	ManagedTornApiClient,
	subversiveKeyHealthManager,
	tornApi,
} from "../index";

describe("Torn API Manager - Key Pool Manager", () => {
	const TEST_USER_IDS = [2001, 2002, 3001];
	const keyHash1 = hashApiKey("sys_key_1", "pepper");
	const keyHash2 = hashApiKey("sys_key_2", "pepper");
	const keyHashPersonal = hashApiKey("personal_key_1", "pepper");

	let savedPersonalKeys: (typeof apiKeys.$inferSelect)[] = [];

	beforeEach(async () => {
		// The system key pool is memoised with a short TTL; these tests rewrite the
		// api_keys table directly, so drop the cache to read the seeded fixtures.
		clearSystemKeyPoolCache();
		savedPersonalKeys = await db.query.apiKeys.findMany({
			where: eq(apiKeys.keyType, "personal"),
		});
		await db.delete(apiKeys).where(eq(apiKeys.keyType, "personal"));
		await db.delete(apiKeys).where(inArray(apiKeys.userId, TEST_USER_IDS));
	});

	afterEach(async () => {
		await db.delete(apiKeys).where(inArray(apiKeys.userId, TEST_USER_IDS));
		if (savedPersonalKeys.length > 0) {
			await db.insert(apiKeys).values(savedPersonalKeys);
		}
	});

	test("fetches active system key pool from database", async () => {
		await db.insert(apiKeys).values([
			{
				userId: 2001,
				apiKeyEncrypted: "sys_key_1",
				apiKeyHash: keyHash1,
				keyType: "system",
				isValid: true,
			},
			{
				userId: 2002,
				apiKeyEncrypted: "sys_key_2",
				apiKeyHash: keyHash2,
				keyType: "system",
				isValid: true,
			},
		]);

		const pool = await getSystemKeyPool();
		expect(pool.length).toBeGreaterThanOrEqual(2);

		const key1 = pool.find((k) => k.userId === 2001);
		const key2 = pool.find((k) => k.userId === 2002);
		expect(key1?.apiKey).toBe("sys_key_1");
		expect(key2?.apiKey).toBe("sys_key_2");
	});

	test("fetches active personal key from database", async () => {
		await db.insert(apiKeys).values({
			userId: 3001,
			apiKeyEncrypted: "personal_key_1",
			apiKeyHash: keyHashPersonal,
			keyType: "personal",
			isValid: true,
		});

		const personalKey = await getPersonalKey();
		expect(personalKey).not.toBeNull();
		expect(personalKey?.userId).toBe(3001);
		expect(personalKey?.apiKey).toBe("personal_key_1");
		expect(personalKey?.keyType).toBe("personal");
	});

	// Regression: getPersonalKey was the one selector the unified
	// isKeyUnavailable conversion missed, so direct callers were handed
	// a code-13-cooled personal key that every pool selector skipped.
	test("does not hand out a temporarily disabled personal key", async () => {
		await db.insert(apiKeys).values({
			userId: 3001,
			apiKeyEncrypted: "personal_key_1",
			apiKeyHash: keyHashPersonal,
			keyType: "personal",
			isValid: true,
		});
		const savedEnvKey = process.env.TORN_API_KEY;
		delete process.env.TORN_API_KEY;
		tornApi.keyHealthManager.markTemporarilyDisabled("personal_key_1", 60_000);
		try {
			expect(await getPersonalKey()).toBeNull();

			// The env fallback is subject to the same check.
			process.env.TORN_API_KEY = "personal_key_1";
			expect(await getPersonalKey()).toBeNull();
			process.env.TORN_API_KEY = "env_personal_key";
			expect((await getPersonalKey())?.apiKey).toBe("env_personal_key");
		} finally {
			await tornApi.keyHealthManager.recordSuccessfulUse("personal_key_1");
			await tornApi.keyHealthManager.recordSuccessfulUse("env_personal_key");
			if (savedEnvKey === undefined) {
				delete process.env.TORN_API_KEY;
			} else {
				process.env.TORN_API_KEY = savedEnvKey;
			}
		}
	});

	test("excludes personal keys from getSystemKeyPool", async () => {
		await db.insert(apiKeys).values([
			{
				userId: 2001,
				apiKeyEncrypted: "sys_key_1",
				apiKeyHash: keyHash1,
				keyType: "system",
				isValid: true,
			},
			{
				userId: 3001,
				apiKeyEncrypted: "personal_key_1",
				apiKeyHash: keyHashPersonal,
				keyType: "personal",
				isValid: true,
			},
		]);

		const pool = await getSystemKeyPool();
		expect(pool.some((k) => k.userId === 2001)).toBe(true);
		expect(pool.some((k) => k.userId === 3001)).toBe(false);
	});
});

describe("KeyHealthManager - Temporary Invalidation", () => {
	const TEST_USER_IDS = [4001];
	const keyHash = hashApiKey("temp_key_1", "pepper");

	beforeEach(async () => {
		await db.delete(apiKeys).where(inArray(apiKeys.userId, TEST_USER_IDS));
		await db.insert(apiKeys).values({
			userId: 4001,
			apiKeyEncrypted: "temp_key_1",
			apiKeyHash: keyHash,
			keyType: "system",
			isValid: true,
		});
	});

	afterEach(async () => {
		await db.delete(apiKeys).where(inArray(apiKeys.userId, TEST_USER_IDS));
	});

	test("marks key as temporarily disabled in memory on Error Code 13 without touching SQLite", async () => {
		const manager = new KeyHealthManager("pepper", 100); // 100ms cooldown for test

		expect(manager.isKeyTemporarilyDisabled("temp_key_1")).toBe(false);

		await manager.handleInvalidKey("temp_key_1", 13);

		// Key should be in cooldown in memory
		expect(manager.isKeyTemporarilyDisabled("temp_key_1")).toBe(true);

		// SQLite database record MUST remain valid
		const dbKey = await db.query.apiKeys.findFirst({
			where: eq(apiKeys.apiKeyHash, keyHash),
		});
		expect(dbKey?.isValid).toBe(true);

		// Wait for cooldown to expire
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(manager.isKeyTemporarilyDisabled("temp_key_1")).toBe(false);
	});

	test("clears temporary disable on successful request", async () => {
		const manager = new KeyHealthManager("pepper", 10000);

		await manager.handleInvalidKey("temp_key_1", 13);
		expect(manager.isKeyTemporarilyDisabled("temp_key_1")).toBe(true);

		await manager.recordSuccessfulUse("temp_key_1");
		expect(manager.isKeyTemporarilyDisabled("temp_key_1")).toBe(false);
	});

	test("multiplies cooldown progressively on repeated temporary disable errors and resets on success", async () => {
		// Short base so the test can wait out each cooldown: progression is
		// counted per *distinct* failure, i.e. a new mark only escalates
		// after the previous cooldown has expired.
		const manager = new KeyHealthManager("pepper", 10);
		const sleep = (ms: number) =>
			new Promise((resolve) => setTimeout(resolve, ms));

		// Multipliers: [1, 2, 5, 15, 30, 60]
		const cd1 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd1).toBe(10);
		expect(manager.getTemporaryDisableCount("temp_key_prog")).toBe(1);

		await sleep(15);
		const cd2 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd2).toBe(20);
		expect(manager.getTemporaryDisableCount("temp_key_prog")).toBe(2);

		await sleep(25);
		const cd3 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd3).toBe(50);
		expect(manager.getTemporaryDisableCount("temp_key_prog")).toBe(3);

		await sleep(55);
		const cd4 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd4).toBe(150);

		await sleep(155);
		const cd5 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd5).toBe(300);

		await sleep(305);
		const cd6 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd6).toBe(600);

		await sleep(605);
		const cd7 = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cd7).toBe(600); // capped at max multiplier

		// Successful use clears the progression
		await manager.recordSuccessfulUse("temp_key_prog");
		expect(manager.getTemporaryDisableCount("temp_key_prog")).toBe(0);
		expect(manager.isKeyTemporarilyDisabled("temp_key_prog")).toBe(false);

		// Next failure starts at 1x again
		const cdAfterReset = manager.markTemporarilyDisabled("temp_key_prog");
		expect(cdAfterReset).toBe(10);
	});

	test("re-marking a key that is already cooling down is idempotent (shared-state double report)", async () => {
		const manager = new KeyHealthManager("pepper", 10_000);

		// First report (e.g. the managed client's onInvalidKey): count 1.
		await manager.handleInvalidKey("temp_key_double", 13);
		expect(manager.getTemporaryDisableCount("temp_key_double")).toBe(1);

		// Second report of the *same* failure (e.g. a pool catch re-marking
		// through the shared state) must not escalate to a second strike:
		// it returns the remaining cooldown and leaves the count at 1.
		const again = manager.markTemporarilyDisabled("temp_key_double");
		expect(again).toBeLessThanOrEqual(10_000);
		expect(again).toBeGreaterThan(0);
		expect(manager.getTemporaryDisableCount("temp_key_double")).toBe(1);

		await manager.handleInvalidKey("temp_key_double", 13);
		expect(manager.getTemporaryDisableCount("temp_key_double")).toBe(1);
	});

	test("a distinct failure after the dedupe window escalates even while still cooling down", async () => {
		const manager = new KeyHealthManager("pepper", 10_000);
		// First failure: count 1, 1x cooldown (10s).
		expect(manager.markTemporarilyDisabled("temp_key_distinct")).toBe(10_000);
		expect(manager.getTemporaryDisableCount("temp_key_distinct")).toBe(1);

		// Duplicate report inside the dedupe window: no escalation.
		manager.markTemporarilyDisabled("temp_key_distinct");
		expect(manager.getTemporaryDisableCount("temp_key_distinct")).toBe(1);

		// A distinct failure after the window (real 2s+ wait — no
		// Date.now spy: a leaked mock would poison later suites sharing
		// this process), still ~8s of cooldown remaining: escalates to
		// count 2 and *extends* — never shortens — to the new 2x term.
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const escalated = manager.markTemporarilyDisabled("temp_key_distinct");
		expect(manager.getTemporaryDisableCount("temp_key_distinct")).toBe(2);
		expect(escalated).toBe(20_000);
		expect(manager.isKeyTemporarilyDisabled("temp_key_distinct")).toBe(true);
	});
});

describe("KeyHealthManager - guild/subversive invalidation", () => {
	const GUILD_ID = "test-key-health-guild";
	const GUILD_RAW = "guild_key_1";
	const GUILD_RAW_2 = "guild_key_2";
	const SUBV_RAW = "subv_key_1";
	const SUBV_RAW_2 = "subv_key_2";
	const TF_RAW = "tf_key_1";
	const TF_TORN_ID = 8009;
	const HASHES = [GUILD_RAW, GUILD_RAW_2, SUBV_RAW, SUBV_RAW_2, TF_RAW].map(
		(k) => hashApiKey(k, "pepper"),
	);
	let origPepper: string | undefined;

	beforeEach(async () => {
		origPepper = process.env.API_KEY_HASH_PEPPER;
		process.env.API_KEY_HASH_PEPPER = "pepper";
		clearGuildKeyPoolCache(GUILD_ID);
		await db.delete(guildApiKeys).where(eq(guildApiKeys.guildId, GUILD_ID));
		await db
			.delete(subversiveApiKeys)
			.where(eq(subversiveApiKeys.guildId, GUILD_ID));
	});

	afterEach(async () => {
		for (const hash of HASHES) {
			await db.delete(guildApiKeys).where(eq(guildApiKeys.apiKeyHash, hash));
			await db
				.delete(subversiveApiKeys)
				.where(eq(subversiveApiKeys.apiKeyHash, hash));
			await db
				.delete(subversiveTargetFinderUsers)
				.where(eq(subversiveTargetFinderUsers.apiKeyHash, hash));
		}
		await tornApi.keyHealthManager.recordSuccessfulUse(GUILD_RAW);
		await tornApi.keyHealthManager.recordSuccessfulUse(SUBV_RAW);
		clearGuildKeyPoolCache(GUILD_ID);
		if (origPepper === undefined) {
			delete process.env.API_KEY_HASH_PEPPER;
		} else {
			process.env.API_KEY_HASH_PEPPER = origPepper;
		}
	});

	test("disables guildApiKeys rows after 3 code-2 failures", async () => {
		const hash = hashApiKey(GUILD_RAW, "pepper");
		await db.insert(guildApiKeys).values({
			guildId: GUILD_ID,
			tornId: 8001,
			tornName: "GuildDonor",
			apiKeyEncrypted: GUILD_RAW,
			apiKeyHash: hash,
			isValid: true,
		});

		const manager = new KeyHealthManager("pepper");
		await manager.handleInvalidKey(GUILD_RAW, 2);
		await manager.handleInvalidKey(GUILD_RAW, 2);

		const [before] = await db
			.select({ isValid: guildApiKeys.isValid })
			.from(guildApiKeys)
			.where(eq(guildApiKeys.apiKeyHash, hash));
		expect(before?.isValid).toBe(true);

		await manager.handleInvalidKey(GUILD_RAW, 2);

		const [after] = await db
			.select({ isValid: guildApiKeys.isValid })
			.from(guildApiKeys)
			.where(eq(guildApiKeys.apiKeyHash, hash));
		expect(after?.isValid).toBe(false);
	});

	// Persistent-disable thrash regression: the threshold strike reports
	// `true` only when a row actually updated, and the counter resets so
	// the next code-2 does not immediately re-run every table UPDATE
	// (and clear every pool cache) again.
	test("handleInvalidKey reports a real disable once, then resets the counter", async () => {
		const hash = hashApiKey(GUILD_RAW, "pepper");
		await db.insert(guildApiKeys).values({
			guildId: GUILD_ID,
			tornId: 8001,
			tornName: "GuildDonor",
			apiKeyEncrypted: GUILD_RAW,
			apiKeyHash: hash,
			isValid: true,
		});

		const manager = new KeyHealthManager("pepper");
		expect(await manager.handleInvalidKey(GUILD_RAW, 2)).toBe(false);
		expect(await manager.handleInvalidKey(GUILD_RAW, 2)).toBe(false);
		expect(await manager.handleInvalidKey(GUILD_RAW, 2)).toBe(true);

		const [after] = await db
			.select({ isValid: guildApiKeys.isValid })
			.from(guildApiKeys)
			.where(eq(guildApiKeys.apiKeyHash, hash));
		expect(after?.isValid).toBe(false);

		// Counter reset: a fourth code-2 is strike 1 of a fresh run, not
		// another persistent disable.
		expect(await manager.handleInvalidKey(GUILD_RAW, 2)).toBe(false);
		expect(manager.getInvalidCount(GUILD_RAW)).toBe(1);
	});

	test("handleInvalidKey returns false at threshold when no row matched", async () => {
		// Enrolled in no key table (e.g. an env-only key): nothing can be
		// disabled, so the "drop the memoised pools" signal must not fire.
		const orphan = "orphan_key_1";
		const manager = new KeyHealthManager("pepper");
		expect(await manager.handleInvalidKey(orphan, 2)).toBe(false);
		expect(await manager.handleInvalidKey(orphan, 2)).toBe(false);
		expect(await manager.handleInvalidKey(orphan, 2)).toBe(false);
		// The threshold was acted on: the counter restarted rather than
		// re-running the disable on every subsequent failure.
		expect(manager.getInvalidCount(orphan)).toBe(0);
	});

	test("disables subversiveApiKeys rows after 3 code-2 failures", async () => {
		const hash = hashApiKey(SUBV_RAW, "pepper");
		await db.insert(subversiveApiKeys).values({
			guildId: GUILD_ID,
			tornId: 8002,
			tornName: "SubversiveDonor",
			apiKeyEncrypted: SUBV_RAW,
			apiKeyHash: hash,
			isValid: true,
		});

		const manager = new KeyHealthManager("pepper");
		await manager.handleInvalidKey(SUBV_RAW, 2);
		await manager.handleInvalidKey(SUBV_RAW, 2);
		await manager.handleInvalidKey(SUBV_RAW, 2);

		const [after] = await db
			.select({ isValid: subversiveApiKeys.isValid })
			.from(subversiveApiKeys)
			.where(eq(subversiveApiKeys.apiKeyHash, hash));
		expect(after?.isValid).toBe(false);
	});

	// M6 regression: subversiveTargetFinderUsers is the sixth key source
	// (validity flag `isActive`, served via getSubversiveUserKeys) and
	// was missing from disableKey, leaving code-2 keys in rotation.
	test("disables subversiveTargetFinderUsers rows after 3 code-2 failures", async () => {
		const hash = hashApiKey(TF_RAW, "pepper");
		await db.insert(subversiveTargetFinderUsers).values({
			tornId: TF_TORN_ID,
			tornName: "TFDonor",
			apiKeyEncrypted: TF_RAW,
			apiKeyHash: hash,
			isActive: true,
		});

		const manager = new KeyHealthManager("pepper");
		await manager.handleInvalidKey(TF_RAW, 2);
		await manager.handleInvalidKey(TF_RAW, 2);
		await manager.handleInvalidKey(TF_RAW, 2);

		const [after] = await db
			.select({ isActive: subversiveTargetFinderUsers.isActive })
			.from(subversiveTargetFinderUsers)
			.where(eq(subversiveTargetFinderUsers.apiKeyHash, hash));
		expect(after?.isActive).toBe(false);
	});

	test("onInvalidKey clears the guild pool cache so a disabled key stops being handed out", async () => {
		const hash = hashApiKey(GUILD_RAW_2, "pepper");
		await db.insert(guildApiKeys).values({
			guildId: GUILD_ID,
			tornId: 8003,
			tornName: "GuildDonor2",
			apiKeyEncrypted: GUILD_RAW_2,
			apiKeyHash: hash,
			isValid: true,
		});

		// Prime the memoised guild pool with the (still valid) key.
		const primed = await getGuildKeyPool(GUILD_ID);
		expect(primed.map((k) => k.apiKey)).toContain(GUILD_RAW_2);

		const client = new ManagedTornApiClient({ pepper: "pepper" });
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({
						error: { code: 2, error: "Incorrect key" },
					}),
				)) as unknown as typeof fetch,
		);

		try {
			for (let i = 0; i < 3; i++) {
				await expect(
					client.get("/user", {
						apiKey: GUILD_RAW_2,
						userId: 8003,
						maxAttempts: 1,
					}),
				).rejects.toMatchObject({ code: 2 });
			}
		} finally {
			fetchSpy.mockRestore();
		}

		const [row] = await db
			.select({ isValid: guildApiKeys.isValid })
			.from(guildApiKeys)
			.where(eq(guildApiKeys.apiKeyHash, hash));
		expect(row?.isValid).toBe(false);

		// No manual cache clear: onInvalidKey must have invalidated the
		// guild pool (which also memoises subversive keys).
		const pool = await getGuildKeyPool(GUILD_ID);
		expect(pool.map((k) => k.apiKey)).not.toContain(GUILD_RAW_2);
	});

	test("free pool functions apply the temporary-disable health filter", async () => {
		await db.insert(guildApiKeys).values([
			{
				guildId: GUILD_ID,
				tornId: 8004,
				tornName: "GuildDonor",
				apiKeyEncrypted: GUILD_RAW,
				apiKeyHash: hashApiKey(GUILD_RAW, "pepper"),
				isValid: true,
			},
			{
				guildId: GUILD_ID,
				tornId: 8005,
				tornName: "GuildDonor2",
				apiKeyEncrypted: GUILD_RAW_2,
				apiKeyHash: hashApiKey(GUILD_RAW_2, "pepper"),
				isValid: true,
			},
		]);
		await db.insert(subversiveApiKeys).values([
			{
				guildId: GUILD_ID,
				tornId: 8006,
				tornName: "SubversiveDonor",
				apiKeyEncrypted: SUBV_RAW,
				apiKeyHash: hashApiKey(SUBV_RAW, "pepper"),
				isValid: true,
			},
			{
				guildId: GUILD_ID,
				tornId: 8007,
				tornName: "SubversiveDonor2",
				apiKeyEncrypted: SUBV_RAW_2,
				apiKeyHash: hashApiKey(SUBV_RAW_2, "pepper"),
				isValid: true,
			},
		]);

		// Prime the guild pool cache before the keys are temp-disabled, so
		// the cached-read filter path is exercised too.
		expect((await getGuildKeyPool(GUILD_ID)).map((k) => k.apiKey)).toContain(
			GUILD_RAW,
		);

		tornApi.keyHealthManager.markTemporarilyDisabled(GUILD_RAW, 60_000);
		tornApi.keyHealthManager.markTemporarilyDisabled(SUBV_RAW, 60_000);

		const guildPool = (await getGuildKeyPool(GUILD_ID)).map((k) => k.apiKey);
		expect(guildPool).not.toContain(GUILD_RAW);
		expect(guildPool).toContain(GUILD_RAW_2);

		const subversivePool = (await getSubversiveKeyPool(GUILD_ID)).map(
			(k) => k.apiKey,
		);
		expect(subversivePool).not.toContain(SUBV_RAW);
		expect(subversivePool).toContain(SUBV_RAW_2);
	});

	// B1 regression: the managed client and the Subversive pool used to
	// own separate cooldown maps, so a key temp-disabled via one path
	// was still handed out by the other's selectors.
	test("temporary disables are visible across managers (shared state)", async () => {
		tornApi.keyHealthManager.markTemporarilyDisabled(SUBV_RAW, 60_000);
		try {
			expect(isKeyUnavailable(SUBV_RAW)).toBe(true);
			expect(
				subversiveKeyHealthManager.isKeyTemporarilyDisabled(SUBV_RAW),
			).toBe(true);
		} finally {
			await subversiveKeyHealthManager.recordSuccessfulUse(SUBV_RAW);
		}
		expect(isKeyUnavailable(SUBV_RAW)).toBe(false);
		expect(tornApi.keyHealthManager.isKeyTemporarilyDisabled(SUBV_RAW)).toBe(
			false,
		);
	});
});

describe("ManagedTornApiClient - System Key Failover", () => {
	const TEST_USER_IDS = [5001, 5002];
	const keyHash1 = hashApiKey("failover_key_1", "pepper");
	const keyHash2 = hashApiKey("failover_key_2", "pepper");
	let savedSystemKeys: (typeof apiKeys.$inferSelect)[] = [];

	beforeEach(async () => {
		// Tests rewrite the system key set directly in the DB; drop the memoised
		// pool so key resolution reads these fixtures.
		clearSystemKeyPoolCache();
		savedSystemKeys = await db.query.apiKeys.findMany({
			where: eq(apiKeys.keyType, "system"),
		});
		await db.delete(apiKeys).where(eq(apiKeys.keyType, "system"));
		await db.insert(apiKeys).values([
			{
				userId: 5001,
				apiKeyEncrypted: "failover_key_1",
				apiKeyHash: keyHash1,
				keyType: "system",
				isValid: true,
			},
			{
				userId: 5002,
				apiKeyEncrypted: "failover_key_2",
				apiKeyHash: keyHash2,
				keyType: "system",
				isValid: true,
			},
		]);
	});

	afterEach(async () => {
		await db.delete(apiKeys).where(inArray(apiKeys.userId, TEST_USER_IDS));
		if (savedSystemKeys.length > 0) {
			await db.insert(apiKeys).values(savedSystemKeys);
		}
	});

	test("automatically fails over to next system key when encountering error code 13", async () => {
		const client = new ManagedTornApiClient({
			pepper: "pepper",
			tempCooldownMs: 5000,
		});

		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			url: string | URL,
		) => {
			const parsed = new URL(url.toString());
			const key = parsed.searchParams.get("key");
			if (key === "failover_key_1") {
				return new Response(
					JSON.stringify({
						error: { code: 13, error: "Key temporarily disabled" },
					}),
				);
			}
			return new Response(JSON.stringify({ success: true, keyUsed: key }));
		}) as unknown as typeof fetch);

		const result = (await client.get("/user")) as {
			success: boolean;
			keyUsed: string;
		};
		expect(result.success).toBe(true);
		expect(result.keyUsed).toBe("failover_key_2");

		// failover_key_1 should now be temporarily disabled in client's health manager
		expect(
			client.keyHealthManager.isKeyTemporarilyDisabled("failover_key_1"),
		).toBe(true);

		fetchSpy.mockRestore();
	});

	// B1 regression: the free getNextSystemKey used to ignore temporary
	// disables entirely (and, with separate maps, could not see disables
	// marked via the Subversive pool at all).
	test("free getNextSystemKey skips a key temp-disabled via the subversive manager", async () => {
		subversiveKeyHealthManager.markTemporarilyDisabled(
			"failover_key_1",
			60_000,
		);
		try {
			expect(isKeyUnavailable("failover_key_1")).toBe(true);
			const key = await getNextSystemKey();
			expect(key.apiKey).toBe("failover_key_2");
		} finally {
			await subversiveKeyHealthManager.recordSuccessfulUse("failover_key_1");
		}
	});
});

describe("ManagedTornApiClient - rate-limit instrumentation", () => {
	test("forwards upstream code 5 to the limiter stats under the user id", async () => {
		const client = new ManagedTornApiClient({ pepper: "pepper" });

		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(
					JSON.stringify({ error: { code: 5, error: "Too many requests" } }),
					{ status: 429 },
				)) as unknown as typeof fetch,
		);

		try {
			// Short key (<= 16 chars) is used raw, so no decryption/DB involved.
			await expect(
				client.get("/user", {
					apiKey: "rawkey1234567",
					userId: 6001,
					maxAttempts: 1,
				}),
			).rejects.toMatchObject({ code: 5 });
		} finally {
			fetchSpy.mockRestore();
		}

		const stats = client.getRateLimitStats();
		expect(stats.label).toBe("tornApi");
		expect(stats.pid).toBe(process.pid);
		expect(stats.totals.breaches).toBe(1);
		// The manager's own limiter admitted this request (localCount 1 of
		// 50), attributed to the owning user id — not the raw API key.
		const user = stats.users["user ..."];
		expect(user?.breaches).toBe(1);
		expect(user?.requests).toBe(1);
		expect(user?.lastBreachLocalCount).toBe(1);
		expect(stats.users["rawkey1234567"]).toBeUndefined();
	});

	// A caller's deadline signal must stop a managed request before it
	// fetches (and must not be swallowed as a key-failover retry).
	test("an already-aborted caller signal cancels a specific-key request", async () => {
		const client = new ManagedTornApiClient({ pepper: "pepper" });
		const controller = new AbortController();
		const reason = new Error("job deadline exceeded");
		controller.abort(reason);

		await expect(
			client.get("/user", {
				apiKey: "1234567890abcdef",
				userId: 2001,
				signal: controller.signal,
			}),
		).rejects.toBe(reason);
	});

	test("exposes zeroed stats before any request", () => {
		const client = new ManagedTornApiClient({
			pepper: "pepper",
			rateLimitLabel: "custom-label",
		});
		const stats = client.getRateLimitStats();
		expect(stats.label).toBe("custom-label");
		expect(stats.totals).toEqual({
			requests: 0,
			waits: 0,
			totalWaitMs: 0,
			maxWaitMs: 0,
			breaches: 0,
		});
	});
});
