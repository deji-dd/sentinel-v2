import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	doublePrecision,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Sentinel primary key for the single {@link subversiveRecruitmentConfigs} row.
 *
 * The recruitment settings are deployment-wide rather than per-faction, so the
 * table holds exactly one row. The legacy `system_states` key this replaces was
 * the literal string `"subversive:recruitment_config"`; it is kept here so the
 * row is recognizable to anyone tracing the old key through the codebase.
 */
export const SUBVERSIVE_RECRUITMENT_CONFIG_ID = "subversive:recruitment_config";

export const subversiveRankedWars = pgTable(
	"subversive_ranked_wars",
	{
		id: integer("id").primaryKey(), // Torn Ranked War ID
		start: timestamp("start", { withTimezone: true, mode: "date" }),
		end: timestamp("end", { withTimezone: true, mode: "date" }),
		target: integer("target").default(0).notNull(),
		winnerFactionId: integer("winner_faction_id"),
		forfeit: boolean("forfeit").default(false).notNull(),
		isTermed: boolean("is_termed").default(false).notNull(),
		termedReason: text("termed_reason"),
		status: text("status").default("processed").notNull(), // 'processed' | 'dropped_forfeit' | 'dropped_termed' | 'error'
		candidateCount: integer("candidate_count").default(0).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		evaluatedAt: timestamp("evaluated_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_wars_status").on(table.status),
		index("idx_subversive_wars_end").on(table.end),
	],
);

export type SubversiveRankedWar = typeof subversiveRankedWars.$inferSelect;
export type NewSubversiveRankedWar = typeof subversiveRankedWars.$inferInsert;

/**
 * Canonical, deduplicated stream of `/v2/faction/attacks` for the Subversive
 * family factions. The attack feed worker is the only writer; the merc hit
 * validator and the retal tracker are read-only consumers.
 *
 * Rows survive scheduler restarts so a restarted worker can rebuild its
 * in-memory windows from history instead of losing them, and the unique index
 * on (faction_id, attack_id) makes replaying a page free.
 */
export const factionAttackLogs = pgTable(
	"faction_attack_logs",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		// Torn attack id. Unique per faction feed rather than globally, because
		// the same attack can legitimately appear on more than one family faction.
		attackId: integer("attack_id").notNull(),
		/** Family faction whose master key surfaced this attack (2013 / 27312). */
		factionId: integer("faction_id").notNull(),
		/** 'incoming' = faction members were attacked, 'outgoing' = they attacked. */
		direction: text("direction").notNull(),
		attackerId: integer("attacker_id"),
		attackerName: text("attacker_name"),
		attackerFactionId: integer("attacker_faction_id"),
		attackerFactionName: text("attacker_faction_name"),
		defenderId: integer("defender_id").notNull(),
		defenderName: text("defender_name"),
		defenderFactionId: integer("defender_faction_id"),
		defenderFactionName: text("defender_faction_name"),
		result: text("result"),
		attackCode: text("attack_code"),
		isRankedWar: boolean("is_ranked_war").default(false).notNull(),
		/** Finishing hit carried the Stricken weapon bonus (merc premium price). */
		isStricken: boolean("is_stricken").default(false).notNull(),
		/** Unix seconds. */
		startedAt: integer("started_at"),
		/** Unix seconds. Null while the attack is still in progress. */
		endedAt: integer("ended_at"),
		/** Master key row id that ingested this attack, for per-key debugging. */
		sourceKeyId: text("source_key_id"),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("uq_faction_attack_logs_faction_attack").on(
			table.factionId,
			table.attackId,
		),
		index("idx_faction_attack_logs_faction_direction").on(
			table.factionId,
			table.direction,
		),
		index("idx_faction_attack_logs_ended_at").on(table.endedAt),
		// Retention pruning deletes by created_at in batches; without this index
		// each batch seq-scans the table holding 7 days of every faction's attacks.
		index("idx_faction_attack_logs_created_at").on(table.createdAt),
		index("idx_faction_attack_logs_attacker_id").on(table.attackerId),
		index("idx_faction_attack_logs_defender_faction").on(
			table.defenderFactionId,
			table.endedAt,
		),
		// Hit-counter hydration filters on coalesce(ended_at, started_at);
		// without matching the expression, no index can serve that range.
		index("idx_faction_attack_logs_war_hits").on(
			table.factionId,
			table.direction,
			table.isRankedWar,
			table.defenderFactionId,
			sql`coalesce(${table.endedAt}, ${table.startedAt})`,
		),
	],
);

