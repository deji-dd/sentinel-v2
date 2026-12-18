ALTER TABLE "capital_payout_obligations" ADD COLUMN "rounding_amount" numeric(38, 12) DEFAULT '0' NOT NULL;--> statement-breakpoint
UPDATE "capital_payout_obligations"
SET "rounding_amount" = "net_amount" - floor("net_amount"),
    "net_amount" = floor("net_amount")
WHERE "status" IN ('due', 'unfunded', 'scheduled')
  AND "net_amount" <> floor("net_amount");
