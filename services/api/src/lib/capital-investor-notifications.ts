/**
 * Investor-facing capital notices triggered by desk actions.
 *
 * Trading and accounting already have their own worker alerts. These notices
 * cover the money-path actions an owner performs on the desk: adding an
 * investor (or a faction contact), crediting a deposit, and moving a
 * withdrawal through its lifecycle. Every notice is a plain
 * `capital_personal_alert` bot event, so the bot owns Discord delivery and the
 * failed-DM report back to the owner.
 */
import {
	and,
	capitalAccess,
	capitalInvestorContacts,
	capitalInvestors,
	capitalWithdrawalRequests,
	db,
	eq,
	inArray,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type {
	CapitalBook,
	CapitalPersonalAlertPayload,
} from "@sentinel/schemas";
import {
	formatNavPerUnit,
	formatUsdWithCommas,
	Logger,
	parseMoney,
} from "@sentinel/utils";

import { resolveTornUser } from "./resolve-discord-torn-user";

const logger = new Logger("API", "CapitalInvestorAlerts");

const PORTFOLIO_URL = "https://stocks.blasted-labs.tech/portfolio";

type Investor = typeof capitalInvestors.$inferSelect;

interface InvestorRecipient {
	discordId: string;
	name: string;
}

interface ResolvedRecipients {
	recipients: InvestorRecipient[];
	/** People we meant to notify but could not link to a Discord account. */
	unresolved: Array<{ label: string; tornId: number | null }>;
}

function portfolioLink(investorId: string): string {
	return `${PORTFOLIO_URL}?investorId=${encodeURIComponent(investorId)}`;
}

function titleCase(value: string): string {
	return value ? `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}` : value;
}

function payoutModeLabel(mode: string): string {
	return mode === "reinvest" ? "Reinvest" : "Pay out";
}

function basePayload(
	investor: Investor,
	recipient: InvestorRecipient,
	kind: CapitalPersonalAlertPayload["kind"],
	title: string,
	body: string,
	fields: CapitalPersonalAlertPayload["fields"],
): CapitalPersonalAlertPayload {
	return {
		recipientDiscordId: recipient.discordId,
		recipientName: recipient.name,
		investorId: investor.id,
		investorName: investor.displayName,
		book: investor.book as CapitalBook,
		kind,
		title,
		body,
		fields,
		link: portfolioLink(investor.id),
	};
}

/** Builds the "you've been added" DM for one recipient. */
export function buildInvestorAddedAlert(
	investor: Investor,
	recipient: InvestorRecipient,
): CapitalPersonalAlertPayload {
	return basePayload(
		investor,
		recipient,
		"investor_added",
		"You've been added as an investor",
		`You've been added as an investor in ${investor.displayName} on Blasted Stocks.`,
		[
			{ name: "Portfolio", value: investor.displayName, inline: false },
			{
				name: "Cadence",
				value: titleCase(investor.frequency),
				inline: true,
			},
			{
				name: "Payouts",
				value: payoutModeLabel(investor.payoutMode),
				inline: true,
			},
		],
	);
}

/** Builds the deposit credit DM for one recipient. */
export function buildDepositAlert(
	investor: Investor,
	recipient: InvestorRecipient,
	input: {
		investmentId: string;
		amount: string;
		navPerUnit: string;
	},
): CapitalPersonalAlertPayload {
	const amount = formatUsdWithCommas(parseMoney(input.amount));
	return basePayload(
		investor,
		recipient,
		"deposit",
		"Your portfolio has been credited",
		`Your portfolio has been credited with ${amount}.`,
		[
			{ name: "Portfolio", value: investor.displayName, inline: false },
			{ name: "Amount", value: amount, inline: true },
			{
				name: "NAV per unit",
				value: formatNavPerUnit(parseMoney(input.navPerUnit)),
				inline: true,
			},
			{
				name: "Lot",
				value: input.investmentId.slice(0, 8),
				inline: true,
			},
		],
	);
}

export type WithdrawalAlertStage =
	"requested" | "approved" | "rejected" | "paid";

/** Builds a withdrawal lifecycle DM for one recipient. */
export function buildWithdrawalAlert(
	investor: Investor,
	recipient: InvestorRecipient,
	stage: WithdrawalAlertStage,
	input: {
		netAmount: string;
		grossValue: string;
		performanceFee: string;
		exitFee: string;
		referenceCode: string | null;
	},
): CapitalPersonalAlertPayload {
	const net = formatUsdWithCommas(parseMoney(input.netAmount));
	const gross = formatUsdWithCommas(parseMoney(input.grossValue));
	const performanceFee = formatUsdWithCommas(parseMoney(input.performanceFee));
	const exitFee = formatUsdWithCommas(parseMoney(input.exitFee));
	const copy = {
		requested: {
			kind: "withdrawal_requested" as const,
			title: "Withdrawal requested",
			body: `Your withdrawal request for ${net} net has been received and is awaiting approval.`,
		},
		approved: {
			kind: "withdrawal_approved" as const,
			title: "Withdrawal approved",
			body: `Your withdrawal of ${net} net has been approved. Payment is pending.`,
		},
		rejected: {
			kind: "withdrawal_rejected" as const,
			title: "Withdrawal rejected",
			body: `Your withdrawal request for ${net} net was rejected. Contact the fund owner if you have questions.`,
		},
		paid: {
			kind: "withdrawal_paid" as const,
			title: "Withdrawal paid",
			body: `Your withdrawal has been paid: ${net} net was sent to you.`,
		},
	}[stage];

	return basePayload(investor, recipient, copy.kind, copy.title, copy.body, [
		{ name: "Portfolio", value: investor.displayName, inline: false },
		{ name: "Gross", value: gross, inline: true },
		{ name: "Performance fee", value: performanceFee, inline: true },
		{ name: "Exit fee", value: exitFee, inline: true },
		{ name: "Net", value: net, inline: true },
		...(input.referenceCode
			? [
					{
						name: "Reference",
						value: input.referenceCode,
						inline: true,
					},
				]
			: []),
	]);
}

async function discordIdForTornId(tornId: number): Promise<{
	discordId: string | null;
	name: string | null;
}> {
	const resolved = await resolveTornUser({ tornId });
	return {
		discordId: resolved?.discordId ?? null,
		name: resolved?.tornName ?? null,
	};
}

/**
 * Resolves everyone who should get a notice for this investor. This mirrors
 * the worker's recipient rules (contacts, full-access rows and the investor's
 * own Torn identity) so a desk notice reaches the same people as a payout DM.
 */
async function resolveRecipients(
	investor: Investor,
	onlyContactId?: string,
): Promise<ResolvedRecipients> {
	const recipients = new Map<string, InvestorRecipient>();
	const unresolved: ResolvedRecipients["unresolved"] = [];

	const add = (discordId: string | null, name: string): void => {
		if (discordId) recipients.set(discordId, { discordId, name });
	};

	const addTornIdentity = async (
		tornId: number,
		fallbackName: string,
	): Promise<void> => {
		const resolved = await discordIdForTornId(tornId);
		if (resolved.discordId) {
			add(resolved.discordId, resolved.name ?? fallbackName);
		} else {
			unresolved.push({ label: fallbackName, tornId });
		}
	};

	const contacts = await db
		.select()
		.from(capitalInvestorContacts)
		.where(
			and(
				eq(capitalInvestorContacts.book, investor.book),
				eq(capitalInvestorContacts.investorId, investor.id),
				...(onlyContactId
					? [eq(capitalInvestorContacts.id, onlyContactId)]
					: []),
			),
		);
	for (const contact of contacts) {
		const name = contact.name?.trim() || investor.displayName;
		if (contact.discordId?.trim()) {
			add(contact.discordId.trim(), name);
		} else if (contact.tornId) {
			await addTornIdentity(contact.tornId, name);
		}
	}

	// An added contact should only hear about their own addition.
	if (!onlyContactId) {
		const accessRows = await db
			.select({
				discordId: capitalAccess.discordId,
				tornId: capitalAccess.tornId,
			})
			.from(capitalAccess)
			.where(
				and(
					eq(capitalAccess.book, investor.book),
					eq(capitalAccess.investorId, investor.id),
					inArray(capitalAccess.role, ["investor", "admin"]),
				),
			);
		for (const access of accessRows) {
			if (access.discordId?.trim()) {
				add(access.discordId.trim(), investor.displayName);
			} else if (access.tornId) {
				await addTornIdentity(access.tornId, investor.displayName);
			}
		}

		if (investor.tornId) {
			await addTornIdentity(investor.tornId, investor.displayName);
		}
	}

	return { recipients: [...recipients.values()], unresolved };
}

async function enqueueInvestorAlert(
	payload: CapitalPersonalAlertPayload,
): Promise<void> {
	try {
		await enqueueBotEvent("capital_personal_alert", payload);
	} catch (error) {
		logger.warn(
			`Could not queue "${payload.title}" DM for ${payload.recipientDiscordId}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

async function alertOwnerNoRecipient(
	investor: Investor,
	reason: string,
): Promise<void> {
	try {
		await enqueueBotEvent("capital_alert", {
			kind: "dm_failure",
			book: investor.book,
			title: `Could not DM ${investor.displayName}`,
			body: `No investor DM was sent: ${reason}. You may want to check their Discord link with them.`,
			fields: [
				{ name: "Investor", value: investor.displayName, inline: true },
				{
					name: "Torn ID",
					value: investor.tornId ? String(investor.tornId) : "—",
					inline: true,
				},
			],
			link: "https://stocks.blasted-labs.tech/desk",
		});
	} catch (error) {
		logger.warn(
			`Could not queue the owner DM-failure notice for ${investor.displayName}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

async function loadInvestor(
	book: CapitalBook,
	investorId: string,
): Promise<Investor | null> {
	const [investor] = await db
		.select()
		.from(capitalInvestors)
		.where(
			and(eq(capitalInvestors.book, book), eq(capitalInvestors.id, investorId)),
		)
		.limit(1);
	return investor ?? null;
}

/**
 * Announces a newly created investor (or faction contact) to the people who
 * now have access. `contactId` narrows the notice to one newly added contact.
 */
export async function notifyInvestorAdded(input: {
	book: CapitalBook;
	investorId: string;
	contactId?: string;
}): Promise<void> {
	// Paper is an internal fixture; its alerts stay in the worker's test path.
	if (input.book !== "live") return;
	const investor = await loadInvestor(input.book, input.investorId);
	if (!investor || investor.kind === "operator") return;

	const { recipients, unresolved } = await resolveRecipients(
		investor,
		input.contactId,
	);
	for (const recipient of recipients) {
		await enqueueInvestorAlert(buildInvestorAddedAlert(investor, recipient));
	}
	if (recipients.length === 0) {
		await alertOwnerNoRecipient(
			investor,
			"no Discord account could be linked to this investor or their contacts",
		);
	} else if (input.contactId && unresolved.length > 0) {
		for (const missing of unresolved) {
			await alertOwnerNoRecipient(
				investor,
				`${missing.label} has Torn ID ${missing.tornId ?? "unknown"} but no linked Discord account`,
			);
		}
	}
}

/** Announces a credited deposit to everyone with access to the investor. */
export async function notifyDepositCredited(input: {
	book: CapitalBook;
	investorId: string;
	investmentId: string;
	amount: string;
	navPerUnit: string;
}): Promise<void> {
	if (input.book !== "live") return;
	const investor = await loadInvestor(input.book, input.investorId);
	if (!investor || investor.kind === "operator") return;

	const { recipients } = await resolveRecipients(investor);
	for (const recipient of recipients) {
		await enqueueInvestorAlert(
			buildDepositAlert(investor, recipient, {
				investmentId: input.investmentId,
				amount: input.amount,
				navPerUnit: input.navPerUnit,
			}),
		);
	}
	if (recipients.length === 0) {
		await alertOwnerNoRecipient(
			investor,
			"no Discord account could be linked to this investor or their contacts",
		);
	}
}

/** Announces a withdrawal request, approval, rejection or payment. */
export async function notifyWithdrawalUpdated(input: {
	book: CapitalBook;
	requestId: string;
	stage: WithdrawalAlertStage;
}): Promise<void> {
	if (input.book !== "live") return;
	const [request] = await db
		.select()
		.from(capitalWithdrawalRequests)
		.where(
			and(
				eq(capitalWithdrawalRequests.book, input.book),
				eq(capitalWithdrawalRequests.id, input.requestId),
			),
		)
		.limit(1);
	if (!request) return;
	const investor = await loadInvestor(input.book, request.investorId);
	if (!investor || investor.kind === "operator") return;

	const { recipients } = await resolveRecipients(investor);
	for (const recipient of recipients) {
		await enqueueInvestorAlert(
			buildWithdrawalAlert(investor, recipient, input.stage, {
				netAmount: request.netAmount,
				grossValue: request.grossValue,
				performanceFee: request.performanceFee,
				exitFee: request.exitFee,
				referenceCode: request.referenceCode,
			}),
		);
	}
	if (recipients.length === 0) {
		await alertOwnerNoRecipient(
			investor,
			"no Discord account could be linked to this investor or their contacts",
		);
	}
}
