import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	foreignKey,
	index,
	integer,
	jsonb,
	numeric,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Sentinel Capital persistence.
 *
 * Every transactional row is scoped by `book` (`live` | `paper`) with no
 * default, so a query that forgets the scope fails to insert rather than
 * silently writing into the wrong book. Market data is global: both books value
 * the same Torn prices, and only one poller is needed.
 *
 * Money and unit columns are `numeric` and therefore arrive in TypeScript as
 * decimal strings. That is deliberate: a fund's AUM can exceed the exact
 * integer range of a JS number, and every arithmetic path goes through the pure
 * helpers in `@sentinel/utils` before a value is persisted.
 */

const money = (name: string) => numeric(name, { precision: 38, scale: 12 });
const unit = (name: string) => numeric(name, { precision: 30, scale: 10 });
const price = (name: string) => numeric(name, { precision: 24, scale: 6 });

const createdAt = timestamp("created_at", {
	withTimezone: true,
	mode: "date",
})
	.defaultNow()
	.notNull();

const updatedAt = timestamp("updated_at", {
	withTimezone: true,
	mode: "date",
})
	.defaultNow()
	.notNull();

export const capitalBooks = pgTable(
	"capital_books",
	{
		/** `live` or `paper`. */
		book: text("book").primaryKey(),
		displayName: text("display_name").notNull(),
		status: text("status").default("active").notNull(),
		/** Epoch seconds the book started accepting rows, for log-relevance checks. */
		startedAt: timestamp("started_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		createdBy: text("created_by"),
		createdAt,
		updatedAt,
	},
	(table) => [
		check("capital_books_book_check", sql`${table.book} IN ('live', 'paper')`),
	],
);

export type CapitalBookRow = typeof capitalBooks.$inferSelect;
export type NewCapitalBookRow = typeof capitalBooks.$inferInsert;

export const capitalBookConfigs = pgTable(
	"capital_book_configs",
	{
		book: text("book")
			.primaryKey()
			.references(() => capitalBooks.book, { onDelete: "cascade" }),

		feeRateDailyBps: integer("fee_rate_daily_bps").default(2500).notNull(),
		feeRateWeeklyBps: integer("fee_rate_weekly_bps").default(1500).notNull(),
		feeRateMonthlyBps: integer("fee_rate_monthly_bps").default(500).notNull(),

		minCashReservePct: doublePrecision("min_cash_reserve_pct")
			.default(15)
			.notNull(),
		maxEquityPct: doublePrecision("max_equity_pct").default(85).notNull(),
		maxStockWeightPct: doublePrecision("max_stock_weight_pct")
			.default(12)
			.notNull(),
		/** Legacy column; position count is no longer capped (the equity budget is). */
		maxPositions: integer("max_positions").default(7).notNull(),

		riskPerTradePct: doublePrecision("risk_per_trade_pct")
			.default(0.5)
			.notNull(),
		stopAtrMultiplier: doublePrecision("stop_atr_multiplier")
			.default(2.5)
			.notNull(),
		stopMinPct: doublePrecision("stop_min_pct").default(2).notNull(),
		trailingTriggerR: doublePrecision("trailing_trigger_r")
			.default(1)
			.notNull(),
		trailingAtrMultiplier: doublePrecision("trailing_atr_multiplier")
			.default(2)
			.notNull(),
		trailingPct: doublePrecision("trailing_pct").default(2).notNull(),
		tightenTrailPct: doublePrecision("tighten_trail_pct")
			.default(1.5)
			.notNull(),
		scaleOutR: doublePrecision("scale_out_r").default(1).notNull(),
		scaleOutFraction: doublePrecision("scale_out_fraction")
			.default(0.3333)
			.notNull(),
		timeStopDays: integer("time_stop_days").default(20).notNull(),

		minEntryScore: doublePrecision("min_entry_score").default(65).notNull(),
		maxRsi: doublePrecision("max_rsi").default(75).notNull(),
		overboughtSigma: doublePrecision("overbought_sigma").default(2).notNull(),
		/**
		 * Which alpha the desk trades. `reversal` buys oversold names and sells the
		 * reversion; `momentum` is the original trend-following score. Kept as a
		 * setting so the two can be compared on the paper book without a deploy.
		 */
		signalMode: text("signal_mode").default("reversal").notNull(),
		/** Enter when the 20-period z-score is at or below -entrySigma. */
		reversalEntrySigma: doublePrecision("reversal_entry_sigma")
			.default(1)
			.notNull(),
		/** Exit once the 20-period z-score is at or above this level. */
		reversalExitSigma: doublePrecision("reversal_exit_sigma")
			.default(1)
			.notNull(),
		/** Reject a reversal candidate whose annualised volatility exceeds this. */
		maxVolatilityPct: doublePrecision("max_volatility_pct")
			.default(40)
			.notNull(),

		/** ML meta-label overlay. Shadow logs predictions; enabled changes ranking. */
		mlEnabled: boolean("ml_enabled").default(false).notNull(),
		mlWeight: doublePrecision("ml_weight").default(0.25).notNull(),
		mlMinConfidence: doublePrecision("ml_min_confidence")
			.default(0.5)
			.notNull(),
		mlMaxModelAgeDays: integer("ml_max_model_age_days").default(120).notNull(),
		/** Health worker may switch ML off when live shadow metrics drift. */
		mlKillSwitchEnabled: boolean("ml_kill_switch_enabled")
			.default(true)
			.notNull(),
		mlDisabledAt: timestamp("ml_disabled_at", {
			withTimezone: true,
			mode: "date",
		}),
		mlDisabledReason: text("ml_disabled_reason"),

		regimeSmaDays: integer("regime_sma_days").default(50).notNull(),

		drawdownHaltPct: doublePrecision("drawdown_halt_pct").default(20).notNull(),
		drawdownDeriskPct: doublePrecision("drawdown_derisk_pct")
			.default(10)
			.notNull(),
		dailyLossHaltPct: doublePrecision("daily_loss_halt_pct")
			.default(5)
			.notNull(),
		stopCooldownDays: integer("stop_cooldown_days").default(3).notNull(),

		orderValidityMinutes: integer("order_validity_minutes")
			.default(60)
			.notNull(),
		staleDataSeconds: integer("stale_data_seconds").default(180).notNull(),
		saleFeeBps: integer("sale_fee_bps").default(10).notNull(),

		withdrawalPerformanceFeeEnabled: boolean(
			"withdrawal_performance_fee_enabled",
		)
			.default(true)
			.notNull(),
		/** Flat performance fee bps on the profit portion of any withdrawal. */
		withdrawalPerformanceFeeBps: integer("withdrawal_performance_fee_bps")
			.default(1000)
			.notNull(),
		withdrawalExitFeeBps: integer("withdrawal_exit_fee_bps")
			.default(0)
			.notNull(),
		withdrawalMinAmount: money("withdrawal_min_amount")
			.default("1000000")
			.notNull(),
		withdrawalNoticeDays: integer("withdrawal_notice_days")
			.default(0)
			.notNull(),

		paymentMatchTolerancePct: doublePrecision("payment_match_tolerance_pct")
			.default(1)
			.notNull(),
		notifyUnmatchedBuys: boolean("notify_unmatched_buys")
			.default(true)
			.notNull(),

		/** Silence Discord alerts for this book without stopping its engine. */
		alertsEnabled: boolean("alerts_enabled").default(true).notNull(),

		paperStartingCash: money("paper_starting_cash")
			.default("150000000000")
			.notNull(),
		paperSlippageBps: integer("paper_slippage_bps").default(5).notNull(),
		paperAutoFill: boolean("paper_auto_fill").default(true).notNull(),

		engineEnabled: boolean("engine_enabled").default(true).notNull(),
		liveEnabled: boolean("live_enabled").default(false).notNull(),

		updatedBy: text("updated_by"),
		createdAt,
		updatedAt,
	},
	(table) => [
		check(
			"capital_book_configs_signal_mode_check",
			sql`${table.signalMode} IN ('reversal', 'momentum')`,
		),
	],
);

export type CapitalBookConfigRow = typeof capitalBookConfigs.$inferSelect;
export type NewCapitalBookConfigRow = typeof capitalBookConfigs.$inferInsert;

export const capitalInvestors = pgTable(
	"capital_investors",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		/** `user`, `faction`, `operator`, or `test`. */
		kind: text("kind").notNull(),
		/**
		 * Investor-level payout cadence. New lots inherit it; an active lot
		 * adopts it when its current payout period settles.
		 */
		frequency: text("frequency").default("weekly").notNull(),
		/** Investor-level profit handling: `cash` pays out, `reinvest` compounds. */
		payoutMode: text("payout_mode").default("cash").notNull(),
		tornId: integer("torn_id"),
		factionId: integer("faction_id"),
		displayName: text("display_name").notNull(),
		status: text("status").default("active").notNull(),
		createdBy: text("created_by"),
		createdAt,
		updatedAt,
	},
	(table) => [
		uniqueIndex("capital_investors_book_torn_idx")
			.on(table.book, table.tornId)
			.where(sql`${table.tornId} IS NOT NULL`),
		uniqueIndex("capital_investors_book_faction_idx")
			.on(table.book, table.factionId)
			.where(sql`${table.factionId} IS NOT NULL`),
		/** One owner/operator investor per book; fees are reinvested into it. */
		uniqueIndex("capital_investors_book_operator_idx")
			.on(table.book)
			.where(sql`${table.kind} = 'operator'`),
		index("capital_investors_book_status_idx").on(table.book, table.status),
		check(
			"capital_investors_frequency_check",
			sql`${table.frequency} IN ('daily', 'weekly', 'monthly')`,
		),
		check(
			"capital_investors_payout_mode_check",
			sql`${table.payoutMode} IN ('cash', 'reinvest')`,
		),
		check(
			"capital_investors_kind_check",
			sql`${table.kind} IN ('user', 'faction', 'operator', 'test')`,
		),
	],
);

