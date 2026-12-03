-- Subversive Mercs: Remove offensive_mercing and legacy war-start term columns
-- offensive_mercing is replaced by mug mode being always available in rules
-- changeTermsOnWarStart + warStartTerms columns replaced by warStartRules rule set
-- Per-rule startMinutesBeforeWar added to MercContractRule (handled in application code, not DB)

-- Drop offensive_mercing column
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "offensive_mercing";

-- Drop legacy war-start term columns (replaced by warStartRules)
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "change_terms_on_war_start";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_allow_online";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_allow_idle";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_allow_offline";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_max_idle_minutes";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_min_offline_minutes";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_allow_stricken_hits";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_prefer_stricken_hits";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_stricken_only";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_min_level";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_max_level";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_hit_price";
ALTER TABLE "merc_contracts" DROP COLUMN IF EXISTS "war_start_stricken_hit_price";

-- Note: war_start_rules column is KEPT (added in migration 0098)
-- Note: start_minutes_before_war column is KEPT (contract-level default)
-- Per-rule startMinutesBeforeWar is stored in the rules JSONB, not as a separate column