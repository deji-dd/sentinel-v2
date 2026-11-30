import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
	spyOn,
} from "bun:test";

import * as databaseModule from "@sentinel/database";
import { and, db, eq, guildApiKeys, mercMasterKeys } from "@sentinel/database";
import { type ManagedApiKey, TornError } from "@sentinel/torn-api";

import {
	clearFamilyMasterKeyCache,
	getFamilyMasterApiKeys,
	reportAttackKeyFailure,
} from "../src/lib/family-master-keys";
import * as subversiveKeyPool from "../src/workers/subversive/subversive-key-pool";

const GUILD_ID = "guild-merc-failover-test";
const OWNER_KEY_ID = "test-master-key-owner";
const OWNER_KEY = "ownerkey00000001";
const POOL_2013 = "poolkey2013000001";
const POOL_2013_ALT = "poolkey2013000002";
const POOL_27312 = "poolkey273120000";
const POOL_PUBLIC = "poolpublic000001";

const ownerFaction: Record<string, number> = {
	[OWNER_KEY]: 2013,
	[POOL_2013]: 2013,
	[POOL_2013_ALT]: 2013,
	[POOL_27312]: 27312,
	[POOL_PUBLIC]: 2013,
};

function makePoolKey(apiKey: string, userId: number): ManagedApiKey {
	return { apiKey, userId, keyType: "custom" };
}

let fetchSpy: ReturnType<typeof spyOn>;
let getMercGuildIdSpy: ReturnType<typeof spyOn>;
let getSubversiveUserKeysSpy: ReturnType<typeof spyOn>;
let markDisabledSpy: ReturnType<typeof spyOn>;
let ownerAttacksOk: boolean;
let poolCandidates: ManagedApiKey[];
let previousEncryptionKey: string | undefined;

beforeEach(async () => {
	previousEncryptionKey = process.env.ENCRYPTION_KEY;
	process.env.ENCRYPTION_KEY = "test-encryption-key-for-failover-suite-32";

	ownerAttacksOk = true;
	poolCandidates = [];

	await db
		.insert(guildApiKeys)
		.values({
			id: OWNER_KEY_ID,
			guildId: GUILD_ID,
			tornId: 1001,
			tornName: "Owner",
			apiKeyEncrypted: OWNER_KEY,
			apiKeyHash: "test-owner-key-hash",
			isValid: true,
			invalidCount: 0,
		})
		.onConflictDoUpdate({
			target: guildApiKeys.id,
			set: { apiKeyEncrypted: OWNER_KEY, isValid: true },
		});

	await db
		.insert(mercMasterKeys)
		.values({
			guildId: GUILD_ID,
			factionId: 2013,
			keyId: OWNER_KEY_ID,
			factionName: "Subversive Alliance",
			tornId: 1001,
			tornName: "Owner",
		})
		.onConflictDoUpdate({
			target: [mercMasterKeys.guildId, mercMasterKeys.factionId],
			set: { keyId: OWNER_KEY_ID, tornId: 1001, tornName: "Owner" },
		});

	getMercGuildIdSpy = spyOn(databaseModule, "getMercGuildId").mockResolvedValue(
		GUILD_ID,
	);
	getSubversiveUserKeysSpy = spyOn(
		subversiveKeyPool,
		"getSubversiveUserKeys",
	).mockImplementation(async () => poolCandidates);
	markDisabledSpy = spyOn(subversiveKeyPool, "markSubversiveKeyDisabled");

	fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
		input: string | URL | Request,
	) => {
		const url = new URL(String(input));
		const key = url.searchParams.get("key") ?? "";
		const respond = (body: unknown) =>
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});

		if (url.pathname === "/user/" || url.pathname === "/user") {
			return respond({
				player_id: Number(key.slice(-4)) || 1001,
				name: "Owner",
				faction: {
					faction_id: ownerFaction[key] ?? null,
					faction_name: "Subversive Alliance",
				},
			});
		}

		if (url.pathname === "/v2/faction/attacks") {
			if (key === OWNER_KEY && !ownerAttacksOk) {
				return respond({ error: { code: 13, error: "No faction access" } });
			}
			if (key === POOL_PUBLIC) {
				return respond({ error: { code: 13, error: "Public key" } });
			}
			return respond({ attacks: [] });
		}

		return respond({});
	}) as unknown as typeof fetch);

	clearFamilyMasterKeyCache();
});