export type CapitalInvestorRow = typeof capitalInvestors.$inferSelect;
export type NewCapitalInvestorRow = typeof capitalInvestors.$inferInsert;

export const capitalInvestorContacts = pgTable(
	"capital_investor_contacts",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		investorId: text("investor_id")
			.references(() => capitalInvestors.id, { onDelete: "cascade" })
			.notNull(),
		tornId: integer("torn_id"),
		discordId: text("discord_id"),
		name: text("name"),
		createdAt,
	},
	(table) => [
		index("capital_contacts_investor_idx").on(table.investorId),
		index("capital_contacts_discord_idx").on(table.discordId),
		index("capital_contacts_book_idx").on(table.book),
	],
);

export type CapitalInvestorContactRow =
	typeof capitalInvestorContacts.$inferSelect;
export type NewCapitalInvestorContactRow =
	typeof capitalInvestorContacts.$inferInsert;

/**
 * Per-recipient notification preferences, edited from `/portfolio`.
 *
 * One row per investor and Discord recipient: everyone with access to a
 * portfolio controls their own notices. Missing rows use all-on defaults, so
 * digest delivery is opt-out rather than opt-in.
 */
export const capitalAlertPreferences = pgTable(
	"capital_alert_subscriptions",
	{
		investorId: text("investor_id")
			.notNull()
			.references(() => capitalInvestors.id, { onDelete: "cascade" }),
		discordId: text("discord_id").notNull(),
		payoutsEnabled: boolean("payouts_enabled").default(true).notNull(),
		/**
		 * Total-return milestone preference. The column keeps its historical name
		 * from migration 0089; the API exposes it as `returnEnabled`.
		 */
		aprEnabled: boolean("apr_enabled").default(true).notNull(),
		digestEnabled: boolean("digest_enabled").default(true).notNull(),
		createdAt,
		updatedAt,
	},
	(table) => [primaryKey({ columns: [table.investorId, table.discordId] })],
);

export type CapitalAlertPreferencesRow =
	typeof capitalAlertPreferences.$inferSelect;

/** Last Discord delivery result per recipient, so the UI can explain a closed DM. */
export const capitalAlertDelivery = pgTable("capital_alert_delivery", {
	discordUserId: text("discord_user_id").primaryKey(),
	dmClosedAt: timestamp("dm_closed_at", { withTimezone: true, mode: "date" }),
	lastFailureAt: timestamp("last_failure_at", {
		withTimezone: true,
		mode: "date",
	}),
	lastSuccessAt: timestamp("last_success_at", {
		withTimezone: true,
		mode: "date",
	}),
	updatedAt,
});

