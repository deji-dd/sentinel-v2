import { describe, expect, it } from "bun:test";

import { authorizeGuild, isTargetGuild } from "@sentinel/database";

import { app } from "../src/app";
import { createTestSessionCookie } from "./helpers/test-session";

describe("Elysia API Server - Guild Authorization Endpoints", () => {
	it("blocks non-admin users from authorizing servers", async () => {
		const res = await app.handle(
			new Request("http://localhost/v2/guilds/authorize", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ guildId: "123456789012345678" }),
			}),
		);

		expect(res.status).toBe(403);
	});

	it("allows admin to authorize a guild and returns valid invite URL", async () => {
		// 1. Log in as admin (demo-login was removed, audit C1; use a real
		// DB-backed session fixture).
		const cookie = await createTestSessionCookie("admin_test", "admin");

		const testGuildId = "112233445566778899";

		// 2. Authorize guild
		const authRes = await app.handle(
			new Request("http://localhost/v2/guilds/authorize", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: cookie,
					origin: "http://localhost",
				},
				body: JSON.stringify({ guildId: testGuildId }),
			}),
		);

		expect(authRes.status).toBe(200);
		const authData = (await authRes.json()) as {
			success: boolean;
			guildId: string;
			inviteUrl: string;
		};

		expect(authData.success).toBe(true);
		expect(authData.guildId).toBe(testGuildId);
		expect(authData.inviteUrl).toContain(testGuildId);
		expect(authData.inviteUrl).toContain("oauth2/authorize");
		expect(isTargetGuild(testGuildId)).toBe(true);

		// 3. Deauthorize guild
		const deauthRes = await app.handle(
			new Request("http://localhost/v2/guilds/deauthorize", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: cookie,
					origin: "http://localhost",
				},
				body: JSON.stringify({ guildId: testGuildId }),
			}),
		);

		expect(deauthRes.status).toBe(200);
		const deauthData = (await deauthRes.json()) as {
			success: boolean;
			guildId: string;
		};
		expect(deauthData.success).toBe(true);
		expect(isTargetGuild(testGuildId)).toBe(false);
	});

	it("restricts module toggling strictly to bot owner", async () => {
		const testGuildId = "1096243613681332328";
		await authorizeGuild(testGuildId);

		// 1. Log in as regular admin (not bot owner)
		const adminCookie = await createTestSessionCookie("guild_admin", "admin");

		// Admin should be blocked from toggling modules via PATCH /modules
		const patchResAdmin = await app.handle(
			new Request(`http://localhost/v2/guilds/${testGuildId}/modules`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					origin: "http://localhost",
				},
				body: JSON.stringify({ moduleVerification: false }),
			}),
		);
		expect(patchResAdmin.status).toBe(403);

		// Admin should also be blocked from updating modules via PUT /config
		const putResAdmin = await app.handle(
			new Request(`http://localhost/v2/guilds/${testGuildId}/config`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					origin: "http://localhost",
				},
				body: JSON.stringify({ moduleVerification: false }),
			}),
		);
		expect(putResAdmin.status).toBe(403);

		// 2. Log in as bot owner
		const ownerCookie = await createTestSessionCookie("bot_owner", "owner");

		// Bot owner can toggle modules
		const patchResOwner = await app.handle(
			new Request(`http://localhost/v2/guilds/${testGuildId}/modules`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: ownerCookie,
					origin: "http://localhost",
				},
				body: JSON.stringify({
					moduleVerification: false,
					moduleTerritory: true,
				}),
			}),
		);
		expect(patchResOwner.status).toBe(200);
		const patchData = (await patchResOwner.json()) as {
			success: boolean;
			modules: { verification: boolean; territory: boolean };
		};
		expect(patchData.success).toBe(true);
		expect(patchData.modules.verification).toBe(false);

		// Re-enable verification as owner
		const restoreRes = await app.handle(
			new Request(`http://localhost/v2/guilds/${testGuildId}/modules`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: ownerCookie,
					origin: "http://localhost",
				},
				body: JSON.stringify({
					moduleVerification: true,
				}),
			}),
		);
		expect(restoreRes.status).toBe(200);
		const restoreData = (await restoreRes.json()) as {
			success: boolean;
			modules: { verification: boolean };
		};
		expect(restoreData.modules.verification).toBe(true);
	});
});