afterEach(async () => {
	fetchSpy?.mockRestore();
	getMercGuildIdSpy?.mockRestore();
	getSubversiveUserKeysSpy?.mockRestore();
	markDisabledSpy?.mockRestore();

	await db
		.delete(mercMasterKeys)
		.where(
			and(
				eq(mercMasterKeys.guildId, GUILD_ID),
				eq(mercMasterKeys.factionId, 2013),
			),
		);
	await db.delete(guildApiKeys).where(eq(guildApiKeys.id, OWNER_KEY_ID));

	if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
	else process.env.ENCRYPTION_KEY = previousEncryptionKey;

	setSystemTime();
	clearFamilyMasterKeyCache();
});

describe("Subversive pool failover for faction attack logs", () => {
	it("uses the registered key without touching the pool when it works", async () => {
		const keys = await getFamilyMasterApiKeys();

		expect(keys.length).toBe(1);
		expect(keys[0]?.factionId).toBe(2013);
		expect(keys[0]?.apiKey).toBe(OWNER_KEY);
		expect(getSubversiveUserKeysSpy).not.toHaveBeenCalled();
	});

	it("swaps in a capable 2013 pool key after the registered key fails", async () => {
		ownerAttacksOk = false;
		poolCandidates = [
			makePoolKey(POOL_27312, 2003),
			makePoolKey(POOL_PUBLIC, 2004),
			makePoolKey(POOL_2013, 2001),
		];

		const initial = await getFamilyMasterApiKeys();
		const ownerKey = initial[0];
		expect(ownerKey?.apiKey).toBe(OWNER_KEY);

		reportAttackKeyFailure(
			2013,
			ownerKey!,
			new TornError(13, "No faction access"),
		);

		const healed = await getFamilyMasterApiKeys();
		expect(healed.length).toBe(1);
		expect(healed[0]?.factionId).toBe(2013);
		expect(healed[0]?.apiKey).toBe(POOL_2013);
		expect(healed[0]?.tornId).toBe(2001);
	});

	it("disables a pool key that fails while in use and finds another", async () => {
		ownerAttacksOk = false;
		poolCandidates = [makePoolKey(POOL_2013, 2001)];

		const ownerKey = (await getFamilyMasterApiKeys())[0]!;
		reportAttackKeyFailure(2013, ownerKey, new TornError(13, "gone"));

		const first = (await getFamilyMasterApiKeys())[0]!;
		expect(first.apiKey).toBe(POOL_2013);

		reportAttackKeyFailure(2013, first, new TornError(13, "left faction"));
		expect(markDisabledSpy).toHaveBeenCalledWith(POOL_2013, 13);

		poolCandidates = [makePoolKey(POOL_2013_ALT, 2002)];
		const second = await getFamilyMasterApiKeys();
		expect(second[0]?.apiKey).toBe(POOL_2013_ALT);
	});

	it("returns to the registered key after the pool-key window expires", async () => {
		ownerAttacksOk = false;
		poolCandidates = [makePoolKey(POOL_2013, 2001)];

		const ownerKey = (await getFamilyMasterApiKeys())[0]!;
		reportAttackKeyFailure(2013, ownerKey, new TornError(13, "gone"));
		expect((await getFamilyMasterApiKeys())[0]?.apiKey).toBe(POOL_2013);

		// The owner rejoins faction 2013.
		ownerAttacksOk = true;
		setSystemTime(Date.now() + 6 * 60_000);

		expect((await getFamilyMasterApiKeys())[0]?.apiKey).toBe(OWNER_KEY);
	});

	it("ignores transient errors and keeps the cached key", async () => {
		const ownerKey = (await getFamilyMasterApiKeys())[0]!;
		reportAttackKeyFailure(2013, ownerKey, new Error("network blip"));

		expect((await getFamilyMasterApiKeys())[0]?.apiKey).toBe(OWNER_KEY);
		expect(getSubversiveUserKeysSpy).not.toHaveBeenCalled();
	});
});
