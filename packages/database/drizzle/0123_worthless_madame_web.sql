CREATE TABLE "capital_rule_reestimates" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"book" text NOT NULL,
	"as_of" timestamp with time zone NOT NULL,
	"decision" text NOT NULL,
	"applied" boolean DEFAULT false NOT NULL,
	"winner" jsonb,
	"patch" jsonb,
	"incumbent" jsonb NOT NULL,
	"candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"decayed" boolean DEFAULT false NOT NULL,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "capital_rule_reestimates_book_created_idx" ON "capital_rule_reestimates" USING btree ("book","created_at");