export type FactionAttackLogRow = typeof factionAttackLogs.$inferSelect;
export type NewFactionAttackLogRow = typeof factionAttackLogs.$inferInsert;

export const subversiveRecruitmentCandidates = pgTable(
	"subversive_recruitment_candidates",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		playerId: integer("player_id").notNull(),
		playerName: text("player_name").notNull(),
		playerLevel: integer("player_level").default(1).notNull(),
		factionId: integer("faction_id").notNull(),
		factionName: text("faction_name").notNull(),
		warId: integer("war_id")
			.references(() => subversiveRankedWars.id, { onDelete: "cascade" })
			.notNull(),
		attacks: integer("attacks").default(0).notNull(),
		factionTotalAttacks: integer("faction_total_attacks").default(0).notNull(),
		attackPercentage: doublePrecision("attack_percentage").default(0).notNull(),
		score: doublePrecision("score").default(0).notNull(),
		estimatedStats: jsonb("estimated_stats").$type<{
			bsEstimate: number | null;
			fairFight: number | null;
			source?: string | null;
			humanEstimate?: string | null;
			lastUpdated?: number | null;
			distribution?: Record<string, unknown> | null;
		}>(),
		status: text("status").default("new").notNull(), // 'new' | 'contacted' | 'rejected' | 'recruited'
		notified: boolean("notified").default(false).notNull(),
		notifiedAt: timestamp("notified_at", {
			withTimezone: true,
			mode: "date",
		}),
		notes: text("notes"),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_candidates_player_id").on(table.playerId),
		index("idx_subversive_candidates_war_id").on(table.warId),
		index("idx_subversive_candidates_status").on(table.status),
		index("idx_subversive_candidates_created_at").on(table.createdAt),
	],
);

export type SubversiveRecruitmentCandidate =
	typeof subversiveRecruitmentCandidates.$inferSelect;
export type NewSubversiveRecruitmentCandidate =
	typeof subversiveRecruitmentCandidates.$inferInsert;

export const subversiveApiKeys = pgTable(
	"subversive_api_keys",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		guildId: text("guild_id").notNull(),
		tornId: integer("torn_id").notNull(),
		tornName: text("torn_name").notNull(),
		apiKeyEncrypted: text("api_key_encrypted").notNull(),
		apiKeyHash: text("api_key_hash").notNull(),
		isValid: boolean("is_valid").default(true).notNull(),
		invalidCount: integer("invalid_count").default(0).notNull(),
		lastInvalidAt: timestamp("last_invalid_at", {
			withTimezone: true,
			mode: "date",
		}),
		donatedByDiscordId: text("donated_by_discord_id"),
		donatedByDiscordTag: text("donated_by_discord_tag"),
		lastUsedAt: timestamp("last_used_at", {
			withTimezone: true,
			mode: "date",
		}),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_keys_guild_id").on(table.guildId),
		index("idx_subversive_keys_torn_id").on(table.tornId),
	],
);

export type SubversiveApiKey = typeof subversiveApiKeys.$inferSelect;
export type NewSubversiveApiKey = typeof subversiveApiKeys.$inferInsert;

