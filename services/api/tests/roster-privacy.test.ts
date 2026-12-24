import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { app } from "../src/app";
import { anonymousRosterId } from "../src/lib/roster-privacy";
import {
	type ElimsCachedUser,
	formatElimsUsers,
	shouldBypassElimsUsersCache,
} from "../src/routes/v2/elims";

/**
 * Audit M6: public roster endpoints returned Discord ids/names and allowed
 * anonymous `?fresh=true` cache-bypass amplification. Anonymous callers now
 * get a redacted roster and cannot force a fresh Discord member crawl.
 */
const RAW_USERS: ElimsCachedUser[] = [
	{
		id: 1001,
		name: "Torn Player",
		tornId: 1001,
		tornName: "Torn Player",
		discordId: "123456789012345678",
		discordName: "discord_user_one",
	},
	{
		id: "987654321098765432",
		name: "Discord Only",
		tornId: null,
		tornName: null,
		discordId: "987654321098765432",
		discordName: "discord_user_two",
	},
];

describe("anonymous roster redaction", () => {
	const previousEncryptionKey = process.env.ENCRYPTION_KEY;

	beforeAll(() => {
		process.env.ENCRYPTION_KEY = "roster-privacy-test-master-key-0123456789";
	});

	afterAll(() => {
		if (previousEncryptionKey === undefined) {
			delete process.env.ENCRYPTION_KEY;
		} else {
			process.env.ENCRYPTION_KEY = previousEncryptionKey;
		}
	});

	it("omits Discord ids and names for anonymous callers", () => {
		const rows = formatElimsUsers(RAW_USERS, { authenticated: false });
		const serialized = JSON.stringify(rows);

		for (const secret of [
			"123456789012345678",
			"987654321098765432",
			"discord_user_one",
			"discord_user_two",
		]) {
			expect(serialized).not.toContain(secret);
		}
		expect(rows.length).toBe(2);
		expect(rows[0]).toEqual({
			id: 1001,
			name: "Torn Player",
			tornId: 1001,
			tornName: "Torn Player",
		});
		expect(rows[1]?.id).toMatch(/^anon_[a-f0-9]{16}$/);
		expect(Object.keys(rows[1] ?? {}).sort()).toEqual([
			"id",
			"name",
			"tornId",
			"tornName",
		]);
	});

	it("keeps the strict shape but never leaks a Discord id as the id", () => {
		const rows = formatElimsUsers(RAW_USERS, {
			authenticated: false,
			isStrict: true,
		});
		expect(rows[0]).toEqual({ id: 1001, name: "Torn Player" });
		expect(rows[1]?.id).toMatch(/^anon_[a-f0-9]{16}$/);
		expect(JSON.stringify(rows)).not.toContain("987654321098765432");
		expect(Object.keys(rows[1] ?? {}).sort()).toEqual(["id", "name"]);
	});

	it("returns opaque ids for anonymous type=discord and no Discord fields for type=torn", () => {
		const discordRows = formatElimsUsers(RAW_USERS, {
			authenticated: false,
			type: "discord",
		});
		expect(discordRows.length).toBe(2);
		expect(discordRows[0]?.id).toMatch(/^anon_/);
		expect(discordRows[1]?.id).toMatch(/^anon_/);
		expect(discordRows[0]?.id).not.toBe("123456789012345678");
		expect(discordRows[1]?.id).not.toBe("987654321098765432");
		expect(JSON.stringify(discordRows)).not.toContain("discordId");
		expect(JSON.stringify(discordRows)).not.toContain("discordName");

		const tornRows = formatElimsUsers(RAW_USERS, {
			authenticated: false,
			type: "torn",
		});
		expect(tornRows).toEqual([
			{ id: 1001, name: "Torn Player", tornId: 1001, tornName: "Torn Player" },
		]);
	});

	it("keeps the legacy full shape for authenticated callers", () => {
		const rows = formatElimsUsers(RAW_USERS, { authenticated: true });
		expect(rows).toEqual(RAW_USERS);

		const discordRows = formatElimsUsers(RAW_USERS, {
			authenticated: true,
			type: "discord",
		});
		expect(discordRows[0]).toMatchObject({
			id: "123456789012345678",
			discordId: "123456789012345678",
			discordName: "discord_user_one",
		});
	});

	it("derives deterministic, non-reversible anonymous ids", () => {
		const a = anonymousRosterId("123456789012345678");
		const b = anonymousRosterId("123456789012345678");
		const c = anonymousRosterId("987654321098765432");
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(a).toMatch(/^anon_[a-f0-9]{16}$/);
		expect(a).not.toContain("123456789012345678");
	});
});

describe("anonymous fresh=true amplification guard", () => {
	it("only lets authenticated callers bypass the 60s memo", () => {
		const user = {
			id: 1,
			discordId: "1",
			tornId: 1,
			username: "member",
			avatar: null,
			role: "user",
		};

		expect(shouldBypassElimsUsersCache({ fresh: "true" }, null)).toBe(false);
		expect(shouldBypassElimsUsersCache({ fresh: "true" }, user)).toBe(true);
		expect(shouldBypassElimsUsersCache({ fresh: "false" }, user)).toBe(false);
		expect(shouldBypassElimsUsersCache({}, user)).toBe(false);
	});

	it("serves anonymous ?fresh=true requests as a normal 200 redacted roster", async () => {
		const res = await app.handle(
			new Request("http://localhost/v2/elims/users?fresh=true"),
		);
		expect(res.status).toBe(200);
		const rows = (await res.json()) as Array<Record<string, unknown>>;
		expect(Array.isArray(rows)).toBe(true);
		for (const row of rows) {
			expect(Object.keys(row)).not.toContain("discordId");
			expect(Object.keys(row)).not.toContain("discordName");
		}
	});
});
