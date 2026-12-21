import {
	and,
	capitalInvestments,
	capitalInvestorContacts,
	capitalInvestors,
	capitalPaymentIntents,
	capitalReconciliationIssues,
	capitalTransactions,
	createCapitalIssue,
	db,
	desc,
	eq,
	inArray,
	personalLogs,
	recordCapitalDeposit,
	sql,
	tornUsers,
	upsertWorkerState,
	withCapitalTransaction,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import {
	type CapitalAlertPayload,
	type CapitalBook,
	isCapitalPayoutFrequency,
	type TornSchema,
} from "@sentinel/schemas";
import {
	type CapitalMoneyLogEvent,
	computeDeposit,
	computeNav,
	formatMoney,
	formatUnits,
	formatUsdWithCommas,
	Logger,
	matchPaymentIntent,
	nextEligiblePayoutAt,
	parseMoney,
	readCapitalMoneyLog,
	readCapitalTradeCompleted,
} from "@sentinel/utils";

import { type LogIngestSource, workerEvents } from "../../lib/events";
import { runSubscriber } from "../../lib/subscriber-health";

type UserLog = TornSchema<"UserLog">;

const logger = new Logger("Worker", "StockPayments");
const LOG_IDS = new Set([4800, 4810, 4430]);

function broadcastAlert(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital alert:", err),
	);
}

async function depositFromIntent(input: {
	logId: string;
	amount: string;
	investorId: string;
	occurredAt: Date;
}): Promise<void> {
	await withCapitalTransaction("live", async (tx, state) => {
		const existing = await tx
			.select({ id: capitalTransactions.id })
			.from(capitalTransactions)
			.where(eq(capitalTransactions.sourceLogId, input.logId))
			.limit(1);
		if (existing.length > 0) return;

		// Deposits inherit the investor's settings at the moment they are
		// recorded. Payment intents do not carry their own cadence or payout
		// mode, so there is one source of truth.
		const [investor] = await tx
			.select({
				frequency: capitalInvestors.frequency,
				payoutMode: capitalInvestors.payoutMode,
			})
			.from(capitalInvestors)
			.where(eq(capitalInvestors.id, input.investorId))
			.limit(1);
		if (!investor) throw new Error("Investor not found for deposit intent.");
		const frequency = isCapitalPayoutFrequency(investor.frequency)
			? investor.frequency
			: "weekly";
		const payoutMode = investor.payoutMode === "reinvest" ? "reinvest" : "cash";

		const nav = computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		const amount = parseMoney(input.amount);
		const deposit = computeDeposit(amount, nav.navPerUnit);
		const [investment] = await tx
			.insert(capitalInvestments)
			.values({
				book: "live",
				investorId: input.investorId,
				frequency,
				payoutMode,
				principal: formatMoney(deposit.principal),
				units: formatUnits(deposit.unitsIssued),
				navAtDeposit: formatMoney(deposit.navPerUnit),
				highWaterNav: formatMoney(deposit.highWaterNav),
				openedAt: input.occurredAt,
				nextPayoutAt: nextEligiblePayoutAt(
					input.occurredAt,
					frequency,
					new Date(),
				),
			})
			.returning();
		if (!investment) throw new Error("Failed to create deposit lot.");

		await tx.insert(capitalTransactions).values({
			book: "live",
			type: "deposit",
			investorId: input.investorId,
			investmentId: investment.id,
			amount: formatMoney(deposit.principal),
			units: formatUnits(deposit.unitsIssued),
			navPerUnit: formatMoney(deposit.navPerUnit),
			source: "torn_log",
			sourceLogId: input.logId,
			occurredAt: input.occurredAt,
			note: "Deposit verified from Torn money log.",
		});

		// Defer new entries the same way a manual deposit does.
		await recordCapitalDeposit(tx, "live", input.occurredAt);
	});
}

/**
 * Best-effort human label for a Torn id, preferring the name the desk already
 * knows for an investor or one of their contacts before the Torn cache.
 */
async function resolveCounterpartyName(
	tornId: number | null,
): Promise<string | null> {
	if (tornId === null) return null;
	const [investor] = await db
		.select({ name: capitalInvestors.displayName })
		.from(capitalInvestors)
		.where(
			and(
				eq(capitalInvestors.book, "live"),
				eq(capitalInvestors.tornId, tornId),
			),
		)
		.limit(1);
	const investorName = investor?.name?.trim();
	if (investorName) return investorName;
	const [contact] = await db
		.select({ name: capitalInvestorContacts.name })
		.from(capitalInvestorContacts)
		.where(
			and(
				eq(capitalInvestorContacts.book, "live"),
				eq(capitalInvestorContacts.tornId, tornId),
			),
		)
		.limit(1);
	const contactName = contact?.name?.trim();
	if (contactName) return contactName;
	const [cached] = await db
		.select({ name: tornUsers.name })
		.from(tornUsers)
		.where(eq(tornUsers.tornId, tornId))
		.limit(1);
	return cached?.name?.trim() || null;
}

