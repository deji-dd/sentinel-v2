import { beforeAll, describe, expect, it } from "bun:test";

import {
	db,
	eq,
	factions,
	inArray,
	territoryBlueprints,
	territoryStates,
	users,
	userSessions,
} from "@sentinel/database";

import { app } from "../src/app";

describe("Elysia API Server - TT-Selector Routes", () => {
	beforeAll(async () => {
		// Insert mock blueprint
		await db
			.insert(territoryBlueprints)
			.values({
				id: "TEST_TT_1",
				sector: 1,
				size: 10,
				density: 2,
				slots: 5,
				data: { respect: 500 },
			})
			.onConflictDoNothing();

		// Insert mock test user
		await db
			.insert(users)
			.values({
				username: "tt_test_commander",
				role: "user",
			})
			.onConflictDoNothing();
	});

	it("GET /v2/tt/metadata returns territory blueprints and price data", async () => {
		const res = await app.handle(
			new Request("http://localhost:3000/v2/tt/metadata"),
		);

		expect(res.status).toBe(200);
		const data = (await res.json()) as {
			territories: Record<string, unknown>;
			prices: { items: Record<string, number>; points: number };
			itemNames: Record<string, string>;
		};

		expect(data).toHaveProperty("territories");
		expect(data).toHaveProperty("prices");
		expect(data.prices).toHaveProperty("points");
		expect(data).toHaveProperty("itemNames");
	});

	it("GET /v2/tt/ownership keys by faction id, preserves duplicate names and falls back to the id label", async () => {
		const factionIds = [990001, 990002, 990003, 990004];
		const territoryIds = [
			"OWN_ALPHA_1",
			"OWN_ALPHA_2",
			"OWN_BRAVO_1",
			"OWN_ALPHA_DUP_1",
			"OWN_UNRESOLVED_1",
			"OWN_NONE",
		];
		const previousKey = process.env.TORN_API_KEY;
		process.env.TORN_API_KEY = "";

		try {
			await db
				.insert(factions)
				.values([
					{ id: factionIds[0]!, name: "Ownership Alpha" },
					{ id: factionIds[1]!, name: "Ownership Bravo" },
					{ id: factionIds[2]!, name: "Ownership Alpha" },
				])
				.onConflictDoNothing();

			await db.insert(territoryStates).values([
				{ id: territoryIds[0]!, factionId: factionIds[0]! },
				{ id: territoryIds[1]!, factionId: factionIds[0]! },
				{ id: territoryIds[2]!, factionId: factionIds[1]! },
				{ id: territoryIds[3]!, factionId: factionIds[2]! },
				{ id: territoryIds[4]!, factionId: factionIds[3]! },
				{ id: territoryIds[5]!, factionId: null },
			]);

			const res = await app.handle(
				new Request("http://localhost:3000/v2/tt/ownership"),
			);

			expect(res.status).toBe(200);
			const data = (await res.json()) as {
				factions: Array<{
					id: number;
					name: string;
					territoryIds: string[];
				}>;
			};
			const alpha = data.factions.find((f) => f.id === factionIds[0]);
			expect(alpha?.name).toBe("Ownership Alpha");
			expect(alpha?.territoryIds).toEqual(["OWN_ALPHA_1", "OWN_ALPHA_2"]);
			const alphaDup = data.factions.find((f) => f.id === factionIds[2]);
			expect(alphaDup?.name).toBe("Ownership Alpha");
			expect(alphaDup?.territoryIds).toEqual(["OWN_ALPHA_DUP_1"]);
			const bravo = data.factions.find((f) => f.id === factionIds[1]);
			expect(bravo?.name).toBe("Ownership Bravo");
			expect(bravo?.territoryIds).toEqual(["OWN_BRAVO_1"]);
			const unresolved = data.factions.find((f) => f.id === factionIds[3]);
			expect(unresolved?.name).toBe(`Faction #${factionIds[3]}`);
			expect(unresolved?.territoryIds).toEqual(["OWN_UNRESOLVED_1"]);
			expect(JSON.stringify(data)).not.toContain("OWN_NONE");
			expect(JSON.stringify(data)).not.toContain("factionId");
		} finally {
			if (previousKey === undefined) delete process.env.TORN_API_KEY;
			else process.env.TORN_API_KEY = previousKey;
			await db
				.delete(territoryStates)
				.where(inArray(territoryStates.id, territoryIds));
			await db.delete(factions).where(inArray(factions.id, factionIds));
		}
	});

	it("GET /v2/tt/maps returns 401 Unauthorized for unauthenticated requests", async () => {
		const res = await app.handle(
			new Request("http://localhost:3000/v2/tt/maps"),
		);

		expect(res.status).toBe(401);
	});

	it("Performs complete map CRUD cycle with demo session login", async () => {
		// 1. Log in via demo-login
		const loginRes = await app.handle(
			new Request("http://localhost:3000/v2/auth/demo-login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "tt_test_commander" }),
			}),
		);

		expect(loginRes.status).toBe(200);
		const cookieHeader = loginRes.headers.get("set-cookie") ?? "";
		expect(cookieHeader).toContain("session=");

		const sessionCookie = cookieHeader.split(";")[0] ?? "";

		// 2. Create map
		const createRes = await app.handle(
			new Request("http://localhost:3000/v2/tt/maps", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: sessionCookie,
				},
				body: JSON.stringify({
					name: "Operation Northern Strike",
					labels: [
						{
							id: "faction-1",
							text: "Strike Group A",
							color: "#3b82f6",
							enabled: true,
							territories: ["TEST_TT_1"],
							respect: 500,
							sectors: 1,
							rackets: 0,
						},
					],
					assignments: { TEST_TT_1: "faction-1" },
				}),
			}),
		);

		expect(createRes.status).toBe(200);
		const createData = (await createRes.json()) as {
			success: boolean;
			map: { id: string; name: string; labels: unknown[] };
		};
		expect(createData.success).toBe(true);
		expect(createData.map.name).toBe("Operation Northern Strike");
		const mapId = createData.map.id;

		// 3. Fetch maps list
		const listRes = await app.handle(
			new Request("http://localhost:3000/v2/tt/maps", {
				headers: { Cookie: sessionCookie },
			}),
		);

		expect(listRes.status).toBe(200);
		const listData = (await listRes.json()) as { maps: Array<{ id: string }> };
		expect(listData.maps.some((m) => m.id === mapId)).toBe(true);

		// 4. Update map
		const updateRes = await app.handle(
			new Request("http://localhost:3000/v2/tt/maps", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: sessionCookie,
				},
				body: JSON.stringify({
					mapId,
					name: "Operation Northern Strike (Updated)",
					labels: [],
					assignments: {},
				}),
			}),
		);

		expect(updateRes.status).toBe(200);
		const updateData = (await updateRes.json()) as {
			map: { name: string };
		};
		expect(updateData.map.name).toBe("Operation Northern Strike (Updated)");

		// 5. Rename map and confirm the new name is persisted
		const renameRes = await app.handle(
			new Request(`http://localhost:3000/v2/tt/maps/${mapId}`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: sessionCookie,
				},
				body: JSON.stringify({ name: "Operation Renamed" }),
			}),
		);

		expect(renameRes.status).toBe(200);
		const renameData = (await renameRes.json()) as { map: { name: string } };
		expect(renameData.map.name).toBe("Operation Renamed");

		const renamedListRes = await app.handle(
			new Request("http://localhost:3000/v2/tt/maps", {
				headers: { Cookie: sessionCookie },
			}),
		);
		const renamedList = (await renamedListRes.json()) as {
			maps: Array<{ id: string; name: string }>;
		};
		expect(renamedList.maps.find((m) => m.id === mapId)?.name).toBe(
			"Operation Renamed",
		);

		// 6. Delete map
		const deleteRes = await app.handle(
			new Request(`http://localhost:3000/v2/tt/maps/${mapId}`, {
				method: "DELETE",
				headers: { Cookie: sessionCookie },
			}),
		);

		expect(deleteRes.status).toBe(200);
	});

	it("rejects expired sessions on map routes", async () => {
		const [user] = await db
			.select({ id: users.id })
			.from(users)
			.where(eq(users.username, "tt_test_commander"));
		expect(user).toBeDefined();

		const [expired] = await db
			.insert(userSessions)
			.values({ userId: user!.id, expiresAt: new Date(Date.now() - 60_000) })
			.returning();
		expect(expired).toBeDefined();

		const res = await app.handle(
			new Request("http://localhost:3000/v2/tt/maps", {
				headers: { Cookie: `session=${expired!.id}` },
			}),
		);

		expect(res.status).toBe(401);
	});
});