export const capitalInvestments = pgTable(
	"capital_investments",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		investorId: text("investor_id")
			.references(() => capitalInvestors.id, { onDelete: "restrict" })
			.notNull(),
		/** One lot per deposit; a lot never receives a second deposit. */
		status: text("status").default("active").notNull(),
		/** Cadence governing this lot's current payout period. */
		frequency: text("frequency").notNull(),
		/** `cash` or `reinvest`: reinvest compounds the net payout into the lot. */
		payoutMode: text("payout_mode").default("cash").notNull(),
		/** Net cash deposited into this lot (principal is not reduced by payouts). */
		principal: money("principal").notNull(),
		/** Units issued at `nav_at_deposit`. */
		units: unit("units").notNull(),
		navAtDeposit: money("nav_at_deposit").notNull(),
		/** Unit price at the last fully settled payout. */
		highWaterNav: money("high_water_nav").notNull(),
		cumulativePayouts: money("cumulative_payouts").default("0").notNull(),
		cumulativeFees: money("cumulative_fees").default("0").notNull(),
		/** Sub-dollar payout remainder carried into the lot's next payout. */
		roundingCarry: money("rounding_carry").default("0").notNull(),
		openedAt: timestamp("opened_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		lastPayoutAt: timestamp("last_payout_at", {
			withTimezone: true,
			mode: "date",
		}),
		nextPayoutAt: timestamp("next_payout_at", {
			withTimezone: true,
			mode: "date",
		}),
		closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
		note: text("note"),
		createdBy: text("created_by"),
		createdAt,
		updatedAt,
	},
	(table) => [
		index("capital_investments_book_investor_idx").on(
			table.book,
			table.investorId,
		),
		index("capital_investments_investor_idx").on(table.investorId),
		index("capital_investments_book_status_idx").on(table.book, table.status),
		index("capital_investments_next_payout_idx").on(
			table.book,
			table.nextPayoutAt,
		),
		check(
			"capital_investments_frequency_check",
			sql`${table.frequency} IN ('daily', 'weekly', 'monthly')`,
		),
		check(
			"capital_investments_payout_mode_check",
			sql`${table.payoutMode} IN ('cash', 'reinvest')`,
		),
		check(
			"capital_investments_status_check",
			sql`${table.status} IN ('active', 'closed')`,
		),
	],
);

export type CapitalInvestmentRow = typeof capitalInvestments.$inferSelect;
export type NewCapitalInvestmentRow = typeof capitalInvestments.$inferInsert;

export const capitalTransactions = pgTable(
	"capital_transactions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		type: text("type").notNull(),
		investorId: text("investor_id").references(() => capitalInvestors.id, {
			onDelete: "restrict",
		}),
		investmentId: text("investment_id").references(
			() => capitalInvestments.id,
			{ onDelete: "restrict" },
		),
		stockId: integer("stock_id"),
		/** Signed cash impact: positive into the fund, negative out of it. */
		amount: money("amount").default("0").notNull(),
		shares: bigint("shares", { mode: "number" }),
		price: price("price"),
		fees: money("fees").default("0").notNull(),
		units: unit("units"),
		navPerUnit: money("nav_per_unit"),
		source: text("source").notNull(),
		/** Torn log id for idempotent log-driven bookings. */
		sourceLogId: text("source_log_id"),
		orderId: text("order_id").references(() => capitalOrders.id, {
			onDelete: "restrict",
		}),
		fillId: text("fill_id").references(() => capitalFills.id, {
			onDelete: "restrict",
		}),
		payoutId: text("payout_id").references(() => capitalPayoutObligations.id, {
			onDelete: "restrict",
		}),
		withdrawalId: text("withdrawal_id").references(
			() => capitalWithdrawalRequests.id,
			{ onDelete: "restrict" },
		),
		status: text("status").default("confirmed").notNull(),
		occurredAt: timestamp("occurred_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		recordedAt: timestamp("recorded_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		recordedBy: text("recorded_by"),
		note: text("note"),
		metadata: jsonb("metadata")
			.$type<Record<string, unknown>>()
			.default({})
			.notNull(),
		createdAt,
		updatedAt,
	},
	(table) => [
		uniqueIndex("capital_transactions_source_log_idx")
			.on(table.sourceLogId)
			.where(sql`${table.sourceLogId} IS NOT NULL`),
		index("capital_transactions_book_time_idx").on(
			table.book,
			table.occurredAt,
		),
		index("capital_transactions_book_type_idx").on(table.book, table.type),
		index("capital_transactions_investment_idx").on(table.investmentId),
		index("capital_transactions_investor_idx").on(table.investorId),
		index("capital_transactions_order_idx").on(table.orderId),
		index("capital_transactions_fill_idx").on(table.fillId),
		index("capital_transactions_payout_idx").on(table.payoutId),
		index("capital_transactions_withdrawal_idx").on(table.withdrawalId),
		check(
			"capital_transactions_metadata_is_object",
			sql`jsonb_typeof(${table.metadata}) = 'object'`,
		),
		check(
			"capital_transactions_type_check",
			sql`${table.type} IN ('deposit', 'withdrawal', 'buy', 'sell', 'dividend', 'fee', 'payout', 'exit_fee', 'reinvest', 'adjustment', 'seed')`,
		),
	],
);

export type CapitalTransactionRow = typeof capitalTransactions.$inferSelect;
export type NewCapitalTransactionRow = typeof capitalTransactions.$inferInsert;

export const capitalPositions = pgTable(
	"capital_positions",
	{
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		stockId: integer("stock_id").notNull(),
		shares: bigint("shares", { mode: "number" }).default(0).notNull(),
		costBasis: money("cost_basis").default("0").notNull(),
		realized: money("realized").default("0").notNull(),
		/** True when the owner recorded an off-recommendation trade as a fund error. */
		isUnplanned: boolean("is_unplanned").default(false).notNull(),
		/**
		 * Execution price of the opening fill, excluding fees. `costBasis /
		 * shares` includes fees and drifts after a partial sell; the entry price
		 * must stay put.
		 */
		entryPrice: price("entry_price"),
		/**
		 * Frozen hard stop from the entry order. The engine never recomputes it
		 * from the current ATR: widening it would exceed the risk budget, and
		 * tightening it would make R jump and fire the +1R/+2R exits early.
		 */
		stopPrice: price("stop_price"),
		/** Frozen +2R take-profit from the entry order. */
		targetPrice: price("target_price"),
		/** High-water mark since entry, for the trailing stop only. */
		peakPrice: price("peak_price"),
		/** Set when the +1R partial trim has executed. */
		scaledOutAt: timestamp("scaled_out_at", {
			withTimezone: true,
			mode: "date",
		}),
		openedAt: timestamp("opened_at", { withTimezone: true, mode: "date" }),
		lastTradeAt: timestamp("last_trade_at", {
			withTimezone: true,
			mode: "date",
		}),
		/** Unrealized P&L in base currency (updated on each engine run). */
		unrealizedPnl: money("unrealized_pnl").default("0").notNull(),
		/** Unrealized P&L as percentage of cost basis. */
		unrealizedPnlPct: doublePrecision("unrealized_pnl_pct")
			.default(0)
			.notNull(),
		/** When the unrealized P&L was last computed. */
		lastMarkedAt: timestamp("last_marked_at", {
			withTimezone: true,
			mode: "date",
		}),
		updatedAt,
	},
	(table) => [
		primaryKey({
			name: "capital_positions_pkey",
			columns: [table.book, table.stockId],
		}),
	],
);

