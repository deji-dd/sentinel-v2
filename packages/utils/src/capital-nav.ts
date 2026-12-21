/**
 * Fund NAV, unit issuance/redemption, payout and withdrawal arithmetic.
 *
 * All functions are pure and operate on scaled integers from
 * `capital-money.ts`. They do not read the database: the caller supplies the
 * current positions/prices, and the function returns the exact amounts that
 * should be written in one transaction.
 *
 * The model is deliberately simple and auditable:
 *
 * - A lot owns `units`. Its value is `units × NAV`.
 * - A deposit issues units at the NAV immediately before the cash lands.
 * - A profit payout distributes the NAV gain above the lot's high-water mark
 *   and redeems the units that cash represents, so one lot's payout cannot
 *   transfer value to or from another.
 * - A withdrawal is treated as a realization for fee purposes: the positive
 *   profit portion pays the performance fee, losses pay none, and an optional
 *   exit fee is applied explicitly.
 */

import {
	absMoney,
	allocateValue,
	clampMoney,
	divideRound,
	floorMoney,
	formatMoney,
	formatUnits,
	maxMoney,
	type Money,
	moneyToNumber,
	mulBps,
	navFromValueUnits,
	PAR_MONEY,
	parseMoney,
	parseUnits,
	UNIT_SCALE,
	type Units,
	unitsForAmount,
	unitsForRedemption,
	valueOfUnits,
	ZERO_MONEY,
	ZERO_UNITS,
} from "./capital-money";
import { daysBetween } from "./capital-time";

export interface CapitalPricePosition {
	shares: number;
	/** Live price per share, as a decimal string. */
	price: string;
}

export interface CapitalNavInput {
	cash: string | number;
	units: string | number;
	positions: CapitalPricePosition[];
}

export interface CapitalNav {
	cash: Money;
	positionsValue: Money;
	totalValue: Money;
	units: Units;
	/** Money per unit. Defaults to $1.00 for an empty book. */
	navPerUnit: Money;
}

/** Marks the book to market and derives the unit price. */
export function computeNav(input: CapitalNavInput): CapitalNav {
	const cash = parseMoney(input.cash);
	const units = parseUnits(input.units);

	let positionsValue = 0n;
	for (const position of input.positions) {
		if (!Number.isFinite(position.shares) || position.shares <= 0) continue;
		positionsValue +=
			parseMoney(position.price) * BigInt(Math.trunc(position.shares));
	}

	const totalValue = (cash + positionsValue) as Money;
	const navPerUnit = navFromValueUnits(totalValue, units);

	return { cash, positionsValue, totalValue, units, navPerUnit };
}

export interface DepositComputation {
	navPerUnit: Money;
	unitsIssued: Units;
	principal: Money;
	highWaterNav: Money;
}

/** Units issued by a deposit, priced at the NAV before the cash is added. */
export function computeDeposit(
	amount: Money,
	navPerUnit: Money,
): DepositComputation {
	const safeNav: Money = navPerUnit > 0n ? navPerUnit : PAR_MONEY;
	const unitsIssued = unitsForAmount(amount, safeNav);
	return {
		navPerUnit: safeNav,
		unitsIssued,
		principal: amount,
		highWaterNav: safeNav,
	};
}

export interface PayoutComputationInput {
	navPerUnit: Money;
	units: Units;
	highWaterNav: Money;
	feeBps: number;
}

export interface PayoutComputation {
	/** NAV gain above the high-water mark, before fees. */
	available: Money;
	fee: Money;
	net: Money;
	/** Units the distribution redeems at the current NAV. */
	unitsRedeemed: Units;
	/** The high-water mark to store if the obligation is fully settled. */
	settledHighWaterNav: Money;
	profitPerUnit: Money;
	shouldPay: boolean;
}

/**
 * Computes one lot's full profit distribution.
 *
 * `available` is the entire NAV gain, not a cash-limited amount. If the book
 * cannot fund it, the caller records an `unfunded` obligation and must not
 * advance the high-water mark. A partial payment may redeem fewer units; the
 * caller keeps the old HWM until the obligation is fully settled.
 */
export function computePayout(
	input: PayoutComputationInput,
): PayoutComputation {
	const { navPerUnit, units, highWaterNav, feeBps } = input;
	const profitPerUnit = (navPerUnit - highWaterNav) as Money;

	if (units <= 0n || profitPerUnit <= 0n) {
		return {
			available: ZERO_MONEY,
			fee: ZERO_MONEY,
			net: ZERO_MONEY,
			unitsRedeemed: ZERO_UNITS,
			settledHighWaterNav: maxMoney(highWaterNav, navPerUnit),
			profitPerUnit: maxMoney(profitPerUnit, ZERO_MONEY),
			shouldPay: false,
		};
	}

	const available = divideRound(profitPerUnit * units, UNIT_SCALE) as Money;
	const fee = mulBps(available, feeBps);
	const net = (available - fee) as Money;
	const unitsRedeemed = unitsForRedemption(available, navPerUnit);

	return {
		available,
		fee,
		net,
		unitsRedeemed: unitsRedeemed > units ? units : unitsRedeemed,
		settledHighWaterNav: navPerUnit,
		profitPerUnit,
		shouldPay: available > 0n,
	};
}

