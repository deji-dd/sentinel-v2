import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";

import {
	and,
	capitalAccess,
	capitalAlertDelivery,
	capitalAlertPreferences,
	capitalAuditLog,
	capitalDepositStateId,
	capitalFills,
	capitalInvestments,
	capitalInvestorContacts,
	capitalInvestors,
	capitalMarketCandles,
	capitalMarketLatest,
	capitalNavSnapshots,
	capitalOrders,
	capitalPaymentIntents,
	capitalPayoutObligations,
	capitalPositions,
	capitalTransactions,
	capitalWithdrawalQuotes,
	db,
	eq,
	getCapitalAlertPreferences,
	inArray,
	resetCapitalPaperBook,
	updateCapitalConfig,
	users,
	userSessions,
	workerState,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";

import { cleanupCapitalLedgerFixtures } from "../../../scripts/test-capital-ledger";
import { app } from "../src/app";

function cookieFor(sessionId: string): Record<string, string> {
	return { cookie: `session=${sessionId}` };
}

let userId: number | null = null;
let sessionId: string | null = null;
let enqueueBotEventSpy: ReturnType<typeof spyOn>;

beforeAll(async () => {
	// Desk notifications enqueue bot events; keep the suite off Redis.
	enqueueBotEventSpy = spyOn(queueModule, "enqueueBotEvent").mockResolvedValue(
		undefined as never,
	);
	await resetCapitalPaperBook("150000000000", null);
	const suffix = crypto.randomUUID().slice(0, 8);
	const [user] = await db
		.insert(users)
		.values({
			discordId: `capital-test-${suffix}`,
			username: `capital-test-${suffix}`,
			role: "owner",
		})
		.returning();
	if (!user) throw new Error("Failed to create test user.");
	userId = user.id;
	const [session] = await db
		.insert(userSessions)
		.values({
			userId: user.id,
			expiresAt: new Date(Date.now() + 86_400_000),
		})
		.returning();
	if (!session) throw new Error("Failed to create test session.");
	sessionId = session.id;
});

afterAll(async () => {
	enqueueBotEventSpy?.mockRestore();
	if (userId !== null) {
		await db.delete(users).where(eq(users.id, userId));
	}
	await updateCapitalConfig(
		"paper",
		{
			minEntryScore: 65,
		},
		null,
	);
	await resetCapitalPaperBook("150000000000", null);
	await db
		.delete(workerState)
		.where(eq(workerState.workerId, capitalDepositStateId("paper")));
});

describe("capital API", () => {
	test("public overview is readable without a session", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/capital/public"),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			success: boolean;
			summary: { book: string };
			trades: unknown[];
		};
		expect(body.success).toBe(true);
		expect(body.summary.book).toBe("live");
		expect(body).not.toHaveProperty("entryOpensAtIso");
	});

	test("serves the shareable stats card as SVG and PNG", async () => {
		const svgResponse = await app.handle(
			new Request("http://localhost/v2/capital/public/card.svg"),
		);
		expect(svgResponse.status).toBe(200);
		expect(svgResponse.headers.get("content-type")).toContain("image/svg+xml");
		const svg = await svgResponse.text();
		expect(svg).toContain("<svg");
		expect(svg).toContain("Fund pulse");
		expect(svg).toContain("ILLUSTRATIVE PROJECTION");

		const pngResponse = await app.handle(
			new Request("http://localhost/v2/capital/public/card.png"),
		);
		expect(pngResponse.status).toBe(200);
		expect(pngResponse.headers.get("content-type")).toBe("image/png");
		const png = new Uint8Array(await pngResponse.arrayBuffer());
		// PNG magic number: the render actually produced an image.
		expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
	});

	test("serves the generated risks and terms image on the short alias", async () => {
		const svgResponse = await app.handle(
			new Request("http://localhost/terms.svg"),
		);
		expect(svgResponse.status).toBe(200);
		expect(svgResponse.headers.get("content-type")).toContain("image/svg+xml");
		const svg = await svgResponse.text();
		expect(svg).toContain("Risks &amp; Terms");
		expect(svg).toContain("Withdrawal fee: 10% of profit");

		const pngResponse = await app.handle(
			new Request("http://localhost/terms.png"),
		);
		expect(pngResponse.status).toBe(200);
		expect(pngResponse.headers.get("content-type")).toBe("image/png");
		const png = new Uint8Array(await pngResponse.arrayBuffer());
		expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

		const bare = await app.handle(new Request("http://localhost/terms"));
		expect(bare.status).toBe(200);
		expect(bare.headers.get("content-type")).toContain("image/svg+xml");
		expect(await bare.text()).toContain("Risks &amp; Terms");
	}, 30_000);

	test("serves the stats card on the short root alias", async () => {
		const response = await app.handle(new Request("http://localhost/card.png"));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("image/png");
		const png = new Uint8Array(await response.arrayBuffer());
		expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
	});

	test("serves the high-resolution forum signature at /forum-sig", async () => {
		const response = await app.handle(
			new Request("http://localhost/forum-sig"),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("image/png");
		const png = new Uint8Array(await response.arrayBuffer());
		expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
		// PNG IHDR width/height (big-endian) confirm the 3× asset is served.
		const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
		expect(view.getUint32(16)).toBe(1800);
		expect(view.getUint32(20)).toBe(300);

		const etag = response.headers.get("etag");
		expect(etag).toBeTruthy();
		const cached = await app.handle(
			new Request("http://localhost/forum-sig", {
				headers: { "if-none-match": etag ?? "" },
			}),
		);
		expect(cached.status).toBe(304);

		const pngAlias = await app.handle(
			new Request("http://localhost/forum-sig.png"),
		);
		expect(pngAlias.status).toBe(200);
		expect(pngAlias.headers.get("content-type")).toBe("image/png");
	});

	test("paper public overview is readable without a session", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/capital/public?book=paper"),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			success: boolean;
			summary: { book: string };
			warnings: string[];
			trades: unknown[];
			holdings: unknown[];
			closedPositions: unknown[];
			investors: unknown[];
		};
		expect(body.success).toBe(true);
		expect(body.summary.book).toBe("paper");
		expect(body.warnings.some((warning) => warning.includes("Simulated"))).toBe(
			true,
		);
		expect(Array.isArray(body.trades)).toBe(true);
		expect(Array.isArray(body.holdings)).toBe(true);
		expect(Array.isArray(body.closedPositions)).toBe(true);
		expect(Array.isArray(body.investors)).toBe(true);
		for (const investor of body.investors) {
			expect((investor as Record<string, unknown>).displayName).toBeUndefined();
		}
	});

	test("live public overview includes the funded operator anonymously", async () => {
		let operatorId: string | null = null;
		let createdOperator = false;
		let lotId: string | null = null;
		try {
			const [existing] = await db
				.select()
				.from(capitalInvestors)
				.where(
					and(
						eq(capitalInvestors.book, "live"),
						eq(capitalInvestors.kind, "operator"),
					),
				)
				.limit(1);
			if (existing) {
				operatorId = existing.id;
			} else {
				const [op] = await db
					.insert(capitalInvestors)
					.values({
						book: "live",
						kind: "operator",
						displayName: "Operator",
					})
					.returning();
				if (!op) throw new Error("operator fixture failed");
				operatorId = op.id;
				createdOperator = true;
			}
			const [lot] = await db
				.insert(capitalInvestments)
				.values({
					book: "live",
					investorId: operatorId,
					frequency: "weekly",
					payoutMode: "cash",
					principal: "2000000",
					units: "2000000",
					navAtDeposit: "1",
					highWaterNav: "1",
				})
				.returning();
			lotId = lot?.id ?? null;

			const response = await app.handle(
				new Request("http://localhost/v2/capital/public?book=live"),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				investors: Array<Record<string, unknown>>;
				flags: { showDollarFigures: boolean; positionDelayHours: number };
			};
			// The funded operator is listed anonymously; with rates-only
			// disclosure its dollars are zeroed while its rate remains public.
			expect(body.flags.showDollarFigures).toBe(false);
			expect(body.flags.positionDelayHours).toBe(24);
			expect(body.investors.length).toBeGreaterThan(0);
			for (const row of body.investors) {
				expect(row.displayName).toBeUndefined();
				expect(row.principal).toBe("0");
			}
		} finally {
			if (lotId) {
				await db
					.delete(capitalWithdrawalQuotes)
					.where(eq(capitalWithdrawalQuotes.investmentId, lotId));
				await db
					.delete(capitalInvestments)
					.where(eq(capitalInvestments.id, lotId));
			}
			if (createdOperator && operatorId) {
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, operatorId));
			}
		}
	});

	test("live public disclosure is rates-only and delayed", async () => {
		const response = await app.handle(
			new Request("http://localhost/v2/capital/public?book=live"),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			flags: { showDollarFigures: boolean; positionDelayHours: number };
			summary: {
				investedCapital: string;
				cumulativePayouts: string;
			};
			closedPositions: Array<{
				realizedPnl: string;
				realizedPct: number | null;
			}>;
			trades: Array<{ shares: number; notional: string }>;
		};
		expect(body.flags.showDollarFigures).toBe(false);
		expect(body.flags.positionDelayHours).toBe(24);
		expect(body.summary.investedCapital).toBe("0");
		expect(body.summary.cumulativePayouts).toBe("0");
		for (const position of body.closedPositions) {
			expect(position.realizedPnl).toBe("0");
		}
		for (const trade of body.trades) {
			expect(trade.shares).toBe(0);
			expect(trade.notional).toBe("0");
		}

		const history = await app.handle(
			new Request(
				"http://localhost/v2/capital/public/positions/1/pnl-history?book=live",
			),
		);
		expect(history.status).toBe(200);
		const historyBody = (await history.json()) as {
			success: boolean;
			warnings: string[];
		};
		expect(historyBody.success).toBe(false);
		expect(historyBody.warnings.join(" ")).toContain("private");
	});

	test("owner with a Torn-linked investor resolves it on /me and /me/alerts", async () => {
		if (!sessionId || userId === null) throw new Error("No session fixture.");
		const tornId = 1_900_000_000 + Math.floor(Math.random() * 90_000_000);
		let investorId: string | null = null;
		let lotId: string | null = null;
		try {
			const [inv] = await db
				.insert(capitalInvestors)
				.values({
					book: "live",
					kind: "user",
					displayName: "Link Test",
					tornId,
				})
				.returning();
			if (!inv) throw new Error("investor fixture failed");
			investorId = inv.id;
			const [lot] = await db
				.insert(capitalInvestments)
				.values({
					book: "live",
					investorId,
					frequency: "weekly",
					payoutMode: "cash",
					principal: "3000000",
					units: "3000000",
					navAtDeposit: "1",
					highWaterNav: "1",
				})
				.returning();
			lotId = lot?.id ?? null;
			await db.update(users).set({ tornId }).where(eq(users.id, userId));

			const meResponse = await app.handle(
				new Request("http://localhost/v2/capital/me", {
					headers: cookieFor(sessionId),
				}),
			);
			expect(meResponse.status).toBe(200);
			const meBody = (await meResponse.json()) as {
				investor: { id: string } | null;
			};
			expect(meBody.investor?.id).toBe(investorId);

			const alertsResponse = await app.handle(
				new Request("http://localhost/v2/capital/me/alerts", {
					headers: cookieFor(sessionId),
				}),
			);
			expect(alertsResponse.status).toBe(200);
			const alertsBody = (await alertsResponse.json()) as {
				preferences: { payoutsEnabled: boolean } | null;
			};
			expect(alertsBody.preferences).not.toBeNull();
			expect(alertsBody.preferences?.payoutsEnabled).toBe(true);
		} finally {
			await db.update(users).set({ tornId: null }).where(eq(users.id, userId));
			if (lotId) {
				await db
					.delete(capitalInvestments)
					.where(eq(capitalInvestments.id, lotId));
			}
			if (investorId) {
				await db
					.delete(capitalAlertPreferences)
					.where(eq(capitalAlertPreferences.investorId, investorId));
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, investorId));
			}
		}
	});

	test("a user linked to several investors sees every portfolio on /me", async () => {
		const suffix = crypto.randomUUID().slice(0, 8);
		const tornId = 8_000_000 + Math.floor(Math.random() * 900_000);
		const factionId = 500_000 + Math.floor(Math.random() * 400_000);
		let personalId: string | null = null;
		let factionInvestorId: string | null = null;
		let contactId: string | null = null;
		let createdUserId: number | null = null;
		let createdSessionId: string | null = null;
		try {
			const [createdUser] = await db
				.insert(users)
				.values({
					discordId: `multi-${suffix}`,
					username: `multi-${suffix}`,
					role: "user",
					tornId,
				})
				.returning();
			if (!createdUser) throw new Error("user fixture failed");
			createdUserId = createdUser.id;
			const [session] = await db
				.insert(userSessions)
				.values({
					userId: createdUser.id,
					expiresAt: new Date(Date.now() + 86_400_000),
				})
				.returning();
			if (!session) throw new Error("session fixture failed");
			createdSessionId = session.id;

			const [personal] = await db
				.insert(capitalInvestors)
				.values({
					book: "live",
					kind: "user",
					displayName: `Personal ${suffix}`,
					tornId,
				})
				.returning();
			const [faction] = await db
				.insert(capitalInvestors)
				.values({
					book: "live",
					kind: "faction",
					displayName: `Faction ${suffix}`,
					factionId,
				})
				.returning();
			if (!personal || !faction) throw new Error("investor fixture failed");
			personalId = personal.id;
			factionInvestorId = faction.id;
			const [contact] = await db
				.insert(capitalInvestorContacts)
				.values({
					book: "live",
					investorId: faction.id,
					tornId,
				})
				.returning();
			contactId = contact?.id ?? null;

			const response = await app.handle(
				new Request("http://localhost/v2/capital/me", {
					headers: cookieFor(session.id),
				}),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				portfolios: Array<{
					investor: { id: string; kind: string };
					role: string;
				}>;
			};
			expect(body.portfolios.map((entry) => entry.investor.id)).toEqual([
				personal.id,
				faction.id,
			]);
			expect(body.portfolios[0]?.role).toBe("investor");
			expect(body.portfolios[1]?.role).toBe("admin");

			const scoped = await app.handle(
				new Request(
					`http://localhost/v2/capital/me/alerts?investorId=${faction.id}`,
					{ headers: cookieFor(session.id) },
				),
			);
			expect(scoped.status).toBe(200);
			const scopedBody = (await scoped.json()) as {
				investorId?: string;
				preferences: { payoutsEnabled: boolean } | null;
			};
			expect(scopedBody.investorId).toBe(faction.id);
			expect(scopedBody.preferences).not.toBeNull();

			const unrelated = await app.handle(
				new Request(
					`http://localhost/v2/capital/me/alerts?investorId=${crypto.randomUUID()}`,
					{ headers: cookieFor(session.id) },
				),
			);
			expect(unrelated.status).toBe(200);
			const unrelatedBody = (await unrelated.json()) as {
				preferences: unknown;
			};
			expect(unrelatedBody.preferences).toBeNull();
		} finally {
			if (personalId || factionInvestorId) {
				const ids = [personalId, factionInvestorId].filter((id): id is string =>
					Boolean(id),
				);
				await db
					.delete(capitalAccess)
					.where(inArray(capitalAccess.investorId, ids));
				await db
					.delete(capitalAlertPreferences)
					.where(inArray(capitalAlertPreferences.investorId, ids));
			}
			if (contactId) {
				await db
					.delete(capitalInvestorContacts)
					.where(eq(capitalInvestorContacts.id, contactId));
			}
			if (personalId) {
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, personalId));
			}
			if (factionInvestorId) {
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, factionInvestorId));
			}
			if (createdSessionId) {
				await db
					.delete(userSessions)
					.where(eq(userSessions.id, createdSessionId));
			}
			if (createdUserId !== null) {
				await db.delete(users).where(eq(users.id, createdUserId));
			}
		}
	});

	test("a faction contact can withdraw from faction lots", async () => {
		const suffix = crypto.randomUUID().slice(0, 8);
		const tornId = 8_000_000 + Math.floor(Math.random() * 900_000);
		const factionId = 500_000 + Math.floor(Math.random() * 400_000);
		let factionInvestorId: string | null = null;
		let contactId: string | null = null;
		let lotId: string | null = null;
		let createdUserId: number | null = null;
		let createdSessionId: string | null = null;
		try {
			const [createdUser] = await db
				.insert(users)
				.values({
					discordId: `faction-${suffix}`,
					username: `faction-${suffix}`,
					role: "user",
					tornId,
				})
				.returning();
			if (!createdUser) throw new Error("user fixture failed");
			createdUserId = createdUser.id;
			const [session] = await db
				.insert(userSessions)
				.values({
					userId: createdUser.id,
					expiresAt: new Date(Date.now() + 86_400_000),
				})
				.returning();
			if (!session) throw new Error("session fixture failed");
			createdSessionId = session.id;

			const [faction] = await db
				.insert(capitalInvestors)
				.values({
					book: "live",
					kind: "faction",
					displayName: `Faction ${suffix}`,
					factionId,
				})
				.returning();
			if (!faction) throw new Error("investor fixture failed");
			factionInvestorId = faction.id;
			const [contact] = await db
				.insert(capitalInvestorContacts)
				.values({
					book: "live",
					investorId: faction.id,
					tornId,
				})
				.returning();
			contactId = contact?.id ?? null;
			const [lot] = await db
				.insert(capitalInvestments)
				.values({
					book: "live",
					investorId: faction.id,
					frequency: "weekly",
					payoutMode: "cash",
					principal: "5000000",
					units: "5000000",
					navAtDeposit: "1",
					highWaterNav: "1",
				})
				.returning();
			lotId = lot?.id ?? null;

			const asAdmin = await app.handle(
				new Request("http://localhost/v2/capital/me/withdrawals/quote", {
					method: "POST",
					headers: {
						...cookieFor(session.id),
						"content-type": "application/json",
					},
					body: JSON.stringify({ investmentId: lotId }),
				}),
			);
			expect(asAdmin.status).toBe(200);
		} finally {
			if (lotId) {
				await db
					.delete(capitalWithdrawalQuotes)
					.where(eq(capitalWithdrawalQuotes.investmentId, lotId));
				await db
					.delete(capitalInvestments)
					.where(eq(capitalInvestments.id, lotId));
			}
			if (contactId) {
				await db
					.delete(capitalInvestorContacts)
					.where(eq(capitalInvestorContacts.id, contactId));
			}
			if (factionInvestorId) {
				await db
					.delete(capitalAccess)
					.where(eq(capitalAccess.investorId, factionInvestorId));
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, factionInvestorId));
			}
			if (createdSessionId) {
				await db
					.delete(userSessions)
					.where(eq(userSessions.id, createdSessionId));
			}
			if (createdUserId !== null) {
				await db.delete(users).where(eq(users.id, createdUserId));
			}
		}
	});

	test("a contact can manage every portfolio they are linked to", async () => {
		const suffix = crypto.randomUUID().slice(0, 8);
		const tornId = 8_000_000 + Math.floor(Math.random() * 900_000);
		const factionId = 500_000 + Math.floor(Math.random() * 400_000);
		let personalInvestorId: string | null = null;
		let factionInvestorId: string | null = null;
		let contactId: string | null = null;
		let personalLotId: string | null = null;
		let factionLotId: string | null = null;
		let createdUserId: number | null = null;
		let createdSessionId: string | null = null;
		try {
			const [createdUser] = await db
				.insert(users)
				.values({
					discordId: `mixed-${suffix}`,
					username: `mixed-${suffix}`,
					role: "user",
					tornId,
				})
				.returning();
			if (!createdUser) throw new Error("user fixture failed");
			createdUserId = createdUser.id;
			const [session] = await db
				.insert(userSessions)
				.values({
					userId: createdUser.id,
					expiresAt: new Date(Date.now() + 86_400_000),
				})
				.returning();
			if (!session) throw new Error("session fixture failed");
			createdSessionId = session.id;

			// The account owns a personal investor and is a contact on the
			// faction portfolio. Both are full-access relationships now.
			const [personal] = await db
				.insert(capitalInvestors)
				.values({
					book: "live",
					kind: "user",
					displayName: `Personal ${suffix}`,
					tornId,
				})
				.returning();
			const [faction] = await db
				.insert(capitalInvestors)
				.values({
					book: "live",
					kind: "faction",
					displayName: `Faction ${suffix}`,
					factionId,
				})
				.returning();
			if (!personal || !faction) throw new Error("investor fixture failed");
			personalInvestorId = personal.id;
			factionInvestorId = faction.id;
			const [contact] = await db
				.insert(capitalInvestorContacts)
				.values({
					book: "live",
					investorId: faction.id,
					tornId,
				})
				.returning();
			contactId = contact?.id ?? null;
			const lotValues = (investorId: string) => ({
				book: "live" as const,
				investorId,
				frequency: "weekly" as const,
				payoutMode: "cash" as const,
				principal: "1000000",
				units: "1000000",
				navAtDeposit: "1",
				highWaterNav: "1",
			});
			const [personalLot] = await db
				.insert(capitalInvestments)
				.values(lotValues(personal.id))
				.returning();
			const [factionLot] = await db
				.insert(capitalInvestments)
				.values(lotValues(faction.id))
				.returning();
			personalLotId = personalLot?.id ?? null;
			factionLotId = factionLot?.id ?? null;

			const quote = (investmentId: string) =>
				app.handle(
					new Request("http://localhost/v2/capital/me/withdrawals/quote", {
						method: "POST",
						headers: {
							...cookieFor(session.id),
							"content-type": "application/json",
						},
						body: JSON.stringify({ investmentId }),
					}),
				);

			expect((await quote(personalLotId ?? "")).status).toBe(200);
			expect((await quote(factionLotId ?? "")).status).toBe(200);

			const read = await app.handle(
				new Request(
					`http://localhost/v2/capital/me/alerts?investorId=${faction.id}`,
					{ headers: cookieFor(session.id) },
				),
			);
			expect(read.status).toBe(200);
			const write = await app.handle(
				new Request("http://localhost/v2/capital/me/alerts", {
					method: "PUT",
					headers: {
						...cookieFor(session.id),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						investorId: faction.id,
						payoutsEnabled: false,
					}),
				}),
			);
			expect(write.status).toBe(200);
		} finally {
			if (personalLotId) {
				await db
					.delete(capitalWithdrawalQuotes)
					.where(eq(capitalWithdrawalQuotes.investmentId, personalLotId));
				await db
					.delete(capitalInvestments)
					.where(eq(capitalInvestments.id, personalLotId));
			}
			if (factionLotId) {
				await db
					.delete(capitalWithdrawalQuotes)
					.where(eq(capitalWithdrawalQuotes.investmentId, factionLotId));
				await db
					.delete(capitalInvestments)
					.where(eq(capitalInvestments.id, factionLotId));
			}
			if (contactId) {
				await db
					.delete(capitalInvestorContacts)
					.where(eq(capitalInvestorContacts.id, contactId));
			}
			const investorIds = [personalInvestorId, factionInvestorId].filter(
				(id): id is string => Boolean(id),
			);
			if (investorIds.length > 0) {
				await db
					.delete(capitalAlertPreferences)
					.where(inArray(capitalAlertPreferences.investorId, investorIds));
				await db
					.delete(capitalAccess)
					.where(inArray(capitalAccess.investorId, investorIds));
				await db
					.delete(capitalInvestors)
					.where(inArray(capitalInvestors.id, investorIds));
			}
			if (createdSessionId) {
				await db
					.delete(userSessions)
					.where(eq(userSessions.id, createdSessionId));
			}
			if (createdUserId !== null) {
				await db.delete(users).where(eq(users.id, createdUserId));
			}
		}
	});

	test("creating a faction investor records every contact with full access", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const suffix = crypto.randomUUID().slice(0, 8);
		const factionId = 500_000 + Math.floor(Math.random() * 400_000);
		const adminTornId = 8_000_000 + Math.floor(Math.random() * 900_000);
		const viewerTornId = adminTornId + 1;
		let investorId: string | null = null;
		try {
			const response = await app.handle(
				new Request("http://localhost/v2/capital/admin/live/investors", {
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						kind: "faction",
						displayName: `Faction investor ${suffix}`,
						factionId,
						contacts: [
							{ tornId: adminTornId, name: "Contact One" },
							{
								tornId: viewerTornId,
								discordId: `contact-${suffix}`,
							},
						],
					}),
				}),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				investor: { id: string; kind: string; factionId: number | null };
			};
			investorId = body.investor.id;
			expect(body.investor.kind).toBe("faction");
			expect(body.investor.factionId).toBe(factionId);

			const contacts = await db
				.select({ id: capitalInvestorContacts.id })
				.from(capitalInvestorContacts)
				.where(eq(capitalInvestorContacts.investorId, body.investor.id));
			expect(contacts).toHaveLength(2);
		} finally {
			if (investorId) {
				await db
					.delete(capitalAccess)
					.where(eq(capitalAccess.investorId, investorId));
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, investorId));
			}
		}
	});

	test("creating an investor DMs every contact and adding a contact DMs only them", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const suffix = crypto.randomUUID().slice(0, 8);
		const factionId = 500_000 + Math.floor(Math.random() * 400_000);
		let investorId: string | null = null;
		try {
			enqueueBotEventSpy.mockClear();
			const response = await app.handle(
				new Request("http://localhost/v2/capital/admin/live/investors", {
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						kind: "faction",
						displayName: `Notify faction ${suffix}`,
						factionId,
						contacts: [
							{ discordId: `notify-a-${suffix}`, name: "First Contact" },
							{ discordId: `notify-b-${suffix}`, name: "Second Contact" },
						],
					}),
				}),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as { investor: { id: string } };
			investorId = body.investor.id;

			const created = (
				enqueueBotEventSpy.mock.calls as Array<
					[string, { recipientDiscordId: string; kind: string; title: string }]
				>
			)
				.filter((call) => call[0] === "capital_personal_alert")
				.map((call) => call[1]);
			expect(created).toHaveLength(2);
			expect(created.map((row) => row.recipientDiscordId).sort()).toEqual([
				`notify-a-${suffix}`,
				`notify-b-${suffix}`,
			]);
			expect(created.every((row) => row.kind === "investor_added")).toBe(true);
			expect(
				created.every((row) => row.title.includes("added as an investor")),
			).toBe(true);

			enqueueBotEventSpy.mockClear();
			const added = await app.handle(
				new Request(
					`http://localhost/v2/capital/admin/live/investors/${investorId}/contacts`,
					{
						method: "POST",
						headers: {
							...cookieFor(sessionId),
							"content-type": "application/json",
						},
						body: JSON.stringify({
							discordId: `notify-c-${suffix}`,
							name: "Third Contact",
						}),
					},
				),
			);
			expect(added.status).toBe(200);
			const addedAlerts = (
				enqueueBotEventSpy.mock.calls as Array<
					[string, { recipientDiscordId: string; kind: string }]
				>
			)
				.filter((call) => call[0] === "capital_personal_alert")
				.map((call) => call[1]);
			expect(addedAlerts).toHaveLength(1);
			expect(addedAlerts[0]).toMatchObject({
				recipientDiscordId: `notify-c-${suffix}`,
				kind: "investor_added",
			});
		} finally {
			if (investorId) {
				await db
					.delete(capitalAccess)
					.where(eq(capitalAccess.investorId, investorId));
				await db
					.delete(capitalInvestors)
					.where(eq(capitalInvestors.id, investorId));
			}
		}
	});

	test("capital rejects another dashboard origin", async () => {
		const blocked = await app.handle(
			new Request("http://localhost/v2/capital/public", {
				headers: { origin: "https://dashboard.blasted-labs.tech" },
			}),
		);
		expect(blocked.status).toBe(403);

		const allowed = await app.handle(
			new Request("http://localhost/v2/capital/public", {
				headers: { origin: "https://stocks.blasted-labs.tech" },
			}),
		);
		expect(allowed.status).toBe(200);
	});

	test("admin overview requires an owner session", async () => {
		const denied = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview"),
		);
		expect(denied.status).toBe(403);

		if (!sessionId) throw new Error("No session fixture.");
		const allowed = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview", {
				headers: cookieFor(sessionId),
			}),
		);
		expect(allowed.status).toBe(200);
		const body = (await allowed.json()) as {
			success: boolean;
			summary: { book: string };
			positions: unknown[];
		};
		expect(body.success).toBe(true);
		expect(body.summary.book).toBe("paper");
		expect(Array.isArray(body.positions)).toBe(true);
	});

	test("admin overview reports whole days held for open positions", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const stockId = 9_000_399;
		try {
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.insert(capitalPositions).values({
				book: "paper",
				stockId,
				shares: 10,
				costBasis: "100.000000",
				openedAt: new Date(Date.now() - 3 * 86_400_000 - 60_000),
			});

			const response = await app.handle(
				new Request("http://localhost/v2/capital/admin/paper/overview", {
					headers: cookieFor(sessionId),
				}),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				positions: Array<{ stockId: number; holdingDays: number | null }>;
			};
			const position = body.positions.find((row) => row.stockId === stockId);
			expect(position?.holdingDays).toBe(3);
		} finally {
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
		}
	});

	test("admin overview sorts open positions closest to the z-exit first", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const closerId = 9_000_410;
		const fartherId = 9_000_411;
		const day = 86_400_000;
		const base = Math.floor(Date.now() / day) * day;
		const closes = Array.from({ length: 20 }, (_, i) =>
			i % 2 === 0 ? "10.000000" : "11.000000",
		);
		const rows = (stockId: number) => [
			...closes.map((close, i) => ({
				stockId,
				intervalMinutes: 1_440,
				bucketStart: new Date(base - (20 - i) * day),
				open: close,
				high: close,
				low: close,
				close,
				shares: 1000,
				investors: 10,
			})),
		];
		try {
			for (const stockId of [closerId, fartherId]) {
				await db
					.delete(capitalMarketCandles)
					.where(eq(capitalMarketCandles.stockId, stockId));
				await db
					.delete(capitalMarketLatest)
					.where(eq(capitalMarketLatest.stockId, stockId));
				await db
					.delete(capitalPositions)
					.where(eq(capitalPositions.stockId, stockId));
			}
			// 20 alternating closes give an identical z-exit price for both
			// stocks, so the closer position is the one trading nearer to it.
			await db
				.insert(capitalMarketCandles)
				.values([...rows(closerId), ...rows(fartherId)]);
			await db.insert(capitalMarketLatest).values([
				{ stockId: closerId, price: "10.500000" },
				{ stockId: fartherId, price: "10.000000" },
			]);
			await db.insert(capitalPositions).values([
				{
					book: "paper",
					stockId: closerId,
					shares: 10,
					costBasis: "100.000000",
					entryPrice: "10.000000",
					openedAt: new Date(),
				},
				{
					book: "paper",
					stockId: fartherId,
					shares: 10,
					costBasis: "100.000000",
					entryPrice: "10.000000",
					openedAt: new Date(),
				},
			]);

			const response = await app.handle(
				new Request("http://localhost/v2/capital/admin/paper/overview", {
					headers: cookieFor(sessionId),
				}),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				positions: Array<{
					stockId: number;
					zExitPrice: string | null;
					zExitDistancePct: number | null;
				}>;
			};
			const closer = body.positions.find((row) => row.stockId === closerId);
			const farther = body.positions.find((row) => row.stockId === fartherId);
			expect(closer?.zExitPrice).toBeTruthy();
			expect(farther?.zExitPrice).toBeTruthy();
			expect(closer?.zExitDistancePct).toBeCloseTo(
				(Number(closer?.zExitPrice) / 10.5 - 1) * 100,
				6,
			);
			expect(closer?.zExitDistancePct ?? Infinity).toBeLessThan(
				farther?.zExitDistancePct ?? Infinity,
			);
			const closerIndex = body.positions.findIndex(
				(row) => row.stockId === closerId,
			);
			const fartherIndex = body.positions.findIndex(
				(row) => row.stockId === fartherId,
			);
			expect(closerIndex).toBeLessThan(fartherIndex);
			// Positions without a computed z-exit sort after every priced level.
			const nullIndex = body.positions.findIndex(
				(row) => row.zExitDistancePct === null,
			);
			if (nullIndex !== -1) expect(nullIndex).toBeGreaterThan(fartherIndex);
		} finally {
			for (const stockId of [closerId, fartherId]) {
				await db
					.delete(capitalMarketCandles)
					.where(eq(capitalMarketCandles.stockId, stockId));
				await db
					.delete(capitalMarketLatest)
					.where(eq(capitalMarketLatest.stockId, stockId));
				await db
					.delete(capitalPositions)
					.where(eq(capitalPositions.stockId, stockId));
			}
		}
	});

	test("payment intents carry no deposit cadence or payout-mode override", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const investors = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview", {
				headers: cookieFor(sessionId),
			}),
		);
		const overview = (await investors.json()) as {
			investors: Array<{ investor: { id: string } }>;
		};
		const investorId = overview.investors[0]?.investor.id;
		expect(investorId).toBeTruthy();
		if (!investorId) return;

		const response = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/payment-intents", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					kind: "deposit",
					investorId,
					frequency: "weekly",
					payoutMode: "reinvest",
					expectedAmount: "5000000",
				}),
			}),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			intent: {
				frequency: string | null;
				payoutMode: string;
				expectedAmount: string;
				referenceCode: string;
			};
		};
		// Payment intents no longer store deposit settings: the worker reads the
		// investor's current cadence and payout mode when a deposit is recorded.
		expect(body.intent.frequency).toBeNull();
		expect(body.intent.payoutMode).toBe("cash");
		expect(body.intent.expectedAmount).toBe("5000000.000000000000");
		expect(body.intent.referenceCode.startsWith("DEP-")).toBe(true);
	});

	test("live investors require a Torn ID and cannot be test investors", async () => {
		if (!sessionId) throw new Error("No session fixture.");

		const testKind = await app.handle(
			new Request("http://localhost/v2/capital/admin/live/investors", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					kind: "test",
					displayName: "Not A Live Test Investor",
					tornId: 1934909,
				}),
			}),
		);
		expect(testKind.status).toBe(400);

		const missingTornId = await app.handle(
			new Request("http://localhost/v2/capital/admin/live/investors", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					kind: "user",
					displayName: "Missing Torn ID",
				}),
			}),
		);
		expect(missingTornId.status).toBe(400);
	});

	test("money amounts must be plain decimal strings", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		// Rejected by the route schema before any ledger code runs: a malformed
		// amount must never become a $0 deposit or a generic 500.
		const response = await app.handle(
			new Request(
				"http://localhost/v2/capital/admin/paper/investors/00000000-0000-4000-8000-000000000000/deposits",
				{
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({ amount: "1,000" }),
				},
			),
		);
		expect(response.status).toBe(422); // Elysia's schema-validation client error.
	});

	test("the operator can deposit for a new investor with no dated entry gate", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const suffix = crypto.randomUUID().slice(0, 8);
		const [investor] = await db
			.insert(capitalInvestors)
			.values({
				book: "live",
				kind: "user",
				displayName: `early-entry-${suffix}`,
				tornId: 8_000_000 + Math.floor(Math.random() * 900_000),
				frequency: "weekly",
				payoutMode: "cash",
			})
			.returning();
		if (!investor) throw new Error("Failed to create early-entry fixture.");
		const markerId = capitalDepositStateId("live");
		const [priorMarker] = await db
			.select()
			.from(workerState)
			.where(eq(workerState.workerId, markerId))
			.limit(1);

		let investmentId: string | null = null;
		let intentId: string | null = null;
		try {
			// The desk records deposits for a brand-new investor at any time.
			setSystemTime(new Date("2026-12-21T12:00:00.000Z"));

			const intent = await app.handle(
				new Request("http://localhost/v2/capital/admin/live/payment-intents", {
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						kind: "deposit",
						investorId: investor.id,
						expectedAmount: "1000000000",
					}),
				}),
			);
			expect(intent.status).toBe(200);
			const intentBody = (await intent.json()) as {
				success: boolean;
				intent: { id: string };
			};
			expect(intentBody.success).toBe(true);
			intentId = intentBody.intent.id;

			const deposit = await app.handle(
				new Request(
					`http://localhost/v2/capital/admin/live/investors/${investor.id}/deposits`,
					{
						method: "POST",
						headers: {
							...cookieFor(sessionId),
							"content-type": "application/json",
						},
						body: JSON.stringify({ amount: "1000000000" }),
					},
				),
			);
			expect(deposit.status).toBe(200);
			const depositBody = (await deposit.json()) as {
				success: boolean;
				investmentId: string;
			};
			expect(depositBody.success).toBe(true);
			investmentId = depositBody.investmentId;

			const [lot] = await db
				.select()
				.from(capitalInvestments)
				.where(eq(capitalInvestments.id, investmentId))
				.limit(1);
			expect(lot?.investorId).toBe(investor.id);
			expect(Number(lot?.principal ?? 0)).toBe(1_000_000_000);
		} finally {
			setSystemTime();
			if (investmentId) {
				const id = investmentId;
				await cleanupCapitalLedgerFixtures(async (tx) => {
					await tx
						.delete(capitalTransactions)
						.where(eq(capitalTransactions.investmentId, id));
					await tx
						.delete(capitalAuditLog)
						.where(eq(capitalAuditLog.entityId, id));
				});
				await db
					.delete(capitalInvestments)
					.where(eq(capitalInvestments.id, investmentId));
			}
			if (intentId) {
				await db
					.delete(capitalPaymentIntents)
					.where(eq(capitalPaymentIntents.id, intentId));
			}
			if (priorMarker) {
				await db
					.update(workerState)
					.set({ details: priorMarker.details })
					.where(eq(workerState.workerId, markerId));
			} else {
				await db.delete(workerState).where(eq(workerState.workerId, markerId));
			}
			await db
				.delete(capitalInvestors)
				.where(eq(capitalInvestors.id, investor.id));
		}
	});

	test("a deposit creates a lot and appears in the desk", async () => {
		if (!sessionId) throw new Error("No session fixture.");

		const created = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/investors", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					displayName: "API Test Investor",
					frequency: "weekly",
					payoutMode: "cash",
				}),
			}),
		);
		expect(created.status).toBe(200);
		const createdBody = (await created.json()) as {
			investor: { id: string; kind: string; tornId: number | null };
		};
		expect(createdBody.investor.kind).toBe("test");
		expect(createdBody.investor.tornId).toBeNull();

		const deposit = await app.handle(
			new Request(
				`http://localhost/v2/capital/admin/paper/investors/${createdBody.investor.id}/deposits`,
				{
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						amount: "1000000",
					}),
				},
			),
		);
		expect(deposit.status).toBe(200);
		const depositBody = (await deposit.json()) as {
			success: boolean;
			investmentId: string;
		};
		expect(depositBody.success).toBe(true);

		// The deposit must also stamp the per-book marker the engine reads to
		// defer new entries.
		const [marker] = await db
			.select()
			.from(workerState)
			.where(eq(workerState.workerId, capitalDepositStateId("paper")))
			.limit(1);
		expect(marker).toBeDefined();
		const markedAt = new Date(marker?.details.lastDepositAt as string);
		expect(Number.isNaN(markedAt.getTime())).toBe(false);
		expect(Math.abs(Date.now() - markedAt.getTime())).toBeLessThan(60_000);

		const preferences = await app.handle(
			new Request(
				`http://localhost/v2/capital/admin/paper/investors/${createdBody.investor.id}`,
				{
					method: "PATCH",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({ payoutMode: "reinvest" }),
				},
			),
		);
		expect(preferences.status).toBe(200);

		const secondDeposit = await app.handle(
			new Request(
				`http://localhost/v2/capital/admin/paper/investors/${createdBody.investor.id}/deposits`,
				{
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						amount: "2000000",
					}),
				},
			),
		);
		expect(secondDeposit.status).toBe(200);

		const weeklyLots = await db
			.select()
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.investorId, createdBody.investor.id),
					eq(capitalInvestments.frequency, "weekly"),
				),
			);
		expect(weeklyLots).toHaveLength(2);
		expect(weeklyLots[0]?.nextPayoutAt?.toISOString()).toBe(
			weeklyLots[1]?.nextPayoutAt?.toISOString(),
		);
		expect(weeklyLots[1]?.payoutMode).toBe("reinvest");
		expect(weeklyLots[0]?.nextPayoutAt?.getUTCHours()).toBe(0);

		const overview = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview", {
				headers: cookieFor(sessionId),
			}),
		);
		expect(overview.status).toBe(200);
		const overviewBody = (await overview.json()) as {
			investors: Array<{
				investor: { displayName: string };
				principal: string;
				activeLots: number;
			}>;
		};
		const row = overviewBody.investors.find(
			(investor) => investor.investor.displayName === "API Test Investor",
		);
		expect(row?.principal).toBe("3000000");
		expect(row?.activeLots).toBe(2);
	});

	test("operator withdrawals waive performance and exit fees", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		await updateCapitalConfig(
			"paper",
			{ withdrawalPerformanceFeeEnabled: true, withdrawalExitFeeBps: 100 },
			null,
		);

		const overviewResponse = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview", {
				headers: cookieFor(sessionId),
			}),
		);
		const overview = (await overviewResponse.json()) as {
			investors: Array<{ investor: { id: string; kind: string } }>;
		};
		const operator = overview.investors.find(
			(row) => row.investor.kind === "operator",
		);
		expect(operator).toBeTruthy();
		if (!operator) return;

		const deposit = await app.handle(
			new Request(
				`http://localhost/v2/capital/admin/paper/investors/${operator.investor.id}/deposits`,
				{
					method: "POST",
					headers: {
						...cookieFor(sessionId),
						"content-type": "application/json",
					},
					body: JSON.stringify({ amount: "1000000" }),
				},
			),
		);
		expect(deposit.status).toBe(200);

		const quoted = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/withdrawals/quote", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					investorId: operator.investor.id,
					amount: "500000",
				}),
			}),
		);
		expect(quoted.status).toBe(200);
		const quoteBody = (await quoted.json()) as { quoteId: string };
		const request = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/withdrawals", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({ quoteId: quoteBody.quoteId }),
			}),
		);
		expect(request.status).toBe(200);
		const body = (await request.json()) as {
			request: {
				performanceFee: string;
				exitFee: string;
				netAmount: string;
				grossValue: string;
			};
		};
		expect(Number(body.request.performanceFee)).toBe(0);
		expect(Number(body.request.exitFee)).toBe(0);
		expect(body.request.netAmount).toBe(body.request.grossValue);

		await updateCapitalConfig(
			"paper",
			{ withdrawalPerformanceFeeEnabled: true, withdrawalExitFeeBps: 0 },
			null,
		);
	});

	test("operator payouts waive performance fees and do not book fee noise", async () => {
		if (!sessionId) throw new Error("No session fixture.");

		const overviewResponse = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview", {
				headers: cookieFor(sessionId),
			}),
		);
		const overview = (await overviewResponse.json()) as {
			investors: Array<{
				investor: { id: string; kind: string };
				activeLots: number;
			}>;
		};
		const operator = overview.investors.find(
			(row) => row.investor.kind === "operator",
		);
		expect(operator).toBeTruthy();
		if (!operator) return;

		// Fetch operator's active lot
		const [lot] = await db
			.select()
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, "paper"),
					eq(capitalInvestments.investorId, operator.investor.id),
					eq(capitalInvestments.status, "active"),
				),
			)
			.limit(1);
		expect(lot).toBeTruthy();
		if (!lot) return;

		// Seed a payout obligation for the operator lot with hypothetical fee
		const now = new Date();
		const [obligation] = await db
			.insert(capitalPayoutObligations)
			.values({
				book: "paper",
				investmentId: lot.id,
				investorId: operator.investor.id,
				frequency: "monthly",
				periodStart: lot.openedAt,
				periodEnd: now,
				dueAt: now,
				grossAmount: "100000",
				feeAmount: "20000",
				netAmount: "80000",
				paidAmount: "0",
				remainingAmount: "100000",
				status: "due",
				highWaterNav: lot.highWaterNav,
				navAtCreation: "1",
			})
			.returning();
		expect(obligation).toBeTruthy();
		if (!obligation) return;

		const payResponse = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/payouts/pay", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					obligationId: obligation.id,
				}),
			}),
		);
		expect(payResponse.status).toBe(200);

		// Verify no fee transaction was booked for this payout
		const feeTx = await db
			.select()
			.from(capitalTransactions)
			.where(
				and(
					eq(capitalTransactions.book, "paper"),
					eq(capitalTransactions.payoutId, obligation.id),
					eq(capitalTransactions.type, "fee"),
				),
			);
		expect(feeTx.length).toBe(0);
	});

	test("manual fills clamp a sell to the held shares", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const buy = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/fills", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					stockId: 9_000_020,
					side: "buy",
					shares: 1000,
					price: "10",
				}),
			}),
		);
		expect(buy.status).toBe(200);

		const sell = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/fills", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					stockId: 9_000_020,
					side: "sell",
					shares: 5000,
					price: "12",
				}),
			}),
		);
		expect(sell.status).toBe(200);
		const body = (await sell.json()) as { fill: { shares: number } };
		expect(body.fill.shares).toBe(1000);
	});

	test("manual fills reject an order from another book", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const [liveOrder] = await db
			.insert(capitalOrders)
			.values({
				book: "live",
				stockId: 9_000_021,
				side: "buy",
				status: "recommended",
				recommendedShares: 10,
				priceGuide: "10",
				expiresAt: new Date(Date.now() + 3_600_000),
			})
			.returning();
		const response = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/fills", {
				method: "POST",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					stockId: 9_000_021,
					side: "buy",
					shares: 10,
					price: "10",
					orderId: liveOrder?.id,
				}),
			}),
		);
		expect(response.status).toBe(400);
		if (liveOrder) {
			await db.delete(capitalOrders).where(eq(capitalOrders.id, liveOrder.id));
		}
	});

	test("an investor can read and change their own alert preferences", async () => {
		const suffix = crypto.randomUUID().slice(0, 8);
		const [investor] = await db
			.insert(capitalInvestors)
			.values({
				book: "live",
				kind: "user",
				displayName: `alert-test-${suffix}`,
				tornId: 9_000_000 + Math.floor(Math.random() * 100_000),
				frequency: "weekly",
				payoutMode: "cash",
			})
			.returning();
		const [user] = await db
			.insert(users)
			.values({
				discordId: `alerts-test-${suffix}`,
				username: `alerts-test-${suffix}`,
				role: "user",
			})
			.returning();
		if (!investor || !user) throw new Error("Failed to create alert fixture.");
		const [session] = await db
			.insert(userSessions)
			.values({
				userId: user.id,
				expiresAt: new Date(Date.now() + 86_400_000),
			})
			.returning();
		await db.insert(capitalAccess).values({
			book: "live",
			discordId: user.discordId,
			role: "investor",
			investorId: investor.id,
		});
		await db.insert(capitalAlertDelivery).values({
			discordUserId: user.discordId!,
			dmClosedAt: new Date(),
		});

		try {
			const read = await app.handle(
				new Request("http://localhost/v2/capital/me/alerts", {
					headers: cookieFor(session!.id),
				}),
			);
			expect(read.status).toBe(200);
			const body = (await read.json()) as {
				preferences: {
					payoutsEnabled: boolean;
					returnEnabled: boolean;
					digestEnabled: boolean;
				};
				delivery: { dmClosed: boolean } | null;
				botUserId: string;
			};
			expect(body.preferences.payoutsEnabled).toBe(true);
			expect(body.preferences.returnEnabled).toBe(true);
			expect(body.preferences.digestEnabled).toBe(true);
			expect(body.delivery?.dmClosed).toBe(true);

			const updated = await app.handle(
				new Request("http://localhost/v2/capital/me/alerts", {
					method: "PUT",
					headers: {
						...cookieFor(session!.id),
						"content-type": "application/json",
					},
					body: JSON.stringify({ returnEnabled: false, digestEnabled: false }),
				}),
			);
			expect(updated.status).toBe(200);
			const changed = (await updated.json()) as {
				preferences: {
					payoutsEnabled: boolean;
					returnEnabled: boolean;
					digestEnabled: boolean;
				};
			};
			expect(changed.preferences.payoutsEnabled).toBe(true);
			expect(changed.preferences.returnEnabled).toBe(false);
			expect(changed.preferences.digestEnabled).toBe(false);

			const otherRecipient = await getCapitalAlertPreferences(
				investor.id,
				`another-recipient-${suffix}`,
			);
			expect(otherRecipient.digestEnabled).toBe(true);
		} finally {
			await db
				.delete(capitalAccess)
				.where(eq(capitalAccess.investorId, investor.id));
			await db
				.delete(capitalAlertPreferences)
				.where(eq(capitalAlertPreferences.investorId, investor.id));
			await db
				.delete(capitalAlertDelivery)
				.where(eq(capitalAlertDelivery.discordUserId, user.discordId!));
			await db
				.delete(capitalInvestors)
				.where(eq(capitalInvestors.id, investor.id));
			await db.delete(userSessions).where(eq(userSessions.id, session!.id));
			await db.delete(users).where(eq(users.id, user.id));
		}
	});

	test("paper reset clears everything and recreates the operator", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const reset = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/reset", {
				method: "POST",
				headers: cookieFor(sessionId),
			}),
		);
		expect(reset.status).toBe(200);

		const overview = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/overview", {
				headers: cookieFor(sessionId),
			}),
		);
		expect(overview.status).toBe(200);
		const body = (await overview.json()) as {
			summary: { cash: string; positionsValue: string };
			investors: Array<{ investor: { kind: string } }>;
			positions: unknown[];
			recentFills: unknown[];
		};
		expect(body.investors).toHaveLength(1);
		expect(body.investors[0]?.investor.kind).toBe("operator");
		expect(body.positions).toHaveLength(0);
		expect(body.recentFills).toHaveLength(0);
		expect(Number(body.summary.cash)).toBe(0);
		expect(Number(body.summary.positionsValue)).toBe(0);
	});

	test("desk fills are paginated newest-first", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const base = Date.now() - 60_000;
		const created = await db
			.insert(capitalFills)
			.values(
				[1, 2, 3].map((offset) => ({
					book: "paper" as const,
					stockId: 9_000_100 + offset,
					side: "buy" as const,
					shares: 10 * offset,
					price: "10.000000",
					notional: `${100 * offset}.000000`,
					source: "manual" as const,
					occurredAt: new Date(base + offset * 1_000),
				})),
			)
			.returning();
		const buyIds = created.map((row) => row.id);
		try {
			const admin = await app.handle(
				new Request(
					"http://localhost/v2/capital/admin/paper/fills?page=2&pageSize=2",
					{ headers: cookieFor(sessionId) },
				),
			);
			expect(admin.status).toBe(200);
			const adminBody = (await admin.json()) as {
				fills: Array<{ id: string }>;
				pagination: { total: number; hasPrevPage: boolean };
			};
			expect(adminBody.fills).toHaveLength(1);
			expect(adminBody.fills[0]?.id).toBe(buyIds[0]);
			expect(adminBody.pagination.total).toBe(3);
			expect(adminBody.pagination.hasPrevPage).toBe(true);
		} finally {
			await db.delete(capitalFills).where(inArray(capitalFills.id, buyIds));
		}
	});

	test("days running and unit price history start at the first opened position", async () => {
		const before = await app.handle(
			new Request("http://localhost/v2/capital/public?book=paper"),
		);
		expect(before.status).toBe(200);
		const beforeBody = (await before.json()) as {
			summary: { daysRunning: number | null };
			performance: Array<{ capturedAtIso: string }>;
		};
		expect(beforeBody.summary.daysRunning).toBeNull();
		expect(beforeBody.performance).toEqual([]);

		const openedAt = new Date(Date.now() - 10 * 86_400_000);
		const [fill] = await db
			.insert(capitalFills)
			.values({
				book: "paper",
				stockId: 9_000_300,
				side: "buy",
				shares: 10,
				price: "10.000000",
				notional: "100.000000",
				source: "manual",
				occurredAt: openedAt,
			})
			.returning();
		// Daily snapshots bracket the first buy: the day before it opened is
		// idle book history and must not appear in the chart, while the bucket
		// containing the fill is the first plotted point.
		const bucket = new Date(
			Date.UTC(
				openedAt.getUTCFullYear(),
				openedAt.getUTCMonth(),
				openedAt.getUTCDate(),
			),
		);
		const beforeBucket = new Date(bucket.getTime() - 86_400_000);
		const afterBucket = new Date(bucket.getTime() + 86_400_000);
		const snapshot = (capturedAt: Date, navPerUnit: string) => ({
			book: "paper" as const,
			capturedAt,
			granularity: "daily",
			cash: "100",
			positionsValue: "0",
			totalValue: "100",
			unitsOutstanding: "100",
			navPerUnit,
			investedCapital: "100",
			cumulativePayouts: "0",
			cumulativeFees: "0",
			investorCount: 0,
		});
		const snapshotRows = await db
			.insert(capitalNavSnapshots)
			.values([
				snapshot(beforeBucket, "1"),
				snapshot(bucket, "1.01"),
				snapshot(afterBucket, "1.02"),
			])
			.returning();
		try {
			const after = await app.handle(
				new Request("http://localhost/v2/capital/public?book=paper"),
			);
			expect(after.status).toBe(200);
			const afterBody = (await after.json()) as {
				summary: { daysRunning: number | null };
				performance: Array<{ capturedAtIso: string; navPerUnit: string }>;
			};
			expect(afterBody.summary.daysRunning).toBe(10);
			expect(afterBody.performance[0]?.capturedAtIso).toBe(
				bucket.toISOString(),
			);
			expect(
				afterBody.performance.map((point) => point.capturedAtIso),
			).not.toContain(beforeBucket.toISOString());
		} finally {
			await db.delete(capitalNavSnapshots).where(
				inArray(
					capitalNavSnapshots.id,
					snapshotRows.map((row) => row.id),
				),
			);
			if (fill) {
				await db.delete(capitalFills).where(eq(capitalFills.id, fill.id));
			}
		}
	});

	test("minute unit price history covers the last 24 hours from the first position", async () => {
		const minute = 60_000;
		const floorMinute = (at: number) =>
			new Date(Math.floor(at / minute) * minute);
		const now = Date.now();
		const firstBuyAt = new Date(
			floorMinute(now - 30 * 60 * minute).getTime() + 15_000,
		);
		const [fill] = await db
			.insert(capitalFills)
			.values({
				book: "paper",
				stockId: 9_000_301,
				side: "buy",
				shares: 10,
				price: "10.000000",
				notional: "100.000000",
				source: "manual",
				occurredAt: firstBuyAt,
			})
			.returning();
		const snapshot = (capturedAt: Date, navPerUnit: string) => ({
			book: "paper" as const,
			capturedAt,
			granularity: "minute",
			cash: "100",
			positionsValue: "0",
			totalValue: "100",
			unitsOutstanding: "100",
			navPerUnit,
			investedCapital: "100",
			cumulativePayouts: "0",
			cumulativeFees: "0",
			investorCount: 0,
		});
		const atBuyBucket = floorMinute(firstBuyAt.getTime());
		const outsideWindow = floorMinute(now - 25 * 60 * minute);
		const twoHoursAgo = floorMinute(now - 2 * 60 * minute);
		const oneHourAgo = floorMinute(now - 60 * minute);
		const snapshotRows = await db
			.insert(capitalNavSnapshots)
			.values([
				snapshot(atBuyBucket, "1"),
				snapshot(outsideWindow, "1.01"),
				snapshot(twoHoursAgo, "1.02"),
				snapshot(oneHourAgo, "1.03"),
			])
			.returning();
		try {
			const response = await app.handle(
				new Request(
					"http://localhost/v2/capital/public?book=paper&granularity=minute",
				),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				performance: Array<{ capturedAtIso: string; navPerUnit: string }>;
			};
			const captured = body.performance.map((point) => point.capturedAtIso);
			expect(captured).toContain(twoHoursAgo.toISOString());
			expect(captured).toContain(oneHourAgo.toISOString());
			expect(captured).not.toContain(atBuyBucket.toISOString());
			expect(captured).not.toContain(outsideWindow.toISOString());
			expect(body.performance[0]?.capturedAtIso).toBe(
				twoHoursAgo.toISOString(),
			);
		} finally {
			await db.delete(capitalNavSnapshots).where(
				inArray(
					capitalNavSnapshots.id,
					snapshotRows.map((row) => row.id),
				),
			);
			if (fill) {
				await db.delete(capitalFills).where(eq(capitalFills.id, fill.id));
			}
		}
	});

	test("hourly unit price history covers the last 30 days from the first position", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const hour = 3_600_000;
		const floorHour = (at: number) => new Date(Math.floor(at / hour) * hour);
		const now = Date.now();
		const daysAgo = (days: number) => floorHour(now - days * 24 * hour);
		const firstBuyAt = new Date(daysAgo(45).getTime() + 15_000);
		const [fill] = await db
			.insert(capitalFills)
			.values({
				book: "paper",
				stockId: 9_000_301,
				side: "buy",
				shares: 10,
				price: "10.000000",
				notional: "100.000000",
				source: "manual",
				occurredAt: firstBuyAt,
			})
			.returning();
		const snapshot = (capturedAt: Date, navPerUnit: string) => ({
			book: "paper" as const,
			capturedAt,
			granularity: "hourly",
			cash: "100",
			positionsValue: "0",
			totalValue: "100",
			unitsOutstanding: "100",
			navPerUnit,
			investedCapital: "100",
			cumulativePayouts: "0",
			cumulativeFees: "0",
			investorCount: 0,
		});
		const tooOld = daysAgo(40);
		const tenDaysAgo = daysAgo(10);
		const eightDaysAgo = daysAgo(8);
		const oneDayAgo = daysAgo(1);
		const snapshotRows = await db
			.insert(capitalNavSnapshots)
			.values([
				snapshot(tooOld, "1.01"),
				snapshot(tenDaysAgo, "1.02"),
				snapshot(eightDaysAgo, "1.03"),
				snapshot(oneDayAgo, "1.04"),
			])
			.returning();
		try {
			const publicResponse = await app.handle(
				new Request(
					"http://localhost/v2/capital/public?book=paper&granularity=hourly",
				),
			);
			expect(publicResponse.status).toBe(200);
			const publicBody = (await publicResponse.json()) as {
				performance: Array<{ capturedAtIso: string }>;
			};
			const publicCaptured = publicBody.performance.map(
				(point) => point.capturedAtIso,
			);
			expect(publicCaptured).toContain(tenDaysAgo.toISOString());
			expect(publicCaptured).toContain(eightDaysAgo.toISOString());
			expect(publicCaptured).toContain(oneDayAgo.toISOString());
			expect(publicCaptured).not.toContain(tooOld.toISOString());
			expect(publicBody.performance[0]?.capturedAtIso).toBe(
				tenDaysAgo.toISOString(),
			);

			const adminResponse = await app.handle(
				new Request(
					"http://localhost/v2/capital/admin/paper/performance?granularity=hourly",
					{ headers: cookieFor(sessionId) },
				),
			);
			expect(adminResponse.status).toBe(200);
			const adminBody = (await adminResponse.json()) as {
				performance: Array<{ capturedAtIso: string }>;
			};
			const adminCaptured = adminBody.performance.map(
				(point) => point.capturedAtIso,
			);
			expect(adminCaptured).toContain(eightDaysAgo.toISOString());
			expect(adminCaptured).not.toContain(tooOld.toISOString());
		} finally {
			await db.delete(capitalNavSnapshots).where(
				inArray(
					capitalNavSnapshots.id,
					snapshotRows.map((row) => row.id),
				),
			);
			if (fill) {
				await db.delete(capitalFills).where(eq(capitalFills.id, fill.id));
			}
		}
	});

	test("position unrealized P/L history replays fills over minute closes", async () => {
		const stockId = 9_000_302;
		const minute = 60_000;
		const base = Math.floor((Date.now() - 4 * minute) / minute) * minute;
		const at = (offsetMinutes: number, extraMs = 0) =>
			new Date(base + offsetMinutes * minute + extraMs);
		try {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));

			await db.insert(capitalPositions).values({
				book: "paper",
				stockId,
				shares: 50,
				costBasis: "500.500000",
				realized: "99.000000",
				entryPrice: "10.000000",
				openedAt: at(0, 30_000),
			});
			await db.insert(capitalFills).values([
				{
					book: "paper",
					stockId,
					side: "buy",
					shares: 100,
					price: "10.000000",
					notional: "1000.000000",
					fees: "1.000000",
					source: "manual",
					occurredAt: at(0, 30_000),
				},
				{
					book: "paper",
					stockId,
					side: "sell",
					shares: 50,
					price: "12.000000",
					notional: "600.000000",
					fees: "0.500000",
					source: "manual",
					occurredAt: at(2, 30_000),
				},
				// Closes the term: only completed trades have public history.
				{
					book: "paper",
					stockId,
					side: "sell",
					shares: 50,
					price: "9.000000",
					notional: "450.000000",
					fees: "0.500000",
					source: "manual",
					occurredAt: at(3, 30_000),
				},
			]);
			const candle = (offsetMinutes: number, close: string) => ({
				stockId,
				intervalMinutes: 1,
				bucketStart: at(offsetMinutes),
				open: close,
				high: close,
				low: close,
				close,
				shares: 1000,
				investors: 10,
			});
			await db
				.insert(capitalMarketCandles)
				.values([
					candle(0, "10.500000"),
					candle(1, "11.000000"),
					candle(2, "12.000000"),
					candle(3, "9.000000"),
				]);

			const response = await app.handle(
				new Request(
					`http://localhost/v2/capital/public/positions/${stockId}/pnl-history?book=paper`,
				),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				success: boolean;
				stockId: number;
				sampled: boolean;
				points: Array<{
					capturedAtIso: string;
					unrealizedPnl: string;
					unrealizedPnlPct: number | null;
					shares: number;
				}>;
			};
			expect(body.success).toBe(true);
			expect(body.stockId).toBe(stockId);
			expect(body.sampled).toBe(false);
			// The closing minute has nothing left open, so the term ends at minute 2.
			expect(body.points).toHaveLength(3);
			// Minute 0: 100 × $10.50 − ($1,000 + $1) = $49.
			expect(Number(body.points[0]?.unrealizedPnl)).toBeCloseTo(49, 4);
			expect(body.points[0]?.shares).toBe(100);
			// Minute 2: the 50-share sale lands first — 50 × $12 − $500.50.
			expect(Number(body.points[2]?.unrealizedPnl)).toBeCloseTo(99.5, 4);
			expect(body.points[2]?.shares).toBe(50);
			expect(body.points[2]?.unrealizedPnlPct).toBeCloseTo(
				(99.5 / 500.5) * 100,
				4,
			);
		} finally {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));
		}
	});

	test("an open position's history is desk-only", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const stockId = 9_000_303;
		const minute = 60_000;
		const base = Math.floor((Date.now() - 3 * minute) / minute) * minute;
		const at = (offsetMinutes: number, extraMs = 0) =>
			new Date(base + offsetMinutes * minute + extraMs);
		try {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));
			await db.insert(capitalFills).values({
				book: "paper",
				stockId,
				side: "buy",
				shares: 10,
				price: "10.000000",
				notional: "100.000000",
				fees: "0.000000",
				source: "manual",
				occurredAt: at(0, 30_000),
			});
			await db.insert(capitalMarketCandles).values([
				{
					stockId,
					intervalMinutes: 1,
					bucketStart: at(0),
					open: "10.000000",
					high: "10.000000",
					low: "10.000000",
					close: "10.000000",
					shares: 1000,
					investors: 10,
				},
				{
					stockId,
					intervalMinutes: 1,
					bucketStart: at(1),
					open: "11.000000",
					high: "11.000000",
					low: "11.000000",
					close: "11.000000",
					shares: 1000,
					investors: 10,
				},
			]);

			const publicResponse = await app.handle(
				new Request(
					`http://localhost/v2/capital/public/positions/${stockId}/pnl-history?book=paper`,
				),
			);
			expect(publicResponse.status).toBe(200);
			const publicBody = (await publicResponse.json()) as {
				success: boolean;
				warnings: string[];
			};
			expect(publicBody.success).toBe(false);
			expect(publicBody.warnings.join(" ")).toContain("still open");

			const adminResponse = await app.handle(
				new Request(
					`http://localhost/v2/capital/admin/paper/positions/${stockId}/pnl-history`,
					{ headers: cookieFor(sessionId) },
				),
			);
			expect(adminResponse.status).toBe(200);
			const adminBody = (await adminResponse.json()) as {
				success: boolean;
				points: Array<{ shares: number }>;
			};
			expect(adminBody.success).toBe(true);
			expect(adminBody.points.length).toBeGreaterThan(0);
			expect(adminBody.points[0]?.shares).toBe(10);

			const denied = await app.handle(
				new Request(
					`http://localhost/v2/capital/admin/paper/positions/${stockId}/pnl-history`,
				),
			);
			expect(denied.status).toBe(403);

			const performance = await app.handle(
				new Request(
					"http://localhost/v2/capital/admin/paper/performance?granularity=hourly",
					{ headers: cookieFor(sessionId) },
				),
			);
			expect(performance.status).toBe(200);
			const performanceBody = (await performance.json()) as {
				success: boolean;
				performance: unknown[];
			};
			expect(performanceBody.success).toBe(true);
			expect(Array.isArray(performanceBody.performance)).toBe(true);
		} finally {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));
		}
	});

	test("a top-up buy updates average cost and unrealized P/L percentage", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const stockId = 9_000_304;
		const minute = 60_000;
		const base = Math.floor((Date.now() - 4 * minute) / minute) * minute;
		const at = (offsetMinutes: number, extraMs = 0) =>
			new Date(base + offsetMinutes * minute + extraMs);
		try {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));

			await db.insert(capitalPositions).values({
				book: "paper",
				stockId,
				shares: 150,
				costBasis: "1551.500000",
				realized: "0",
				entryPrice: "10.000000",
				openedAt: at(0, 30_000),
			});
			await db.insert(capitalFills).values([
				{
					book: "paper",
					stockId,
					side: "buy",
					shares: 100,
					price: "10.000000",
					notional: "1000.000000",
					fees: "1.000000",
					source: "manual",
					occurredAt: at(0, 30_000),
				},
				{
					book: "paper",
					stockId,
					side: "buy",
					shares: 50,
					price: "11.000000",
					notional: "550.000000",
					fees: "0.500000",
					source: "manual",
					occurredAt: at(1, 30_000),
				},
			]);
			const candle = (offsetMinutes: number, close: string) => ({
				stockId,
				intervalMinutes: 1,
				bucketStart: at(offsetMinutes),
				open: close,
				high: close,
				low: close,
				close,
				shares: 1000,
				investors: 10,
			});
			await db
				.insert(capitalMarketCandles)
				.values([
					candle(0, "10.500000"),
					candle(1, "11.000000"),
					candle(2, "12.000000"),
				]);

			const response = await app.handle(
				new Request(
					`http://localhost/v2/capital/admin/paper/positions/${stockId}/pnl-history`,
					{ headers: cookieFor(sessionId) },
				),
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				success: boolean;
				entryPrice: string | null;
				averageCost: string | null;
				points: Array<{
					shares: number;
					unrealizedPnl: string;
					unrealizedPnlPct: number | null;
				}>;
			};
			expect(body.success).toBe(true);
			expect(Number(body.entryPrice)).toBeCloseTo(10, 4);
			expect(Number(body.averageCost)).toBeCloseTo(1551.5 / 150, 4);
			expect(body.points).toHaveLength(3);
			expect(body.points[0]?.shares).toBe(100);
			expect(body.points[0]?.unrealizedPnlPct).toBeCloseTo(
				(49 / 1001) * 100,
				4,
			);
			expect(body.points[1]?.shares).toBe(150);
			expect(body.points[1]?.unrealizedPnlPct).toBeCloseTo(
				(98.5 / 1551.5) * 100,
				4,
			);
			expect(body.points[2]?.unrealizedPnlPct).toBeCloseTo(
				(248.5 / 1551.5) * 100,
				4,
			);
		} finally {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));
		}
	});

	test("position P/L history buckets by granularity over the whole term", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const session = sessionId;
		const stockId = 9_000_305;
		const minute = 60_000;
		const day = 86_400_000;
		const base = Math.floor((Date.now() - 3 * day) / day) * day;
		const at = (offsetMinutes: number, extraMs = 0) =>
			new Date(base + offsetMinutes * minute + extraMs);
		try {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));
			await db.insert(capitalFills).values({
				book: "paper",
				stockId,
				side: "buy",
				shares: 100,
				price: "10.000000",
				notional: "1000.000000",
				fees: "1.000000",
				source: "manual",
				occurredAt: at(0, 30_000),
			});
			const candle = (offsetMinutes: number, close: string) => ({
				stockId,
				intervalMinutes: 1,
				bucketStart: at(offsetMinutes),
				open: close,
				high: close,
				low: close,
				close,
				shares: 1000,
				investors: 10,
			});
			await db
				.insert(capitalMarketCandles)
				.values([
					candle(0, "10.500000"),
					candle(1, "11.000000"),
					candle(60, "12.000000"),
					candle(61, "13.000000"),
					candle(1_440, "14.000000"),
					candle(1_441, "15.000000"),
				]);

			const historyAt = async (granularity?: string) => {
				const suffix = granularity ? `?granularity=${granularity}` : "";
				const response = await app.handle(
					new Request(
						`http://localhost/v2/capital/admin/paper/positions/${stockId}/pnl-history${suffix}`,
						{ headers: cookieFor(session) },
					),
				);
				expect(response.status).toBe(200);
				return (await response.json()) as {
					success: boolean;
					granularity: string;
					points: Array<{
						capturedAtIso: string;
						price: string;
						unrealizedPnlPct: number | null;
					}>;
				};
			};

			const minuteHistory = await historyAt();
			expect(minuteHistory.success).toBe(true);
			expect(minuteHistory.granularity).toBe("minute");
			// The default minute view keeps the whole term (three days here), not
			// just a trailing 24-hour window.
			expect(minuteHistory.points).toHaveLength(6);
			expect(minuteHistory.points.map((point) => Number(point.price))).toEqual([
				10.5, 11, 12, 13, 14, 15,
			]);

			const hourlyHistory = await historyAt("hourly");
			expect(hourlyHistory.granularity).toBe("hourly");
			// Each hour keeps its last minute mark: minute 1, minute 61 and
			// minute 1441. The point remains a real mark (not an average).
			expect(hourlyHistory.points.map((point) => Number(point.price))).toEqual([
				11, 13, 15,
			]);
			expect(hourlyHistory.points.map((point) => point.capturedAtIso)).toEqual([
				at(1).toISOString(),
				at(61).toISOString(),
				at(1_441).toISOString(),
			]);

			const dailyHistory = await historyAt("daily");
			expect(dailyHistory.granularity).toBe("daily");
			expect(dailyHistory.points.map((point) => Number(point.price))).toEqual([
				13, 15,
			]);
			expect(dailyHistory.points.map((point) => point.capturedAtIso)).toEqual([
				at(61).toISOString(),
				at(1_441).toISOString(),
			]);
		} finally {
			await db
				.delete(capitalMarketCandles)
				.where(eq(capitalMarketCandles.stockId, stockId));
			await db
				.delete(capitalPositions)
				.where(eq(capitalPositions.stockId, stockId));
			await db.delete(capitalFills).where(eq(capitalFills.stockId, stockId));
		}
	});
});
