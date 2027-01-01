import {
	and,
	capitalBookConfigs,
	capitalInvestments,
	capitalInvestors,
	capitalMarketLatest,
	capitalNavSnapshots,
	capitalOperatingBooks,
	capitalPaymentIntents,
	capitalPayoutObligations,
	capitalPositions,
	capitalTransactions,
	creditCapitalFeeToOperator,
	db,
	desc,
	ensureCapitalBooks,
	eq,
	inArray,
	lt,
	pruneCapitalMarketCandles,
	sql,
	withCapitalTransaction,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import {
	type CapitalAlertPayload,
	type CapitalBook,
	type CapitalPayoutFrequency,
	isCapitalPayoutFrequency,
} from "@sentinel/schemas";
import {
	capitalDayStart,
	computeDeposit,
	computeNav,
	computePayout,
	divideRound,
	floorMoney,
	floorToUtcBucket,
	formatMoney,
	formatUnits,
	formatUsdWithCommas,
	Logger,
	makeReferenceCode,
	moneyToNumber,
	nextEligiblePayoutAt,
	parseMoney,
	parseUnits,
	unitsForAmount,
	unitsForRedemption,
} from "@sentinel/utils";

import { evaluateCapitalOrderOutcomes } from "./outcomes";

const logger = new Logger("Worker", "StockAccounting");
const PORTFOLIO_URL = "https://stocks.blasted-labs.tech/portfolio";

/** Discord renders `<t:...:f>` as a localized, human-readable date and time. */
function discordDateTime(at: Date): string {
	return `<t:${Math.floor(at.getTime() / 1000)}:f>`;
}

export interface DeskPayoutAlertInput {
	book: CapitalBook;
	investorId: string | null;
	investorName: string;
	status: string;
	mode: "cash" | "reinvest";
	dueAt: Date;
	gross: bigint;
	fee: bigint;
	rounding: bigint;
	net: bigint;
	totalNet: bigint;
	lotCount: number;
}

/** One lot's owner-facing payout alert, including the run's combined total. */
export function buildDeskPayoutAlert(
	input: DeskPayoutAlertInput,
): CapitalAlertPayload {
	const reinvested = input.mode === "reinvest";
	const title = reinvested
		? "Payout reinvested"
		: `Payout ${input.status === "unfunded" ? "unfunded" : "due"}`;
	const body = reinvested
		? `${input.investorName}'s payout was reinvested into their portfolio.`
		: input.status === "unfunded"
			? `${input.investorName}'s payout is due, but the fund is short of cash.`
			: `${input.investorName}'s payout is due.`;
	const totalLabel = `${formatUsdWithCommas(input.totalNet)} net across ${input.lotCount} ${
		input.lotCount === 1 ? "lot" : "lots"
	}`;

	return {
		kind: "payout_due",
		book: input.book,
		title,
		body,
		fields: [
			{
				name: "Gross",
				value: formatUsdWithCommas(input.gross),
				inline: true,
			},
			{ name: "Fee", value: formatUsdWithCommas(input.fee), inline: true },
			{
				name: "Rounding carried",
				value: formatUsdWithCommas(input.rounding),
				inline: true,
			},
			{ name: "Net", value: formatUsdWithCommas(input.net), inline: true },
			{ name: "Due", value: discordDateTime(input.dueAt), inline: true },
			{ name: "Total", value: totalLabel, inline: true },
		],
		link: input.investorId
			? `${PORTFOLIO_URL}?investorId=${encodeURIComponent(input.investorId)}`
			: PORTFOLIO_URL,
	};
}

function feeBpsFor(
	config: typeof capitalBookConfigs.$inferSelect,
	frequency: string,
): number {
	if (frequency === "daily") return config.feeRateDailyBps;
	if (frequency === "weekly") return config.feeRateWeeklyBps;
	return config.feeRateMonthlyBps;
}

function iso(value: Date | null | undefined): string | null {
	return value ? value.toISOString() : null;
}

function broadcastAlert(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital alert:", err),
	);
}

