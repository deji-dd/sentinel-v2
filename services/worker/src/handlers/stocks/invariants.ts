/**
 * Read-only integrity checks for the capital book.
 *
 * The external statement reconcile (Torn logs vs the ledger) proves money
 * moved where we think it did. These checks prove the book is internally
 * coherent: every outstanding unit is backed by a recorded unit movement, no
 * ledger row points at a deleted entity, payout obligations add up, and an
 * account cannot own negative shares. They never repair anything; a breach is
 * a reconciliation issue for a human to review.
 *
 * Kept separate from the share/cash reconcile so the pure decision logic and
 * the SQL snapshots can be tested independently.
 */
import { type CapitalBook, db, sql } from "@sentinel/database";

export const CAPITAL_INVARIANT_KINDS = [
	"capital_units_invariant",
	"capital_links_invariant",
	"capital_obligations_invariant",
	"capital_positions_invariant",
] as const;

export type CapitalInvariantKind = (typeof CAPITAL_INVARIANT_KINDS)[number];

export interface CapitalInvariantBreach {
	kind: CapitalInvariantKind;
	title: string;
	detail: string;
	details: Record<string, unknown>;
}

interface UnitInvariantRow {
	tx_units: string;
	lot_units: string;
	balanced: boolean;
	negative_lots: number;
}

interface LinkInvariantRow {
	orphan_investments: number;
	orphan_investors: number;
	orphan_fills: number;
	orphan_payouts: number;
	orphan_withdrawals: number;
	paid_withdrawals_without_ledger: number;
	paid_intents_without_log: number;
}

interface ObligationInvariantRow {
	bad_amounts: number;
}

interface PositionInvariantRow {
	bad_positions: number;
}

/**
 * Collects every invariant breach for one book. Queries are independent
 * reads; a breach in one check does not stop the others from being reported.
 */
