ALTER TABLE "system_states" ADD COLUMN "workers_stopped" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Backfill (appended DML, see .agents/AGENTS.md): move the elims power flag
-- out of the elims:guild_config JSON blob into the typed column and strip
-- the blob key so there is exactly one source of truth. Guarded to object
-- payloads so a double-encoded (string) blob degrades to the false default
-- instead of erroring the migration.
UPDATE "system_states"
SET "workers_stopped" = COALESCE(("data"->>'workersStopped')::boolean, false),
    "data" = "data" - 'workersStopped'
WHERE "id" = 'elims:guild_config'
  AND jsonb_typeof("data") = 'object'
  AND "data" ? 'workersStopped';