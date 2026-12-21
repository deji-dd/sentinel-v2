import {
	and,
	capitalAccess,
	capitalInvestments,
	capitalInvestorContacts,
	capitalInvestors,
	capitalOperatingBooks,
	capitalPayoutObligations,
	db,
	eq,
	getCapitalAlertPreferences,
	getCapitalInvestors,
	getCapitalLotLedgerRows,
	getCapitalState,
	getWorkerState,
	gte,
	inArray,
	or,
	tornUsers,
	upsertWorkerState,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type {
	CapitalAlertField,
	CapitalBook,
	CapitalPersonalAlertPayload,
} from "@sentinel/schemas";
import { tornApi } from "@sentinel/torn-api";
import {
	allocateValue,
	computeInvestorMetrics,
	computeNav,
	computeXirr,
	formatNavPerUnit,
	formatUsdWithCommas,
	Logger,
	parseMoney,
	parseUnits,
	sameCapitalDay,
	xirrCashFlows,
} from "@sentinel/utils";

import { requestWithPool } from "../../lib/pool-key-request";

const logger = new Logger("Worker", "CapitalPersonalAlerts");

const PORTFOLIO_URL = "https://stocks.blasted-labs.tech/portfolio";
const PAPER_DESK_URL = "https://stocks.blasted-labs.tech/desk/paper";

const RETURN_MILESTONES = [10, 25, 50, -10, -20] as const;
const CACHE_FRESH_MS = 7 * 24 * 60 * 60 * 1000;

interface ReturnState {
	lastReturnPct: number | null;
	fired: number[];
}

interface InvestorRow {
	id: string;
	kind: string;
	tornId: number | null;
	displayName: string;
}

function payoutStateId(book: CapitalBook): string {
	return `capital:personal-alerts:payouts:${book}`;
}
const RETURN_STATE_ID = "capital:personal-alerts:return";

function digestStateId(book: CapitalBook): string {
	return `capital:personal-alerts:digest:${book}`;
}

function broadcast(payload: CapitalPersonalAlertPayload): void {
	void enqueueBotEvent("capital_personal_alert", payload).catch((err) =>
		logger.warn("Could not enqueue personal capital alert:", err),
	);
}

function signedPct(value: number): string {
	return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function linkFor(book: CapitalBook, investorId?: string): string {
	if (book === "paper") return PAPER_DESK_URL;
	return investorId
		? `${PORTFOLIO_URL}?investorId=${encodeURIComponent(investorId)}`
		: PORTFOLIO_URL;
}

function portfolioField(investor: InvestorRow): CapitalAlertField {
	return { name: "Portfolio", value: investor.displayName, inline: false };
}

/** Resolves a Torn identity to a Discord snowflake, cache first then Torn. */
async function discordForTornId(
	tornId: number,
	fallbackName: string,
): Promise<string | null> {
	const [cached] = await db
		.select({
			discordId: tornUsers.discordId,
			updatedAt: tornUsers.updatedAt,
		})
		.from(tornUsers)
		.where(eq(tornUsers.tornId, tornId))
		.limit(1);
	if (
		cached?.discordId &&
		cached.updatedAt &&
		Date.now() - new Date(cached.updatedAt).getTime() < CACHE_FRESH_MS
	) {
		return cached.discordId;
	}

	try {
		const resolved = await requestWithPool(
			"capital:discord-lookup",
			async (key) =>
				tornApi.get("/user", {
					apiKey: key.apiKey,
					userId: key.userId,
					queryParams: {
						selections: ["discord", "profile"],
						id: tornId,
					},
				}),
		);
		const response = resolved as {
			profile?: { id?: number; name?: string };
			player_id?: number;
			name?: string;
			discord?: { discordID?: string; discord_id?: string };
		};
		const discordId =
			response?.discord?.discordID || response?.discord?.discord_id || null;
		const profileId = response?.profile?.id ?? response?.player_id ?? tornId;
		const name = response?.profile?.name ?? response?.name ?? fallbackName;
		if (discordId) {
			// Clear a stale mapping for a different Torn player before writing.
			await db
				.update(tornUsers)
				.set({ discordId: null })
				.where(and(eq(tornUsers.discordId, discordId)));
			await db
				.insert(tornUsers)
				.values({ tornId: profileId, name, discordId, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: tornUsers.tornId,
					set: { name, discordId, updatedAt: new Date() },
				});
		}
		return discordId;
	} catch (error) {
		logger.warn(
			`Could not resolve Discord ID for Torn ${tornId}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return cached?.discordId ?? null;
	}
}

/**
 * Resolves every Discord recipient for one portfolio.
 *
 * Anyone added to an investor is a full-access peer and gets an alert; there
 * is no primary/admin/viewer contact distinction. Explicit non-viewer access
 * rows, the investor's own Torn identity and the operator owner are included
 * too, then the list is de-duplicated. Torn identities go through the cache
 * and then a live API lookup. Paper has no real recipients, so it goes to the
 * owner.
 */
async function resolveRecipients(
	book: CapitalBook,
	investor: InvestorRow,
): Promise<string[]> {
	if (book === "paper") {
		return process.env.DISCORD_USER_ID?.trim()
			? [process.env.DISCORD_USER_ID.trim() as string]
			: [];
	}

	const recipientIds = new Set<string>();
	const addTornIdentity = async (tornId: number): Promise<void> => {
		const resolved = await discordForTornId(tornId, investor.displayName);
		if (resolved) recipientIds.add(resolved);
	};

	const contacts = await db
		.select({
			discordId: capitalInvestorContacts.discordId,
			tornId: capitalInvestorContacts.tornId,
		})
		.from(capitalInvestorContacts)
		.where(
			and(
				eq(capitalInvestorContacts.book, "live"),
				eq(capitalInvestorContacts.investorId, investor.id),
			),
		)
		.orderBy(capitalInvestorContacts.createdAt);
	for (const contact of contacts) {
		if (contact.discordId) recipientIds.add(contact.discordId);
		else if (contact.tornId) await addTornIdentity(contact.tornId);
	}

	const accessRows = await db
		.select({
			discordId: capitalAccess.discordId,
			tornId: capitalAccess.tornId,
		})
		.from(capitalAccess)
		.where(
			and(
				eq(capitalAccess.book, "live"),
				eq(capitalAccess.investorId, investor.id),
				inArray(capitalAccess.role, ["investor", "admin"]),
			),
		)
		.orderBy(capitalAccess.createdAt);
	for (const access of accessRows) {
		if (access.discordId) recipientIds.add(access.discordId);
		else if (access.tornId) await addTornIdentity(access.tornId);
	}

	if (investor.kind === "operator") {
		const ownerDiscordId = process.env.DISCORD_USER_ID?.trim();
		if (ownerDiscordId) recipientIds.add(ownerDiscordId);
	}
	if (investor.tornId) await addTornIdentity(investor.tornId);

	return [...recipientIds];
}

/** Emits payout due/paid notices for obligations created or settled recently. */
async function runPayoutAlerts(book: CapitalBook, now: Date): Promise<void> {
	const stateId = payoutStateId(book);
	const previous = await getWorkerState(stateId);
	const cursor = previous?.cursor ?? null;
	if (previous === null || cursor === null) {
		// First run: seed the cursor, never replay a book's entire payout history.
		await upsertWorkerState({ workerId: stateId, cursor: now.getTime() });
		return;
	}

	const since = new Date(cursor);
	const obligations = await db
		.select()
		.from(capitalPayoutObligations)
		.where(
			and(
				eq(capitalPayoutObligations.book, book),
				or(
					gte(capitalPayoutObligations.createdAt, since),
					gte(capitalPayoutObligations.paidAt, since),
				),
			),
		)
		.orderBy(capitalPayoutObligations.createdAt);

	const investors = new Map(
		(await getCapitalInvestors(book)).map((investor) => [
			investor.id,
			investor,
		]),
	);
	const recipients = new Map<string, string[]>();
	let emitted = 0;

	type PayoutAlertBatch = {
		investor: InvestorRow;
		isPaid: boolean;
		reinvested: boolean;
		obligations: (typeof obligations)[number][];
	};
	const batches = new Map<string, PayoutAlertBatch>();

	for (const obligation of obligations) {
		if (
			obligation.status === "skipped_no_profit" ||
			obligation.status === "cancelled"
		) {
			continue;
		}
		const investor = investors.get(obligation.investorId);
		if (!investor || investor.kind === "operator") continue;

		const isPaid =
			["paid", "partially_paid"].includes(obligation.status) &&
			obligation.paidAt !== null &&
			obligation.paidAt.getTime() >= cursor;
		const isDue =
			!isPaid &&
			obligation.createdAt.getTime() >= cursor &&
			["due", "unfunded"].includes(obligation.status);
		if (!isPaid && !isDue) continue;

		const reinvested =
			obligation.paidBy === "system:reinvest" ||
			(obligation.note ?? "").toLowerCase().includes("reinvest");
		const key = `${investor.id}:${
			isPaid ? (reinvested ? "reinvested" : "paid") : "due"
		}`;
		let batch = batches.get(key);
		if (!batch) {
			batch = { investor, isPaid, reinvested, obligations: [] };
			batches.set(key, batch);
		}
		batch.obligations.push(obligation);
	}

	for (const batch of batches.values()) {
		const { investor, isPaid, reinvested, obligations: rows } = batch;
		if (!recipients.has(investor.id)) {
			recipients.set(investor.id, await resolveRecipients(book, investor));
		}
		const recipientDiscordIds = recipients.get(investor.id) ?? [];
		if (recipientDiscordIds.length === 0) continue;

		// Keep one message per lot so each lot's own numbers stay clear, but add
		// the investor's total for this payout run to every message in the run.
		const count = rows.length;
		const kind = isPaid ? "payout_paid" : "payout_due";
		const title = isPaid
			? reinvested
				? "Distribution reinvested"
				: "Distribution paid"
			: "Distribution ready to pay";
		const totalNet = rows.reduce(
			(total, row) => total + parseMoney(row.netAmount),
			0n,
		);
		const totalLabel = `${formatUsdWithCommas(totalNet)} net across ${count} ${
			count === 1 ? "lot" : "lots"
		}`;

		for (const obligation of rows) {
			const body = isPaid
				? reinvested
					? `Your ${obligation.frequency} distribution was compounded into your investment.`
					: `Your ${obligation.frequency} distribution has been marked paid.`
				: `Your ${obligation.frequency} distribution is ready. The owner has been notified to send it.`;

			for (const recipientDiscordId of recipientDiscordIds) {
				const preferences = await getCapitalAlertPreferences(
					investor.id,
					recipientDiscordId,
				);
				if (!preferences.payoutsEnabled) continue;
				broadcast({
					recipientDiscordId,
					investorId: investor.id,
					book,
					kind,
					title,
					body,
					fields: [
						portfolioField(investor),
						{
							name: "Lot",
							value: obligation.investmentId.slice(0, 8),
							inline: true,
						},
						{
							name: "Type",
							value: reinvested ? "Reinvested" : "Cash",
							inline: true,
						},
						{
							name: "Gross",
							value: formatUsdWithCommas(parseMoney(obligation.grossAmount)),
							inline: true,
						},
						{
							name: "Fee",
							value: formatUsdWithCommas(parseMoney(obligation.feeAmount)),
							inline: true,
						},
						...(parseMoney(obligation.roundingAmount) > 0n
							? [
									{
										name: "Rounding carried",
										value: formatUsdWithCommas(
											parseMoney(obligation.roundingAmount),
										),
										inline: true,
									},
								]
							: []),
						{
							name: "Net",
							value: formatUsdWithCommas(parseMoney(obligation.netAmount)),
							inline: true,
						},
						{
							name: "Total",
							value: totalLabel,
							inline: true,
						},
					],
					link: linkFor(book, investor.id),
				});
				emitted++;
			}
		}
	}

	await upsertWorkerState({
		workerId: stateId,
		cursor: now.getTime(),
		details: emitted > 0 ? { lastEmitted: emitted } : undefined,
		lastRunAt: now,
	});
}

/** Emits total-return milestone crossings using persisted per-investor state. */
async function runReturnAlerts(now: Date): Promise<void> {
	const previous = await getWorkerState(RETURN_STATE_ID);
	const states = (previous?.details ?? {}) as Record<string, ReturnState>;
	let changed = false;

	for (const book of capitalOperatingBooks()) {
		const state = await getCapitalState(book);
		const nav = computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		const investors = (await getCapitalInvestors(book)).filter(
			(investor) => investor.kind !== "operator",
		);
		if (investors.length === 0) continue;

		const lots = await db
			.select({
				investorId: capitalInvestments.investorId,
				principal: capitalInvestments.principal,
				units: capitalInvestments.units,
				cumulativePayouts: capitalInvestments.cumulativePayouts,
				cumulativeFees: capitalInvestments.cumulativeFees,
				openedAt: capitalInvestments.openedAt,
			})
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, book),
					eq(capitalInvestments.status, "active"),
					inArray(
						capitalInvestments.investorId,
						investors.map((investor) => investor.id),
					),
				),
			);

		const byInvestor = new Map<string, typeof lots>();
		for (const lot of lots) {
			const bucket = byInvestor.get(lot.investorId) ?? [];
			bucket.push(lot);
			byInvestor.set(lot.investorId, bucket);
		}

		for (const investor of investors) {
			const investorLots = byInvestor.get(investor.id) ?? [];
			if (investorLots.length === 0) continue;
			const principal = investorLots.reduce(
				(total, lot) => total + parseMoney(lot.principal),
				0n,
			);
			const units = investorLots.reduce(
				(total, lot) => total + parseUnits(lot.units),
				0n as bigint,
			);
			const firstOpened = investorLots
				.map((lot) => lot.openedAt.getTime())
				.sort((a, b) => a - b)[0];
			if (principal <= 0n || firstOpened === undefined) continue;

			const metrics = computeInvestorMetrics({
				principal,
				units,
				navPerUnit: nav.navPerUnit,
				fundValue: nav.totalValue,
				fundUnits: nav.units,
				cumulativePayouts: investorLots.reduce(
					(total, lot) => total + parseMoney(lot.cumulativePayouts),
					0n,
				),
				cumulativeFees: investorLots.reduce(
					(total, lot) => total + parseMoney(lot.cumulativeFees),
					0n,
				),
				openedAt: new Date(firstOpened),
				now,
			});
			const currentReturn = metrics.totalReturnPct;
			if (currentReturn === null) continue;

			const recipientDiscordIds = await resolveRecipients(book, investor);
			const prior = states[investor.id] ?? { lastReturnPct: null, fired: [] };
			const fired = new Set(prior.fired);
			for (const level of RETURN_MILESTONES) {
				const crossed =
					level > 0
						? prior.lastReturnPct !== null &&
							prior.lastReturnPct < level &&
							currentReturn >= level
						: prior.lastReturnPct !== null &&
							prior.lastReturnPct > level &&
							currentReturn <= level;
				if (!crossed || fired.has(level)) continue;
				fired.add(level);

				for (const recipientDiscordId of recipientDiscordIds) {
					const preferences = await getCapitalAlertPreferences(
						investor.id,
						recipientDiscordId,
					);
					if (!preferences.returnEnabled) continue;
					broadcast({
						recipientDiscordId,
						investorId: investor.id,
						book,
						kind: "return",
						title: `Your total return ${level > 0 ? "reached" : "fell to"} ${level}%`,
						body: `Your portfolio's total return has ${level > 0 ? "risen above" : "fallen below"} ${level}%.`,
						fields: [
							portfolioField(investor),
							{
								name: "Total return",
								value: signedPct(currentReturn),
								inline: true,
							},
							{
								name: "Days invested",
								value: String(metrics.daysInvested ?? 0),
								inline: true,
							},
						],
						link: linkFor(book, investor.id),
					});
				}
			}
			states[investor.id] = { lastReturnPct: currentReturn, fired: [...fired] };
			changed = true;
		}
	}

	if (changed || previous === null) {
		await upsertWorkerState({
			workerId: RETURN_STATE_ID,
			details: states,
			lastRunAt: now,
		});
	}
}