async function loadNav(book: CapitalBook) {
	const cashRow = await db
		.select({
			cash: sql<string>`COALESCE(SUM(${capitalTransactions.amount}), 0)`,
		})
		.from(capitalTransactions)
		.where(eq(capitalTransactions.book, book));
	const unitsRow = await db
		.select({
			units: sql<string>`COALESCE(SUM(${capitalInvestments.units}), 0)`,
		})
		.from(capitalInvestments)
		.where(eq(capitalInvestments.book, book));
	const priced = await db
		.select({
			shares: capitalPositions.shares,
			price: sql<string>`COALESCE(${capitalMarketLatest.price}, 0)`,
		})
		.from(capitalPositions)
		.leftJoin(
			capitalMarketLatest,
			eq(capitalMarketLatest.stockId, capitalPositions.stockId),
		)
		.where(eq(capitalPositions.book, book));

	return computeNav({
		cash: String(cashRow[0]?.cash ?? "0"),
		units: String(unitsRow[0]?.units ?? "0"),
		positions: priced.map((row) => ({
			shares: row.shares,
			price: String(row.price ?? "0"),
		})),
	});
}

async function payPaperObligation(
	obligationId: string,
	actor: string | null,
): Promise<void> {
	await withCapitalTransaction("paper", async (tx, state) => {
		const [obligation] = await tx
			.select()
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.id, obligationId),
					eq(capitalPayoutObligations.book, "paper"),
				),
			)
			.limit(1);
		if (!obligation) return;
		if (obligation.status === "paid" || obligation.status === "cancelled") {
			return;
		}
		const gross = parseMoney(obligation.grossAmount);
		if (parseMoney(state.cash) < gross) {
			await tx
				.update(capitalPayoutObligations)
				.set({ status: "unfunded", updatedAt: new Date() })
				.where(eq(capitalPayoutObligations.id, obligation.id));
			return;
		}
		const [investment] = await tx
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, obligation.investmentId))
			.limit(1);
		if (!investment) return;
		const [investor] = await tx
			.select({ frequency: capitalInvestors.frequency })
			.from(capitalInvestors)
			.where(eq(capitalInvestors.id, investment.investorId))
			.limit(1);
		// The settled period keeps the cadence recorded on its obligation; the
		// next period uses the investor's current setting.
		const nextFrequency = isCapitalPayoutFrequency(investor?.frequency)
			? investor.frequency
			: isCapitalPayoutFrequency(investment.frequency)
				? investment.frequency
				: "monthly";

		const fee = parseMoney(obligation.feeAmount);
		const rounding = parseMoney(obligation.roundingAmount);
		const net = parseMoney(obligation.netAmount);
		const nav = await loadNav("paper");
		const unitsRedeemed = unitsForRedemption(gross - rounding, nav.navPerUnit);
		const units = parseUnits(investment.units);
		const redeemed = unitsRedeemed > units ? units : unitsRedeemed;
		const now = new Date();

		await tx
			.update(capitalInvestments)
			.set({
				units: formatUnits(units - redeemed),
				roundingCarry: formatMoney(rounding),
				cumulativePayouts: formatMoney(
					parseMoney(investment.cumulativePayouts) + net,
				),
				cumulativeFees: formatMoney(
					parseMoney(investment.cumulativeFees) + fee,
				),
				highWaterNav: obligation.navAtCreation,
				lastPayoutAt: now,
				frequency: nextFrequency,
				nextPayoutAt: nextEligiblePayoutAt(now, nextFrequency),
				updatedAt: now,
			})
			.where(eq(capitalInvestments.id, investment.id));

		const transactions: Array<typeof capitalTransactions.$inferInsert> = [
			{
				book: "paper",
				type: "payout",
				investorId: obligation.investorId,
				investmentId: obligation.investmentId,
				payoutId: obligation.id,
				amount: formatMoney(-net),
				units: formatUnits(-redeemed),
				source: "paper",
				occurredAt: now,
				recordedBy: actor,
			},
		];
		if (fee > 0n) {
			transactions.push({
				book: "paper",
				type: "fee",
				investorId: obligation.investorId,
				investmentId: obligation.investmentId,
				payoutId: obligation.id,
				amount: formatMoney(-fee),
				source: "paper",
				occurredAt: now,
				recordedBy: actor,
			});
		}
		await tx.insert(capitalTransactions).values(transactions);
		if (fee > 0n) {
			const feeDeposit = computeDeposit(fee, nav.navPerUnit);
			await creditCapitalFeeToOperator(tx, {
				book: "paper",
				amount: formatMoney(fee),
				units: formatUnits(feeDeposit.unitsIssued),
				navPerUnit: formatMoney(feeDeposit.navPerUnit),
				occurredAt: now,
				source: "paper",
				recordedBy: actor,
				metadata: { payoutId: obligation.id, kind: "performance_fee" },
			});
		}

		await tx
			.update(capitalPayoutObligations)
			.set({
				status: "paid",
				paidAmount: obligation.grossAmount,
				remainingAmount: "0",
				paidAt: now,
				paidBy: actor,
				updatedAt: now,
			})
			.where(eq(capitalPayoutObligations.id, obligation.id));
	});
}

