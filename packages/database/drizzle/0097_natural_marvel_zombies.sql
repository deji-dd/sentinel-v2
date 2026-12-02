ALTER TABLE "merc_active_alerts" ADD COLUMN "stricken_preferred" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "prefer_stricken_hits" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merc_contracts" ADD COLUMN "war_start_prefer_stricken_hits" boolean;