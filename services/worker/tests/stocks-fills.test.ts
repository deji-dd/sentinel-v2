import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
	and,
	capitalFills,
	capitalOrders,
	capitalPositions,
	capitalTransactions,
	db,
	eq,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";
import type { CapitalAlertPayload } from "@sentinel/schemas";

import { workerEvents } from "../src/lib/events";
import {
	ensureStockFillsSubscription,
	stopStockFillsSubscription,
} from "../src/subscribers/stocks/fills";

const STOCK_ID = 900021;
const LOG_ID = `test-fill-ack-${crypto.randomUUID().slice(0, 8)}`;

async function cleanup(): Promise<void> {
	await db.delete(capitalFills).where(eq(capitalFills.sourceLogId, LOG_ID));
	await db
		.delete(capitalTransactions)
		.where(
			and(
				eq(capitalTransactions.book, "live"),
				eq(capitalTransactions.stockId, STOCK_ID),
			),
		);
	await db
		.delete(capitalOrders)
		.where(
			and(eq(capitalOrders.book, "live"), eq(capitalOrders.stockId, STOCK_ID)),
		);
	await db
		.delete(capitalPositions)
		.where(
			and(
				eq(capitalPositions.book, "live"),
				eq(capitalPositions.stockId, STOCK_ID),
			),
		);
}

describe("stock fill acknowledgement alerts", () => {
	beforeAll(async () => {
		await cleanup();
		ensureStockFillsSubscription();
	});

	afterAll(async () => {
		stopStockFillsSubscription();
		await cleanup();
	});

	test("a log-matched live buy books the fill and replaces the original alert", async () => {
		const calls: Array<{ action: string; data: unknown }> = [];
		const spy = spyOn(queueModule, "enqueueBotEvent").mockImplementation(
			async (action, data) => {
				calls.push({ action, data });
				return {} as never;
			},
		);

		try {
			const now = new Date();
			const [order] = await db
				.insert(capitalOrders)
				.values({
					book: "live",
					stockId: STOCK_ID,
					side: "buy",
					status: "recommended",
					recommendedShares: 1000,
					filledShares: 0,
					priceGuide: "100",
					score: 80,
					rationale: "test",
					stopPrice: "98",
					targetPrice: "104",
					discordChannelId: "dm-channel-1",
					discordMessageId: "original-message-1",
					generatedAt: new Date(now.getTime() - 60_000),
					expiresAt: new Date(now.getTime() + 3_600_000),
				})
				.returning();
			if (!order) throw new Error("fixture order failed");

			workerEvents.emit(
				"logs_inserted",
				[
					{
						id: LOG_ID,
						timestamp: Math.floor(now.getTime() / 1000),
						details: { id: 5510 },
						data: {
							data: {
								stock: STOCK_ID,
								amount: 1000,
								worth: 100_000,
								price: 100,
							},
						},
					},
				] as never,
				{ source: "forward" },
			);

			// The subscriber is fire-and-forget; poll for the replacement.
			let replacement:
				| {
						channelId?: string | null;
						messageId?: string | null;
						alert?: CapitalAlertPayload;
				  }
				| undefined;
			for (let attempt = 0; attempt < 50 && !replacement; attempt++) {
				const call = calls.find((c) => c.action === "capital_alert_replace");
				replacement = call?.data as typeof replacement;
				if (!replacement) await new Promise((r) => setTimeout(r, 100));
			}
			expect(replacement).toBeDefined();
			expect(replacement?.channelId).toBe("dm-channel-1");
			expect(replacement?.messageId).toBe("original-message-1");
			const alert = replacement?.alert;
			expect(alert?.kind).toBe("recommendation");
			expect(alert?.book).toBe("live");
			expect(alert?.orderId).toBe(order.id);
			expect(alert?.title).toContain("Buy filled");
			const fields = new Map(
				(alert?.fields ?? []).map((f) => [f.name, f.value]),
			);
			expect(fields.get("Shares")).toBe("1000");
			expect(fields.get("Status")).toBe("Filled");
			expect(fields.get("Slippage")).toContain("bps");

			const [updated] = await db
				.select()
				.from(capitalOrders)
				.where(eq(capitalOrders.id, order.id));
			expect(updated?.status).toBe("filled");
		} finally {
			spy.mockRestore();
		}
	});
});
