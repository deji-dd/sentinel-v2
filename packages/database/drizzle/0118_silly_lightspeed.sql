CREATE TABLE "capital_withdrawal_quotes" (
	"id" text PRIMARY KEY NOT NULL,
	"book" text NOT NULL,
	"investment_id" text NOT NULL,
	"investor_id" text NOT NULL,
	"requested_amount" numeric(38, 12) NOT NULL,
	"units_to_redeem" numeric(30, 10) NOT NULL,
	"gross_value" numeric(38, 12) NOT NULL,
	"principal_basis" numeric(38, 12) NOT NULL,
	"profit_amount" numeric(38, 12) DEFAULT '0' NOT NULL,
	"loss_amount" numeric(38, 12) DEFAULT '0' NOT NULL,
	"performance_fee" numeric(38, 12) DEFAULT '0' NOT NULL,
	"exit_fee" numeric(38, 12) DEFAULT '0' NOT NULL,
	"rounding_amount" numeric(38, 12) DEFAULT '0' NOT NULL,
	"net_amount" numeric(38, 12) NOT NULL,
	"liquidity_warning" text,
	"valid_until" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "capital_withdrawal_requests" ADD COLUMN "rounding_amount" numeric(38, 12) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" ADD CONSTRAINT "capital_withdrawal_quotes_investment_id_capital_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."capital_investments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capital_withdrawal_quotes" ADD CONSTRAINT "capital_withdrawal_quotes_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "capital_withdrawal_quotes_investment_idx" ON "capital_withdrawal_quotes" USING btree ("investment_id");--> statement-breakpoint
CREATE INDEX "capital_withdrawal_quotes_book_idx" ON "capital_withdrawal_quotes" USING btree ("book");