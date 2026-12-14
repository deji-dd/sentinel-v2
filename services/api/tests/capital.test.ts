import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
	and,
	capitalAccess,
	capitalAlertDelivery,
	capitalAlertPreferences,
	capitalDepositStateId,
	capitalFills,
	capitalInvestments,
	capitalInvestors,
	capitalMarketCandles,
	capitalNavSnapshots,
	capitalOrders,
	capitalPayoutObligations,
	capitalPositions,
	capitalTransactions,
	db,
	eq,
	inArray,
	resetCapitalPaperBook,
	updateCapitalConfig,
	users,
	userSessions,
	workerState,
} from "@sentinel/database";

import { app } from "../src/app";

function cookieFor(sessionId: string): Record<string, string> {
	return { cookie: `session=${sessionId}` };
}

let userId: number | null = null;
let sessionId: string | null = null;

beforeAll(async () => {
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
	if (userId !== null) {
		await db.delete(users).where(eq(users.id, userId));
	}
	await updateCapitalConfig(
		"paper",
		{ publicShowHoldings: true, minEntryScore: 65 },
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
	});

	test("serves the shareable stats card as SVG and PNG", async () => {
		const svgResponse = await app.handle(
			new Request("http://localhost/v2/capital/public/card.svg"),
		);
		expect(svgResponse.status).toBe(200);
		expect(svgResponse.headers.get("content-type")).toContain("image/svg+xml");
		const svg = await svgResponse.text();
		expect(svg).toContain("<svg");
		expect(svg).toContain("UNIT PRICE");

		const pngResponse = await app.handle(
			new Request("http://localhost/v2/capital/public/card.png"),
		);
		expect(pngResponse.status).toBe(200);
		expect(pngResponse.headers.get("content-type")).toBe("image/png");
		const png = new Uint8Array(await pngResponse.arrayBuffer());
		// PNG magic number: the render actually produced an image.
		expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
	});

	test("serves the stats card on the short root alias", async () => {
		const response = await app.handle(new Request("http://localhost/card.png"));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("image/png");
		const png = new Uint8Array(await response.arrayBuffer());
		expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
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
			positions: unknown[];
			investors: unknown[];
		};
		expect(body.success).toBe(true);
		expect(body.summary.book).toBe("paper");
		expect(body.warnings.some((warning) => warning.includes("Simulated"))).toBe(
			true,
		);
		expect(Array.isArray(body.trades)).toBe(true);
		expect(Array.isArray(body.holdings)).toBe(true);
		expect(Array.isArray(body.positions)).toBe(true);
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
			};
			const row = body.investors.find((i) => Number(i.principal) === 2_000_000);
			expect(row).toBeDefined();
			expect(row?.displayName).toBeUndefined();
		} finally {
			if (lotId) {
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

	test("settings update accepts a partial typed patch", async () => {
		if (!sessionId) throw new Error("No session fixture.");
		const response = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/settings", {
				method: "PUT",
				headers: {
					...cookieFor(sessionId),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					publicShowHoldings: true,
					minEntryScore: 70,
					// Sizing is hardcoded policy now; the API must ignore this.
					maxPositions: 8,
				}),
			}),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			settings: {
				publicShowHoldings: boolean;
				maxPositions: number;
				minEntryScore: number;
			};
		};
		expect(body.settings.publicShowHoldings).toBe(true);
		expect(body.settings.minEntryScore).toBe(70);
		expect(body.settings.maxPositions).toBe(12);
	});

	test("payment intents carry the deposit cadence", async () => {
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
				frequency: string;
				expectedAmount: string;
				referenceCode: string;
			};
		};
		expect(body.intent.frequency).toBe("weekly");
		expect(body.intent.expectedAmount).toBe("5000000.000000");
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

		const request = await app.handle(
			new Request("http://localhost/v2/capital/admin/paper/withdrawals", {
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
			expect(body.preferences.digestEnabled).toBe(false);
			expect(body.delivery?.dmClosed).toBe(true);

			const updated = await app.handle(
				new Request("http://localhost/v2/capital/me/alerts", {
					method: "PUT",
					headers: {
						...cookieFor(session!.id),
						"content-type": "application/json",
					},
					body: JSON.stringify({ returnEnabled: false, digestEnabled: true }),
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
			expect(changed.preferences.digestEnabled).toBe(true);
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

	test("recent trades are paginated newest-first on public and admin endpoints", async () => {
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
		const ids = created.map((row) => row.id);
		try {
			const first = await app.handle(
				new Request(
					"http://localhost/v2/capital/public/trades?book=paper&page=1&pageSize=2",
				),
			);
			expect(first.status).toBe(200);
			const firstBody = (await first.json()) as {
				trades: Array<{ id: string }>;
				pagination: {
					page: number;
					pageSize: number;
					total: number;
					totalPages: number;
					hasNextPage: boolean;
					hasPrevPage: boolean;
				};
			};
			expect(firstBody.trades).toHaveLength(2);
			expect(firstBody.trades[0]?.id).toBe(ids[2]);
			expect(firstBody.pagination).toEqual({
				page: 1,
				pageSize: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			});

			const second = await app.handle(
				new Request(
					"http://localhost/v2/capital/public/trades?book=paper&page=2&pageSize=2",
				),
			);
			expect(second.status).toBe(200);
			const secondBody = (await second.json()) as {
				trades: Array<{ id: string }>;
			};
			expect(secondBody.trades).toHaveLength(1);
			expect(secondBody.trades[0]?.id).toBe(ids[0]);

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
			expect(adminBody.fills[0]?.id).toBe(ids[0]);
			expect(adminBody.pagination.total).toBe(3);
			expect(adminBody.pagination.hasPrevPage).toBe(true);
		} finally {
			await db.delete(capitalFills).where(inArray(capitalFills.id, ids));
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

		const openedAt = new Date(Date.now() - (10 * 86_400_000 + 7_200_000));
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
			expect(body.points).toHaveLength(4);
			// Minute 0: 100 × $10.50 − ($1,000 + $1) = $49.
			expect(Number(body.points[0]?.unrealizedPnl)).toBeCloseTo(49, 4);
			expect(body.points[0]?.shares).toBe(100);
			// Minute 2: the 50-share sale lands first — 50 × $12 − $500.50.
			expect(Number(body.points[2]?.unrealizedPnl)).toBeCloseTo(99.5, 4);
			expect(body.points[2]?.shares).toBe(50);
			// Minute 3: 50 × $9 − $500.50 = −$50.50 (below break-even).
			expect(Number(body.points[3]?.unrealizedPnl)).toBeCloseTo(-50.5, 4);
			expect(body.points[3]?.unrealizedPnlPct).toBeCloseTo(
				(-50.5 / 500.5) * 100,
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
});
