ALTER TABLE "capital_investments" DROP CONSTRAINT "capital_investments_investor_id_capital_investors_id_fk";
--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" DROP CONSTRAINT "capital_payout_obligations_investment_id_capital_investments_id_fk";
--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" DROP CONSTRAINT "capital_payout_obligations_investor_id_capital_investors_id_fk";
--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" DROP CONSTRAINT "capital_withdrawal_quotes_investment_id_capital_investments_id_fk";
--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" DROP CONSTRAINT "capital_withdrawal_quotes_investor_id_capital_investors_id_fk";
--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" DROP CONSTRAINT "capital_withdrawal_requests_investment_id_capital_investments_id_fk";
--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" DROP CONSTRAINT "capital_withdrawal_requests_investor_id_capital_investors_id_fk";
--> statement-breakpoint
DROP INDEX "capital_alert_subscriptions_investor_idx";--> statement-breakpoint
ALTER TABLE "chat_room_memberships" ALTER COLUMN "last_read_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "chat_room_memberships" ALTER COLUMN "last_read_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_rooms" ALTER COLUMN "last_message_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "chat_rooms" ALTER COLUMN "last_message_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "capital_market_candles" ADD CONSTRAINT "capital_market_candles_pkey" PRIMARY KEY USING INDEX "capital_candles_stock_interval_bucket_idx";--> statement-breakpoint
ALTER TABLE "capital_positions" ADD CONSTRAINT "capital_positions_pkey" PRIMARY KEY USING INDEX "capital_positions_book_stock_idx";--> statement-breakpoint
ALTER TABLE "capital_engine_runs" ADD COLUMN "run_id" text GENERATED ALWAYS AS ("details"->>'runId') STORED;--> statement-breakpoint
CREATE UNIQUE INDEX "capital_engine_runs_run_book_idx" ON "capital_engine_runs" USING btree ("run_id","book");--> statement-breakpoint
ALTER TABLE "capital_access" ADD CONSTRAINT "capital_access_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_access" ADD CONSTRAINT "capital_access_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_audit_log" ADD CONSTRAINT "capital_audit_log_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_engine_runs" ADD CONSTRAINT "capital_engine_runs_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_fills" ADD CONSTRAINT "capital_fills_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_fills" ADD CONSTRAINT "capital_fills_order_id_capital_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."capital_orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_fills" ADD CONSTRAINT "capital_fills_decision_issue_id_capital_reconciliation_issues_id_fk" FOREIGN KEY ("decision_issue_id") REFERENCES "public"."capital_reconciliation_issues"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_investments" ADD CONSTRAINT "capital_investments_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_investments" ADD CONSTRAINT "capital_investments_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_investor_contacts" ADD CONSTRAINT "capital_investor_contacts_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_investors" ADD CONSTRAINT "capital_investors_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_ml_health" ADD CONSTRAINT "capital_ml_health_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_ml_predictions" ADD CONSTRAINT "capital_ml_predictions_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ADD CONSTRAINT "capital_nav_snapshots_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_order_outcomes" ADD CONSTRAINT "capital_order_outcomes_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_orders" ADD CONSTRAINT "capital_orders_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_orders" ADD CONSTRAINT "capital_orders_run_id_book_fk" FOREIGN KEY ("run_id","book") REFERENCES "public"."capital_engine_runs"("run_id","book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_investment_id_capital_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."capital_investments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ADD CONSTRAINT "capital_payout_obligations_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ADD CONSTRAINT "capital_payout_obligations_investment_id_capital_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."capital_investments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ADD CONSTRAINT "capital_payout_obligations_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_positions" ADD CONSTRAINT "capital_positions_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_reconciliation_issues" ADD CONSTRAINT "capital_reconciliation_issues_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_reconciliation_issues" ADD CONSTRAINT "capital_reconciliation_issues_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_rule_reestimates" ADD CONSTRAINT "capital_rule_reestimates_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_investment_id_capital_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."capital_investments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_order_id_capital_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."capital_orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_fill_id_capital_fills_id_fk" FOREIGN KEY ("fill_id") REFERENCES "public"."capital_fills"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_payout_id_capital_payout_obligations_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."capital_payout_obligations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_withdrawal_id_capital_withdrawal_requests_id_fk" FOREIGN KEY ("withdrawal_id") REFERENCES "public"."capital_withdrawal_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" ADD CONSTRAINT "capital_withdrawal_quotes_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" ADD CONSTRAINT "capital_withdrawal_quotes_investment_id_capital_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."capital_investments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" ADD CONSTRAINT "capital_withdrawal_quotes_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ADD CONSTRAINT "capital_withdrawal_requests_book_capital_books_book_fk" FOREIGN KEY ("book") REFERENCES "public"."capital_books"("book") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ADD CONSTRAINT "capital_withdrawal_requests_investment_id_capital_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."capital_investments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ADD CONSTRAINT "capital_withdrawal_requests_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_room_memberships" ADD CONSTRAINT "chat_room_memberships_last_read_id_chat_messages_id_fk" FOREIGN KEY ("last_read_id") REFERENCES "public"."chat_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_rooms" ADD CONSTRAINT "chat_rooms_last_message_id_chat_messages_id_fk" FOREIGN KEY ("last_message_id") REFERENCES "public"."chat_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "elims_team_players" ADD CONSTRAINT "elims_team_players_team_id_elims_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."elims_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "elims_team_snapshots" ADD CONSTRAINT "elims_team_snapshots_team_id_elims_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."elims_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subversive_recruitment_candidates" ADD CONSTRAINT "subversive_recruitment_candidates_war_id_subversive_ranked_wars_id_fk" FOREIGN KEY ("war_id") REFERENCES "public"."subversive_ranked_wars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_sessions_user_idx" ON "user_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "capital_access_investor_idx" ON "capital_access" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_fills_decision_issue_idx" ON "capital_fills" USING btree ("decision_issue_id");--> statement-breakpoint
CREATE INDEX "capital_investments_investor_idx" ON "capital_investments" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_contacts_book_idx" ON "capital_investor_contacts" USING btree ("book");--> statement-breakpoint
CREATE INDEX "capital_ml_health_model_idx" ON "capital_ml_health" USING btree ("model_id");--> statement-breakpoint
CREATE INDEX "capital_ml_predictions_model_idx" ON "capital_ml_predictions" USING btree ("model_id");--> statement-breakpoint
CREATE INDEX "capital_ml_runs_model_idx" ON "capital_ml_runs" USING btree ("model_id");--> statement-breakpoint
CREATE INDEX "capital_order_outcomes_book_idx" ON "capital_order_outcomes" USING btree ("book");--> statement-breakpoint
CREATE INDEX "capital_orders_run_idx" ON "capital_orders" USING btree ("run_id","book");--> statement-breakpoint
CREATE INDEX "capital_payment_intents_investor_idx" ON "capital_payment_intents" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_payment_intents_investment_idx" ON "capital_payment_intents" USING btree ("investment_id");--> statement-breakpoint
CREATE INDEX "capital_payouts_investor_idx" ON "capital_payout_obligations" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_issues_investor_idx" ON "capital_reconciliation_issues" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_transactions_investor_idx" ON "capital_transactions" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_transactions_order_idx" ON "capital_transactions" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "capital_transactions_fill_idx" ON "capital_transactions" USING btree ("fill_id");--> statement-breakpoint
CREATE INDEX "capital_transactions_payout_idx" ON "capital_transactions" USING btree ("payout_id");--> statement-breakpoint
CREATE INDEX "capital_transactions_withdrawal_idx" ON "capital_transactions" USING btree ("withdrawal_id");--> statement-breakpoint
CREATE INDEX "capital_withdrawal_quotes_investor_idx" ON "capital_withdrawal_quotes" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "capital_withdrawals_investor_idx" ON "capital_withdrawal_requests" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "idx_chat_mentions_room" ON "chat_message_mentions" USING btree ("room_id");--> statement-breakpoint
CREATE INDEX "idx_chat_memberships_last_read" ON "chat_room_memberships" USING btree ("last_read_id");--> statement-breakpoint
CREATE INDEX "idx_chat_rooms_last_message" ON "chat_rooms" USING btree ("last_message_id");--> statement-breakpoint
CREATE INDEX "elims_team_players_team_idx" ON "elims_team_players" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "user_maps_user_idx" ON "user_maps" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "capital_access" ADD CONSTRAINT "capital_access_role_check" CHECK ("capital_access"."role" IN ('admin', 'investor', 'viewer'));--> statement-breakpoint
ALTER TABLE "capital_book_configs" ADD CONSTRAINT "capital_book_configs_signal_mode_check" CHECK ("capital_book_configs"."signal_mode" IN ('reversal', 'momentum'));--> statement-breakpoint
ALTER TABLE "capital_books" ADD CONSTRAINT "capital_books_book_check" CHECK ("capital_books"."book" IN ('live', 'paper'));--> statement-breakpoint
ALTER TABLE "capital_engine_runs" ADD CONSTRAINT "capital_engine_runs_status_check" CHECK ("capital_engine_runs"."status" IN ('running', 'completed', 'error'));--> statement-breakpoint
ALTER TABLE "capital_engine_runs" ADD CONSTRAINT "capital_engine_runs_trigger_check" CHECK ("capital_engine_runs"."trigger" IN ('schedule', 'manual'));--> statement-breakpoint
ALTER TABLE "capital_fills" ADD CONSTRAINT "capital_fills_side_check" CHECK ("capital_fills"."side" IN ('buy', 'sell'));--> statement-breakpoint
ALTER TABLE "capital_fills" ADD CONSTRAINT "capital_fills_source_check" CHECK ("capital_fills"."source" IN ('torn_log', 'manual', 'paper', 'decision'));--> statement-breakpoint
ALTER TABLE "capital_investments" ADD CONSTRAINT "capital_investments_frequency_check" CHECK ("capital_investments"."frequency" IN ('daily', 'weekly', 'monthly'));--> statement-breakpoint
ALTER TABLE "capital_investments" ADD CONSTRAINT "capital_investments_payout_mode_check" CHECK ("capital_investments"."payout_mode" IN ('cash', 'reinvest'));--> statement-breakpoint
ALTER TABLE "capital_investments" ADD CONSTRAINT "capital_investments_status_check" CHECK ("capital_investments"."status" IN ('active', 'closed'));--> statement-breakpoint
ALTER TABLE "capital_investors" ADD CONSTRAINT "capital_investors_kind_check" CHECK ("capital_investors"."kind" IN ('user', 'faction', 'operator', 'test'));--> statement-breakpoint
ALTER TABLE "capital_market_candles" ADD CONSTRAINT "capital_market_candles_interval_check" CHECK ("capital_market_candles"."interval_minutes" IN (1, 5, 60, 1440));--> statement-breakpoint
ALTER TABLE "capital_ml_health" ADD CONSTRAINT "capital_ml_health_action_check" CHECK ("capital_ml_health"."action" IN ('none', 'disabled'));--> statement-breakpoint
ALTER TABLE "capital_nav_snapshots" ADD CONSTRAINT "capital_nav_snapshots_granularity_check" CHECK ("capital_nav_snapshots"."granularity" IN ('minute', 'hourly', 'daily'));--> statement-breakpoint
ALTER TABLE "capital_order_outcomes" ADD CONSTRAINT "capital_order_outcomes_horizon_check" CHECK ("capital_order_outcomes"."horizon" IN ('1d', '5d', '20d'));--> statement-breakpoint
ALTER TABLE "capital_orders" ADD CONSTRAINT "capital_orders_side_check" CHECK ("capital_orders"."side" IN ('buy', 'sell'));--> statement-breakpoint
ALTER TABLE "capital_orders" ADD CONSTRAINT "capital_orders_status_check" CHECK ("capital_orders"."status" IN ('recommended', 'accepted', 'partially_filled', 'filled', 'expired', 'cancelled'));--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_kind_check" CHECK ("capital_payment_intents"."kind" IN ('deposit', 'payout', 'withdrawal'));--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_status_check" CHECK ("capital_payment_intents"."status" IN ('pending', 'matched', 'paid', 'ignored', 'expired', 'variance'));--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_frequency_check" CHECK ("capital_payment_intents"."frequency" IN ('daily', 'weekly', 'monthly'));--> statement-breakpoint
ALTER TABLE "capital_payment_intents" ADD CONSTRAINT "capital_payment_intents_payout_mode_check" CHECK ("capital_payment_intents"."payout_mode" IN ('cash', 'reinvest'));--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ADD CONSTRAINT "capital_payout_obligations_frequency_check" CHECK ("capital_payout_obligations"."frequency" IN ('daily', 'weekly', 'monthly'));--> statement-breakpoint
ALTER TABLE "capital_payout_obligations" ADD CONSTRAINT "capital_payout_obligations_status_check" CHECK ("capital_payout_obligations"."status" IN ('scheduled', 'due', 'unfunded', 'partially_paid', 'paid', 'skipped_no_profit', 'cancelled'));--> statement-breakpoint
ALTER TABLE "capital_reconciliation_issues" ADD CONSTRAINT "capital_issues_kind_check" CHECK ("capital_reconciliation_issues"."kind" IN ('unmatched_buy', 'unmatched_sell', 'share_shortfall', 'cash_overdraft', 'unmatched_deposit', 'unmatched_payout', 'payment_variance', 'withdrawal_liquidity', 'unfunded_payout'));--> statement-breakpoint
ALTER TABLE "capital_reconciliation_issues" ADD CONSTRAINT "capital_issues_status_check" CHECK ("capital_reconciliation_issues"."status" IN ('open', 'resolved', 'ignored'));--> statement-breakpoint
ALTER TABLE "capital_rule_reestimates" ADD CONSTRAINT "capital_rule_reestimates_decision_check" CHECK ("capital_rule_reestimates"."decision" IN ('applied', 'held', 'insufficient_data'));--> statement-breakpoint
ALTER TABLE "capital_transactions" ADD CONSTRAINT "capital_transactions_type_check" CHECK ("capital_transactions"."type" IN ('deposit', 'withdrawal', 'buy', 'sell', 'dividend', 'fee', 'payout', 'exit_fee', 'reinvest', 'adjustment', 'seed'));--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ADD CONSTRAINT "capital_withdrawal_requests_status_check" CHECK ("capital_withdrawal_requests"."status" IN ('requested', 'quoted', 'approved', 'queued_liquidity', 'paid', 'rejected', 'cancelled'));--> statement-breakpoint
DROP TABLE IF EXISTS "merc_contract_hits_backup_rescan";--> statement-breakpoint
DROP TABLE IF EXISTS "merc_contracts_recovery_backup";--> statement-breakpoint
DROP TABLE IF EXISTS "system_states_recovery_backup";