/**
 * One opt-in digest per investor per UTC day.
 *
 * Unlike the owner's book digest, this is about the reader's own position:
 * units held, what they are worth, what has been paid out. Operators are
 * skipped (the owner already gets the book digest) and the preference defaults
 * off, so only investors who explicitly opted in are messaged. The day key in
 * `worker_state` means a restart or a manual trigger cannot repeat it.
 */
async function runInvestorDigests(book: CapitalBook, now: Date): Promise<void> {
	const stateId = digestStateId(book);
	const previous = await getWorkerState(stateId);
	if (
		typeof previous?.cursor === "number" &&
		sameCapitalDay(new Date(previous.cursor), now)
	) {
		return;
	}

	const state = await getCapitalState(book);
	const nav = computeNav({
		cash: state.cash,
		units: state.units,
		positions: state.positions.map((position) => ({
			shares: position.shares,
			price: position.price,
		})),
	});
	const investors = await getCapitalInvestors(book);
	let sent = 0;

	if (investors.length > 0) {
		const lots = await db
			.select({
				id: capitalInvestments.id,
				investorId: capitalInvestments.investorId,
				principal: capitalInvestments.principal,
				units: capitalInvestments.units,
				cumulativePayouts: capitalInvestments.cumulativePayouts,
				cumulativeFees: capitalInvestments.cumulativeFees,
				openedAt: capitalInvestments.openedAt,
			})
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, book),
					eq(capitalInvestments.status, "active"),
					inArray(
						capitalInvestments.investorId,
						investors.map((investor) => investor.id),
					),
				),
			);

		const byInvestor = new Map<string, typeof lots>();
		for (const lot of lots) {
			const bucket = byInvestor.get(lot.investorId) ?? [];
			bucket.push(lot);
			byInvestor.set(lot.investorId, bucket);
		}
		const ledger = await getCapitalLotLedgerRows(lots.map((lot) => lot.id));
		const ledgerByLot = new Map<
			string,
			Array<{ type: string; amount: bigint; occurredAt: Date }>
		>();
		for (const row of ledger) {
			if (!row.investmentId) continue;
			const bucket = ledgerByLot.get(row.investmentId) ?? [];
			bucket.push({
				type: row.type,
				amount: parseMoney(row.amount),
				occurredAt: row.occurredAt,
			});
			ledgerByLot.set(row.investmentId, bucket);
		}

		for (const investor of investors) {
			const investorLots = byInvestor.get(investor.id) ?? [];
			if (investorLots.length === 0) continue;

			const principal = investorLots.reduce(
				(total, lot) => total + parseMoney(lot.principal),
				0n,
			);
			const units = investorLots.reduce(
				(total, lot) => total + parseUnits(lot.units),
				0n as bigint,
			);
			const payouts = investorLots.reduce(
				(total, lot) => total + parseMoney(lot.cumulativePayouts),
				0n,
			);
			const fees = investorLots.reduce(
				(total, lot) => total + parseMoney(lot.cumulativeFees),
				0n,
			);
			const firstOpened = investorLots
				.map((lot) => lot.openedAt.getTime())
				.sort((a, b) => a - b)[0];
			if (principal <= 0n || firstOpened === undefined) continue;

			const metrics = computeInvestorMetrics({
				principal,
				units,
				navPerUnit: nav.navPerUnit,
				fundValue: nav.totalValue,
				fundUnits: nav.units,
				cumulativePayouts: payouts,
				cumulativeFees: fees,
				openedAt: new Date(firstOpened),
				now,
			});
			const flows = investorLots.flatMap((lot) =>
				xirrCashFlows({
					rows: ledgerByLot.get(lot.id) ?? [],
					terminalValue: allocateValue(
						nav.totalValue,
						nav.units,
						parseUnits(lot.units),
					),
					now,
				}),
			);
			const xirr = computeXirr(flows);
			const recipientDiscordIds = await resolveRecipients(book, investor);
			if (recipientDiscordIds.length === 0) continue;

			const fields: CapitalAlertField[] = [
				portfolioField(investor),
				{
					name: "Unit price",
					value: `$${formatNavPerUnit(nav.navPerUnit)}`,
					inline: true,
				},
				{
					name: "Your value",
					value: formatUsdWithCommas(metrics.currentValue),
					inline: true,
				},
				{
					name: "Principal",
					value: formatUsdWithCommas(principal),
					inline: true,
				},
				{
					name: "Total return",
					value:
						metrics.totalReturnPct === null
							? "—"
							: signedPct(metrics.totalReturnPct),
					inline: true,
				},
				...(xirr === null
					? []
					: [
							{
								name: "XIRR (money-weighted)",
								value: signedPct(xirr),
								inline: true,
							},
						]),
				{
					name: "Payouts received",
					value: formatUsdWithCommas(payouts),
					inline: true,
				},
				{
					name: "Days invested",
					value: String(metrics.daysInvested ?? 0),
					inline: true,
				},
			];

			for (const recipientDiscordId of recipientDiscordIds) {
				const preferences = await getCapitalAlertPreferences(
					investor.id,
					recipientDiscordId,
				);
				if (!preferences.digestEnabled) continue;
				broadcast({
					recipientDiscordId,
					investorId: investor.id,
					book,
					kind: "digest",
					title: "Your daily portfolio digest",
					body: `A snapshot of your ${book === "paper" ? "simulated " : ""}investment in the fund.`,
					fields,
					link: linkFor(book, investor.id),
				});
				sent++;
			}
		}
	}

	await upsertWorkerState({
		workerId: stateId,
		cursor: now.getTime(),
		details: { sent },
		lastRunAt: now,
	});
}

/** Runs the default-on investor digest for the operating books, isolated per book. */
export async function runCapitalInvestorDigests(
	now = new Date(),
): Promise<void> {
	for (const book of capitalOperatingBooks()) {
		try {
			await runInvestorDigests(book, now);
		} catch (error) {
			logger.error(
				`Investor digest failed for ${book}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

export async function runCapitalPersonalAlertsCycle(
	now = new Date(),
): Promise<void> {
	try {
		for (const book of capitalOperatingBooks()) {
			try {
				await runPayoutAlerts(book, now);
			} catch (error) {
				logger.error(
					`Personal payout alerts failed for ${book}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		await runReturnAlerts(now);
	} catch (error) {
		logger.error("Personal alerts cycle failed:", error);
	}
}
