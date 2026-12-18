import type { StockEvent, StockHoldingInput } from "./stock-portfolio";

/**
 * Separating the personal benefit-block sleeve from the Blasted Stocks fund.
 *
 * The fund trades through the same Torn account the personal script reads, so
 * both `/user?selections=stocks` and the personal log contain both sleeves.
 * The fund book already knows which shares it holds (`capital_positions`) and
 * which Torn fills it matched (`capital_fills.source_log_id`); this module
 * removes those from the personal side before the portfolio is computed.
 *
 * Dividends and splits arrive as account-wide logs, so they are rescaled to the
 * personal share of the holding at that moment rather than dropped wholesale.
 */

export interface FundSleevePosition {
	stockId: number;
	shares: number;
}

export interface PersonalStockSleeveInput {
	positions: readonly StockHoldingInput[];
	events: readonly StockEvent[];
	recordedDividendValues: ReadonlyMap<string, number>;
	fundPositions: readonly FundSleevePosition[];
	/** `sourceLogId`s of fund fills matched from the same personal log. */
	fundSourceLogIds: ReadonlySet<string>;
}

export interface PersonalStockSleeve {
	positions: StockHoldingInput[];
	events: StockEvent[];
	recordedDividendValues: Map<string, number>;
}

const EVENT_RANK: Record<StockEvent["kind"], number> = {
	buy: 0,
	split: 1,
	merge: 2,
	sell: 3,
	dividend: 4,
};

/** Same timestamp ordering the portfolio replay uses. */
function ordered(events: readonly StockEvent[]): StockEvent[] {
	return [...events].sort((a, b) => {
		if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
		return EVENT_RANK[a.kind] - EVENT_RANK[b.kind];
	});
}

function scaledPayment(
	event: Extract<StockEvent, { kind: "dividend" }>,
	ratio: number,
): Extract<StockEvent, { kind: "dividend" }>["payment"] {
	const { payment } = event;
	if (ratio >= 1) return payment;
	switch (payment.kind) {
		case "cash":
			return { ...payment, amount: payment.amount * ratio };
		case "item":
			return { ...payment, quantity: payment.quantity * ratio };
		case "resource":
			return { ...payment, quantity: payment.quantity * ratio };
		default:
			return payment;
	}
}

export function separatePersonalStockSleeve(
	input: PersonalStockSleeveInput,
): PersonalStockSleeve {
	const fundSharesByStock = new Map<number, number>();
	for (const position of input.fundPositions) {
		if (position.shares <= 0) continue;
		fundSharesByStock.set(
			position.stockId,
			(fundSharesByStock.get(position.stockId) ?? 0) + position.shares,
		);
	}

	const positions: StockHoldingInput[] = [];
	for (const position of input.positions) {
		const fundShares = fundSharesByStock.get(position.stockId) ?? 0;
		const shares = Math.max(0, Math.trunc(position.shares) - fundShares);
		if (shares > 0) positions.push({ ...position, shares });
	}

	const eventsByStock = new Map<number, StockEvent[]>();
	for (const event of input.events) {
		const bucket = eventsByStock.get(event.stockId);
		if (bucket) bucket.push(event);
		else eventsByStock.set(event.stockId, [event]);
	}

	const events: StockEvent[] = [];
	const recordedDividendValues = new Map(input.recordedDividendValues);

	for (const stockEvents of eventsByStock.values()) {
		let accountShares = 0;
		let personalShares = 0;

		for (const event of ordered(stockEvents)) {
			switch (event.kind) {
				case "buy": {
					accountShares += event.shares;
					if (input.fundSourceLogIds.has(event.logId)) break;
					personalShares += event.shares;
					events.push(event);
					break;
				}
				case "sell": {
					accountShares = Math.max(0, accountShares - event.shares);
					if (input.fundSourceLogIds.has(event.logId)) break;
					personalShares = Math.max(0, personalShares - event.shares);
					events.push(event);
					break;
				}
				case "split":
				case "merge": {
					// A split/merge log reports the account's resulting total. Rescale
					// the personal holding by the same ratio so it stays personal-only.
					const priorAccountShares = accountShares;
					accountShares = event.shares;
					if (priorAccountShares <= 0) {
						personalShares = event.shares;
					} else {
						personalShares = Math.round(
							(personalShares * event.shares) / priorAccountShares,
						);
					}
					events.push({ ...event, shares: personalShares });
					break;
				}
				case "dividend": {
					// Dividends are paid on the account's total shares. Give the
					// personal sleeve only the fraction it owned at the time.
					const ratio =
						accountShares > 0
							? Math.min(1, Math.max(0, personalShares / accountShares))
							: 1;
					const recorded = recordedDividendValues.get(event.logId);
					if (recorded !== undefined) {
						recordedDividendValues.set(event.logId, recorded * ratio);
					}
					events.push({
						...event,
						payment: scaledPayment(event, ratio),
					});
					break;
				}
			}
		}
	}

	return { positions, events, recordedDividendValues };
}