export type CapitalPositionRow = typeof capitalPositions.$inferSelect;
export type NewCapitalPositionRow = typeof capitalPositions.$inferInsert;

export const capitalEngineRuns = pgTable(
	"capital_engine_runs",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		trigger: text("trigger").notNull(),
		status: text("status").default("running").notNull(),
		startedAt: timestamp("started_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		finishedAt: timestamp("finished_at", {
			withTimezone: true,
			mode: "date",
		}),
		durationMs: integer("duration_ms"),
		dataAgeSeconds: integer("data_age_seconds"),
		stocksScored: integer("stocks_scored").default(0).notNull(),
		recommendations: integer("recommendations").default(0).notNull(),
		paperFills: integer("paper_fills").default(0).notNull(),
		errors: jsonb("errors").$type<string[]>().default([]).notNull(),
		details: jsonb("details")
			.$type<Record<string, unknown>>()
			.default({})
			.notNull(),
		runId: text("run_id").generatedAlwaysAs(sql`"details"->>'runId'`),
		createdAt,
	},
	(table) => [
		index("capital_engine_runs_book_time_idx").on(table.book, table.startedAt),
		uniqueIndex("capital_engine_runs_run_book_idx").on(table.runId, table.book),
		check(
			"capital_engine_runs_details_is_object",
			sql`jsonb_typeof(${table.details}) = 'object'`,
		),
		check(
			"capital_engine_runs_status_check",
			sql`${table.status} IN ('running', 'completed', 'error')`,
		),
		check(
			"capital_engine_runs_trigger_check",
			sql`${table.trigger} IN ('schedule', 'manual')`,
		),
	],
);

export type CapitalEngineRunRow = typeof capitalEngineRuns.$inferSelect;
export type NewCapitalEngineRunRow = typeof capitalEngineRuns.$inferInsert;

export const capitalOrders = pgTable(
	"capital_orders",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		stockId: integer("stock_id").notNull(),
		side: text("side").notNull(),
		status: text("status").default("recommended").notNull(),
		recommendedShares: bigint("recommended_shares", { mode: "number" })
			.default(0)
			.notNull(),
		filledShares: bigint("filled_shares", { mode: "number" })
			.default(0)
			.notNull(),
		/** Price at recommendation time. */
		priceGuide: price("price_guide").notNull(),
		recommendedPrice: price("recommended_price"),
		minPrice: price("min_price"),
		maxPrice: price("max_price"),
		averageFillPrice: price("average_fill_price"),
		score: doublePrecision("score").default(0).notNull(),
		rationale: text("rationale").default("").notNull(),
		factorSnapshot: jsonb("factor_snapshot")
			.$type<Record<string, unknown>>()
			.default({})
			.notNull(),
		riskFlags: jsonb("risk_flags").$type<string[]>().default([]).notNull(),
		stopPrice: price("stop_price"),
		targetPrice: price("target_price"),
		/** Machine-readable exit reason for a sell order (`stop`, `target`, ...). */
		exitReason: text("exit_reason"),
		expectedAnnualIncome: money("expected_annual_income"),
		runId: text("run_id"),
		generatedAt: timestamp("generated_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		expiresAt: timestamp("expires_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		acceptedAt: timestamp("accepted_at", {
			withTimezone: true,
			mode: "date",
		}),
		/**
		 * Discord DM message that carried this order's alert, so a later fill
		 * can replace (delete + resend) that message instead of leaving a stale
		 * open recommendation in the owner's DMs.
		 */
		discordChannelId: text("discord_channel_id"),
		discordMessageId: text("discord_message_id"),
		createdAt,
		updatedAt,
	},
	(table) => [
		index("capital_orders_book_status_idx").on(table.book, table.status),
		index("capital_orders_book_stock_time_idx").on(
			table.book,
			table.stockId,
			table.generatedAt,
		),
		index("capital_orders_run_idx").on(table.runId, table.book),
		foreignKey({
			name: "capital_orders_run_id_book_fk",
			columns: [table.runId, table.book],
			foreignColumns: [capitalEngineRuns.runId, capitalEngineRuns.book],
		}).onDelete("restrict"),
		check(
			"capital_orders_factors_is_object",
			sql`jsonb_typeof(${table.factorSnapshot}) = 'object'`,
		),
		check("capital_orders_side_check", sql`${table.side} IN ('buy', 'sell')`),
		check(
			"capital_orders_status_check",
			sql`${table.status} IN ('recommended', 'accepted', 'partially_filled', 'filled', 'expired', 'cancelled')`,
		),
	],
);

export type CapitalOrderRow = typeof capitalOrders.$inferSelect;
export type NewCapitalOrderRow = typeof capitalOrders.$inferInsert;

export const capitalFills = pgTable(
	"capital_fills",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		orderId: text("order_id").references(() => capitalOrders.id, {
			onDelete: "restrict",
		}),
		stockId: integer("stock_id").notNull(),
		side: text("side").notNull(),
		shares: bigint("shares", { mode: "number" }).notNull(),
		price: price("price").notNull(),
		notional: money("notional").notNull(),
		fees: money("fees").default("0").notNull(),
		source: text("source").notNull(),
		sourceLogId: text("source_log_id"),
		occurredAt: timestamp("occurred_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		recordedAt: timestamp("recorded_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		varianceShares: bigint("variance_shares", { mode: "number" }),
		variancePrice: price("variance_price"),
		slippageBps: doublePrecision("slippage_bps"),
		delaySeconds: integer("delay_seconds"),
		notionalDelta: money("notional_delta"),
		decisionIssueId: text("decision_issue_id").references(
			() => capitalReconciliationIssues.id,
			{ onDelete: "restrict" },
		),
		/** Why the sell happened (`stop`, `target`, `reversal`, ...). */
		exitReason: text("exit_reason"),
		note: text("note"),
		metadata: jsonb("metadata")
			.$type<Record<string, unknown>>()
			.default({})
			.notNull(),
		createdAt,
	},
	(table) => [
		uniqueIndex("capital_fills_source_log_idx")
			.on(table.sourceLogId)
			.where(sql`${table.sourceLogId} IS NOT NULL`),
		index("capital_fills_book_time_idx").on(table.book, table.occurredAt),
		index("capital_fills_order_idx").on(table.orderId),
		index("capital_fills_decision_issue_idx").on(table.decisionIssueId),
		check(
			"capital_fills_metadata_is_object",
			sql`jsonb_typeof(${table.metadata}) = 'object'`,
		),
		check("capital_fills_side_check", sql`${table.side} IN ('buy', 'sell')`),
		check(
			"capital_fills_source_check",
			sql`${table.source} IN ('torn_log', 'manual', 'paper', 'decision')`,
		),
	],
);

