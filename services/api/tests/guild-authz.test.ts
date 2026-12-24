import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import {
	and,
	db,
	eq,
	factionRoleMappings,
	guildConfigs,
	guildMonitoredFactions,
	inArray,
	reactionRoleMappings,
	reactionRoleMessages,
} from "@sentinel/database";

import { app } from "../src/app";
import {
	cleanupTestSessions,
	createTestSession,
	type TestSession,
} from "./helpers/test-session";

/**
 * Authorization regressions for audit H1: the guild-scoped handlers that were
 * missed by the original `verifyGuildAdmin` pass.
 *
 * Every route below must reject an anonymous caller (401) and an authenticated
 * non-admin (403), and by-id mutations must not cross guild boundaries even
 * for a Sentinel admin (404, row untouched).
 */

const GUILD_A = "990000000000000001";
const GUILD_B = "990000000000000002";
const OTHER_FACTION_ID = 987654;

interface RequestOptions {
	/** Override the Origin header; `null` omits it even for cookie mutations. */
	origin?: string | null;
}

function request(
	cookie: string | undefined,
	method: string,
	path: string,
	body?: unknown,
	options?: RequestOptions,
): Promise<Response> {
	const headers: Record<string, string> = {};
	if (cookie) headers.cookie = cookie;
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const isMutation = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
	if (options && "origin" in options) {
		if (options.origin !== null && options.origin !== undefined) {
			headers.origin = options.origin;
		}
	} else if (cookie && isMutation) {
		// Browsers send Origin on same-origin mutations; mirror that for the
		// happy-path tests (the CSRF tests below omit/forge it explicitly).
		headers.origin = "http://localhost";
	}
	return app.handle(
		new Request(`http://localhost${path}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
}

async function cleanupGuildRows(): Promise<void> {
	const messageIds = (
		await db
			.select({ id: reactionRoleMessages.id })
			.from(reactionRoleMessages)
			.where(inArray(reactionRoleMessages.guildId, [GUILD_A, GUILD_B]))
	).map((row) => row.id);

	if (messageIds.length > 0) {
		await db
			.delete(reactionRoleMappings)
			.where(inArray(reactionRoleMappings.messageId, messageIds));
	}
	await db
		.delete(reactionRoleMessages)
		.where(inArray(reactionRoleMessages.guildId, [GUILD_A, GUILD_B]));
	await db
		.delete(factionRoleMappings)
		.where(inArray(factionRoleMappings.guildId, [GUILD_A, GUILD_B]));
	await db
		.delete(guildMonitoredFactions)
		.where(inArray(guildMonitoredFactions.guildId, [GUILD_A, GUILD_B]));
	await db
		.delete(guildConfigs)
		.where(inArray(guildConfigs.guildId, [GUILD_A, GUILD_B]));
}

describe("Elysia API Server - Guild admin authorization", () => {
	let adminSession: TestSession;
	let userSession: TestSession;

	let fixtureMappingId: string;
	let fixtureMonitorId: string;
	let fixtureMessageId: string;

	beforeAll(async () => {
		adminSession = await createTestSession("guild_authz_admin", "admin");
		userSession = await createTestSession("guild_authz_user", "user");

		await cleanupGuildRows();

		await db
			.insert(guildConfigs)
			.values([{ guildId: GUILD_A }, { guildId: GUILD_B }]);

		fixtureMappingId = crypto.randomUUID();
		await db.insert(factionRoleMappings).values({
			id: fixtureMappingId,
			guildId: GUILD_A,
			factionId: 101,
			factionName: "Alpha",
			memberRoleIds: ["member-role"],
			leaderRoleIds: ["leader-role"],
		});

		fixtureMonitorId = crypto.randomUUID();
		await db.insert(guildMonitoredFactions).values({
			id: fixtureMonitorId,
			guildId: GUILD_A,
			factionId: 102,
			factionName: "Beta",
		});

		fixtureMessageId = crypto.randomUUID();
		await db.insert(reactionRoleMessages).values({
			id: fixtureMessageId,
			guildId: GUILD_A,
			title: "Fixture menu",
			channelId: "123456789012345678",
		});
		await db.insert(reactionRoleMappings).values({
			id: crypto.randomUUID(),
			messageId: fixtureMessageId,
			emoji: "🔥",
			roleId: "fixture-role",
		});
	});

	afterAll(async () => {
		await cleanupGuildRows();
		await cleanupTestSessions([adminSession, userSession]);
	});

	/**
	 * The previously-unprotected routes, with valid request bodies so schema
	 * validation cannot mask a missing auth guard.
	 */
	function restrictedRoutes() {
		return [
			{
				label: "GET verification-logs",
				method: "GET",
				path: `/v2/guilds/${GUILD_A}/verification-logs`,
			},
			{
				label: "GET faction lookup",
				method: "GET",
				path: `/v2/guilds/${GUILD_A}/factions/101`,
			},
			{
				label: "POST faction mapping",
				method: "POST",
				path: `/v2/guilds/${GUILD_A}/faction-mappings`,
				body: {
					factionId: 201,
					memberRoleIds: ["m"],
					leaderRoleIds: ["l"],
				},
			},
			{
				label: "PUT faction mapping",
				method: "PUT",
				path: `/v2/guilds/${GUILD_A}/faction-mappings/${fixtureMappingId}`,
				body: {
					factionId: 101,
					memberRoleIds: ["m2"],
					leaderRoleIds: ["l2"],
				},
			},
			{
				label: "DELETE faction mapping",
				method: "DELETE",
				path: `/v2/guilds/${GUILD_A}/faction-mappings/${fixtureMappingId}`,
			},
			{
				label: "GET monitoring",
				method: "GET",
				path: `/v2/guilds/${GUILD_A}/monitoring`,
			},
			{
				label: "POST monitoring",
				method: "POST",
				path: `/v2/guilds/${GUILD_A}/monitoring`,
				body: { factionId: 202 },
			},
			{
				label: "PATCH monitoring",
				method: "PATCH",
				path: `/v2/guilds/${GUILD_A}/monitoring/${fixtureMonitorId}`,
				body: { revivesEnabled: false },
			},
			{
				label: "DELETE monitoring",
				method: "DELETE",
				path: `/v2/guilds/${GUILD_A}/monitoring/${fixtureMonitorId}`,
			},
			{
				label: "GET territories",
				method: "GET",
				path: `/v2/guilds/${GUILD_A}/territories`,
			},
			{
				label: "GET reaction-roles",
				method: "GET",
				path: `/v2/guilds/${GUILD_A}/reaction-roles`,
			},
			{
				label: "POST reaction-roles",
				method: "POST",
				path: `/v2/guilds/${GUILD_A}/reaction-roles`,
				body: {
					title: "Test menu",
					channelId: "123456789012345678",
					mappings: [{ emoji: "⚔️", roleId: "role-1" }],
				},
			},
			{
				label: "PUT reaction-roles",
				method: "PUT",
				path: `/v2/guilds/${GUILD_A}/reaction-roles/${fixtureMessageId}`,
				body: { title: "Hijacked" },
			},
			{
				label: "DELETE reaction-roles",
				method: "DELETE",
				path: `/v2/guilds/${GUILD_A}/reaction-roles/${fixtureMessageId}`,
			},
		];
	}

	it("rejects unauthenticated requests to every previously-unprotected guild route with 401", async () => {
		for (const route of restrictedRoutes()) {
			const response = await request(
				undefined,
				route.method,
				route.path,
				route.body,
			);
			expect(`${route.label}: ${response.status}`).toBe(`${route.label}: 401`);
		}
	});

	it("rejects authenticated non-admin requests to every previously-unprotected guild route with 403", async () => {
		for (const route of restrictedRoutes()) {
			const response = await request(
				userSession.cookie,
				route.method,
				route.path,
				route.body,
			);
			expect(`${route.label}: ${response.status}`).toBe(`${route.label}: 403`);
		}
	});

	it("leaves fixtures untouched after the rejected requests", async () => {
		const [mapping] = await db
			.select()
			.from(factionRoleMappings)
			.where(eq(factionRoleMappings.id, fixtureMappingId));
		expect(mapping?.factionName).toBe("Alpha");

		const [monitor] = await db
			.select()
			.from(guildMonitoredFactions)
			.where(eq(guildMonitoredFactions.id, fixtureMonitorId));
		expect(monitor?.factionName).toBe("Beta");
		expect(monitor?.revivesEnabled).toBe(true);

		const [message] = await db
			.select()
			.from(reactionRoleMessages)
			.where(eq(reactionRoleMessages.id, fixtureMessageId));
		expect(message?.title).toBe("Fixture menu");
	});

	it("allows an admin to read verification logs, monitoring, territories and reaction roles", async () => {
		const logs = await request(
			adminSession.cookie,
			"GET",
			`/v2/guilds/${GUILD_A}/verification-logs`,
		);
		expect(logs.status).toBe(200);
		expect(
			Array.isArray(((await logs.json()) as { logs: unknown[] }).logs),
		).toBe(true);

		const monitoring = await request(
			adminSession.cookie,
			"GET",
			`/v2/guilds/${GUILD_A}/monitoring`,
		);
		expect(monitoring.status).toBe(200);
		const monitored = (
			(await monitoring.json()) as { monitored: Array<{ id: string }> }
		).monitored;
		expect(monitored.some((row) => row.id === fixtureMonitorId)).toBe(true);

		const territories = await request(
			adminSession.cookie,
			"GET",
			`/v2/guilds/${GUILD_A}/territories`,
		);
		expect(territories.status).toBe(200);
		expect(
			Array.isArray(
				((await territories.json()) as { territories: unknown[] }).territories,
			),
		).toBe(true);

		const reactionRoles = await request(
			adminSession.cookie,
			"GET",
			`/v2/guilds/${GUILD_A}/reaction-roles`,
		);
		expect(reactionRoles.status).toBe(200);
		const messages = (
			(await reactionRoles.json()) as {
				messages: Array<{ id: string; mappings: unknown[] }>;
			}
		).messages;
		expect(
			messages.some(
				(row) => row.id === fixtureMessageId && row.mappings.length === 1,
			),
		).toBe(true);
	});

	it("lets an admin reach the faction lookup handler (invalid id is 400, not 401/403)", async () => {
		const response = await request(
			adminSession.cookie,
			"GET",
			`/v2/guilds/${GUILD_A}/factions/not-a-number`,
		);
		expect(response.status).toBe(400);
	});

	it("lets an admin create, update and delete a faction mapping in their guild", async () => {
		const created = await request(
			adminSession.cookie,
			"POST",
			`/v2/guilds/${GUILD_A}/faction-mappings`,
			{
				factionId: OTHER_FACTION_ID,
				factionName: "Other",
				memberRoleIds: ["m"],
				leaderRoleIds: ["l"],
			},
		);
		expect(created.status).toBe(200);
		const createdId = ((await created.json()) as { mapping: { id: string } })
			.mapping.id;
		expect(typeof createdId).toBe("string");

		const updated = await request(
			adminSession.cookie,
			"PUT",
			`/v2/guilds/${GUILD_A}/faction-mappings/${createdId}`,
			{
				factionName: "Renamed",
				memberRoleIds: ["m2"],
				leaderRoleIds: ["l2"],
			},
		);
		expect(updated.status).toBe(200);
		expect(
			((await updated.json()) as { mapping: { factionName: string } }).mapping
				.factionName,
		).toBe("Renamed");

		const deleted = await request(
			adminSession.cookie,
			"DELETE",
			`/v2/guilds/${GUILD_A}/faction-mappings/${createdId}`,
		);
		expect(deleted.status).toBe(200);

		const [gone] = await db
			.select()
			.from(factionRoleMappings)
			.where(eq(factionRoleMappings.id, createdId));
		expect(gone).toBeUndefined();
	});

	it("scopes faction-mapping UPDATE/DELETE to the guild in the URL (cross-guild IDOR)", async () => {
		const wrongGuildUpdate = await request(
			adminSession.cookie,
			"PUT",
			`/v2/guilds/${GUILD_B}/faction-mappings/${fixtureMappingId}`,
			{
				factionId: 101,
				factionName: "Hijacked",
				memberRoleIds: ["evil"],
				leaderRoleIds: ["evil"],
			},
		);
		expect(wrongGuildUpdate.status).toBe(404);

		const wrongGuildDelete = await request(
			adminSession.cookie,
			"DELETE",
			`/v2/guilds/${GUILD_B}/faction-mappings/${fixtureMappingId}`,
		);
		expect(wrongGuildDelete.status).toBe(404);

		const [mapping] = await db
			.select()
			.from(factionRoleMappings)
			.where(eq(factionRoleMappings.id, fixtureMappingId));
		expect(mapping).toBeDefined();
		expect(mapping?.factionName).toBe("Alpha");
		expect(mapping?.memberRoleIds).toEqual(["member-role"]);
	});

	it("allows an admin to create, update and delete reaction roles in their guild", async () => {
		const created = await request(
			adminSession.cookie,
			"POST",
			`/v2/guilds/${GUILD_A}/reaction-roles`,
			{
				title: "Created menu",
				channelId: "123456789012345678",
				mappings: [{ emoji: "⚔️", roleId: "role-1" }],
			},
		);
		expect(created.status).toBe(200);
		const createdId = ((await created.json()) as { message: { id: string } })
			.message.id;

		const updated = await request(
			adminSession.cookie,
			"PUT",
			`/v2/guilds/${GUILD_A}/reaction-roles/${createdId}`,
			{ title: "Renamed menu" },
		);
		expect(updated.status).toBe(200);
		expect(
			((await updated.json()) as { message: { title: string } }).message.title,
		).toBe("Renamed menu");

		const deleted = await request(
			adminSession.cookie,
			"DELETE",
			`/v2/guilds/${GUILD_A}/reaction-roles/${createdId}`,
		);
		expect(deleted.status).toBe(200);

		const [gone] = await db
			.select()
			.from(reactionRoleMessages)
			.where(eq(reactionRoleMessages.id, createdId));
		expect(gone).toBeUndefined();
	});

	it("scopes reaction-role UPDATE/DELETE to the guild in the URL (cross-guild IDOR)", async () => {
		const wrongGuildUpdate = await request(
			adminSession.cookie,
			"PUT",
			`/v2/guilds/${GUILD_B}/reaction-roles/${fixtureMessageId}`,
			{ title: "Hijacked" },
		);
		expect(wrongGuildUpdate.status).toBe(404);

		const wrongGuildDelete = await request(
			adminSession.cookie,
			"DELETE",
			`/v2/guilds/${GUILD_B}/reaction-roles/${fixtureMessageId}`,
		);
		expect(wrongGuildDelete.status).toBe(404);

		const [message] = await db
			.select()
			.from(reactionRoleMessages)
			.where(eq(reactionRoleMessages.id, fixtureMessageId));
		expect(message?.title).toBe("Fixture menu");

		const mappings = await db
			.select()
			.from(reactionRoleMappings)
			.where(eq(reactionRoleMappings.messageId, fixtureMessageId));
		expect(mappings).toHaveLength(1);
	});

	it("scopes monitoring UPDATE/DELETE to the guild in the URL (cross-guild IDOR)", async () => {
		const wrongGuildPatch = await request(
			adminSession.cookie,
			"PATCH",
			`/v2/guilds/${GUILD_B}/monitoring/${fixtureMonitorId}`,
			{ revivesEnabled: false },
		);
		expect(wrongGuildPatch.status).toBe(404);

		const wrongGuildDelete = await request(
			adminSession.cookie,
			"DELETE",
			`/v2/guilds/${GUILD_B}/monitoring/${fixtureMonitorId}`,
		);
		expect(wrongGuildDelete.status).toBe(404);

		const [stillThere] = await db
			.select()
			.from(guildMonitoredFactions)
			.where(eq(guildMonitoredFactions.id, fixtureMonitorId));
		expect(stillThere).toBeDefined();
		expect(stillThere?.revivesEnabled).toBe(true);

		const patched = await request(
			adminSession.cookie,
			"PATCH",
			`/v2/guilds/${GUILD_A}/monitoring/${fixtureMonitorId}`,
			{ revivesEnabled: false },
		);
		expect(patched.status).toBe(200);

		const deleted = await request(
			adminSession.cookie,
			"DELETE",
			`/v2/guilds/${GUILD_A}/monitoring/${fixtureMonitorId}`,
		);
		expect(deleted.status).toBe(200);

		const [gone] = await db
			.select()
			.from(guildMonitoredFactions)
			.where(eq(guildMonitoredFactions.id, fixtureMonitorId));
		expect(gone).toBeUndefined();
	});

	// --- CSRF origin assertion (audit M3) ----------------------------------

	it("rejects a cookie-auth guild mutation that omits Origin", async () => {
		const response = await request(
			adminSession.cookie,
			"POST",
			`/v2/guilds/${GUILD_A}/faction-mappings`,
			{ factionId: 203, memberRoleIds: ["m"], leaderRoleIds: ["l"] },
			{ origin: null },
		);
		expect(response.status).toBe(403);

		const [notCreated] = await db
			.select()
			.from(factionRoleMappings)
			.where(
				and(
					eq(factionRoleMappings.guildId, GUILD_A),
					eq(factionRoleMappings.factionId, 203),
				),
			);
		expect(notCreated).toBeUndefined();
	});

	it("rejects a cookie-auth guild mutation from a cross-site Origin", async () => {
		const response = await request(
			adminSession.cookie,
			"POST",
			`/v2/guilds/${GUILD_A}/faction-mappings`,
			{ factionId: 204, memberRoleIds: ["m"], leaderRoleIds: ["l"] },
			{ origin: "https://evil.example" },
		);
		expect(response.status).toBe(403);

		const [notCreated] = await db
			.select()
			.from(factionRoleMappings)
			.where(
				and(
					eq(factionRoleMappings.guildId, GUILD_A),
					eq(factionRoleMappings.factionId, 204),
				),
			);
		expect(notCreated).toBeUndefined();
	});

	it("rejects a cookie-auth guild mutation with Origin: null", async () => {
		const response = await request(
			adminSession.cookie,
			"PATCH",
			`/v2/guilds/${GUILD_A}/monitoring/${fixtureMonitorId}`,
			{ revivesEnabled: true },
			{ origin: "null" },
		);
		expect(response.status).toBe(403);
	});

	it("keeps GETs and unauthenticated mutations out of the CSRF path", async () => {
		// GETs never need an Origin, even with a session cookie.
		const read = await request(
			adminSession.cookie,
			"GET",
			`/v2/guilds/${GUILD_A}/monitoring`,
			undefined,
			{ origin: null },
		);
		expect(read.status).toBe(200);

		// No session cookie => the auth guard (401), not the CSRF guard (403).
		const unauth = await request(
			undefined,
			"POST",
			`/v2/guilds/${GUILD_A}/faction-mappings`,
			{ factionId: 205, memberRoleIds: ["m"], leaderRoleIds: ["l"] },
		);
		expect(unauth.status).toBe(401);
	});

	it("allows cookie-auth guild mutations from an allowlisted dashboard Origin", async () => {
		const response = await request(
			adminSession.cookie,
			"POST",
			`/v2/guilds/${GUILD_A}/faction-mappings`,
			{ factionId: 206, memberRoleIds: ["m"], leaderRoleIds: ["l"] },
			{ origin: "https://sentinel.blasted-labs.tech" },
		);
		expect(response.status).toBe(200);
	});
});