/**
 * Compounds a profit payout back into the lot instead of paying cash.
 *
 * The gross profit is not distributed: the fee is booked as owner revenue, the
 * net profit increases the lot's principal and units at the current NAV, and
 * the high-water mark advances. No in-game transfer is required.
 */
async function reinvestPayout(input: {
	book: CapitalBook;
	lot: typeof capitalInvestments.$inferSelect;
	feeBps: number;
	/** Cadence the next accrual period will use. */
	nextFrequency: CapitalPayoutFrequency;
	/** Cadence the settled period accrued under. */
	periodFrequency: CapitalPayoutFrequency;
}): Promise<boolean> {
	return withCapitalTransaction(input.book, async (tx, state) => {
		const nav = computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		});
		const [lot] = await tx
			.select()
			.from(capitalInvestments)
			.where(eq(capitalInvestments.id, input.lot.id))
			.limit(1);
		if (!lot || lot.status !== "active") return false;

		const units = parseUnits(lot.units);
		const payout = computePayout({
			navPerUnit: nav.navPerUnit,
			units,
			highWaterNav: parseMoney(lot.highWaterNav),
			feeBps: input.feeBps,
		});
		if (!payout.shouldPay) return false;

		const unitsIssued = unitsForAmount(payout.net, nav.navPerUnit);
		const newUnits = units - payout.unitsRedeemed + unitsIssued;
		const now = new Date();
		const next = nextEligiblePayoutAt(now, input.nextFrequency);

		await tx
			.update(capitalInvestments)
			.set({
				units: formatUnits(newUnits > 0n ? newUnits : 0n),
				principal: formatMoney(parseMoney(lot.principal) + payout.net),
				cumulativePayouts: formatMoney(
					parseMoney(lot.cumulativePayouts) + payout.net,
				),
				cumulativeFees: formatMoney(
					parseMoney(lot.cumulativeFees) + payout.fee,
				),
				highWaterNav: formatMoney(nav.navPerUnit),
				lastPayoutAt: now,
				frequency: input.nextFrequency,
				nextPayoutAt: next,
				updatedAt: now,
			})
			.where(eq(capitalInvestments.id, lot.id));

		const transactions: Array<typeof capitalTransactions.$inferInsert> = [
			{
				book: input.book,
				type: "reinvest",
				investorId: lot.investorId,
				investmentId: lot.id,
				amount: "0",
				units: formatUnits(unitsIssued - payout.unitsRedeemed),
				navPerUnit: formatMoney(nav.navPerUnit),
				source: "system",
				occurredAt: now,
				recordedBy: "system:reinvest",
				note: "Net payout compounded into the lot.",
				metadata: {
					gross: formatMoney(payout.available),
					fee: formatMoney(payout.fee),
					net: formatMoney(payout.net),
					unitsRedeemed: formatUnits(payout.unitsRedeemed),
					unitsIssued: formatUnits(unitsIssued),
				},
			},
		];
		if (payout.fee > 0n) {
			transactions.push({
				book: input.book,
				type: "fee",
				investorId: lot.investorId,
				investmentId: lot.id,
				amount: formatMoney(-payout.fee),
				source: "system",
				occurredAt: now,
				recordedBy: "system:reinvest",
				note: "Performance fee on a reinvested payout.",
			});
		}
		await tx.insert(capitalTransactions).values(transactions);
		if (payout.fee > 0n) {
			const feeDeposit = computeDeposit(payout.fee, nav.navPerUnit);
			await creditCapitalFeeToOperator(tx, {
				book: input.book,
				amount: formatMoney(payout.fee),
				units: formatUnits(feeDeposit.unitsIssued),
				navPerUnit: formatMoney(feeDeposit.navPerUnit),
				occurredAt: now,
				source: "system",
				recordedBy: "system:reinvest",
				metadata: { investmentId: lot.id, kind: "performance_fee" },
			});
		}

		await tx.insert(capitalPayoutObligations).values({
			book: input.book,
			investmentId: lot.id,
			investorId: lot.investorId,
			frequency: input.periodFrequency,
			periodStart: lot.lastPayoutAt ?? lot.openedAt,
			periodEnd: now,
			dueAt: now,
			grossAmount: formatMoney(payout.available),
			feeAmount: formatMoney(payout.fee),
			netAmount: formatMoney(payout.net),
			paidAmount: formatMoney(payout.available),
			remainingAmount: "0",
			status: "paid",
			highWaterNav: lot.highWaterNav,
			navAtCreation: formatMoney(nav.navPerUnit),
			paidAt: now,
			paidBy: "system:reinvest",
			note: "Reinvested into the lot; no cash transfer.",
		});

		return true;
	});
}