export type CapitalFillRow = typeof capitalFills.$inferSelect;
export type NewCapitalFillRow = typeof capitalFills.$inferInsert;

export const capitalOrderOutcomes = pgTable(
	"capital_order_outcomes",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		orderId: text("order_id")
			.references(() => capitalOrders.id, { onDelete: "cascade" })
			.notNull(),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		horizon: text("horizon").notNull(),
		price: price("price"),
		returnPct: doublePrecision("return_pct"),
		maxAdversePct: doublePrecision("max_adverse_pct"),
		maxFavorablePct: doublePrecision("max_favorable_pct"),
		evaluatedAt: timestamp("evaluated_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		createdAt,
	},
	(table) => [
		uniqueIndex("capital_order_outcomes_order_horizon_idx").on(
			table.orderId,
			table.horizon,
		),
		index("capital_order_outcomes_book_idx").on(table.book),
		check(
			"capital_order_outcomes_horizon_check",
			sql`${table.horizon} IN ('1d', '5d', '20d')`,
		),
	],
);

export type CapitalOrderOutcomeRow = typeof capitalOrderOutcomes.$inferSelect;
export type NewCapitalOrderOutcomeRow =
	typeof capitalOrderOutcomes.$inferInsert;

export const capitalPayoutObligations = pgTable(
	"capital_payout_obligations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		investmentId: text("investment_id")
			.references(() => capitalInvestments.id, { onDelete: "restrict" })
			.notNull(),
		investorId: text("investor_id")
			.references(() => capitalInvestors.id, { onDelete: "restrict" })
			.notNull(),
		frequency: text("frequency").notNull(),
		periodStart: timestamp("period_start", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		periodEnd: timestamp("period_end", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }).notNull(),
		grossAmount: money("gross_amount").notNull(),
		feeAmount: money("fee_amount").default("0").notNull(),
		/** Sub-dollar cash-payout remainder carried in the investor lot. */
		roundingAmount: money("rounding_amount").default("0").notNull(),
		netAmount: money("net_amount").notNull(),
		paidAmount: money("paid_amount").default("0").notNull(),
		remainingAmount: money("remaining_amount").notNull(),
		status: text("status").default("due").notNull(),
		highWaterNav: money("high_water_nav").notNull(),
		navAtCreation: money("nav_at_creation").notNull(),
		paidAt: timestamp("paid_at", { withTimezone: true, mode: "date" }),
		paidBy: text("paid_by"),
		paymentReference: text("payment_reference"),
		sourceLogId: text("source_log_id"),
		idempotencyKey: text("idempotency_key"),
		note: text("note"),
		createdAt,
		updatedAt,
	},
	(table) => [
		uniqueIndex("capital_payouts_source_log_idx")
			.on(table.sourceLogId)
			.where(sql`${table.sourceLogId} IS NOT NULL`),
		uniqueIndex("capital_payouts_idempotency_idx")
			.on(table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
		index("capital_payouts_book_status_due_idx").on(
			table.book,
			table.status,
			table.dueAt,
		),
		index("capital_payouts_investment_idx").on(table.investmentId),
		index("capital_payouts_investor_idx").on(table.investorId),
		check(
			"capital_payout_obligations_frequency_check",
			sql`${table.frequency} IN ('daily', 'weekly', 'monthly')`,
		),
		check(
			"capital_payout_obligations_status_check",
			sql`${table.status} IN ('scheduled', 'due', 'unfunded', 'partially_paid', 'paid', 'skipped_no_profit', 'cancelled')`,
		),
	],
);

export type CapitalPayoutObligationRow =
	typeof capitalPayoutObligations.$inferSelect;
export type NewCapitalPayoutObligationRow =
	typeof capitalPayoutObligations.$inferInsert;

export const capitalWithdrawalRequests = pgTable(
	"capital_withdrawal_requests",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		investmentId: text("investment_id")
			.references(() => capitalInvestments.id, { onDelete: "restrict" })
			.notNull(),
		investorId: text("investor_id")
			.references(() => capitalInvestors.id, { onDelete: "restrict" })
			.notNull(),
		requestedAmount: money("requested_amount").notNull(),
		requestedUnits: unit("requested_units"),
		unitsToRedeem: unit("units_to_redeem").notNull(),
		grossValue: money("gross_value").notNull(),
		principalBasis: money("principal_basis").notNull(),
		profitAmount: money("profit_amount").default("0").notNull(),
		lossAmount: money("loss_amount").default("0").notNull(),
		performanceFee: money("performance_fee").default("0").notNull(),
		exitFee: money("exit_fee").default("0").notNull(),
		/** Sub-dollar remainder kept in the investor lot as extra units. */
		roundingAmount: money("rounding_amount").default("0").notNull(),
		netAmount: money("net_amount").notNull(),
		liquidityWarning: text("liquidity_warning"),
		status: text("status").default("requested").notNull(),
		referenceCode: text("reference_code"),
		sourceLogId: text("source_log_id"),
		requestedAt: timestamp("requested_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		quotedAt: timestamp("quoted_at", {
			withTimezone: true,
			mode: "date",
		}),
		approvedAt: timestamp("approved_at", {
			withTimezone: true,
			mode: "date",
		}),
		paidAt: timestamp("paid_at", { withTimezone: true, mode: "date" }),
		rejectedAt: timestamp("rejected_at", {
			withTimezone: true,
			mode: "date",
		}),
		note: text("note"),
		requestedBy: text("requested_by"),
		approvedBy: text("approved_by"),
		createdAt,
		updatedAt,
	},
	(table) => [
		uniqueIndex("capital_withdrawals_source_log_idx")
			.on(table.sourceLogId)
			.where(sql`${table.sourceLogId} IS NOT NULL`),
		uniqueIndex("capital_withdrawals_reference_idx")
			.on(table.referenceCode)
			.where(sql`${table.referenceCode} IS NOT NULL`),
		index("capital_withdrawals_book_status_idx").on(table.book, table.status),
		index("capital_withdrawals_investment_idx").on(table.investmentId),
		index("capital_withdrawals_investor_idx").on(table.investorId),
		check(
			"capital_withdrawal_requests_status_check",
			sql`${table.status} IN ('requested', 'quoted', 'approved', 'queued_liquidity', 'paid', 'rejected', 'cancelled')`,
		),
	],
);

export type CapitalWithdrawalRequestRow =
	typeof capitalWithdrawalRequests.$inferSelect;
