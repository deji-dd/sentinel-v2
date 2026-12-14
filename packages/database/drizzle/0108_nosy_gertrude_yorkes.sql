CREATE INDEX IF NOT EXISTS "capital_candles_interval_bucket_idx" ON "capital_market_candles" USING btree ("interval_minutes","bucket_start");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "elims_attacks_hospital_until_idx" ON "elims_team_attacks" USING btree ("hospital_until");
