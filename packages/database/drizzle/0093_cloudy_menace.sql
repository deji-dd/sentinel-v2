CREATE TABLE "subversive_dibs_requests" (
	"faction_id" integer NOT NULL,
	"torn_id" integer NOT NULL,
	"torn_name" text NOT NULL,
	"platform" text NOT NULL,
	"discord_id" text,
	"discord_tag" text,
	"min_ff" double precision NOT NULL,
	"max_ff" double precision NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subversive_dibs_requests_faction_id_torn_id_pk" PRIMARY KEY("faction_id","torn_id")
);
--> statement-breakpoint
CREATE INDEX "idx_subversive_dibs_requests_faction" ON "subversive_dibs_requests" USING btree ("faction_id");