export type NewCapitalWithdrawalRequestRow =
	typeof capitalWithdrawalRequests.$inferInsert;

/**
 * A priced withdrawal, locked for a short window. The request endpoint copies
 * these exact amounts (and consumes the row) instead of re-quoting against a
 * moving NAV. Expired or consumed rows are never executable.
 */
export const capitalWithdrawalQuotes = pgTable(
	"capital_withdrawal_quotes",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		investmentId: text("investment_id")
			.references(() => capitalInvestments.id, { onDelete: "restrict" })
			.notNull(),
		investorId: text("investor_id")
			.references(() => capitalInvestors.id, { onDelete: "restrict" })
			.notNull(),
		requestedAmount: money("requested_amount").notNull(),
		unitsToRedeem: unit("units_to_redeem").notNull(),
		grossValue: money("gross_value").notNull(),
		principalBasis: money("principal_basis").notNull(),
		profitAmount: money("profit_amount").default("0").notNull(),
		lossAmount: money("loss_amount").default("0").notNull(),
		performanceFee: money("performance_fee").default("0").notNull(),
		exitFee: money("exit_fee").default("0").notNull(),
		roundingAmount: money("rounding_amount").default("0").notNull(),
		netAmount: money("net_amount").notNull(),
		liquidityWarning: text("liquidity_warning"),
		validUntil: timestamp("valid_until", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
		createdAt,
	},
	(table) => [
		index("capital_withdrawal_quotes_investment_idx").on(table.investmentId),
		index("capital_withdrawal_quotes_book_idx").on(table.book),
		index("capital_withdrawal_quotes_investor_idx").on(table.investorId),
	],
);

export type CapitalWithdrawalQuoteRow =
	typeof capitalWithdrawalQuotes.$inferSelect;
export type NewCapitalWithdrawalQuoteRow =
	typeof capitalWithdrawalQuotes.$inferInsert;

export const capitalPaymentIntents = pgTable(
	"capital_payment_intents",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		/** `deposit`, `payout`, or `withdrawal`. */
		kind: text("kind").notNull(),
		status: text("status").default("pending").notNull(),
		investorId: text("investor_id").references(() => capitalInvestors.id, {
			onDelete: "restrict",
		}),
		investmentId: text("investment_id").references(
			() => capitalInvestments.id,
			{ onDelete: "restrict" },
		),
		/** Deprecated: deposits inherit the investor's current cadence. */
		frequency: text("frequency"),
		/** Deprecated: deposits inherit the investor's current payout mode. */
		payoutMode: text("payout_mode").default("cash").notNull(),
		/** Payout obligation ids this intent settles, when kind = payout. */
		payoutIds: jsonb("payout_ids").$type<string[]>().default([]).notNull(),
		counterpartyTornId: integer("counterparty_torn_id"),
		expectedAmount: money("expected_amount").notNull(),
		matchedAmount: money("matched_amount"),
		tolerancePct: doublePrecision("tolerance_pct").default(1).notNull(),
		referenceCode: text("reference_code").notNull(),
		expiresAt: timestamp("expires_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		matchedLogId: text("matched_log_id"),
		discordChannelId: text("discord_channel_id"),
		discordMessageId: text("discord_message_id"),
		note: text("note"),
		createdBy: text("created_by"),
		createdAt,
		updatedAt,
	},
	(table) => [
		uniqueIndex("capital_payment_intents_book_reference_idx").on(
			table.book,
			table.referenceCode,
		),
		uniqueIndex("capital_payment_intents_matched_log_idx")
			.on(table.matchedLogId)
			.where(sql`${table.matchedLogId} IS NOT NULL`),
		index("capital_payment_intents_book_status_idx").on(
			table.book,
			table.status,
		),
		index("capital_payment_intents_counterparty_idx").on(
			table.counterpartyTornId,
		),
		index("capital_payment_intents_investor_idx").on(table.investorId),
		index("capital_payment_intents_investment_idx").on(table.investmentId),
		check(
			"capital_payment_intents_kind_check",
			sql`${table.kind} IN ('deposit', 'payout', 'withdrawal')`,
		),
		check(
			"capital_payment_intents_status_check",
			sql`${table.status} IN ('pending', 'matched', 'paid', 'ignored', 'expired', 'variance')`,
		),
		check(
			"capital_payment_intents_frequency_check",
			sql`${table.frequency} IN ('daily', 'weekly', 'monthly')`,
		),
		check(
			"capital_payment_intents_payout_mode_check",
			sql`${table.payoutMode} IN ('cash', 'reinvest')`,
		),
	],
);

export type CapitalPaymentIntentRow = typeof capitalPaymentIntents.$inferSelect;
export type NewCapitalPaymentIntentRow =
	typeof capitalPaymentIntents.$inferInsert;

export const capitalNavSnapshots = pgTable(
	"capital_nav_snapshots",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		capturedAt: timestamp("captured_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		granularity: text("granularity").notNull(),
		cash: money("cash").notNull(),
		positionsValue: money("positions_value").notNull(),
		totalValue: money("total_value").notNull(),
		unitsOutstanding: unit("units_outstanding").notNull(),
		navPerUnit: money("nav_per_unit").notNull(),
		investedCapital: money("invested_capital").notNull(),
		cumulativePayouts: money("cumulative_payouts").notNull(),
		cumulativeFees: money("cumulative_fees").notNull(),
		investorCount: integer("investor_count").default(0).notNull(),
		returnPct: doublePrecision("return_pct"),
		createdAt,
	},
	(table) => [
		uniqueIndex("capital_nav_snapshots_book_granularity_time_idx").on(
			table.book,
			table.granularity,
			table.capturedAt,
		),
		index("capital_nav_snapshots_book_time_idx").on(
			table.book,
			table.capturedAt,
		),
		check(
			"capital_nav_snapshots_granularity_check",
			sql`${table.granularity} IN ('minute', 'hourly', 'daily')`,
		),
	],
);

export type CapitalNavSnapshotRow = typeof capitalNavSnapshots.$inferSelect;
export type NewCapitalNavSnapshotRow = typeof capitalNavSnapshots.$inferInsert;

export const capitalMarketLatest = pgTable("capital_market_latest", {
	stockId: integer("stock_id").primaryKey(),
	price: price("price").notNull(),
	cap: money("cap").default("0").notNull(),
	shares: bigint("shares", { mode: "number" }).default(0).notNull(),
	investors: integer("investors").default(0).notNull(),
	/** Torn's `chart.performance` object from the last detail fetch. */
	performance: jsonb("performance")
		.$type<Record<string, unknown>>()
		.default({})
		.notNull(),
	detailUpdatedAt: timestamp("detail_updated_at", {
		withTimezone: true,
		mode: "date",
	}),
	updatedAt,
});

