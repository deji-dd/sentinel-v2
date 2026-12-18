DELETE FROM "capital_ml_health" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_ml_predictions" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_nav_snapshots" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_access" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_audit_log" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_engine_runs" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_fills" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_order_outcomes" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_orders" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_payment_intents" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_payout_obligations" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_positions" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_reconciliation_issues" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_transactions" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_withdrawal_requests" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_investor_contacts"
WHERE "investor_id" IN (SELECT "id" FROM "capital_investors" WHERE "book" = 'paper');--> statement-breakpoint
DELETE FROM "capital_alert_preferences"
WHERE "investor_id" IN (SELECT "id" FROM "capital_investors" WHERE "book" = 'paper');--> statement-breakpoint
DELETE FROM "capital_investments" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_investors" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_book_configs" WHERE "book" = 'paper';--> statement-breakpoint
DELETE FROM "capital_books" WHERE "book" = 'paper';
