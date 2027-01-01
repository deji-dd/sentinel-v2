/**
 * The investor DM path is the only place a failed payout notice is recorded.
 * These tests exercise the real `capital_alert_delivery` table with a fake
 * Discord client, so the desk's self-healing "DM closed" hint is proven without
 * sending a message to a real user.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
	capitalAlertDelivery,
	capitalOrders,
	db,
	eq,
	getCapitalAlertDelivery,
	updateCapitalConfig,
} from "@sentinel/database";
import type {
	CapitalAlertPayload,
	CapitalPersonalAlertPayload,
} from "@sentinel/schemas";
import { ButtonStyle } from "discord.js";

import {
	capitalAlertLinkLabel,
	handleCapitalAlert,
	handleCapitalAlertReplace,
} from "../src/lib/capital-alert-distributor";
import { handleCapitalPersonalAlert } from "../src/lib/capital-personal-alert-distributor";

const RECIPIENT = `capital-alert-test-${crypto.randomUUID()}`;
const OWNER = `capital-owner-test-${crypto.randomUUID()}`;

function payload(): CapitalPersonalAlertPayload {
	return {
		recipientDiscordId: RECIPIENT,
		investorId: "test-investor",
		book: "paper",
		kind: "payout_paid",
		title: "Payout paid",
		body: "Net 95,000 was compounded into your lot.",
		link: "https://stocks.blasted-labs.tech/portfolio",
	};
}

function fakeClient(send: () => Promise<unknown>) {
	const sent: unknown[] = [];
	return {
		sent,
		client: {
			users: {
				fetch: async () => ({
					send: async (message: unknown) => {
						sent.push(message);
						return send();
					},
				}),
			},
		} as never,
	};
}

beforeAll(async () => {
	await updateCapitalConfig("paper", { alertsEnabled: true }, null);
	await db
		.delete(capitalAlertDelivery)
		.where(eq(capitalAlertDelivery.discordUserId, RECIPIENT));
	await db
		.delete(capitalAlertDelivery)
		.where(eq(capitalAlertDelivery.discordUserId, OWNER));
});

afterAll(async () => {
	await db
		.delete(capitalAlertDelivery)
		.where(eq(capitalAlertDelivery.discordUserId, RECIPIENT));
	await db
		.delete(capitalAlertDelivery)
		.where(eq(capitalAlertDelivery.discordUserId, OWNER));
	await updateCapitalConfig("paper", { alertsEnabled: true }, null);
});

describe("capital personal alert delivery", () => {
	test("records a successful DM", async () => {
		const fake = fakeClient(async () => ({ id: "message-1" }));
		await handleCapitalPersonalAlert(fake.client, payload());
		expect(fake.sent).toHaveLength(1);

		const delivery = await getCapitalAlertDelivery(RECIPIENT);
		expect(delivery).not.toBeNull();
		expect(delivery?.dmClosed).toBe(false);
		expect(delivery?.dmClosedAtIso).toBeNull();
		expect(delivery?.lastSuccessAtIso).not.toBeNull();
	});

	test("does not add the removed Mode field to paper personal alerts", async () => {
		const fake = fakeClient(async () => ({ id: "message-no-mode" }));
		await handleCapitalPersonalAlert(fake.client, payload());
		const message = fake.sent[0] as {
			embeds?: Array<{
				toJSON?: () => { fields?: Array<{ name: string }> };
			}>;
		};
		const fields = message.embeds?.[0]?.toJSON?.().fields ?? [];
		expect(fields.some((field) => field.name === "Mode")).toBe(false);
	});

	test("records a closed DM and clears the flag after a later success", async () => {
		const closed = new Error("Cannot send messages to this user");
		(closed as { code?: number }).code = 50007;
		const fake = fakeClient(async () => {
			throw closed;
		});
		await handleCapitalPersonalAlert(fake.client, payload());

		let delivery = await getCapitalAlertDelivery(RECIPIENT);
		expect(delivery?.dmClosed).toBe(true);
		expect(delivery?.dmClosedAtIso).not.toBeNull();

		const reopened = fakeClient(async () => ({ id: "message-2" }));
		await handleCapitalPersonalAlert(reopened.client, payload());

		delivery = await getCapitalAlertDelivery(RECIPIENT);
		expect(delivery?.dmClosed).toBe(false);
		expect(delivery?.dmClosedAtIso).toBeNull();
		expect(delivery?.lastSuccessAtIso).not.toBeNull();
	});

	test("reports a failed investor DM to the owner", async () => {
		const previous = process.env.DISCORD_USER_ID;
		process.env.DISCORD_USER_ID = OWNER;
		try {
			const closed = new Error("Cannot send messages to this user");
			(closed as { code?: number }).code = 50007;
			const sent: Array<{ id: string; message: unknown }> = [];
			const client = {
				users: {
					fetch: async (id: string) => ({
						send: async (message: unknown) => {
							sent.push({ id, message });
							if (id === RECIPIENT) throw closed;
							return { id: "owner-message" };
						},
					}),
				},
			} as never;
			await handleCapitalPersonalAlert(client, {
				...payload(),
				recipientName: "Mysteria",
				investorName: "Mysteria",
			});

			expect(sent.map((row) => row.id)).toEqual([RECIPIENT, OWNER]);
			const embed = (
				sent[1]?.message as {
					embeds?: Array<{ toJSON?: () => Record<string, unknown> }>;
				}
			).embeds?.[0]?.toJSON?.() as {
				title?: string;
				description?: string;
				fields?: Array<{ name: string; value: string }>;
			};
			expect(embed.title).toBe("Could not DM Mysteria");
			expect(embed.description).toContain(RECIPIENT);
			expect(
				embed.fields?.find((field) => field.name === "Reason")?.value,
			).toBe("Direct messages closed");
		} finally {
			if (previous === undefined) delete process.env.DISCORD_USER_ID;
			else process.env.DISCORD_USER_ID = previous;
		}
	});

	test("records the owner desk test-alert DM", async () => {
		const previous = process.env.DISCORD_USER_ID;
		process.env.DISCORD_USER_ID = OWNER;
		try {
			const payload: CapitalAlertPayload = {
				kind: "test",
				book: "paper",
				title: "TEST ALERT — routing works",
				body: "No order was created and no book was changed.",
				link: "https://stocks.blasted-labs.tech/desk/paper",
			};
			const fake = fakeClient(async () => ({ id: "owner-message" }));
			await handleCapitalAlert(fake.client, payload);
			expect(fake.sent).toHaveLength(1);

			const delivery = await getCapitalAlertDelivery(OWNER);
			expect(delivery).not.toBeNull();
			expect(delivery?.dmClosed).toBe(false);
			expect(delivery?.lastSuccessAtIso).not.toBeNull();
		} finally {
			if (previous === undefined) {
				delete process.env.DISCORD_USER_ID;
			} else {
				process.env.DISCORD_USER_ID = previous;
			}
		}
	});

	test("stores the sent message ref on the order for later replacement", async () => {
		const previous = process.env.DISCORD_USER_ID;
		process.env.DISCORD_USER_ID = OWNER;
		const [order] = await db
			.insert(capitalOrders)
			.values({
				book: "paper",
				stockId: 900022,
				side: "buy",
				status: "recommended",
				recommendedShares: 10,
				priceGuide: "100",
				expiresAt: new Date(Date.now() + 3_600_000),
			})
			.returning();
		if (!order) throw new Error("order fixture failed");
		try {
			const fake = fakeClient(async () => ({
				id: "msg-42",
				channelId: "dm-42",
			}));
			await handleCapitalAlert(fake.client, {
				kind: "recommendation",
				book: "paper",
				title: "[TS] Buy 10 shares",
				body: "Buy the dip",
				orderId: order.id,
			});
			expect(fake.sent).toHaveLength(1);
			const [updated] = await db
				.select()
				.from(capitalOrders)
				.where(eq(capitalOrders.id, order.id));
			expect(updated?.discordMessageId).toBe("msg-42");
			expect(updated?.discordChannelId).toBe("dm-42");
		} finally {
			await db.delete(capitalOrders).where(eq(capitalOrders.id, order.id));
			if (previous === undefined) {
				delete process.env.DISCORD_USER_ID;
			} else {
				process.env.DISCORD_USER_ID = previous;
			}
		}
	});

	test("replace deletes the original message before sending its replacement", async () => {
		const previous = process.env.DISCORD_USER_ID;
		process.env.DISCORD_USER_ID = OWNER;
		const [order] = await db
			.insert(capitalOrders)
			.values({
				book: "paper",
				stockId: 900023,
				side: "buy",
				status: "filled",
				recommendedShares: 10,
				filledShares: 10,
				priceGuide: "100",
				discordChannelId: "dm-1",
				discordMessageId: "msg-old",
				expiresAt: new Date(Date.now() + 3_600_000),
			})
			.returning();
		if (!order) throw new Error("order fixture failed");
		const deleted: string[] = [];
		const sent: unknown[] = [];
		const client = {
			users: {
				fetch: async () => ({
					send: async (message: unknown) => {
						sent.push(message);
						return { id: "msg-new", channelId: "dm-1" };
					},
				}),
			},
			channels: {
				fetch: async () => ({
					isSendable: () => true,
					messages: {
						delete: async (id: string) => {
							deleted.push(id);
						},
						fetch: async (id: string) => ({
							delete: async () => {
								deleted.push(id);
							},
						}),
					},
				}),
			},
		} as never;
		try {
			await handleCapitalAlertReplace(client, {
				channelId: "dm-1",
				messageId: "msg-old",
				alert: {
					kind: "recommendation",
					book: "paper",
					title: "[TS] — Buy filled",
					body: "Acknowledged",
					orderId: order.id,
				},
			});
			expect(deleted).toEqual(["msg-old"]);
			expect(sent).toHaveLength(1);
			const [updated] = await db
				.select()
				.from(capitalOrders)
				.where(eq(capitalOrders.id, order.id));
			expect(updated?.discordMessageId).toBe("msg-new");
		} finally {
			await db.delete(capitalOrders).where(eq(capitalOrders.id, order.id));
			if (previous === undefined) {
				delete process.env.DISCORD_USER_ID;
			} else {
				process.env.DISCORD_USER_ID = previous;
			}
		}
	});
});

describe("capital owner alert links", () => {
	test("uses an Open desk button instead of hyperlinking the title", async () => {
		const previous = process.env.DISCORD_USER_ID;
		process.env.DISCORD_USER_ID = OWNER;
		try {
			const fake = fakeClient(async () => ({ id: "owner-link-message" }));
			await handleCapitalAlert(fake.client, {
				kind: "insight",
				book: "paper",
				title: "TEST Daily book digest",
				body: "Daily snapshot of the paper fund.",
				fields: [{ name: "Capital", value: "$1,234.56", inline: true }],
				link: "https://stocks.blasted-labs.tech/desk/paper",
			});
			const message = fake.sent[0] as {
				embeds: Array<{ toJSON: () => { url?: string } }>;
				components: Array<{
					toJSON: () => {
						components: Array<{ label?: string; style?: number; url?: string }>;
					};
				}>;
			};
			expect(message.embeds[0]?.toJSON().url).toBeUndefined();
			const buttons = message.components.flatMap(
				(row) => row.toJSON().components,
			);
			expect(buttons).toHaveLength(1);
			expect(buttons[0]).toMatchObject({
				label: "Open desk",
				style: ButtonStyle.Link,
				url: "https://stocks.blasted-labs.tech/desk/paper",
			});
		} finally {
			if (previous === undefined) delete process.env.DISCORD_USER_ID;
			else process.env.DISCORD_USER_ID = previous;
		}
	});

	test("labels an investor portfolio link Open portfolio and resolves relative links", () => {
		expect(
			capitalAlertLinkLabel(
				"https://stocks.blasted-labs.tech/portfolio?investorId=abc",
			),
		).toBe("Open portfolio");
		expect(capitalAlertLinkLabel("/desk")).toBe("Open desk");
	});

	test("keeps the payment decision buttons and adds one desk link button", async () => {
		const previous = process.env.DISCORD_USER_ID;
		process.env.DISCORD_USER_ID = OWNER;
		try {
			const fake = fakeClient(async () => ({ id: "owner-payment-message" }));
			await handleCapitalAlert(fake.client, {
				kind: "payment",
				book: "paper",
				title: "Unmatched outgoing payment",
				body: "Sent $500 to an unknown counterparty.",
				link: "https://stocks.blasted-labs.tech/desk",
				decision: {
					type: "payment",
					id: "payment-issue-1",
					actions: ["assign", "ignore"],
				},
			});
			const message = fake.sent[0] as {
				components: Array<{
					toJSON: () => {
						components: Array<{ label?: string }>;
					};
				}>;
			};
			const labels = message.components.flatMap((row) =>
				row.toJSON().components.map((button) => button.label),
			);
			expect(labels).toEqual(["Ignore", "Open desk"]);
		} finally {
			if (previous === undefined) delete process.env.DISCORD_USER_ID;
			else process.env.DISCORD_USER_ID = previous;
		}
	});
});
