import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import {
	and,
	capitalInvestors,
	capitalReconciliationIssues,
	db,
	eq,
	sql,
	WORKER_STATE_IDS,
	workerState,
} from "@sentinel/database";
import * as queueModule from "@sentinel/queue";
import type { CapitalAlertPayload } from "@sentinel/schemas";

import { workerEvents } from "../src/lib/events";
import {
	ensureStockPaymentsSubscription,
	stopStockPaymentsSubscription,
} from "../src/subscribers/stocks/payments";

const LOG_ID = `test-capital-payment-${crypto.randomUUID().slice(0, 8)}`;
const TORN_ID = 7_000_000 + Math.floor(Math.random() * 899_999);
const SENDER_NAME = "Alice the Sender";
const AMOUNT = 1_234_567_890;

describe("capital payment alerts", () => {
	let investorId: string | null = null;
	let priorPaymentState: typeof workerState.$inferSelect | null = null;

	beforeAll(async () => {
		const [investor] = await db
			.insert(capitalInvestors)
			.values({
				book: "live",
				kind: "user",
				displayName: SENDER_NAME,
				tornId: TORN_ID,
				frequency: "weekly",
				payoutMode: "cash",
			})
			.returning();
		if (!investor)
			throw new Error("Failed to create payment investor fixture.");
		investorId = investor.id;

		const [state] = await db
			.select()
			.from(workerState)
			.where(eq(workerState.workerId, WORKER_STATE_IDS.capitalPayments))
			.limit(1);
		priorPaymentState = state ?? null;
		ensureStockPaymentsSubscription();
	});

	afterAll(async () => {
		stopStockPaymentsSubscription();
		await db
			.delete(capitalReconciliationIssues)
			.where(sql`${capitalReconciliationIssues.details}->>'logId' = ${LOG_ID}`);
		if (investorId) {
			await db
				.delete(capitalInvestors)
				.where(eq(capitalInvestors.id, investorId));
		}
		await db
			.delete(workerState)
			.where(eq(workerState.workerId, WORKER_STATE_IDS.capitalPayments));
		if (priorPaymentState) {
			await db.insert(workerState).values(priorPaymentState);
		}
	});

	test("unmatched incoming payment alerts format dollars and use the sender's name", async () => {
		const calls: Array<{ action: string; data: unknown }> = [];
		const spy = spyOn(queueModule, "enqueueBotEvent").mockImplementation(
			async (action, data) => {
				calls.push({ action, data });
				return {} as never;
			},
		);

		try {
			workerEvents.emit(
				"logs_inserted",
				[
					{
						id: LOG_ID,
						timestamp: Math.floor(Date.now() / 1000),
						details: { id: 4810 },
						data: {
							data: {
								money: AMOUNT,
								sender: TORN_ID,
								message: "",
							},
						},
					},
				] as never,
				{ source: "forward" },
			);

			// The subscriber is fire-and-forget; poll for its alert.
			let alert: CapitalAlertPayload | undefined;
			for (let attempt = 0; attempt < 50 && !alert; attempt++) {
				alert = calls.find(
					(call) =>
						call.action === "capital_alert" &&
						(call.data as CapitalAlertPayload).title ===
							"Unmatched incoming payment",
				)?.data as CapitalAlertPayload | undefined;
				if (!alert) await new Promise((resolve) => setTimeout(resolve, 100));
			}
			expect(alert).toBeDefined();
			// Wait for the subscriber's batch to finish so its worker-state write
			// cannot race the cleanup restoring the previous snapshot.
			for (let attempt = 0; attempt < 50; attempt++) {
				const [state] = await db
					.select()
					.from(workerState)
					.where(eq(workerState.workerId, WORKER_STATE_IDS.capitalPayments))
					.limit(1);
				if (state?.details.lastLogAt !== priorPaymentState?.details.lastLogAt) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			const fields = new Map(
				(alert?.fields ?? []).map((field) => [field.name, field.value]),
			);
			expect(fields.get("Amount")).toBe("$1,234,567,890.00");
			expect(fields.get("Counterparty")).toBe(SENDER_NAME);
			expect(alert?.body).toContain("$1,234,567,890.00");
			expect(alert?.body).toContain(SENDER_NAME);
			expect(alert?.body).not.toContain(`#${TORN_ID}`);

			const [issue] = await db
				.select()
				.from(capitalReconciliationIssues)
				.where(
					and(
						eq(capitalReconciliationIssues.book, "live"),
						sql`${capitalReconciliationIssues.details}->>'logId' = ${LOG_ID}`,
					),
				)
				.limit(1);
			expect(issue?.detail).toContain("$1,234,567,890.00");
			expect(issue?.detail).toContain(SENDER_NAME);
			expect(issue?.detail).not.toContain(`#${TORN_ID}`);
		} finally {
			spy.mockRestore();
		}
	});
});