export type CapitalMarketLatestRow = typeof capitalMarketLatest.$inferSelect;
export type NewCapitalMarketLatestRow = typeof capitalMarketLatest.$inferInsert;

export const capitalMlModels = pgTable(
	"capital_ml_models",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		version: text("version").notNull(),
		/** e.g. `meta_label_logistic`. */
		kind: text("kind").notNull(),
		featureSpec: jsonb("feature_spec").$type<string[]>().notNull(),
		/** Weights, standardisation and label definition. */
		artifact: jsonb("artifact").$type<Record<string, unknown>>().notNull(),
		metrics: jsonb("metrics")
			.$type<Record<string, unknown>>()
			.default({})
			.notNull(),
		dataStart: timestamp("data_start", { withTimezone: true, mode: "date" }),
		dataEnd: timestamp("data_end", { withTimezone: true, mode: "date" }),
		trainedAt: timestamp("trained_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
		active: boolean("active").default(false).notNull(),
		notes: text("notes"),
		createdAt,
		updatedAt,
	},
	(table) => [index("capital_ml_models_active_idx").on(table.active)],
);

export type CapitalMlModelRow = typeof capitalMlModels.$inferSelect;
export type NewCapitalMlModelRow = typeof capitalMlModels.$inferInsert;

/**
 * One immutable training run. Kept separate from `capital_ml_models` so a
 * shadow model's full evaluation (folds, baselines, uncertainty, gates) can be
 * reproduced without re-running the trainer.
 */
export const capitalMlRuns = pgTable(
	"capital_ml_runs",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		createdAt,
		featureSpecHash: text("feature_spec_hash").notNull(),
		featureSpec: jsonb("feature_spec").$type<string[]>().notNull(),
		labelSpec: text("label_spec").notNull(),
		dataStart: timestamp("data_start", { withTimezone: true, mode: "date" }),
		dataEnd: timestamp("data_end", { withTimezone: true, mode: "date" }),
		rows: integer("rows").notNull(),
		/** Fold boundaries, embargo and per-fold sizes. */
		folds: jsonb("folds").$type<Record<string, unknown>>().notNull(),
		/** l2 grid, fold count, embargo, holdout fraction. */
		hyperparameters: jsonb("hyperparameters")
			.$type<Record<string, unknown>>()
			.notNull(),
		gates: jsonb("gates").$type<Record<string, unknown>>().notNull(),
		metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull(),
		baselines: jsonb("baselines").$type<Record<string, unknown>>().notNull(),
		uncertainty: jsonb("uncertainty")
			.$type<Record<string, unknown>>()
			.notNull(),
		modelId: text("model_id").references(() => capitalMlModels.id, {
			onDelete: "set null",
		}),
		activated: boolean("activated").default(false).notNull(),
		notes: text("notes"),
	},
	(table) => [
		index("capital_ml_runs_created_idx").on(table.createdAt),
		index("capital_ml_runs_model_idx").on(table.modelId),
	],
);

export type CapitalMlRunRow = typeof capitalMlRuns.$inferSelect;
export type NewCapitalMlRunRow = typeof capitalMlRuns.$inferInsert;

/** Hourly health snapshot for the ML kill switch, per book. */
export const capitalMlHealth = pgTable(
	"capital_ml_health",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		createdAt,
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		modelId: text("model_id").references(() => capitalMlModels.id, {
			onDelete: "set null",
		}),
		windowDays: integer("window_days").notNull(),
		evaluatedCount: integer("evaluated_count").notNull(),
		ic: doublePrecision("ic"),
		hitRate: doublePrecision("hit_rate"),
		calibrationError: doublePrecision("calibration_error"),
		drawdownPct: doublePrecision("drawdown_pct"),
		trainingBaseRate: doublePrecision("training_base_rate"),
		liveVsBacktestPct: doublePrecision("live_vs_backtest_pct"),
		breached: boolean("breached").default(false).notNull(),
		reasons: jsonb("reasons").$type<string[]>().default([]).notNull(),
		action: text("action").default("none").notNull(),
	},
	(table) => [
		index("capital_ml_health_book_created_idx").on(table.book, table.createdAt),
		index("capital_ml_health_model_idx").on(table.modelId),
		check(
			"capital_ml_health_action_check",
			sql`${table.action} IN ('none', 'disabled')`,
		),
	],
);

export type CapitalMlHealthRow = typeof capitalMlHealth.$inferSelect;
export type NewCapitalMlHealthRow = typeof capitalMlHealth.$inferInsert;

/**
 * One immutable quarterly (or boot-catch-up) re-estimation of the
 * deterministic reversal alpha. Stores both the incumbent's two-window result
 * and the full pre-registered candidate grid, so every applied config change
 * (or the decision to leave it alone) is auditable/reproducible.
 */
export const capitalRuleReestimates = pgTable(
	"capital_rule_reestimates",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		createdAt,
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		/** Newest daily candle the estimate was computed on. */
		asOf: timestamp("as_of", { withTimezone: true, mode: "date" }).notNull(),
		/** `applied` | `held` | `insufficient_data`. */
		decision: text("decision").notNull(),
		applied: boolean("applied").default(false).notNull(),
		/** The winning candidate's label/patch, when one passed the gates. */
		winner: jsonb("winner").$type<Record<string, unknown> | null>(),
		patch: jsonb("patch").$type<Record<string, unknown> | null>(),
		incumbent: jsonb("incumbent").$type<Record<string, unknown>>().notNull(),
		candidates: jsonb("candidates")
			.$type<Record<string, unknown>[]>()
			.default([])
			.notNull(),
		decayed: boolean("decayed").default(false).notNull(),
		reasons: jsonb("reasons").$type<string[]>().default([]).notNull(),
	},
	(table) => [
		index("capital_rule_reestimates_book_created_idx").on(
			table.book,
			table.createdAt,
		),
		check(
			"capital_rule_reestimates_decision_check",
			sql`${table.decision} IN ('applied', 'held', 'insufficient_data')`,
		),
	],
);

export type CapitalRuleReestimateRow =
	typeof capitalRuleReestimates.$inferSelect;
export type NewCapitalRuleReestimateRow =
	typeof capitalRuleReestimates.$inferInsert;