async function generatePayouts(book: CapitalBook): Promise<number> {
	const config = await db
		.select()
		.from(capitalBookConfigs)
		.where(eq(capitalBookConfigs.book, book))
		.limit(1);
	if (!config[0]) return 0;
	const cfg = config[0];
	const dueLots = await db
		.select()
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, book),
				eq(capitalInvestments.status, "active"),
				sql`${capitalInvestments.nextPayoutAt} IS NOT NULL AND ${capitalInvestments.nextPayoutAt} <= now()`,
			),
		);
	if (dueLots.length === 0) return 0;

	const nav = await loadNav(book);
	const cash = parseMoney(
		(
			await db
				.select({
					cash: sql<string>`COALESCE(SUM(${capitalTransactions.amount}), 0)`,
				})
				.from(capitalTransactions)
				.where(eq(capitalTransactions.book, book))
		)[0]?.cash ?? "0",
	);
	const operatorIds = new Set(
		(
			await db
				.select({ id: capitalInvestors.id })
				.from(capitalInvestors)
				.where(
					and(
						eq(capitalInvestors.book, book),
						eq(capitalInvestors.kind, "operator"),
					),
				)
		).map((row) => row.id),
	);

	let created = 0;
	const dueAlerts = new Map<
		string,
		{
			investor: typeof capitalInvestors.$inferSelect | undefined;
			lotCount: number;
			net: bigint;
			rows: Array<{
				status: string;
				mode: "cash" | "reinvest";
				dueAt: Date;
				gross: bigint;
				fee: bigint;
				rounding: bigint;
				net: bigint;
			}>;
		}
	>();
	for (const lot of dueLots) {
		const now = new Date();
		// `next_payout_at` is the schedule, not proof the period is eligible.
		// A lot created before the minimum-accrual rule (or realigned by an
		// older cadence change) can point at a boundary that arrives before
		// half a cadence has accrued. Never pay that stub: move the schedule
		// to the first eligible boundary instead.
		const eligibleAt = nextEligiblePayoutAt(
			lot.lastPayoutAt ?? lot.openedAt,
			lot.frequency as "daily" | "weekly" | "monthly",
		);
		if (eligibleAt.getTime() > now.getTime()) {
			await db
				.update(capitalInvestments)
				.set({ nextPayoutAt: eligibleAt, updatedAt: now })
				.where(eq(capitalInvestments.id, lot.id));
			continue;
		}

		const open = await db
			.select({ id: capitalPayoutObligations.id })
			.from(capitalPayoutObligations)
			.where(
				and(
					eq(capitalPayoutObligations.investmentId, lot.id),
					inArray(capitalPayoutObligations.status, [
						"due",
						"unfunded",
						"partially_paid",
						"scheduled",
					]),
				),
			)
			.limit(1);
		if (open.length > 0) continue;

		const [investor] = await db
			.select()
			.from(capitalInvestors)
			.where(eq(capitalInvestors.id, lot.investorId))
			.limit(1);
		// This period settles on the cadence stored on the lot. The next period
		// adopts the investor's current cadence, so switching cadence cannot
		// change the fee rate for profit that has already accrued.
		const nextFrequency = isCapitalPayoutFrequency(investor?.frequency)
			? investor.frequency
			: isCapitalPayoutFrequency(lot.frequency)
				? lot.frequency
				: "weekly";

		// The operator owns the fund, so its own scheduled payouts never book a
		// performance fee (which would only be reinvested back into the same
		// operator).
		const lotFeeBps = operatorIds.has(lot.investorId)
			? 0
			: feeBpsFor(cfg, lot.frequency);
		const payout = computePayout({
			navPerUnit: nav.navPerUnit,
			units: parseUnits(lot.units),
			highWaterNav: parseMoney(lot.highWaterNav),
			feeBps: lotFeeBps,
		});
		const next = nextEligiblePayoutAt(now, nextFrequency);

		if (lot.payoutMode === "reinvest") {
			if (!payout.shouldPay) continue;
			await db
				.update(capitalInvestments)
				.set({
					frequency: nextFrequency,
					nextPayoutAt: next,
					updatedAt: now,
				})
				.where(eq(capitalInvestments.id, lot.id));
			const reinvested = await reinvestPayout({
				book,
				lot,
				feeBps: lotFeeBps,
				nextFrequency,
				periodFrequency: isCapitalPayoutFrequency(lot.frequency)
					? lot.frequency
					: nextFrequency,
			});
			if (reinvested && book !== "paper") {
				const key = `${lot.investorId}:reinvest`;
				let alert = dueAlerts.get(key);
				if (!alert) {
					alert = {
						investor,
						lotCount: 0,
						net: 0n,
						rows: [],
					};
					dueAlerts.set(key, alert);
				}
				alert.lotCount += 1;
				alert.net += payout.net;
				alert.rows.push({
					status: "reinvested",
					mode: "reinvest",
					dueAt: now,
					gross: payout.available,
					fee: payout.fee,
					rounding: 0n,
					net: payout.net,
				});
			}
			created += 1;
			continue;
		}

		if (!payout.shouldPay) {
			await db.insert(capitalPayoutObligations).values({
				book,
				investmentId: lot.id,
				investorId: lot.investorId,
				frequency: lot.frequency,
				periodStart: lot.lastPayoutAt ?? lot.openedAt,
				periodEnd: now,
				dueAt: now,
				grossAmount: "0",
				feeAmount: "0",
				netAmount: "0",
				paidAmount: "0",
				remainingAmount: "0",
				status: "skipped_no_profit",
				highWaterNav: lot.highWaterNav,
				navAtCreation: formatMoney(nav.navPerUnit),
				paidAt: now,
			});
			await db
				.update(capitalInvestments)
				.set({
					frequency: nextFrequency,
					nextPayoutAt: next,
					updatedAt: now,
				})
				.where(eq(capitalInvestments.id, lot.id));
			continue;
		}

		// Cash payouts leave the fund in whole dollars because Torn transfers
		// cannot carry cents. The sub-dollar remainder stays in the investor's
		// lot as a carry and is added to the next payout, so it accumulates
		// until it can round up to a whole dollar.
		const carryIn = parseMoney(lot.roundingCarry);
		const netWithCarry = payout.net + carryIn;
		const netWhole = floorMoney(netWithCarry);
		const rounding = netWithCarry - netWhole;
		const grossWithCarry = payout.available + carryIn;
		const status = cash >= grossWithCarry ? "due" : "unfunded";
		const [obligation] = await db
			.insert(capitalPayoutObligations)
			.values({
				book,
				investmentId: lot.id,
				investorId: lot.investorId,
				frequency: lot.frequency,
				periodStart: lot.lastPayoutAt ?? lot.openedAt,
				periodEnd: now,
				dueAt: now,
				grossAmount: formatMoney(grossWithCarry),
				feeAmount: formatMoney(payout.fee),
				roundingAmount: formatMoney(rounding),
				netAmount: formatMoney(netWhole),
				paidAmount: "0",
				remainingAmount: formatMoney(grossWithCarry),
				status,
				highWaterNav: lot.highWaterNav,
				navAtCreation: formatMoney(nav.navPerUnit),
			})
			.returning();
		await db
			.update(capitalInvestments)
			.set({
				frequency: nextFrequency,
				nextPayoutAt: next,
				updatedAt: now,
			})
			.where(eq(capitalInvestments.id, lot.id));
		created += 1;

		if (book === "paper") {
			if (obligation) await payPaperObligation(obligation.id, null);
		} else {
			if (obligation && investor?.tornId) {
				await db
					.insert(capitalPaymentIntents)
					.values({
						book,
						kind: "payout",
						investorId: lot.investorId,
						investmentId: lot.id,
						payoutIds: [obligation.id],
						counterpartyTornId: investor.tornId,
						expectedAmount: formatMoney(netWhole),
						tolerancePct: cfg.paymentMatchTolerancePct,
						referenceCode: makeReferenceCode("PAY"),
						expiresAt: new Date(Date.now() + 7 * 86_400_000),
						note: "Payout verification code; include this in the Torn transfer message.",
					})
					.onConflictDoNothing();
			}
			const key = `${lot.investorId}:cash`;
			let alert = dueAlerts.get(key);
			if (!alert) {
				alert = {
					investor,
					lotCount: 0,
					net: 0n,
					rows: [],
				};
				dueAlerts.set(key, alert);
			}
			alert.lotCount += 1;
			alert.net += netWhole;
			alert.rows.push({
				status,
				mode: "cash",
				dueAt: obligation?.dueAt ?? now,
				gross: grossWithCarry,
				fee: payout.fee,
				rounding,
				net: netWhole,
			});
		}
	}

	// Keep the desk alerts separated by lot, but give every lot in the same
	// investor/mode batch the same combined total so the batch is still clear.
	for (const alert of dueAlerts.values()) {
		const investorName = alert.investor?.displayName ?? "Investor";
		for (const row of alert.rows) {
			broadcastAlert(
				buildDeskPayoutAlert({
					book,
					investorId: alert.investor?.id ?? null,
					investorName,
					status: row.status,
					mode: row.mode,
					dueAt: row.dueAt,
					gross: row.gross,
					fee: row.fee,
					rounding: row.rounding,
					net: row.net,
					totalNet: alert.net,
					lotCount: alert.lotCount,
				}),
			);
		}
	}

	return created;
}

