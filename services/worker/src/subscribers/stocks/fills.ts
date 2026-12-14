import {
	and,
	applyCapitalFill,
	capitalBookConfigs,
	capitalBooks,
	capitalFills,
	capitalOrders,
	capitalPositions,
	capitalReconciliationIssues,
	capitalTransactions,
	createCapitalIssue,
	db,
	eq,
	sql,
	withCapitalTransaction,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type { CapitalAlertPayload, TornSchema } from "@sentinel/schemas";
import {
	computeFillVariance,
	formatCurrency,
	formatMoney,
	Logger,
	moneyFromPriceShares,
	mulBps,
	parseMoney,
	readCapitalStockFill,
	selectOrderForFill,
} from "@sentinel/utils";

import { stockDisplayLabel } from "../../handlers/stocks/stock-display";
import { type LogIngestSource, workerEvents } from "../../lib/events";
import { runSubscriber } from "../../lib/subscriber-health";

type UserLog = TornSchema<"UserLog">;

const logger = new Logger("Worker", "StockFills");

function broadcastAlert(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital alert:", err),
	);
}

function alertTradeIssue(issue: {
	id: string;
	title: string;
	detail: string;
	amount: string | null;
	stockId: number | null;
}): void {
	broadcastAlert({
		kind: "reconciliation",
		book: "live",
		stockId: issue.stockId,
		title: issue.title,
		body: issue.detail,
		fields: issue.amount
			? [
					{
						name: "Notional",
						value: formatCurrency(Number(issue.amount), 2),
						inline: true,
					},
				]
			: [],
		link: "https://stocks.blasted-labs.tech/desk",
		decision: {
			type: "unmatched_buy",
			id: issue.id,
			actions: ["personal", "fund"],
		},
	});
}

async function issueExistsForLog(logId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: capitalReconciliationIssues.id })
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, "live"),
				sql`${capitalReconciliationIssues.details}->>'logId' = ${logId}`,
			),
		)
		.limit(1);
	return Boolean(row);
}

async function orderAlreadyFilled(logId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: capitalFills.id })
		.from(capitalFills)
		.where(eq(capitalFills.sourceLogId, logId))
		.limit(1);
	return Boolean(row);
}

async function recordFill(input: {
	stockId: number;
	side: "buy" | "sell";
	shares: number;
	price: number;
	fees: string;
	logId: string;
	orderId: string | null;
	source: "torn_log" | "decision";
	/** Actual Torn trade time from the log, not the time we processed it. */
	occurredAt: Date;
	variance: ReturnType<typeof computeFillVariance> | null;
	/** Entry plan from the matched buy order, frozen on the new position. */
	entry?: {
		price: string;
		stopPrice: string | null;
		targetPrice: string | null;
	} | null;
	/** Exit reason from the matched sell order, copied onto the fill. */
	exitReason?: string | null;
}): Promise<void> {
	const notional = moneyFromPriceShares(input.price.toFixed(6), input.shares);
	const fees =
		input.side === "sell" ? parseMoney(input.fees) : parseMoney(input.fees);
	const cashDelta = input.side === "buy" ? -(notional + fees) : notional - fees;

	await withCapitalTransaction("live", async (tx) => {
		await applyCapitalFill(tx, {
			book: "live",
			stockId: input.stockId,
			side: input.side,
			shares: input.shares,
			price: input.price.toFixed(6),
			notional: formatMoney(notional),
			fees: formatMoney(fees),
			cashDelta: formatMoney(cashDelta),
			totalCost: formatMoney(notional + fees),
			source: input.source,
			entry: input.entry ?? undefined,
			exitReason: input.exitReason ?? null,
			occurredAt: input.occurredAt,
		});
		await tx.insert(capitalFills).values({
			book: "live",
			orderId: input.orderId,
			stockId: input.stockId,
			side: input.side,
			shares: input.shares,
			price: input.price.toFixed(6),
			notional: formatMoney(notional),
			fees: formatMoney(fees),
			source: input.source,
			sourceLogId: input.logId,
			occurredAt: input.occurredAt,
			varianceShares: input.variance?.sharesDelta,
			variancePrice: input.variance?.priceDelta,
			slippageBps: input.variance?.slippageBps,
			delaySeconds: input.variance?.delaySeconds,
			notionalDelta: input.variance?.notionalDelta,
			exitReason: input.exitReason ?? null,
		});
	});
}

