ALTER TABLE "capital_book_configs" ALTER COLUMN "withdrawal_min_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_book_configs" ALTER COLUMN "withdrawal_min_amount" SET DEFAULT '1000000';--> statement-breakpoint
ALTER TABLE "capital_book_configs" ALTER COLUMN "paper_starting_cash" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_book_configs" ALTER COLUMN "paper_starting_cash" SET DEFAULT '150000000000';--> statement-breakpoint
ALTER TABLE "capital_fills" ALTER COLUMN "notional" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_fills" ALTER COLUMN "fees" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_fills" ALTER COLUMN "fees" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_fills" ALTER COLUMN "notional_delta" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "principal" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "nav_at_deposit" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "high_water_nav" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "cumulative_payouts" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "cumulative_payouts" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "cumulative_fees" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_investments" ALTER COLUMN "cumulative_fees" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_market_latest" ALTER COLUMN "cap" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_market_latest" ALTER COLUMN "cap" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "cash" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "positions_value" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "total_value" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "nav_per_unit" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "invested_capital" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "cumulative_payouts" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ALTER COLUMN "cumulative_fees" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_orders" ALTER COLUMN "expected_annual_income" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ALTER COLUMN "expected_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ALTER COLUMN "matched_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "gross_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "fee_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "fee_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "net_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "paid_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "paid_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "remaining_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "high_water_nav" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ALTER COLUMN "nav_at_creation" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_positions" ALTER COLUMN "cost_basis" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_positions" ALTER COLUMN "cost_basis" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_positions" ALTER COLUMN "realized" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_positions" ALTER COLUMN "realized" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_positions" ALTER COLUMN "unrealized_pnl" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_positions" ALTER COLUMN "unrealized_pnl" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_reconciliation_issues" ALTER COLUMN "amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_transactions" ALTER COLUMN "amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_transactions" ALTER COLUMN "amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_transactions" ALTER COLUMN "fees" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_transactions" ALTER COLUMN "fees" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_transactions" ALTER COLUMN "nav_per_unit" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "requested_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "gross_value" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "principal_basis" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "profit_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "profit_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "loss_amount" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "loss_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "performance_fee" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "performance_fee" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "exit_fee" SET DATA TYPE numeric(38, 12);--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "exit_fee" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ALTER COLUMN "net_amount" SET DATA TYPE numeric(38, 12);