async function recordSnapshots(book: CapitalBook): Promise<void> {
	const nav = await loadNav(book);
	const now = new Date();
	const cash = nav.cash;
	const units = nav.units;
	const investorRow = await db
		.select({
			total: sql<number>`COUNT(DISTINCT ${capitalInvestments.investorId})`,
		})
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.book, book),
				eq(capitalInvestments.status, "active"),
			),
		);
	const investedRow = await db
		.select({
			principal: sql<string>`COALESCE(SUM(${capitalInvestments.principal}), 0)`,
		})
		.from(capitalInvestments)
		.where(eq(capitalInvestments.book, book));
	const payoutsRow = await db
		.select({
			total: sql<string>`COALESCE(SUM(${capitalInvestments.cumulativePayouts}), 0)`,
		})
		.from(capitalInvestments)
		.where(eq(capitalInvestments.book, book));
	const feesRow = await db
		.select({
			total: sql<string>`COALESCE(SUM(-${capitalTransactions.amount}), 0)`,
		})
		.from(capitalTransactions)
		.where(
			and(
				eq(capitalTransactions.book, book),
				inArray(capitalTransactions.type, ["fee", "exit_fee"]),
			),
		);

	for (const granularity of ["hourly", "daily"] as const) {
		// The daily bucket is the accounting day (00:00 UTC). It is upserted
		// all day, so the stored row is a running value, not the day's close:
		// readers that need a close take the last row before the boundary.
		const bucket =
			granularity === "hourly"
				? floorToUtcBucket(now, 60)
				: capitalDayStart(now);
		const [previous] = await db
			.select({ navPerUnit: capitalNavSnapshots.navPerUnit })
			.from(capitalNavSnapshots)
			.where(
				and(
					eq(capitalNavSnapshots.book, book),
					eq(capitalNavSnapshots.granularity, granularity),
					lt(capitalNavSnapshots.capturedAt, bucket),
				),
			)
			.orderBy(desc(capitalNavSnapshots.capturedAt))
			.limit(1);
		const previousNav = previous ? parseMoney(previous.navPerUnit) : null;
		const returnPct =
			previousNav && previousNav > 0n
				? ((moneyToNumber(nav.navPerUnit) - moneyToNumber(previousNav)) /
						moneyToNumber(previousNav)) *
					100
				: 0;

		await db
			.insert(capitalNavSnapshots)
			.values({
				book,
				capturedAt: bucket,
				granularity,
				cash: formatMoney(cash),
				positionsValue: formatMoney(nav.positionsValue),
				totalValue: formatMoney(nav.totalValue),
				unitsOutstanding: formatUnits(units),
				navPerUnit: formatMoney(nav.navPerUnit),
				investedCapital: String(investedRow[0]?.principal ?? "0"),
				cumulativePayouts: String(payoutsRow[0]?.total ?? "0"),
				cumulativeFees: String(feesRow[0]?.total ?? "0"),
				investorCount: Number(investorRow[0]?.total ?? 0),
				returnPct,
			})
			.onConflictDoUpdate({
				target: [
					capitalNavSnapshots.book,
					capitalNavSnapshots.granularity,
					capitalNavSnapshots.capturedAt,
				],
				set: {
					cash: formatMoney(cash),
					positionsValue: formatMoney(nav.positionsValue),
					totalValue: formatMoney(nav.totalValue),
					unitsOutstanding: formatUnits(units),
					navPerUnit: formatMoney(nav.navPerUnit),
					investedCapital: String(investedRow[0]?.principal ?? "0"),
					cumulativePayouts: String(payoutsRow[0]?.total ?? "0"),
					cumulativeFees: String(feesRow[0]?.total ?? "0"),
					investorCount: Number(investorRow[0]?.total ?? 0),
					returnPct,
				},
			});
	}
}