async function createUnmatchedPaymentIssue(input: {
	kind: "unmatched_deposit" | "unmatched_payout";
	logId: string;
	amount: string;
	counterpartyTornId: number | null;
	message: string | null;
	direction: "send" | "receive";
}): Promise<void> {
	const existing = await db
		.select({ id: capitalReconciliationIssues.id })
		.from(capitalReconciliationIssues)
		.where(
			and(
				eq(capitalReconciliationIssues.book, "live"),
				sql`${capitalReconciliationIssues.details}->>'logId' = ${input.logId}`,
			),
		)
		.limit(1);
	if (existing.length > 0) return;

	const amount = formatUsdWithCommas(parseMoney(input.amount));
	const counterpartyName = await resolveCounterpartyName(
		input.counterpartyTornId,
	);
	const counterpartyLabel = input.counterpartyTornId
		? (counterpartyName ?? `Torn #${input.counterpartyTornId}`)
		: "an unknown counterparty";
	const detail =
		`${input.direction === "receive" ? "Received" : "Sent"} ${amount} ${
			input.direction === "receive" ? "from" : "to"
		} ${counterpartyLabel}. ${input.message ?? ""}`.trim();
	const issue = await createCapitalIssue({
		book: "live",
		kind: input.kind,
		title:
			input.kind === "unmatched_deposit"
				? "Unmatched incoming payment"
				: "Unmatched outgoing payment",
		detail,
		amount: input.amount,
		details: {
			logId: input.logId,
			counterpartyTornId: input.counterpartyTornId,
			message: input.message,
		},
	});
	broadcastAlert({
		kind: "payment",
		book: "live",
		title: issue.title,
		body: issue.detail,
		fields: [
			{ name: "Amount", value: amount, inline: true },
			{
				name: "Counterparty",
				value: counterpartyName ?? "Unknown",
				inline: true,
			},
		],
		link: "https://stocks.blasted-labs.tech/desk",
		decision: { type: "payment", id: issue.id, actions: ["assign", "ignore"] },
	});
}

async function findTradeMoneyEvents(
	tradeId: string,
): Promise<CapitalMoneyLogEvent[]> {
	const rows = await db
		.select()
		.from(personalLogs)
		.where(
			and(
				inArray(personalLogs.log, [4440, 4441]),
				sql`${personalLogs.data}::text LIKE ${`%${tradeId}%`}`,
			),
		)
		.orderBy(desc(personalLogs.timestamp))
		.limit(50);
	const events: CapitalMoneyLogEvent[] = [];
	for (const row of rows) {
		const event = readCapitalMoneyLog({
			id: row.id,
			log: row.log,
			timestamp: Math.floor(row.timestamp.getTime() / 1000),
			data: row.data,
		});
		if (event?.tradeId === tradeId) events.push(event);
	}
	return events;
}

