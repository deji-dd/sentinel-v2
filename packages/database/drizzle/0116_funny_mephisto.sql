CREATE TABLE "capital_alert_subscriptions" (
	"investor_id" text NOT NULL,
	"discord_id" text NOT NULL,
	"payouts_enabled" boolean DEFAULT true NOT NULL,
	"apr_enabled" boolean DEFAULT true NOT NULL,
	"digest_enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "capital_alert_subscriptions_investor_id_discord_id_pk" PRIMARY KEY("investor_id","discord_id")
);
--> statement-breakpoint
ALTER TABLE "capital_alert_subscriptions" ADD CONSTRAINT "capital_alert_subscriptions_investor_id_capital_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."capital_investors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "capital_alert_subscriptions_investor_idx" ON "capital_alert_subscriptions" USING btree ("investor_id");--> statement-breakpoint
ALTER TABLE "capital_investor_contacts" DROP COLUMN "role";