let lastMinuteRetentionAt = 0;
const MINUTE_RETENTION_DAYS = 180;
const MINUTE_RETENTION_INTERVAL_MS = 24 * 60 * 60_000;

export async function runStockAccountingCycle(): Promise<void> {
	try {
		await ensureCapitalBooks();
		const books = capitalOperatingBooks();
		for (const book of books) {
			await generatePayouts(book);
		}
		for (const book of books) {
			await recordSnapshots(book);
		}
		for (const book of books) {
			try {
				await evaluateCapitalOrderOutcomes(book);
			} catch (error) {
				logger.error(
					`Capital order outcomes failed for ${book}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (Date.now() - lastMinuteRetentionAt >= MINUTE_RETENTION_INTERVAL_MS) {
			lastMinuteRetentionAt = Date.now();
			try {
				const deleted = await pruneCapitalMarketCandles({
					intervalMinutes: 1,
					olderThanDays: MINUTE_RETENTION_DAYS,
				});
				if (deleted > 0) {
					logger.info(
						`Pruned ${deleted.toLocaleString()} minute candle(s) older than ${MINUTE_RETENTION_DAYS}d.`,
					);
				}
			} catch (error) {
				logger.error(
					`Capital candle retention failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	} catch (error) {
		logger.error("Capital accounting cycle failed:", error);
	}
}