export async function collectCapitalInvariantBreaches(
	book: CapitalBook = "live",
): Promise<CapitalInvariantBreach[]> {
	const breaches: CapitalInvariantBreach[] = [];

	const [unitRow] = await db.execute<
		UnitInvariantRow & Record<string, unknown>
	>(sql`
		WITH tx AS (
			SELECT COALESCE(SUM(units), 0) AS units
			FROM capital_transactions
			WHERE book = ${book}
		), lots AS (
			SELECT COALESCE(SUM(units), 0) AS units
			FROM capital_investments
			WHERE book = ${book}
		)
		SELECT
			tx.units::text AS tx_units,
			lots.units::text AS lot_units,
			(tx.units = lots.units) AS balanced,
			(
				SELECT COUNT(*)::int
				FROM capital_investments
				WHERE book = ${book} AND units < 0
			) AS negative_lots
		FROM tx, lots
	`);
	if (unitRow && (!unitRow.balanced || unitRow.negative_lots > 0)) {
		breaches.push({
			kind: "capital_units_invariant",
			title: "Unit ledger and investor lots disagree",
			detail:
				`The recorded unit movements sum to ${unitRow.tx_units} units but the investor lots sum to ` +
				`${unitRow.lot_units} units; ${unitRow.negative_lots} lot(s) have negative units. ` +
				"Every unit outstanding must come from a recorded unit movement (and vice versa). " +
				"Review before issuing or redeeming units.",
			details: {
				transactionUnits: unitRow.tx_units,
				lotUnits: unitRow.lot_units,
				negativeLots: unitRow.negative_lots,
			},
		});
	}

	const [linkRow] = await db.execute<
		LinkInvariantRow & Record<string, unknown>
	>(sql`
		SELECT
			(
				SELECT COUNT(*)::int
				FROM capital_transactions t
				WHERE t.book = ${book}
					AND t.investment_id IS NOT NULL
					AND NOT EXISTS (
						SELECT 1 FROM capital_investments i WHERE i.id = t.investment_id
					)
			) AS orphan_investments,
			(
				SELECT COUNT(*)::int
				FROM capital_transactions t
				WHERE t.book = ${book}
					AND t.investor_id IS NOT NULL
					AND NOT EXISTS (
						SELECT 1 FROM capital_investors i WHERE i.id = t.investor_id
					)
			) AS orphan_investors,
			(
				SELECT COUNT(*)::int
				FROM capital_transactions t
				WHERE t.book = ${book}
					AND t.fill_id IS NOT NULL
					AND NOT EXISTS (
						SELECT 1 FROM capital_fills f WHERE f.id = t.fill_id
					)
			) AS orphan_fills,
			(
				SELECT COUNT(*)::int
				FROM capital_transactions t
				WHERE t.book = ${book}
					AND t.payout_id IS NOT NULL
					AND NOT EXISTS (
						SELECT 1 FROM capital_payout_obligations o WHERE o.id = t.payout_id
					)
			) AS orphan_payouts,
			(
				SELECT COUNT(*)::int
				FROM capital_transactions t
				WHERE t.book = ${book}
					AND t.withdrawal_id IS NOT NULL
					AND NOT EXISTS (
						SELECT 1 FROM capital_withdrawal_requests w WHERE w.id = t.withdrawal_id
					)
			) AS orphan_withdrawals,
			(
				SELECT COUNT(*)::int
				FROM capital_withdrawal_requests w
				WHERE w.book = ${book}
					AND w.status = 'paid'
					AND NOT EXISTS (
						SELECT 1 FROM capital_transactions t
						WHERE t.withdrawal_id = w.id AND t.type = 'withdrawal'
					)
			) AS paid_withdrawals_without_ledger,
			(
				SELECT COUNT(*)::int
				FROM capital_payment_intents p
				WHERE p.book = ${book}
					AND p.status = 'paid'
					AND p.matched_log_id IS NULL
			) AS paid_intents_without_log
	`);
	if (linkRow) {
		const counts: Array<[keyof LinkInvariantRow, string]> = [
			["orphan_investments", "transactions referencing a missing investment"],
			["orphan_investors", "transactions referencing a missing investor"],
			["orphan_fills", "transactions referencing a missing fill"],
			[
				"orphan_payouts",
				"transactions referencing a missing payout obligation",
			],
			[
				"orphan_withdrawals",
				"transactions referencing a missing withdrawal request",
			],
			[
				"paid_withdrawals_without_ledger",
				"paid withdrawals with no ledger row",
			],
			["paid_intents_without_log", "paid payment intents with no matched log"],
		];
		const broken = counts.filter(([key]) => linkRow[key] > 0);
		if (broken.length > 0) {
			breaches.push({
				kind: "capital_links_invariant",
				title: "Ledger references are broken",
				detail:
					"The live book has rows that no longer point at their counterpart: " +
					broken.map(([key, label]) => `${linkRow[key]} ${label}`).join("; ") +
					". The ledger and its source rows must agree before money moves.",
				details: { ...linkRow },
			});
		}
	}

	const [obligationRow] = await db.execute<
		ObligationInvariantRow & Record<string, unknown>
	>(sql`
		SELECT COUNT(*)::int AS bad_amounts
		FROM capital_payout_obligations
		WHERE book = ${book}
			AND (
				gross_amount <> fee_amount + rounding_amount + net_amount
				OR remaining_amount <> gross_amount - paid_amount
				OR paid_amount < 0
				OR remaining_amount < 0
			)
	`);
	if (obligationRow && obligationRow.bad_amounts > 0) {
		breaches.push({
			kind: "capital_obligations_invariant",
			title: "Payout obligations do not add up",
			detail:
				`${obligationRow.bad_amounts} payout obligation(s) break gross = fee + rounding + net ` +
				"or remaining = gross - paid. A payout amount that cannot be proved should not be paid.",
			details: { count: obligationRow.bad_amounts },
		});
	}

	const [positionRow] = await db.execute<
		PositionInvariantRow & Record<string, unknown>
	>(sql`
		SELECT COUNT(*)::int AS bad_positions
		FROM capital_positions
		WHERE book = ${book}
			AND (shares < 0 OR cost_basis < 0)
	`);
	if (positionRow && positionRow.bad_positions > 0) {
		breaches.push({
			kind: "capital_positions_invariant",
			title: "A position has negative shares or cost basis",
			detail: `${positionRow.bad_positions} live position row(s) have negative shares or cost basis. Review the affected stock's fills.`,
			details: { count: positionRow.bad_positions },
		});
	}

	return breaches;
}