async function processMoneyEvent(
	event: CapitalMoneyLogEvent,
	sourceLogId: string,
): Promise<void> {
	const directionKinds =
		event.direction === "receive" ? ["deposit"] : ["payout", "withdrawal"];
	const intents = await db
		.select()
		.from(capitalPaymentIntents)
		.where(
			and(
				eq(capitalPaymentIntents.book, "live"),
				eq(capitalPaymentIntents.status, "pending"),
				inArray(capitalPaymentIntents.kind, directionKinds),
			),
		);
	const match = matchPaymentIntent(
		event,
		intents.map((intent) => ({
			id: intent.id,
			kind: intent.kind,
			status: intent.status,
			counterpartyTornId: intent.counterpartyTornId,
			expectedAmount: intent.expectedAmount,
			tolerancePct: intent.tolerancePct,
			referenceCode: intent.referenceCode,
			expiresAt: intent.expiresAt,
		})),
	);
	if (match) {
		const intent = intents.find((row) => row.id === match.intent.id);
		if (!intent) return;
		if (event.direction === "receive" && intent.kind === "deposit") {
			if (!intent.investorId) {
				await createUnmatchedPaymentIssue({
					kind: "unmatched_deposit",
					logId: sourceLogId,
					amount: event.amountRaw,
					counterpartyTornId: event.counterpartyTornId,
					message: event.message,
					direction: event.direction,
				});
				return;
			}
			await depositFromIntent({
				logId: sourceLogId,
				amount: event.amountRaw,
				investorId: intent.investorId,
				occurredAt: new Date(event.timestamp * 1000),
			});
		}
		await db
			.update(capitalPaymentIntents)
			.set({
				status: "paid",
				matchedLogId: sourceLogId,
				matchedAmount: event.amountRaw,
				updatedAt: new Date(),
			})
			.where(eq(capitalPaymentIntents.id, intent.id));
		if (event.direction === "send") {
			broadcastAlert({
				kind: "payment",
				book: "live",
				title: "Payment verified from the log",
				body: `Torn #${event.counterpartyTornId ?? "unknown"} received ${event.amountRaw}. Confirm the matching payout/withdrawal in the desk.`,
				fields: [
					{ name: "Reference", value: intent.referenceCode, inline: true },
					{ name: "Intent", value: intent.kind, inline: true },
				],
				link: "https://stocks.blasted-labs.tech/desk",
				decision: { type: "payment", id: intent.id, actions: ["assign"] },
			});
		}
		return;
	}

	// No intent: only bother the owner when the counterparty is already known
	// to the fund. Personal transfers to strangers are not the fund's business.
	const knownInvestor = event.counterpartyTornId
		? await db
				.select({ id: capitalInvestors.id })
				.from(capitalInvestors)
				.where(
					and(
						eq(capitalInvestors.book, "live"),
						eq(capitalInvestors.tornId, event.counterpartyTornId),
					),
				)
				.limit(1)
		: [];
	const knownContact = event.counterpartyTornId
		? await db
				.select({ id: capitalInvestorContacts.id })
				.from(capitalInvestorContacts)
				.where(
					and(
						eq(capitalInvestorContacts.book, "live"),
						eq(capitalInvestorContacts.tornId, event.counterpartyTornId),
					),
				)
				.limit(1)
		: [];
	if (knownInvestor.length === 0 && knownContact.length === 0) return;

	await createUnmatchedPaymentIssue({
		kind:
			event.direction === "receive" ? "unmatched_deposit" : "unmatched_payout",
		logId: sourceLogId,
		amount: event.amountRaw,
		counterpartyTornId: event.counterpartyTornId,
		message: event.message,
		direction: event.direction,
	});
}

let isSubscriptionActive = false;

const onLogsInserted = (logs: UserLog[], meta: { source: LogIngestSource }) => {
	if (meta.source !== "forward") return;
	const relevant = logs.filter((log) => LOG_IDS.has(log.details.id));
	if (relevant.length === 0) return;
	// Bounded like every other logs_inserted subscriber: batches run
	// serially per module under the global subscriber cap (see
	// runSubscriber), instead of one unbounded async task per log.
	void runSubscriber("capital_payments", async () => {
		for (const log of relevant) {
			try {
				if (log.details.id === 4430) {
					const completed = readCapitalTradeCompleted({
						id: log.id,
						log: log.details.id,
						timestamp: log.timestamp,
						data: log.data,
					});
					if (!completed) continue;
					const moneyEvents = await findTradeMoneyEvents(completed.tradeId);
					for (const money of moneyEvents) {
						await processMoneyEvent(
							{
								...money,
								counterpartyTornId:
									money.counterpartyTornId ?? completed.counterpartyTornId,
							},
							`${completed.logId}:${money.logId}`,
						);
					}
					continue;
				}
				const event = readCapitalMoneyLog({
					id: log.id,
					log: log.details.id,
					timestamp: log.timestamp,
					data: log.data,
				});
				if (!event) continue;
				await processMoneyEvent(event, event.logId);
			} catch (error) {
				logger.error(
					`Capital payment log ${log.id} failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.capitalPayments,
			status: "idle",
			lastRunAt: new Date(),
			details: { lastLogAt: new Date().toISOString() },
		}).catch(() => {});
	});
};

export function ensureStockPaymentsSubscription(): void {
	if (isSubscriptionActive) return;
	isSubscriptionActive = true;
	workerEvents.on("logs_inserted", onLogsInserted);
	logger.info("Stocks payment money-log listener registered.");
}

export function stopStockPaymentsSubscription(): void {
	workerEvents.off("logs_inserted", onLogsInserted);
	isSubscriptionActive = false;
}
