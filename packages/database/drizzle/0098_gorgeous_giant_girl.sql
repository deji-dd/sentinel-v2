ALTER TABLE "merc_active_alerts" ADD COLUMN "stricken_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merc_active_alerts" ADD COLUMN "rule_id" text;--> statement-breakpoint
ALTER TABLE "merc_contract_hits" ADD COLUMN "rule_id" text;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "stricken_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "offensive_mercing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "rules" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "war_start_stricken_only" boolean;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "war_start_rules" jsonb DEFAULT '[]'::jsonb NOT NULL;