export interface WithdrawalComputationInput {
	navPerUnit: Money;
	units: Units;
	principal: Money;
	/** Requested cash amount; omit/0 for a full exit. */
	requestedAmount?: string | number | null;
	performanceFeeEnabled: boolean;
	feeBps: number;
	exitFeeBps: number;
}

export interface WithdrawalComputation {
	unitsToRedeem: Units;
	grossValue: Money;
	principalBasis: Money;
	profit: Money;
	loss: Money;
	performanceFee: Money;
	exitFee: Money;
	/** Sub-dollar `net` remainder kept in the investor lot. */
	rounding: Money;
	net: Money;
}

/**
 * Quotes a withdrawal.
 *
 * `grossValue` is capped at the lot's full value: a request above it is a full
 * exit, not a negative remainder. The performance fee applies only to the
 * positive profit portion and is waived on a loss. The exit fee, if configured,
 * is charged on the gross value regardless of profit/loss and is always shown
 * separately.
 */
export function computeWithdrawal(
	input: WithdrawalComputationInput,
): WithdrawalComputation {
	const { navPerUnit, units, principal } = input;

	if (units <= 0n || navPerUnit <= 0n) {
		return {
			unitsToRedeem: ZERO_UNITS,
			grossValue: ZERO_MONEY,
			principalBasis: ZERO_MONEY,
			profit: ZERO_MONEY,
			loss: ZERO_MONEY,
			performanceFee: ZERO_MONEY,
			exitFee: ZERO_MONEY,
			rounding: ZERO_MONEY,
			net: ZERO_MONEY,
		};
	}

	const fullValue = valueOfUnits(navPerUnit, units);
	const requested = input.requestedAmount
		? parseMoney(input.requestedAmount)
		: fullValue;
	const grossValue = clampMoney(requested, fullValue);
	const unitsToRedeem =
		grossValue >= fullValue
			? units
			: unitsForRedemption(grossValue, navPerUnit);

	const principalBasis = divideRound(principal * unitsToRedeem, units) as Money;
	const profit = maxMoney((grossValue - principalBasis) as Money, ZERO_MONEY);
	const loss = maxMoney((principalBasis - grossValue) as Money, ZERO_MONEY);

	const performanceFee =
		input.performanceFeeEnabled && profit > 0n
			? mulBps(profit, input.feeBps)
			: ZERO_MONEY;
	const exitFee = mulBps(grossValue, input.exitFeeBps);
	const rawNet = maxMoney(
		(grossValue - performanceFee - exitFee) as Money,
		ZERO_MONEY,
	);
	const net = floorMoney(rawNet);
	const rounding = rawNet - net;

	return {
		unitsToRedeem,
		grossValue,
		principalBasis,
		profit,
		loss,
		performanceFee,
		exitFee,
		rounding,
		net,
	};
}

export interface InvestorMetricsInput {
	principal: Money;
	units: Units;
	navPerUnit: Money;
	/**
	 * Exact fund value and total outstanding units. When supplied, the lot's
	 * current value is allocated by ownership share instead of multiplying by
	 * the rounded unit price, so investor values reconcile to NAV.
	 */
	fundValue?: Money;
	fundUnits?: Units;
	cumulativePayouts: Money;
	cumulativeFees: Money;
	openedAt: Date;
	now: Date;
	cashFlows?: Array<{ at: Date; amount: number }>;
}

export interface InvestorMetrics {
	currentValue: Money;
	totalProfit: Money;
	totalReturnPct: number | null;
	daysInvested: number | null;
	/**
	 * `totalReturnPct × 365 / days`: a linear annualization, not compounded.
	 * Kept for a quick read; XIRR is the money-weighted annualized figure when
	 * dated cash flows are supplied.
	 */
	simpleAnnualizedPct: number | null;
	xirrPct: number | null;
}

function totalReturnPct(totalProfit: Money, principal: Money): number | null {
	if (principal <= 0n) return null;
	return (moneyToNumber(totalProfit) / moneyToNumber(principal)) * 100;
}

/**
 * XIRR via bisection.
 *
 * Percentage rates in this range are display figures, so `number` is
 * acceptable here. Returns null when there is no sign change in the sensible
 * rate range, which is the honest answer for a cash-flow set with no solution.
 */
