ALTER TABLE "yaba_battle_estimates" ALTER COLUMN "score" SET DATA TYPE double precision;--> statement-breakpoint

-- Battle scores run into the quadrillions (1e15), well inside the range of a
-- 64-bit double precision value. Force the YABA nightly worker to run on the
-- first boot after this deploy so existing members are re-fetched immediately
-- instead of waiting for the 01:00 cron tick.
UPDATE "worker_schedules"
SET "next_run_at" = now(),
    "updated_at" = now()
WHERE "id" = 'yaba:nightly';--> statement-breakpoint

-- Ranked war hits is a secondary, opt-in metric and must not be part of the
-- default combat scoring preset. Move the existing default preset off it.
UPDATE "yaba_presets"
SET "metrics" = '["xanax","activity","battle"]'::jsonb,
    "hash" = '5c160674',
    "updated_at" = now()
WHERE "is_default" = true AND "faction_type" = 'combat';