async function processStockLog(log: {
	id: string;
	log: number;
	timestamp: number;
	data: unknown;
}): Promise<void> {
	const event = readCapitalStockFill({
		id: log.id,
		log: log.log,
		timestamp: log.timestamp,
		data: log.data,
	});
	if (!event) return;
	if (await orderAlreadyFilled(event.logId)) return;
	// The log timestamp is when the trade actually happened in Torn. Use it for
	// the book, not the time this forward poll happened to process the log: a
	// delayed forward would otherwise stamp the fill minutes or hours late.
	const tradeAt = new Date(event.timestamp * 1000);

	const [book] = await db
		.select({ startedAt: capitalBooks.startedAt })
		.from(capitalBooks)
		.where(eq(capitalBooks.book, "live"))
		.limit(1);
	if (
		book?.startedAt &&
		event.timestamp < Math.floor(book.startedAt.getTime() / 1000)
	) {
		return;
	}

	const config = await db
		.select()
		.from(capitalBookConfigs)
		.where(eq(capitalBookConfigs.book, "live"))
		.limit(1);
	const cfg = config[0];

	const openOrders = await db
		.select()
		.from(capitalOrders)
		.where(eq(capitalOrders.book, "live"));
	const match = selectOrderForFill(
		event,
		openOrders.map((order) => ({
			id: order.id,
			stockId: order.stockId,
			side: order.side === "sell" ? "sell" : "buy",
			status: order.status,
			recommendedShares: order.recommendedShares,
			filledShares: order.filledShares,
			priceGuide: order.priceGuide,
			generatedAt: order.generatedAt,
			expiresAt: order.expiresAt,
		})),
	);

	if (match) {
		const order = openOrders.find((row) => row.id === match.id);
		if (!order) return;
		let fillShares = event.shares;
		if (event.side === "sell") {
			const [position] = await db
				.select()
				.from(capitalPositions)
				.where(
					and(
						eq(capitalPositions.book, "live"),
						eq(capitalPositions.stockId, event.stockId),
					),
				)
				.limit(1);
			fillShares = Math.min(fillShares, position?.shares ?? 0);
			if (fillShares <= 0) return;
		}
		const variance = computeFillVariance({
			order: {
				recommendedShares: order.recommendedShares,
				filledShares: order.filledShares,
				priceGuide: order.priceGuide,
				generatedAt: order.generatedAt,
			},
			fill: {
				shares: fillShares,
				price: event.price,
				timestamp: event.timestamp,
			},
		});
		await recordFill({
			stockId: event.stockId,
			side: event.side,
			shares: fillShares,
			price: event.price,
			fees: String(event.fees),
			logId: event.logId,
			orderId: order.id,
			source: "torn_log",
			occurredAt: tradeAt,
			variance,
			entry:
				event.side === "buy"
					? {
							price: event.price.toFixed(6),
							stopPrice: order.stopPrice,
							targetPrice: order.targetPrice,
						}
					: null,
			exitReason: event.side === "sell" ? order.exitReason : null,
		});
		const nextFilled = order.filledShares + fillShares;
		await db
			.update(capitalOrders)
			.set({
				filledShares: nextFilled,
				status:
					nextFilled >= order.recommendedShares ? "filled" : "partially_filled",
				averageFillPrice: String(event.price),
				acceptedAt: order.acceptedAt ?? tradeAt,
				updatedAt: new Date(),
			})
			.where(eq(capitalOrders.id, order.id));

		// Acknowledge the executed trade in Discord by replacing the original
		// recommendation alert (delete + resend) when its message ref is known:
		// a fully filled order's alert becomes the filled confirmation, and a
		// partial fill becomes a fresh alert for the shares still remaining
		// instead of a stale "buy all of these" message. Orders alerted before
		// message refs were stored fall back to a follow-up alert. Best-effort
		// — the fill is already recorded above.
		try {
			const stockDisplay = await stockDisplayLabel(event.stockId);
			const action = event.side === "buy" ? "Buy" : "Sell";
			const fullyFilled = nextFilled >= order.recommendedShares;
			const remaining = Math.max(0, order.recommendedShares - nextFilled);
			const guidePrice = Number(order.priceGuide);
			const commonFields = [
				{
					name: "Fill price",
					value: formatCurrency(event.price, 2),
					inline: true,
				},
				{ name: "Guide", value: formatCurrency(guidePrice, 2), inline: true },
				{
					name: "Slippage",
					value: `${variance.slippageBps.toFixed(1)} bps`,
					inline: true,
				},
				{ name: "Delay", value: `${variance.delaySeconds}s`, inline: true },
			];
			const alert: CapitalAlertPayload = fullyFilled
				? {
						kind: "recommendation",
						book: "live",
						stockId: event.stockId,
						orderId: order.id,
						title: `${stockDisplay} — ${action} filled`,
						body: `Acknowledged: your Torn ${action.toLowerCase()} matched this recommendation and has been booked to the live fund.`,
						fields: [
							{ name: "Shares", value: String(fillShares), inline: true },
							...commonFields,
							{ name: "Status", value: "Filled", inline: true },
						],
						link: "https://stocks.blasted-labs.tech/desk",
						trade: {
							side: event.side,
							exitPrice: event.price,
							filled: true,
							entryPrice: event.side === "buy" ? event.price : null,
							stopPrice: order.stopPrice ? Number(order.stopPrice) : null,
							targetPrice: order.targetPrice ? Number(order.targetPrice) : null,
							entryAt: order.generatedAt.toISOString(),
							exitAt: tradeAt.toISOString(),
							score: order.score,
						},
					}
				: {
						kind: "recommendation",
						book: "live",
						stockId: event.stockId,
						orderId: order.id,
						title: `${stockDisplay} — ${action} partially filled`,
						body: `${fillShares.toLocaleString()} of ${order.recommendedShares.toLocaleString()} shares were booked from your Torn ${action.toLowerCase()}. This alert replaces the original recommendation and now covers only the shares still remaining.`,
						fields: [
							// Plain digits: copy-paste ready for Torn.
							{ name: "Shares", value: String(remaining), inline: true },
							{
								name: "Filled so far",
								value: String(nextFilled),
								inline: true,
							},
							...commonFields.map((field) =>
								field.name === "Fill price"
									? { ...field, name: "Last fill" }
									: field,
							),
							{
								name: "Status",
								value: "Partially filled",
								inline: true,
							},
							order.side === "buy"
								? {
										name: "Order",
										value:
											"Open — auto-validated while the setup holds (no time limit).",
										inline: false,
									}
								: {
										name: "Order",
										value: `Open — valid until <t:${Math.floor(order.expiresAt.getTime() / 1000)}:t> (<t:${Math.floor(order.expiresAt.getTime() / 1000)}:R>)`,
										inline: false,
									},
						],
						link: "https://stocks.blasted-labs.tech/desk",
					};
			if (order.discordChannelId && order.discordMessageId) {
				void enqueueBotEvent("capital_alert_replace", {
					channelId: order.discordChannelId,
					messageId: order.discordMessageId,
					alert,
				}).catch((err) =>
					logger.warn("Could not enqueue capital alert replacement:", err),
				);
			} else {
				broadcastAlert(alert);
			}
		} catch (error) {
			logger.warn(
				`Could not send fill acknowledgement for stock ${event.stockId}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return;
	}

	if (event.side === "buy") {
		if (cfg && !cfg.notifyUnmatchedBuys) return;
		if (await issueExistsForLog(event.logId)) return;

		// Look up the stock name for a more helpful alert
		const stockDisplay = await stockDisplayLabel(event.stockId);

		const issue = await createCapitalIssue({
			book: "live",
			kind: "unmatched_buy",
			title: `Unmatched buy: ${stockDisplay}`,
			detail: `The Torn log records a buy of ${event.shares.toLocaleString()} shares at ${event.price.toFixed(2)} with no open recommendation. Is this a personal trade or a fund trade?`,
			stockId: event.stockId,
			amount: event.worth.toFixed(2),
			details: {
				logId: event.logId,
				stockId: event.stockId,
				side: "buy",
				shares: event.shares,
				price: event.price,
				fees: event.fees,
				// Carried through so a later "record as fund trade" decision can
				// book the fill at the real trade time, not the click time.
				timestamp: event.timestamp,
			},
		});
		alertTradeIssue({ ...issue, stockId: issue.stockId });
		return;
	}

	// A sell of a fund-held stock must reduce the fund position even without a
	// recommendation; otherwise the book claims shares that are gone.
	const [position] = await db
		.select()
		.from(capitalPositions)
		.where(
			and(
				eq(capitalPositions.book, "live"),
				eq(capitalPositions.stockId, event.stockId),
			),
		)
		.limit(1);
	if (position && position.shares > 0) {
		const shares = Math.min(position.shares, event.shares);
		await recordFill({
			stockId: event.stockId,
			side: "sell",
			shares,
			price: event.price,
			fees: String(event.fees),
			logId: event.logId,
			orderId: null,
			source: "torn_log",
			occurredAt: tradeAt,
			variance: null,
		});

		// Look up the stock name for a more helpful alert
		const stockDisplay = await stockDisplayLabel(event.stockId);

		broadcastAlert({
			kind: "reconciliation",
			book: "live",
			stockId: event.stockId,
			title: `Unsolicited fund sale: ${stockDisplay}`,
			body: `Recorded a ${shares.toLocaleString()}-share sale with no open recommendation so the book matches the account.`,
			fields: [{ name: "Price", value: event.price.toFixed(2), inline: true }],
			link: "https://stocks.blasted-labs.tech/desk",
		});
	}
}

async function processLogs(
	logs: Array<{ id: string; log: number; timestamp: number; data: unknown }>,
): Promise<void> {
	for (const log of logs) {
		try {
			await processStockLog(log);
		} catch (error) {
			logger.error(
				`Stocks fill log ${log.id} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

let isSubscriptionActive = false;

const onLogsInserted = (logs: UserLog[], meta: { source: LogIngestSource }) => {
	if (meta.source !== "forward") return;
	const relevant = logs
		.filter((log) => log.details.id === 5510 || log.details.id === 5511)
		.map((log) => ({
			id: log.id,
			log: log.details.id,
			timestamp: log.timestamp,
			data: log.data,
		}));
	if (relevant.length === 0) return;
	// Bounded like every other logs_inserted subscriber (see runSubscriber):
	// serial per module under the global cap, with health accounting.
	void runSubscriber("stocks_fills", () => processLogs(relevant));
};

export function ensureStockFillsSubscription(): void {
	if (isSubscriptionActive) return;
	isSubscriptionActive = true;
	workerEvents.on("logs_inserted", onLogsInserted);
	logger.info("Stocks stock-log listener registered.");
}

export function stopStockFillsSubscription(): void {
	workerEvents.off("logs_inserted", onLogsInserted);
	isSubscriptionActive = false;
}