export const subversiveTargetFinderUsers = pgTable(
	"subversive_target_finder_users",
	{
		tornId: integer("torn_id").primaryKey(),
		tornName: text("torn_name").notNull(),
		// Family faction the user belongs to (2013 Subversive Alliance, 27312 SA Succession).
		// Defaults to 2013 so pre-migration rows keep working.
		factionId: integer("faction_id").default(2013).notNull(),
		factionName: text("faction_name"),
		apiKeyEncrypted: text("api_key_encrypted").notNull(),
		apiKeyHash: text("api_key_hash").notNull(),
		bsScore: doublePrecision("bs_score").default(0).notNull(),
		battleStats: jsonb("battle_stats").$type<{
			strength: number;
			speed: number;
			defense: number;
			dexterity: number;
			total: number;
		}>(),
		statsCachedAt: timestamp("stats_cached_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		isActive: boolean("is_active").default(true).notNull(),
		lastSeenAt: timestamp("last_seen_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		createdAt: timestamp("created_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_tf_users_hash").on(table.apiKeyHash),
		index("idx_subversive_tf_users_faction").on(table.factionId),
	],
);

export type SubversiveTargetFinderUser =
	typeof subversiveTargetFinderUsers.$inferSelect;
export type NewSubversiveTargetFinderUser =
	typeof subversiveTargetFinderUsers.$inferInsert;

export const subversiveTargetFinderTargets = pgTable(
	"subversive_target_finder_targets",
	{
		targetId: integer("target_id").primaryKey(),
		name: text("name").notNull(),
		level: integer("level").default(1).notNull(),
		factionId: integer("faction_id"),
		factionName: text("faction_name"),
		daysOld: integer("days_old").default(0).notNull(),
		lastAction: timestamp("last_action", {
			withTimezone: true,
			mode: "date",
		}),
		isInactive: boolean("is_inactive").default(false).notNull(),
		isFactionless: boolean("is_factionless").default(false).notNull(),
		inHospital: boolean("in_hospital").default(false).notNull(),
		hospitalUntil: timestamp("hospital_until", {
			withTimezone: true,
			mode: "date",
		}),
		estimatedBs: doublePrecision("estimated_bs").default(0).notNull(),
		estimatedScore: doublePrecision("estimated_score").default(0).notNull(),
		status: text("status").default("okay").notNull(),
		updatedAt: timestamp("updated_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_tf_targets_score").on(table.estimatedScore),
		// Single-column indexes on the low-cardinality boolean flags
		// (`is_factionless`, `is_inactive`) used to live here too. `pg_stat_user_indexes`
		// showed zero scans over the database's entire lifetime while this table takes
		// millions of updates, so each one was pure write and vacuum cost. `in_hospital`
		// is retained: it has measurable scans.
		index("idx_subversive_tf_targets_hosp").on(table.inHospital),
		index("idx_subversive_tf_targets_level").on(table.level),
	],
);

export type SubversiveTargetFinderTarget =
	typeof subversiveTargetFinderTargets.$inferSelect;
export type NewSubversiveTargetFinderTarget =
	typeof subversiveTargetFinderTargets.$inferInsert;

/**
 * Hospital dibs settings, one row per Subversive family faction (2013 / 27312).
 *
 * Each faction runs its own ranked war, so its rules — lead time, per-member
 * claim cap, Discord channel and maintenance cadence — are stored separately.
 * Defaults here are the factory defaults; the dashboard only writes a row once
 * an admin actually saves.
 */
export const subversiveDibsConfigs = pgTable("subversive_dibs_configs", {
	/** Family faction these settings apply to (2013 / 27312). */
	factionId: integer("faction_id").primaryKey(),
	enabled: boolean("enabled").default(true).notNull(),
	/** Discord snowflake of the dibs callout channel, or null when unrouted. */
	channelId: text("channel_id"),
	/** Minutes before hospital exit that a dibs can be claimed (e.g. 5). */
	claimLeadTime: integer("claim_lead_time").default(5).notNull(),
	/** Concurrent dibs a single member may hold (e.g. 1). */
	maxDibsPerPerson: integer("max_dibs_per_person").default(1).notNull(),
	/** Seconds a claimed dibs stays locked after hospital exit (e.g. 20). */
	postHospTimeoutSeconds: integer("post_hosp_timeout_seconds")
		.default(20)
		.notNull(),
	/** Removes the dibs callout when the target is downed. */
	autoDeleteOnDowned: boolean("auto_delete_on_downed").default(true).notNull(),
	/** ── Channel maintenance ───────────────────────────────────────────────
	 * Enables the periodic sweep that removes orphaned dibs callouts left by
	 * termed wars, API restarts, or failed Discord deliveries.
	 */
	channelMaintenanceEnabled: boolean("channel_maintenance_enabled")
		.default(true)
		.notNull(),
	/** Callouts older than this are always swept, regardless of liveness. */
	maxDibsMessageAgeHours: integer("max_dibs_message_age_hours")
		.default(6)
		.notNull(),
	/** Minutes between automatic sweeps. 0 disables the schedule only. */
	sweepIntervalMinutes: integer("sweep_interval_minutes").default(15).notNull(),
	updatedBy: text("updated_by"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
});

export type SubversiveDibsConfigRow = typeof subversiveDibsConfigs.$inferSelect;
export type NewSubversiveDibsConfigRow =
	typeof subversiveDibsConfigs.$inferInsert;

/**
 * Standing dibs auto-assign requests, one row per member per family faction.
 *
 * Identity is Torn id rather than platform id: a member may request from the
 * userscript or from Discord, never both at once. `requested_at` is the FIFO
 * watermark and is refreshed when a member is rotated to the back after being
 * assigned, so nobody keeps the front slot forever.
 */
export const subversiveDibsRequests = pgTable(
	"subversive_dibs_requests",
	{
		factionId: integer("faction_id").notNull(),
		tornId: integer("torn_id").notNull(),
		tornName: text("torn_name").notNull(),
		/** `script` or `discord`; kept for display and cross-platform de-duplication. */
		platform: text("platform").notNull(),
		discordId: text("discord_id"),
		discordTag: text("discord_tag"),
		minFF: doublePrecision("min_ff").notNull(),
		maxFF: doublePrecision("max_ff").notNull(),
		requestedAt: timestamp("requested_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.factionId, table.tornId] }),
		index("idx_subversive_dibs_requests_faction").on(table.factionId),
	],
);

export type SubversiveDibsRequestRow =
	typeof subversiveDibsRequests.$inferSelect;
export type NewSubversiveDibsRequestRow =
	typeof subversiveDibsRequests.$inferInsert;

/**
 * Ranked-war channel selections, one row per Subversive family faction.
 *
 * Separate from the dibs config because these route the war tooling itself
 * rather than one feature's alerts. Every column is a Discord snowflake, or
 * NULL when that selection is not routed yet.
 */
export const subversiveRwChannelConfigs = pgTable(
	"subversive_rw_channel_configs",
	{
		/** Family faction these channels apply to (2013 / 27312). */
		factionId: integer("faction_id").primaryKey(),
		/** Channel hosting the faction's primary ranked-war display. */
		primaryDisplaysChannelId: text("primary_displays_channel_id"),
		/**
		 * Channel hosting the faction's secondary ranked-war display, which
		 * summarises where the opposing roster currently is outside Torn:
		 * flying to a country, landed in one, or downed in a hospital abroad.
		 *
		 * Kept separate from the primary channel on purpose: the primary
		 * channel's stale-message sweep deletes any bot-authored message it
		 * does not recognise, which would treat a secondary embed sharing that
		 * channel as strays. The API rejects a selection that repeats the
		 * primary channel.
		 */
		secondaryDisplaysChannelId: text("secondary_displays_channel_id"),
		/**
		 * Channel hosting the faction's friendly display, which lists the
		 * faction's *own* members who allow revives.
		 *
		 * Must differ from both other selections, for the same reason the
		 * primary and secondary must differ: each display ChannelId runs its
		 * own author-gated stale-message sweep, so a shared channel would have
		 * one display delete the other's embeds as strays.
		 */
		friendlyDisplaysChannelId: text("friendly_displays_channel_id"),
		updatedBy: text("updated_by"),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
);

export type SubversiveRwChannelConfigRow =
	typeof subversiveRwChannelConfigs.$inferSelect;
export type NewSubversiveRwChannelConfigRow =
	typeof subversiveRwChannelConfigs.$inferInsert;

/**
 * Chain-monitoring settings, one row per Subversive family faction.
 *
 * Each family faction runs its own chain, so its minimum chain length, warning
 * window, repeated-warning cadence, alert channel and mention role are stored
 * separately. A missing row means the dashboard has never saved settings for
 * that faction; the worker then applies the factory defaults.
 *
 * The worker only polls a faction whose row is enabled and routed to a channel.
 * That keeps a half-configured faction from consuming Torn API quota for
 * warnings that could never be delivered.
 */
export const subversiveChainConfigs = pgTable("subversive_chain_configs", {
	/** Family faction these chain settings apply to (2013 / 27312). */
	factionId: integer("faction_id").primaryKey(),
	/** Master switch for this faction's chain monitor. */
	enabled: boolean("enabled").default(true).notNull(),
	/** Discord channel that receives chain warnings, or null when unrouted. */
	channelId: text("channel_id"),
	/** Discord role mentioned on every warning, or null for no mention. */
	warningRoleId: text("warning_role_id"),
	/**
	 * Chain length at which the monitor switches from its slow idle cadence to
	 * its fast active cadence. Warnings never fire below this count.
	 */
	minimumChainStart: integer("minimum_chain_start").default(10).notNull(),
	/**
	 * Seconds remaining on Torn's chain timer at which the first warning fires.
	 * `chain.timeout` is a countdown, so this is a "time left" threshold rather
	 * than elapsed chain duration.
	 */
	chainTimeWarningSeconds: integer("chain_time_warning_seconds")
		.default(60)
		.notNull(),
	/**
	 * Seconds between repeated warnings while the chain is still inside the
	 * warning window. Zero sends the first warning only.
	 */
	subsequentWarningIntervalSeconds: integer(
		"subsequent_warning_interval_seconds",
	)
		.default(10)
		.notNull(),
	updatedBy: text("updated_by"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
});

export type SubversiveChainConfigRow =
	typeof subversiveChainConfigs.$inferSelect;
export type NewSubversiveChainConfigRow =
	typeof subversiveChainConfigs.$inferInsert;

/**
 * The Discord messages currently rendering the ranked-war primary displays.
 *
 * Deliberately separate from `subversive_rw_channel_configs`: that table is
 * admin-owned configuration edited through the API's channel manager, whereas
 * this is bot-owned runtime state rewritten every war cycle. Keeping them apart
 * stops the bot's message bookkeeping from leaking into the admin config row
 * (whose field-merge logic is duplicated at three call sites) and makes
 * "fetch every live display for this faction" a single indexed query.
 *
 * One row per category per faction. The primary displays use the four buckets
 * declared by `RW_DISPLAY_CATEGORIES`, the secondary travel display uses
 * `RW_TRAVELING_CATEGORY` ("traveling"), and the friendly revive board uses
 * `RW_FRIENDLY_CATEGORY` ("friendlyRevivable"). Because `category` is the second
 * half of the primary key, the three channels coexist in one table without a
 * second table — but any bulk delete scoped only by faction would hit all of
 * them, so every such delete must filter on the categories it owns.
 *
 * Rows are deleted when the war ends or the channel is deselected, so a stale
 * id is never silently reused.
 */
export const subversiveRwDisplayMessages = pgTable(
	"subversive_rw_display_messages",
	{
		/** Family faction the displays belong to (2013 / 27312). */
		factionId: integer("faction_id")
			.notNull()
			.references(() => subversiveRwChannelConfigs.factionId, {
				onDelete: "cascade",
			}),
		/**
		 * Which embed this row tracks.
		 *
		 * One of `hospital` | `offlineOkay` | `onlineOkay` | `revivable`, as
		 * declared by `RW_DISPLAY_CATEGORIES` in `@sentinel/schemas`; or
		 * `traveling` as declared by `RW_TRAVELING_CATEGORY`; or
		 * `friendlyRevivable` as declared by `RW_FRIENDLY_CATEGORY`. Stored as
		 * text rather than a PG enum to match every other discriminator column
		 * in this schema.
		 */
		category: text("category").notNull(),
		/** Discord snowflake of the message rendering the embed. */
		messageId: text("message_id").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.factionId, table.category] }),
		index("idx_subversive_rw_display_messages_faction").on(table.factionId),
	],
);

export type SubversiveRwDisplayMessageRow =
	typeof subversiveRwDisplayMessages.$inferSelect;
export type NewSubversiveRwDisplayMessageRow =
	typeof subversiveRwDisplayMessages.$inferInsert;

/**
 * Faction-managed calendar events for Subversive family factions.
 * Shown alongside official Torn events on the public and faction calendar.
 */
export const subversiveCalendarEvents = pgTable(
	"subversive_calendar_events",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		/**
		 * Family faction this event belongs to. Defaults to the primary faction,
		 * 2013 Subversive Alliance — the same value as
		 * `PRIMARY_SUBVERSIVE_FACTION_ID` in `@sentinel/utils` (kept as a literal
		 * here so the database package needs no dependency on it).
		 */
		factionId: integer("faction_id").notNull().default(2013),
		title: text("title").notNull(),
		description: text("description").default("").notNull(),
		/**
		 * 'war' (Ranked War Enlistment) | 'chain' | 'competition' |
		 * 'steadfast_change'. Retired values — 'training', 'meeting', 'giveaway',
		 * 'oc', 'general' — are no longer offered by the dashboard form but are
		 * left readable so events created before the change still render.
		 */
		category: text("category").notNull().default("general"),
		startTime: timestamp("start_time", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		endTime: timestamp("end_time", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		color: text("color"),
		/**
		 * Battlestats members are asked to hold for a 'steadfast_change' event:
		 * 'strength' | 'speed' | 'dexterity' | 'defense'. Null for every other
		 * category.
		 */
		primaryStat: text("primary_stat"),
		secondaryStat: text("secondary_stat"),
		isAllDay: boolean("is_all_day").default(false).notNull(),
		createdById: text("created_by_id"),
		createdByName: text("created_by_name"),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_calendar_events_faction").on(table.factionId),
		index("idx_subversive_calendar_events_start").on(table.startTime),
		index("idx_subversive_calendar_events_end").on(table.endTime),
	],
);

export type SubversiveCalendarEvent =
	typeof subversiveCalendarEvents.$inferSelect;
export type NewSubversiveCalendarEvent =
	typeof subversiveCalendarEvents.$inferInsert;

/**
 * Discord guild binding and admin authorization for the Subversive Alliance
 * tooling.
 *
 * Replaces the `subversive:guild_config` row in the legacy `system_states` blob
 * table. That row held these fields as one JSON object, so every write had to
 * read the whole blob and write it back. A writer that built its payload from
 * request input alone (the setup endpoint) silently dropped any field it did not
 * know about. Typed columns make each field independently writable, so a setup
 * call can no longer erase an unrelated setting.
 *
 * One row per configured guild; `guild_id` is the Discord snowflake.
 */
export const subversiveGuildConfigs = pgTable("subversive_guild_configs", {
	guildId: text("guild_id").primaryKey(),
	guildName: text("guild_name"),
	/** CDN URL of the guild icon, or null when the guild has none. */
	guildIcon: text("guild_icon"),
	/** Discord role snowflakes treated as Subversive administrators. */
	adminRoleIds: jsonb("admin_role_ids").$type<string[]>().default([]).notNull(),
	/** When the guild was first bound to this tooling. */
	configuredAt: timestamp("configured_at", {
		withTimezone: true,
		mode: "date",
	}),
	configuredByDiscordId: text("configured_by_discord_id"),
	configuredByUsername: text("configured_by_username"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull(),
});

export type SubversiveGuildConfigRow =
	typeof subversiveGuildConfigs.$inferSelect;
export type NewSubversiveGuildConfigRow =
	typeof subversiveGuildConfigs.$inferInsert;

/**
 * Ranked-war recruitment scan settings.
 *
 * Replaces the `subversive:recruitment_config` row in `system_states`. Exactly
 * one row exists and it is addressed by the {@link SUBVERSIVE_RECRUITMENT_CONFIG_ID}
 * sentinel id: the settings are deployment-wide rather than per-faction, which
 * matches how the recruitment worker resolved them (a single unqualified row).
 *
 * The blob was written from two places — the API route and the recruitment
 * worker in a different process — and the API's save path rebuilt the object
 * from request input, so it discarded whatever the other writer had stored.
 * Distinct columns mean each writer now touches only the fields it owns.
 */
export const subversiveRecruitmentConfigs = pgTable(
	"subversive_recruitment_configs",
	{
		/** Always {@link SUBVERSIVE_RECRUITMENT_CONFIG_ID}; enforces one row. */
		id: text("id").primaryKey().default(SUBVERSIVE_RECRUITMENT_CONFIG_ID),
		/**
		 * Minimum estimated battle stats a candidate must exceed. `bigint`: top
		 * Torn battle-stat totals exceed the 32-bit integer ceiling, and the
		 * column previously accepted any JSON number silently.
		 */
		minStats: bigint("min_stats", { mode: "number" })
			.default(100_000_000)
			.notNull(),
		/** Minimum attacks landed in the evaluated war. */
		minAttacks: integer("min_attacks").default(25).notNull(),
		/** Minimum share of the faction's attacks, as a percentage. */
		minAttackPercentage: doublePrecision("min_attack_percentage")
			.default(8)
			.notNull(),
		/** Share of the war a member must be active for, as a percentage. */
		termedClusterPercentage: integer("termed_cluster_percentage")
			.default(60)
			.notNull(),
		/** Whether the worker scans ranked wars without an explicit trigger. */
		autoScanEnabled: boolean("auto_scan_enabled").default(false).notNull(),
		/** Factions whose members are never surfaced as candidates. */
		excludedFactionIds: jsonb("excluded_faction_ids")
			.$type<number[]>()
			.default([])
			.notNull(),
		notificationsEnabled: boolean("notifications_enabled")
			.default(false)
			.notNull(),
		/** Discord snowflake to post candidate alerts into, or null. */
		notificationChannelId: text("notification_channel_id"),
		updatedBy: text("updated_by"),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
);

export type SubversiveRecruitmentConfigRow =
	typeof subversiveRecruitmentConfigs.$inferSelect;
export type NewSubversiveRecruitmentConfigRow =
	typeof subversiveRecruitmentConfigs.$inferInsert;

/**
 * The active dibs board, one row per dibbed target.
 *
 * Replaces the `subversive:dibs_records` row in the legacy `system_states` blob,
 * which held every record as a single JSON array and rewrote the whole array on
 * every change. That is O(n) write amplification on a value that grows with the
 * number of live dibs, and it made the row a single-writer bottleneck.
 *
 * Identity is `target_id`: the in-memory board is a `Map<number, DibsRecord>`
 * keyed by target, so the primary key matches how the manager already looks
 * records up.
 *
 * Epoch-number columns are `bigint` rather than timestamps on purpose. The
 * manager's 1-second evaluation loop does arithmetic on these values
 * (`hospitalUntil` in particular drives the post-hospital claim window) and the
 * units differ per field, so storing epoch integers keeps the semantics exactly
 * as they were instead of adding a conversion at every read.
 */
export const subversiveDibsRecords = pgTable(
	"subversive_dibs_records",
	{
		targetId: integer("target_id").primaryKey(),
		/** Family faction whose ranked war this dibs belongs to (2013 / 27312). */
		factionId: integer("faction_id"),
		targetName: text("target_name").notNull(),
		targetLevel: integer("target_level").notNull(),
		estimatedBs: doublePrecision("estimated_bs").notNull(),
		fairFight: doublePrecision("fair_fight").notNull(),
		/** Epoch SECONDS the target is hospitalized until. */
		hospitalUntil: bigint("hospital_until", { mode: "number" }).notNull(),
		/** `open` until claimed. */
		status: text("status").notNull(),
		claimedByTornId: integer("claimed_by_torn_id"),
		claimedByTornName: text("claimed_by_torn_name"),
		claimedByDiscordId: text("claimed_by_discord_id"),
		claimedByDiscordTag: text("claimed_by_discord_tag"),
		/** `script` or `discord` — which client the claim came from. */
		claimedByPlatform: text("claimed_by_platform"),
		/** Epoch MILLISECONDS the claim was taken. */
		claimedAt: bigint("claimed_at", { mode: "number" }),
		discordMessageId: text("discord_message_id"),
		discordChannelId: text("discord_channel_id"),
		/** Epoch MILLISECONDS the target was first seen out of hospital. */
		exitHospAt: bigint("exit_hosp_at", { mode: "number" }),
		/** Epoch MILLISECONDS the record was created. */
		recordCreatedAt: bigint("record_created_at", { mode: "number" }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_dibs_records_faction").on(table.factionId),
		index("idx_subversive_dibs_records_status").on(table.status),
	],
);

export type SubversiveDibsRecordRow = typeof subversiveDibsRecords.$inferSelect;
export type NewSubversiveDibsRecordRow =
	typeof subversiveDibsRecords.$inferInsert;

/**
 * Every dibs Discord message the API has posted, one row per message.
 *
 * Replaces the `subversive:dibs_message_ledger` row in `system_states`, which
 * stored a JSON object keyed by message id and rewrote the entire object on
 * every post or delete. This ledger is the source of truth for channel
 * maintenance — it is what lets the sweeper delete callouts the API still tracks
 * after a restart — so it is queried by channel and by age, both of which are
 * now index-backed instead of requiring every message to be loaded into memory.
 */
export const subversiveDibsMessages = pgTable(
	"subversive_dibs_messages",
	{
		messageId: text("message_id").primaryKey(),
		targetId: integer("target_id").notNull(),
		/** Resolved family faction (2013 / 27312). */
		factionId: integer("faction_id"),
		channelId: text("channel_id").notNull(),
		/** Epoch MILLISECONDS the message was posted. */
		postedAtMs: bigint("posted_at_ms", { mode: "number" }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("idx_subversive_dibs_messages_target").on(table.targetId),
		index("idx_subversive_dibs_messages_channel").on(
			table.channelId,
			table.postedAtMs,
		),
		index("idx_subversive_dibs_messages_faction").on(table.factionId),
	],
);

export type SubversiveDibsMessageRow =
	typeof subversiveDibsMessages.$inferSelect;
export type NewSubversiveDibsMessageRow =
	typeof subversiveDibsMessages.$inferInsert;