export const capitalMlPredictions = pgTable(
	"capital_ml_predictions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		stockId: integer("stock_id").notNull(),
		modelId: text("model_id").references(() => capitalMlModels.id, {
			onDelete: "set null",
		}),
		horizonDays: integer("horizon_days").notNull(),
		/** Execution price at prediction time; the outcome is measured from it. */
		entryPrice: doublePrecision("entry_price"),
		probability: doublePrecision("probability").notNull(),
		ruleScore: doublePrecision("rule_score"),
		eligible: boolean("eligible").default(false).notNull(),
		/** The feature vector as named values, for post-hoc analysis. */
		features: jsonb("features").$type<Record<string, number>>(),
		createdAt,
		evaluatedAt: timestamp("evaluated_at", {
			withTimezone: true,
			mode: "date",
		}),
		realizedReturnPct: doublePrecision("realized_return_pct"),
		/** 1 target hit first, 0 stop hit first, -1 timeout, null pending. */
		barrierHit: integer("barrier_hit"),
	},
	(table) => [
		index("capital_ml_predictions_book_created_idx").on(
			table.book,
			table.createdAt,
		),
		index("capital_ml_predictions_pending_idx").on(table.evaluatedAt),
		index("capital_ml_predictions_model_idx").on(table.modelId),
	],
);

export type CapitalMlPredictionRow = typeof capitalMlPredictions.$inferSelect;
export type NewCapitalMlPredictionRow =
	typeof capitalMlPredictions.$inferInsert;

export const capitalMarketCandles = pgTable(
	"capital_market_candles",
	{
		stockId: integer("stock_id").notNull(),
		intervalMinutes: integer("interval_minutes").notNull(),
		bucketStart: timestamp("bucket_start", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		open: price("open").notNull(),
		high: price("high").notNull(),
		low: price("low").notNull(),
		close: price("close").notNull(),
		shares: bigint("shares", { mode: "number" }),
		investors: integer("investors"),
		samples: integer("samples").default(1).notNull(),
		updatedAt,
	},
	(table) => [
		primaryKey({
			name: "capital_market_candles_pkey",
			columns: [table.stockId, table.intervalMinutes, table.bucketStart],
		}),
		// Every query on this table filters interval_minutes (often with a
		// bucket_start window and no stock id), so a bucket_start-only index is
		// redundant once this one exists: with it, loadCandleMap() read every
		// interval in the window (measured ~420k rows/scan, 70B tuple reads)
		// instead of a tight range scan.
		index("capital_candles_interval_bucket_idx").on(
			table.intervalMinutes,
			table.bucketStart,
		),
		check(
			"capital_market_candles_interval_check",
			sql`${table.intervalMinutes} IN (1, 5, 60, 1440)`,
		),
	],
);

export type CapitalMarketCandleRow = typeof capitalMarketCandles.$inferSelect;
export type NewCapitalMarketCandleRow =
	typeof capitalMarketCandles.$inferInsert;

export const capitalReconciliationIssues = pgTable(
	"capital_reconciliation_issues",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		kind: text("kind").notNull(),
		status: text("status").default("open").notNull(),
		stockId: integer("stock_id"),
		investorId: text("investor_id").references(() => capitalInvestors.id, {
			onDelete: "restrict",
		}),
		title: text("title").notNull(),
		detail: text("detail").default("").notNull(),
		amount: money("amount"),
		details: jsonb("details")
			.$type<Record<string, unknown>>()
			.default({})
			.notNull(),
		discordChannelId: text("discord_channel_id"),
		discordMessageId: text("discord_message_id"),
		detectedAt: timestamp("detected_at", {
			withTimezone: true,
			mode: "date",
		})
			.defaultNow()
			.notNull(),
		resolvedAt: timestamp("resolved_at", {
			withTimezone: true,
			mode: "date",
		}),
		resolvedBy: text("resolved_by"),
		resolutionNote: text("resolution_note"),
		createdAt,
		updatedAt,
	},
	(table) => [
		index("capital_issues_book_status_idx").on(table.book, table.status),
		index("capital_issues_book_kind_idx").on(table.book, table.kind),
		index("capital_issues_stock_idx").on(table.book, table.stockId),
		index("capital_issues_investor_idx").on(table.investorId),
		check(
			"capital_issues_details_is_object",
			sql`jsonb_typeof(${table.details}) = 'object'`,
		),
		check(
			"capital_issues_kind_check",
			sql`${table.kind} IN ('unmatched_buy', 'unmatched_sell', 'share_shortfall', 'cash_overdraft', 'unmatched_deposit', 'unmatched_payout', 'payment_variance', 'withdrawal_liquidity', 'unfunded_payout')`,
		),
		check(
			"capital_issues_status_check",
			sql`${table.status} IN ('open', 'resolved', 'ignored')`,
		),
	],
);

export type CapitalReconciliationIssueRow =
	typeof capitalReconciliationIssues.$inferSelect;
export type NewCapitalReconciliationIssueRow =
	typeof capitalReconciliationIssues.$inferInsert;

export const capitalAccess = pgTable(
	"capital_access",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		tornId: integer("torn_id"),
		discordId: text("discord_id"),
		role: text("role").default("viewer").notNull(),
		investorId: text("investor_id").references(() => capitalInvestors.id, {
			onDelete: "restrict",
		}),
		note: text("note"),
		createdBy: text("created_by"),
		createdAt,
	},
	(table) => [
		uniqueIndex("capital_access_book_torn_idx")
			.on(table.book, table.tornId)
			.where(sql`${table.tornId} IS NOT NULL`),
		uniqueIndex("capital_access_book_discord_idx")
			.on(table.book, table.discordId)
			.where(sql`${table.discordId} IS NOT NULL`),
		index("capital_access_book_role_idx").on(table.book, table.role),
		index("capital_access_investor_idx").on(table.investorId),
		check(
			"capital_access_role_check",
			sql`${table.role} IN ('admin', 'investor', 'viewer')`,
		),
	],
);

export type CapitalAccessRow = typeof capitalAccess.$inferSelect;
export type NewCapitalAccessRow = typeof capitalAccess.$inferInsert;

export const capitalAuditLog = pgTable(
	"capital_audit_log",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		book: text("book")
			.references(() => capitalBooks.book, { onDelete: "restrict" })
			.notNull(),
		actorDiscordId: text("actor_discord_id"),
		action: text("action").notNull(),
		entityType: text("entity_type").notNull(),
		entityId: text("entity_id").notNull(),
		before: jsonb("before").$type<Record<string, unknown> | null>(),
		after: jsonb("after").$type<Record<string, unknown> | null>(),
		note: text("note"),
		createdAt,
	},
	(table) => [
		index("capital_audit_book_time_idx").on(table.book, table.createdAt),
		index("capital_audit_entity_idx").on(table.entityType, table.entityId),
	],
);

export type CapitalAuditLogRow = typeof capitalAuditLog.$inferSelect;
export type NewCapitalAuditLogRow = typeof capitalAuditLog.$inferInsert;