export function computeXirr(
	flows: Array<{ at: Date; amount: number }>,
): number | null {
	if (flows.length < 2) return null;
	const start = flows.reduce(
		(earliest, flow) =>
			flow.at.getTime() < earliest ? flow.at.getTime() : earliest,
		Number.POSITIVE_INFINITY,
	);
	if (!Number.isFinite(start)) return null;

	const hasPositive = flows.some((flow) => flow.amount > 0);
	const hasNegative = flows.some((flow) => flow.amount < 0);
	if (!hasPositive || !hasNegative) return null;

	const dayMs = 86_400_000;
	const npv = (rate: number): number => {
		let total = 0;
		for (const flow of flows) {
			const years = (flow.at.getTime() - start) / dayMs / 365;
			total += flow.amount / (1 + rate) ** years;
		}
		return total;
	};

	let low = -0.9999;
	let high = 10;
	let lowValue = npv(low);
	let highValue = npv(high);

	if (!Number.isFinite(lowValue) || !Number.isFinite(highValue)) return null;
	if (lowValue * highValue > 0) return null;

	for (let i = 0; i < 200; i++) {
		const mid = (low + high) / 2;
		const midValue = npv(mid);
		if (Math.abs(midValue) < 1e-7) return mid * 100;
		if (lowValue * midValue <= 0) {
			high = mid;
			highValue = midValue;
		} else {
			low = mid;
			lowValue = midValue;
		}
	}

	const result = ((low + high) / 2) * 100;
	return Number.isFinite(result) ? result : null;
}

/** Ledger types that move money into or out of the investor's hands. */
const EXTERNAL_INVESTOR_FLOW_TYPES = new Set([
	"deposit",
	"payout",
	"withdrawal",
]);

/** One cash-ledger row, in the shape XIRR needs. */
export interface InvestorLedgerRow {
	/** deposit | payout | withdrawal | reinvest | fee | exit_fee … */
	type: string;
	/** Signed cash impact into the fund: positive on deposit, negative on payout. */
	amount: Money;
	occurredAt: Date;
}

/**
 * Dated external cash flows for XIRR.
 *
 * Deposits are negative (money in), cash payouts and withdrawals positive
 * (money out), and the lot's current value is the terminal positive flow.
 * Reinvested payouts and fees are internal transfers and are skipped: a
 * compounded payout is already reflected in the terminal value, and counting
 * it again would double count it.
 */
export function xirrCashFlows(input: {
	rows: ReadonlyArray<InvestorLedgerRow>;
	terminalValue: Money;
	now: Date;
}): Array<{ at: Date; amount: number }> {
	const flows = input.rows
		.filter((row) => EXTERNAL_INVESTOR_FLOW_TYPES.has(row.type))
		.map((row) => ({ at: row.occurredAt, amount: -moneyToNumber(row.amount) }))
		.filter((flow) => Number.isFinite(flow.amount) && flow.amount !== 0);
	const terminal = moneyToNumber(input.terminalValue);
	if (Number.isFinite(terminal) && terminal !== 0) {
		flows.push({ at: input.now, amount: terminal });
	}
	return flows;
}

/** Derives the investor-facing value/profit/annualized/XIRR numbers for one lot. */
export function computeInvestorMetrics(
	input: InvestorMetricsInput,
): InvestorMetrics {
	const currentValue =
		input.fundValue !== undefined && input.fundUnits !== undefined
			? allocateValue(input.fundValue, input.fundUnits, input.units)
			: valueOfUnits(input.navPerUnit, input.units);
	const totalProfit = currentValue - input.principal + input.cumulativePayouts;
	const totalPct = totalReturnPct(totalProfit, input.principal);
	const days = daysBetween(input.openedAt, input.now);
	const simpleAnnualizedPct =
		totalPct !== null && days >= 1 ? totalPct * (365 / days) : null;

	let xirrPct: number | null = null;
	if (input.cashFlows && input.cashFlows.length >= 2) {
		xirrPct = computeXirr(input.cashFlows);
	}

	return {
		currentValue,
		totalProfit,
		totalReturnPct: totalPct,
		daysInvested: days > 0 ? days : null,
		simpleAnnualizedPct,
		xirrPct,
	};
}

/** A compact, human-readable summary of a NAV mark for logs/embeds. */
export function describeNav(nav: CapitalNav): string {
	return `NAV ${formatMoney(nav.navPerUnit)}/unit · value ${formatMoney(nav.totalValue)} · cash ${formatMoney(nav.cash)} · units ${formatUnits(nav.units)}`;
}

/** Guards a caller that wants to compare a payout against free cash. */
export function capPayoutToCash(
	gross: Money,
	freeCash: Money,
): { payable: Money; shortfall: Money } {
	if (freeCash <= 0n) return { payable: 0n, shortfall: gross };
	const payable = gross <= freeCash ? gross : freeCash;
	return { payable, shortfall: absMoney(gross - payable) };
}
