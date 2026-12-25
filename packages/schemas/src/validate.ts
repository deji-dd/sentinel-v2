/**
 * Runtime guards for queue payloads.
 *
 * The payload types in this package are compile-time only: everything that
 * crosses a BullMQ boundary arrives as untyped JSON, and consumers were
 * string-casting `job.data.payload` straight into handlers. These guards
 * are the boundary check — each consumer validates with the guard beside
 * the type it casts to, and malformed payloads (producer bugs, version
 * skew between services) fail loudly as failed jobs instead of flowing
 * into distributors as plausible-looking garbage.
 *
 * Depth is deliberate: required fields are type-checked, batch items are
 * checked with their own guards, and optional fields are checked when
 * present. Unknown extra fields are ignored (forward compatibility).
 *
 * Every guard below is a valibot schema consumed via `safeParse`, with enum
 * vocabularies single-sourced as const arrays in the owning modules
 * (`CAPITAL_ALERT_KINDS`, `VERIFICATION_TRIGGERS`, `DIBS_STATUSES`, ...) so
 * the schema, the exported type, and the guard cannot drift apart. The
 * exported `isX(value): value is T` signatures are unchanged, and each
 * schema mirrors the acceptance of the hand guard it replaced — including
 * its null quirks (documented where the inferred output is therefore wider
 * than the payload type and no equality assert is made). Where a schema's
 * inferred output must equal the exported type exactly, an `AssertEqual`
 * below fails `bun check` if the two drift.
 */

import * as v from "valibot";

import {
	CAPITAL_ALERT_KINDS,
	CAPITAL_BOOKS,
	CAPITAL_PERSONAL_ALERT_KINDS,
	type CapitalAlertPayload,
	type CapitalAlertReplacePayload,
	type CapitalPersonalAlertPayload,
} from "./capital";
import type { SubversiveChainAlertPayload } from "./chain-alerts";
import { DIBS_STATUSES, type DibsRecord, type DibsRequest } from "./dibs";
import {
	type BulkVerificationJobPayload,
	type BulkVerificationProgressData,
	type GuildMemberVerificationInput,
	type MemberVerificationAction,
	type SubversiveRecruitmentAlertPayload,
	type SubversiveStockAlertsPayload,
	type UserShopliftingAlertsPayload,
	type UserStockAlertsPayload,
	VERIFICATION_TRIGGERS,
	type VerificationRequest,
	type VerificationResponse,
} from "./events";
import {
	MERC_TARGET_ALERT_MODES,
	MERC_TARGET_ALERT_STRICKEN_MODES,
	type MercClaimTargetPayload,
	type MercReleaseTargetPayload,
	type MercTargetAlertData,
	type MercTargetMessageRecordedPayload,
	type PostMercTargetAlertPayload,
	type RevivableMemberPayload,
	type UpdateMercRevivablesListPayload,
	type UpdateMercTargetAlertPayload,
} from "./merc";
import type { CurrentWarInfo, RankedWarOpponent } from "./ranked-war";
import {
	type RwDisplaysUpdate,
	type RwFriendlyUpdate,
	type RwTravelingUpdate,
} from "./rw-displays";
import {
	USER_SHOPLIFTING_ALERT_CONDITIONS,
	type UserShopliftingAlertEvent,
} from "./shoplifting-alerts";
import {
	STOCK_ALERT_RANGES,
	type StockAlertEvent,
	USER_STOCK_ALERT_CONDITIONS,
	type UserStockAlertEvent,
} from "./stock-alerts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
	return typeof value === "string";
}

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

export function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

// ─── Valibot primitives ──────────────────────────────────────────────────────
// Schema counterparts of the predicates above, for the converted guards.
// `finiteNumberSchema` rejects NaN/Infinity exactly as `isFiniteNumber`;
// `nonEmptyStringSchema` is `length > 0` exactly as `isNonEmptyString`.

const finiteNumberSchema = v.pipe(v.number(), v.finite());
const nonEmptyStringSchema = v.pipe(v.string(), v.minLength(1));
const stringArraySchema = v.array(v.string());
/** Absent, null, or a finite number (producers emit null for "no figure"). */
const optionalNullableFiniteNumberSchema = v.optional(
	v.nullable(finiteNumberSchema),
);
/** Absent, null, or a string. */
const optionalNullableStringSchema = v.optional(v.nullable(v.string()));
const stringOrNullSchema = v.nullable(v.string());
/**
 * Any non-array object, as a schema. `v.record`/`v.object` alone are not
 * used where the hand guards required `isRecord` (arrays rejected): valibot's
 * record accepts arrays as `{}`, so reuse the predicate verbatim.
 */
const recordSchema = v.pipe(
	v.unknown(),
	v.check((value): value is Record<string, unknown> => isRecord(value)),
);

/** Compile-time equality: fails `bun check` if a schema drifts from its type. */
type AssertEqual<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;

// ─── Capital alerts ──────────────────────────────────────────────────────────

const capitalAlertFieldSchema = v.object({
	name: v.string(),
	value: v.string(),
	inline: v.optional(v.boolean()),
});

/**
 * Trade context. The hand guard only checked `side`/`exitPrice`/`filled`;
 * the schema also checks the optional figures when present, matching the
 * depth the file header promises for optional fields.
 */
const capitalTradeContextSchema = v.object({
	side: v.picklist(["buy", "sell"]),
	entryPrice: optionalNullableFiniteNumberSchema,
	exitPrice: finiteNumberSchema,
	stopPrice: optionalNullableFiniteNumberSchema,
	targetPrice: optionalNullableFiniteNumberSchema,
	filled: v.boolean(),
	entryAt: optionalNullableStringSchema,
	exitAt: optionalNullableStringSchema,
	score: optionalNullableFiniteNumberSchema,
	zscore20: optionalNullableFiniteNumberSchema,
	sma20: optionalNullableFiniteNumberSchema,
	sd20: optionalNullableFiniteNumberSchema,
	rsi14: optionalNullableFiniteNumberSchema,
	sharesChange7Pct: optionalNullableFiniteNumberSchema,
	drawdown30Pct: optionalNullableFiniteNumberSchema,
	rMultiple: optionalNullableFiniteNumberSchema,
	salePnl: optionalNullableStringSchema,
	totalPnl: optionalNullableStringSchema,
	totalPnlPct: optionalNullableFiniteNumberSchema,
	heldDays: optionalNullableFiniteNumberSchema,
	exitReason: optionalNullableStringSchema,
});

const capitalAlertChartContextSchema = v.object({
	title: v.string(),
	subtitle: v.optional(v.string()),
	points: v.array(
		v.object({
			capturedAtIso: v.string(),
			navPerUnit: finiteNumberSchema,
		}),
	),
	eventAtIso: optionalNullableStringSchema,
	reference: v.optional(
		v.nullable(v.object({ value: finiteNumberSchema, label: v.string() })),
	),
	referenceAtIso: optionalNullableStringSchema,
});

const capitalMonthlyReportTradeSchema = v.object({
	stockId: finiteNumberSchema,
	acronym: v.string(),
	name: v.string(),
	openedAtIso: v.string(),
	closedAtIso: v.string(),
	holdingDays: finiteNumberSchema,
	realizedPct: optionalNullableFiniteNumberSchema,
});

const capitalMonthlyReportSchema = v.object({
	monthKey: v.string(),
	monthLabel: v.string(),
	periodStartIso: v.string(),
	periodEndIso: v.string(),
	generatedAtIso: v.string(),
	unitPriceOpen: v.string(),
	unitPriceClose: v.string(),
	monthReturnPct: optionalNullableFiniteNumberSchema,
	openingFromPar: v.boolean(),
	bestDayPct: optionalNullableFiniteNumberSchema,
	worstDayPct: optionalNullableFiniteNumberSchema,
	positiveDays: finiteNumberSchema,
	observedDays: finiteNumberSchema,
	monthMaxDrawdownPct: optionalNullableFiniteNumberSchema,
	series: v.array(
		v.object({
			capturedAtIso: v.string(),
			navPerUnit: finiteNumberSchema,
		}),
	),
	closedTradeCount: finiteNumberSchema,
	winRatePct: optionalNullableFiniteNumberSchema,
	averageClosedPct: optionalNullableFiniteNumberSchema,
	averageHoldingDays: optionalNullableFiniteNumberSchema,
	closedTrades: v.array(capitalMonthlyReportTradeSchema),
	sinceInception: v.object({
		unitPrice: v.string(),
		returnPct: optionalNullableFiniteNumberSchema,
		days: finiteNumberSchema,
		cagrPct: optionalNullableFiniteNumberSchema,
		maxDrawdownPct: optionalNullableFiniteNumberSchema,
		sharpe: optionalNullableFiniteNumberSchema,
		calmar: optionalNullableFiniteNumberSchema,
	}),
	monthlyHistory: v.array(
		v.object({
			monthKey: v.string(),
			label: v.string(),
			returnPct: optionalNullableFiniteNumberSchema,
		}),
	),
	feeSchedule: v.array(
		v.object({ label: v.string(), feeBps: finiteNumberSchema }),
	),
	withdrawalPerformanceFeeBps: finiteNumberSchema,
	exitFeeBps: finiteNumberSchema,
	investorCount: optionalNullableFiniteNumberSchema,
});

export const capitalAlertPayloadSchema = v.object({
	kind: v.picklist(CAPITAL_ALERT_KINDS),
	book: v.picklist(CAPITAL_BOOKS),
	stockId: optionalNullableFiniteNumberSchema,
	title: v.string(),
	body: v.string(),
	fields: v.optional(v.array(capitalAlertFieldSchema)),
	link: v.optional(v.string()),
	decision: v.optional(
		v.object({
			type: v.picklist(["unmatched_buy", "payment"]),
			id: v.string(),
			actions: stringArraySchema,
		}),
	),
	trade: v.optional(capitalTradeContextSchema),
	chart: v.optional(capitalAlertChartContextSchema),
	monthlyReport: v.optional(capitalMonthlyReportSchema),
	orderId: optionalNullableStringSchema,
});

// The schema is the single source for the payload type: if either drifts,
// typechecking fails here instead of at some distant consumer.
type _CapitalAlertPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof capitalAlertPayloadSchema>,
	CapitalAlertPayload
>;

export function isCapitalAlertPayload(
	value: unknown,
): value is CapitalAlertPayload {
	return v.safeParse(capitalAlertPayloadSchema, value).success;
}

export const capitalAlertReplacePayloadSchema = v.object({
	channelId: optionalNullableStringSchema,
	messageId: optionalNullableStringSchema,
	alert: capitalAlertPayloadSchema,
});

type _CapitalAlertReplacePayloadMatchesType = AssertEqual<
	v.InferOutput<typeof capitalAlertReplacePayloadSchema>,
	CapitalAlertReplacePayload
>;

export function isCapitalAlertReplacePayload(
	value: unknown,
): value is CapitalAlertReplacePayload {
	return v.safeParse(capitalAlertReplacePayloadSchema, value).success;
}

export const capitalPersonalAlertPayloadSchema = v.object({
	recipientDiscordId: nonEmptyStringSchema,
	investorId: v.optional(nonEmptyStringSchema),
	investorName: v.optional(v.string()),
	recipientName: v.optional(v.string()),
	book: v.picklist(CAPITAL_BOOKS),
	kind: v.picklist(CAPITAL_PERSONAL_ALERT_KINDS),
	title: v.string(),
	body: v.string(),
	link: v.string(),
	fields: v.optional(v.array(capitalAlertFieldSchema)),
});

type _CapitalPersonalAlertPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof capitalPersonalAlertPayloadSchema>,
	CapitalPersonalAlertPayload
>;

export function isCapitalPersonalAlertPayload(
	value: unknown,
): value is CapitalPersonalAlertPayload {
	return v.safeParse(capitalPersonalAlertPayloadSchema, value).success;
}

// ─── Chain alerts ────────────────────────────────────────────────────────────

const subversiveChainAlertTargetSchema = v.object({
	id: finiteNumberSchema,
	name: v.string(),
	level: finiteNumberSchema,
	estimatedBs: finiteNumberSchema,
});

export const subversiveChainAlertPayloadSchema = v.object({
	factionId: finiteNumberSchema,
	factionName: v.string(),
	channelId: nonEmptyStringSchema,
	warningRoleId: stringOrNullSchema,
	chainCurrent: finiteNumberSchema,
	chainMax: finiteNumberSchema,
	timeoutSeconds: finiteNumberSchema,
	modifier: finiteNumberSchema,
	warningNumber: finiteNumberSchema,
	targets: v.array(subversiveChainAlertTargetSchema),
});

type _SubversiveChainAlertPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof subversiveChainAlertPayloadSchema>,
	SubversiveChainAlertPayload
>;

export function isSubversiveChainAlertPayload(
	value: unknown,
): value is SubversiveChainAlertPayload {
	return v.safeParse(subversiveChainAlertPayloadSchema, value).success;
}

// ─── Stock / shoplifting alerts ──────────────────────────────────────────────

const stockAlertRangeContextSchema = v.object({
	range: v.picklist(STOCK_ALERT_RANGES),
	label: v.string(),
	high: finiteNumberSchema,
	low: finiteNumberSchema,
});

/**
 * The optional figures accept null exactly as the hand guard's
 * `optionalFiniteNumber` did (producers emit null for "no figure"), so the
 * inferred output is wider than `StockAlertEvent` — no equality assert.
 */
const stockAlertEventSchema = v.object({
	type: v.picklist(["change", "high", "low", "flow"]),
	alertKey: v.string(),
	stockId: finiteNumberSchema,
	name: v.string(),
	acronym: v.string(),
	price: finiteNumberSchema,
	windowLabel: v.string(),
	range: v.optional(v.picklist(STOCK_ALERT_RANGES)),
	changePct: optionalNullableFiniteNumberSchema,
	referencePrice: optionalNullableFiniteNumberSchema,
	referenceAt: optionalNullableFiniteNumberSchema,
	thresholdPct: optionalNullableFiniteNumberSchema,
	extreme: optionalNullableFiniteNumberSchema,
	previousExtreme: optionalNullableFiniteNumberSchema,
	flowShares: optionalNullableFiniteNumberSchema,
	flowPct: optionalNullableFiniteNumberSchema,
	outstandingShares: optionalNullableFiniteNumberSchema,
	flowThresholdPct: optionalNullableFiniteNumberSchema,
	flowThresholdShares: optionalNullableFiniteNumberSchema,
	context: v.object({
		ranges: v.array(stockAlertRangeContextSchema),
	}),
});

export function isStockAlertEvent(value: unknown): value is StockAlertEvent {
	return v.safeParse(stockAlertEventSchema, value).success;
}

export const subversiveStockAlertsPayloadSchema = v.object({
	notificationChannelId: nonEmptyStringSchema,
	alerts: v.array(stockAlertEventSchema),
});

export function isSubversiveStockAlertsPayload(
	value: unknown,
): value is SubversiveStockAlertsPayload {
	return v.safeParse(subversiveStockAlertsPayloadSchema, value).success;
}

export const userStockAlertEventSchema = v.object({
	subscriptionId: nonEmptyStringSchema,
	discordUserId: nonEmptyStringSchema,
	condition: v.picklist(USER_STOCK_ALERT_CONDITIONS),
	description: v.string(),
	event: stockAlertEventSchema,
});

export function isUserStockAlertEvent(
	value: unknown,
): value is UserStockAlertEvent {
	return v.safeParse(userStockAlertEventSchema, value).success;
}

export const userStockAlertsPayloadSchema = v.object({
	alerts: v.array(userStockAlertEventSchema),
});

export function isUserStockAlertsPayload(
	value: unknown,
): value is UserStockAlertsPayload {
	return v.safeParse(userStockAlertsPayloadSchema, value).success;
}

const shopliftingSecurityStatusSchema = v.object({
	title: v.string(),
	disabled: v.boolean(),
});

export const userShopliftingAlertEventSchema = v.object({
	subscriptionId: nonEmptyStringSchema,
	discordUserId: nonEmptyStringSchema,
	condition: v.picklist(USER_SHOPLIFTING_ALERT_CONDITIONS),
	transition: v.picklist(["down", "up"]),
	description: v.string(),
	shopId: finiteNumberSchema,
	shopName: v.string(),
	statuses: v.array(shopliftingSecurityStatusSchema),
});

type _UserShopliftingAlertEventMatchesType = AssertEqual<
	v.InferOutput<typeof userShopliftingAlertEventSchema>,
	UserShopliftingAlertEvent
>;

export function isUserShopliftingAlertEvent(
	value: unknown,
): value is UserShopliftingAlertEvent {
	return v.safeParse(userShopliftingAlertEventSchema, value).success;
}

export const userShopliftingAlertsPayloadSchema = v.object({
	alerts: v.array(userShopliftingAlertEventSchema),
});

type _UserShopliftingAlertsPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof userShopliftingAlertsPayloadSchema>,
	UserShopliftingAlertsPayload
>;

export function isUserShopliftingAlertsPayload(
	value: unknown,
): value is UserShopliftingAlertsPayload {
	return v.safeParse(userShopliftingAlertsPayloadSchema, value).success;
}

// ─── Recruitment alert ───────────────────────────────────────────────────────

export const subversiveRecruitmentAlertPayloadSchema = v.object({
	candidateId: nonEmptyStringSchema,
	playerId: finiteNumberSchema,
	playerName: v.string(),
	playerLevel: finiteNumberSchema,
	factionId: finiteNumberSchema,
	factionName: v.string(),
	warId: finiteNumberSchema,
	attacks: finiteNumberSchema,
	factionTotalAttacks: finiteNumberSchema,
	attackPercentage: finiteNumberSchema,
	score: finiteNumberSchema,
	bsEstimate: v.nullable(finiteNumberSchema),
	fairFight: v.nullable(finiteNumberSchema),
	daysInFaction: optionalNullableFiniteNumberSchema,
	factionRole: optionalNullableStringSchema,
	notificationChannelId: nonEmptyStringSchema,
});

type _SubversiveRecruitmentAlertPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof subversiveRecruitmentAlertPayloadSchema>,
	SubversiveRecruitmentAlertPayload
>;

export function isSubversiveRecruitmentAlertPayload(
	value: unknown,
): value is SubversiveRecruitmentAlertPayload {
	return v.safeParse(subversiveRecruitmentAlertPayloadSchema, value).success;
}

// ─── Verification ────────────────────────────────────────────────────────────

export const guildMemberVerificationInputSchema = v.object({
	discordId: nonEmptyStringSchema,
	currentRoleIds: stringArraySchema,
	currentNickname: v.nullable(v.string()),
});

type _GuildMemberVerificationInputMatchesType = AssertEqual<
	v.InferOutput<typeof guildMemberVerificationInputSchema>,
	GuildMemberVerificationInput
>;

export function isGuildMemberVerificationInput(
	value: unknown,
): value is GuildMemberVerificationInput {
	return v.safeParse(guildMemberVerificationInputSchema, value).success;
}

export function isGuildMemberVerificationInputs(
	value: unknown,
): value is GuildMemberVerificationInput[] {
	return Array.isArray(value) && value.every(isGuildMemberVerificationInput);
}

export const verificationRequestSchema = v.object({
	guildId: nonEmptyStringSchema,
	channelId: v.string(),
	discordId: nonEmptyStringSchema,
	currentRoleIds: stringArraySchema,
	currentNickname: v.nullable(v.string()),
	triggeredBy: v.optional(v.picklist(VERIFICATION_TRIGGERS)),
});

type _VerificationRequestMatchesType = AssertEqual<
	v.InferOutput<typeof verificationRequestSchema>,
	VerificationRequest
>;

export function isVerificationRequest(
	value: unknown,
): value is VerificationRequest {
	return v.safeParse(verificationRequestSchema, value).success;
}

/**
 * Mirrors the hand guard exactly, including rejecting `null` networth/attacks
 * even though `ResolvedElimsUser` types them `number | null` — no equality
 * assert. `attacksWon` was never checked and stays unchecked (extra fields
 * are ignored, as everywhere in this file).
 */
const resolvedElimsUserSchema = v.object({
	tornId: finiteNumberSchema,
	tornName: nonEmptyStringSchema,
	competition: v.optional(
		v.nullable(
			v.object({
				name: v.string(),
				score: finiteNumberSchema,
				team: v.string(),
				attacks: finiteNumberSchema,
			}),
		),
	),
	networth: v.optional(finiteNumberSchema),
	attacks: v.optional(finiteNumberSchema),
});

export function isResolvedElimsUser(value: unknown): boolean {
	return v.safeParse(resolvedElimsUserSchema, value).success;
}

const verificationResponseBase = {
	guildId: nonEmptyStringSchema,
	channelId: v.string(),
	discordId: nonEmptyStringSchema,
};

const nullableStringArraySchema = v.nullable(stringArraySchema);

/**
 * Success | failure union. The success variant carries
 * `error: v.optional(v.never())` to preserve the hand guard's branching:
 * a payload with an `error` key is judged on the failure shape alone, so a
 * malformed `error` cannot be rescued by valid success fields (unknown
 * extra fields are otherwise ignored, as everywhere in this file). The
 * `never` makes the schema's inferred output differ from
 * `VerificationResponse` by that one phantom key, so no equality assert
 * is made for this schema.
 */
export const verificationResponseSchema = v.union([
	v.object({
		...verificationResponseBase,
		error: v.object({ message: v.string() }),
	}),
	v.pipe(
		v.object({
			...verificationResponseBase,
			rolesToAdd: nullableStringArraySchema,
			rolesToRemove: nullableStringArraySchema,
			newNickname: v.nullable(v.string()),
			error: v.optional(v.never()),
		}),
		// `optional` quietly accepts an explicit `error: undefined`, but the
		// hand guard's `"error" in value` branch rejected it; the output
		// object only carries the key when the input did, so check that.
		v.check((value) => !("error" in value)),
	),
]);

export function isVerificationResponse(
	value: unknown,
): value is VerificationResponse {
	return v.safeParse(verificationResponseSchema, value).success;
}

/**
 * The `bulk_verification_request` job payload. Replaces the worker
 * handler's field-by-field probe followed by an unchecked cast; notably
 * `requestId` is type-checked when present (the cast let a numeric id
 * through to progress events). `triggeredBy` is the bulk subset
 * (admin/cron/user), not the full `VERIFICATION_TRIGGERS` vocabulary.
 */
export const bulkVerificationJobPayloadSchema = v.object({
	requestId: v.optional(nonEmptyStringSchema),
	guildId: nonEmptyStringSchema,
	triggeredBy: v.optional(v.picklist(["admin", "cron", "user"])),
	members: v.optional(v.array(guildMemberVerificationInputSchema)),
});

type _BulkVerificationJobPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof bulkVerificationJobPayloadSchema>,
	BulkVerificationJobPayload
>;

export function isBulkVerificationJobPayload(
	value: unknown,
): value is BulkVerificationJobPayload {
	return v.safeParse(bulkVerificationJobPayloadSchema, value).success;
}

const memberVerificationActionSchema = v.object({
	discordId: nonEmptyStringSchema,
	rolesToAdd: nullableStringArraySchema,
	rolesToRemove: nullableStringArraySchema,
	newNickname: stringOrNullSchema,
});

type _MemberVerificationActionMatchesType = AssertEqual<
	v.InferOutput<typeof memberVerificationActionSchema>,
	MemberVerificationAction
>;

export const bulkVerificationProgressDataSchema = v.object({
	guildId: nonEmptyStringSchema,
	processed: finiteNumberSchema,
	total: finiteNumberSchema,
	updated: finiteNumberSchema,
	errors: finiteNumberSchema,
	status: v.picklist(["running", "completed", "failed"]),
	message: v.optional(v.string()),
	actions: v.optional(v.array(memberVerificationActionSchema)),
});

type _BulkVerificationProgressDataMatchesType = AssertEqual<
	v.InferOutput<typeof bulkVerificationProgressDataSchema>,
	BulkVerificationProgressData
>;

export function isBulkVerificationProgressData(
	value: unknown,
): value is BulkVerificationProgressData {
	return v.safeParse(bulkVerificationProgressDataSchema, value).success;
}

/** A `bulk_verification_progress` bot-event payload (progress + routing id). */
export function isBulkVerificationProgressEvent(
	value: unknown,
): value is BulkVerificationProgressData & { requestId: string } {
	return (
		isRecord(value) &&
		isNonEmptyString(value.requestId) &&
		isBulkVerificationProgressData(value)
	);
}

// ─── Dibs ────────────────────────────────────────────────────────────────────

/**
 * Dibs record. Depth matches the hand guard exactly, including its wider
 * optional fields (`factionId`/`claimedAt`/`exitHospAt` may be null,
 * `claimedBy` is any object): the schema's inferred output is therefore
 * wider than `DibsRecord`, so no equality assert is made for this schema.
 */
export const dibsRecordSchema = v.object({
	targetId: finiteNumberSchema,
	factionId: optionalNullableFiniteNumberSchema,
	targetName: v.string(),
	targetLevel: finiteNumberSchema,
	estimatedBs: finiteNumberSchema,
	fairFight: finiteNumberSchema,
	hospitalUntil: finiteNumberSchema,
	status: v.picklist(DIBS_STATUSES),
	// Not `v.record`: valibot's record accepts arrays (as `{}`), the hand
	// guard's `isRecord` did not. Reuse the predicate verbatim.
	claimedBy: v.optional(
		v.pipe(
			v.unknown(),
			v.check((value): value is Record<string, unknown> => isRecord(value)),
		),
	),
	claimedAt: optionalNullableFiniteNumberSchema,
	discordMessageId: optionalNullableStringSchema,
	discordChannelId: optionalNullableStringSchema,
	exitHospAt: optionalNullableFiniteNumberSchema,
	createdAt: finiteNumberSchema,
});

export function isDibsRecord(value: unknown): value is DibsRecord {
	return v.safeParse(dibsRecordSchema, value).success;
}

/**
 * `discordId`/`discordTag` accept null as the hand guard did, so the inferred
 * output is wider than `DibsRequest` — no equality assert.
 */
export const dibsRequestSchema = v.object({
	factionId: finiteNumberSchema,
	tornId: finiteNumberSchema,
	tornName: v.string(),
	platform: v.picklist(["script", "discord"]),
	discordId: optionalNullableStringSchema,
	discordTag: optionalNullableStringSchema,
	minFF: finiteNumberSchema,
	maxFF: finiteNumberSchema,
	requestedAt: finiteNumberSchema,
});

export function isDibsRequest(value: unknown): value is DibsRequest {
	return v.safeParse(dibsRequestSchema, value).success;
}

// ─── Ranked-war displays / war snapshots ─────────────────────────────────────

const WAR_STATES = ["no_war", "scheduled", "active"] as const;

const warSideSchema = v.nullable(
	v.object({
		id: finiteNumberSchema,
		name: v.string(),
		score: finiteNumberSchema,
		chain: finiteNumberSchema,
	}),
);

export const currentWarInfoSchema = v.object({
	state: v.picklist(WAR_STATES),
	warId: v.nullable(finiteNumberSchema),
	start: v.nullable(finiteNumberSchema),
	target: v.nullable(finiteNumberSchema),
	winner: v.nullable(finiteNumberSchema),
	opponent: warSideSchema,
	subversive: warSideSchema,
	lastUpdated: finiteNumberSchema,
});

type _CurrentWarInfoMatchesType = AssertEqual<
	v.InferOutput<typeof currentWarInfoSchema>,
	CurrentWarInfo
>;

export function isCurrentWarInfo(value: unknown): value is CurrentWarInfo {
	return v.safeParse(currentWarInfoSchema, value).success;
}

/**
 * Mirrors the hand guard's depth: `lastAction` is checked for
 * status/timestamp and `status` for description only, so the inferred output
 * is wider than `RankedWarOpponent` — no equality assert.
 */
const rankedWarOpponentSchema = v.object({
	id: finiteNumberSchema,
	name: v.string(),
	level: finiteNumberSchema,
	daysInFaction: finiteNumberSchema,
	position: v.string(),
	isOnWall: v.boolean(),
	isInOc: v.boolean(),
	hasEarlyDischarge: v.boolean(),
	isRevivable: v.optional(v.boolean()),
	reviveSetting: optionalNullableStringSchema,
	lastAction: v.object({
		status: v.string(),
		timestamp: finiteNumberSchema,
	}),
	status: v.object({
		description: v.string(),
	}),
	estimatedBs: finiteNumberSchema,
	estimatedScore: finiteNumberSchema,
});

export function isRankedWarOpponent(
	value: unknown,
): value is RankedWarOpponent {
	return v.safeParse(rankedWarOpponentSchema, value).success;
}

const factionWarSnapshotSchema = v.object({
	war: currentWarInfoSchema,
	opponents: v.array(rankedWarOpponentSchema),
});

/** One faction entry of a `subversive_war_updated` api-events payload. */
export function isFactionWarSnapshot(value: unknown): boolean {
	return v.safeParse(factionWarSnapshotSchema, value).success;
}

/**
 * The `wars` record: a non-array object whose every value is a faction
 * snapshot. Routed through `isRecord` (not `v.record`, which accepts arrays)
 * to mirror the hand guard.
 */
const warsRecordSchema = v.pipe(
	v.unknown(),
	v.check((value): value is Record<string, unknown> => isRecord(value)),
	v.check((record) =>
		Object.values(record as Record<string, unknown>).every(
			(entry) => v.safeParse(factionWarSnapshotSchema, entry).success,
		),
	),
);

export const subversiveWarUpdatedPayloadSchema = v.object({
	wars: v.optional(warsRecordSchema),
	war: v.optional(currentWarInfoSchema),
	opponents: v.optional(v.array(rankedWarOpponentSchema)),
});

export function isSubversiveWarUpdatedPayload(value: unknown): boolean {
	return v.safeParse(subversiveWarUpdatedPayloadSchema, value).success;
}

/** An array whose items are records — `isLineArray` in the hand guards. */
const recordLineArraySchema = v.array(recordSchema);

/**
 * The four buckets, each an array of records. Line *fields* were never
 * checked by the hand guards, so the inferred output is wider than
 * `RwDisplayBuckets` — no equality assert.
 */
const rwDisplayBucketsSchema = v.object({
	hospital: recordLineArraySchema,
	offlineOkay: recordLineArraySchema,
	onlineOkay: recordLineArraySchema,
	revivable: recordLineArraySchema,
});

export const rwDisplaysUpdateSchema = v.object({
	factionId: finiteNumberSchema,
	opponentFactionId: finiteNumberSchema,
	opponentFactionName: v.string(),
	warId: v.nullable(finiteNumberSchema),
	warState: v.picklist(WAR_STATES),
	channelId: stringOrNullSchema,
	buckets: rwDisplayBucketsSchema,
	updatedAt: finiteNumberSchema,
});

export function isRwDisplaysUpdate(value: unknown): value is RwDisplaysUpdate {
	return v.safeParse(rwDisplaysUpdateSchema, value).success;
}

export const rwTravelingUpdateSchema = v.object({
	factionId: finiteNumberSchema,
	factionName: v.string(),
	opponentFactionId: finiteNumberSchema,
	opponentFactionName: v.string(),
	warId: v.nullable(finiteNumberSchema),
	warState: v.picklist(WAR_STATES),
	channelId: stringOrNullSchema,
	destinations: recordLineArraySchema,
	friendlyDestinations: recordLineArraySchema,
	updatedAt: finiteNumberSchema,
});

export function isRwTravelingUpdate(
	value: unknown,
): value is RwTravelingUpdate {
	return v.safeParse(rwTravelingUpdateSchema, value).success;
}

export const rwFriendlyUpdateSchema = v.object({
	factionId: finiteNumberSchema,
	factionName: v.string(),
	warState: v.picklist(WAR_STATES),
	channelId: stringOrNullSchema,
	members: recordLineArraySchema,
	updatedAt: finiteNumberSchema,
});

export function isRwFriendlyUpdate(value: unknown): value is RwFriendlyUpdate {
	return v.safeParse(rwFriendlyUpdateSchema, value).success;
}

// ─── Merc payloads ───────────────────────────────────────────────────────────
// New schemas (no shared guard existed): these replace the inline record
// probes and `as unknown as` casts in worker-rpc.ts, worker-events.ts and
// bot-event-worker.ts. Field rules mirror those probes exactly — required
// ids are non-empty strings, optional claimant figures must be finite
// numbers when present (null rejected, as before).

const mercClaimantSchema = v.object({
	discordId: nonEmptyStringSchema,
	discordTag: nonEmptyStringSchema,
	tornId: v.optional(finiteNumberSchema),
	tornName: v.optional(v.string()),
});

export const mercClaimTargetPayloadSchema = v.object({
	contractId: nonEmptyStringSchema,
	targetId: finiteNumberSchema,
	claimant: mercClaimantSchema,
});

type _MercClaimTargetPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof mercClaimTargetPayloadSchema>,
	MercClaimTargetPayload
>;

export function isMercClaimTargetPayload(
	value: unknown,
): value is MercClaimTargetPayload {
	return v.safeParse(mercClaimTargetPayloadSchema, value).success;
}

export const mercReleaseTargetPayloadSchema = v.object({
	contractId: nonEmptyStringSchema,
	targetId: finiteNumberSchema,
	discordUserId: v.optional(v.string()),
});

type _MercReleaseTargetPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof mercReleaseTargetPayloadSchema>,
	MercReleaseTargetPayload
>;

export function isMercReleaseTargetPayload(
	value: unknown,
): value is MercReleaseTargetPayload {
	return v.safeParse(mercReleaseTargetPayloadSchema, value).success;
}

export const mercTargetMessageRecordedPayloadSchema = v.object({
	contractId: nonEmptyStringSchema,
	targetId: finiteNumberSchema,
	messageId: nonEmptyStringSchema,
	channelName: nonEmptyStringSchema,
});

type _MercTargetMessageRecordedPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof mercTargetMessageRecordedPayloadSchema>,
	MercTargetMessageRecordedPayload
>;

export function isMercTargetMessageRecordedPayload(
	value: unknown,
): value is MercTargetMessageRecordedPayload {
	return v.safeParse(mercTargetMessageRecordedPayloadSchema, value).success;
}

export const mercTargetAlertDataSchema = v.object({
	targetId: finiteNumberSchema,
	targetName: v.string(),
	targetLevel: finiteNumberSchema,
	estimatedBs: finiteNumberSchema,
	hospitalUntil: v.nullable(finiteNumberSchema),
	status: v.picklist(DIBS_STATUSES),
	claimedBy: v.optional(mercClaimantSchema),
	claimedAt: v.optional(finiteNumberSchema),
	strickenMode: v.optional(v.picklist(MERC_TARGET_ALERT_STRICKEN_MODES)),
	mode: v.optional(v.picklist(MERC_TARGET_ALERT_MODES)),
	ruleId: optionalNullableStringSchema,
	ruleName: optionalNullableStringSchema,
	hitPrice: v.optional(finiteNumberSchema),
	strickenHitPrice: v.optional(v.nullable(finiteNumberSchema)),
	rwCooldownUntil: v.optional(v.nullable(finiteNumberSchema)),
});

type _MercTargetAlertDataMatchesType = AssertEqual<
	v.InferOutput<typeof mercTargetAlertDataSchema>,
	MercTargetAlertData
>;

export const postMercTargetAlertPayloadSchema = v.object({
	guildId: nonEmptyStringSchema,
	channelName: nonEmptyStringSchema,
	contractId: nonEmptyStringSchema,
	mercRoleId: optionalNullableStringSchema,
	target: mercTargetAlertDataSchema,
});

type _PostMercTargetAlertPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof postMercTargetAlertPayloadSchema>,
	PostMercTargetAlertPayload
>;

export function isPostMercTargetAlertPayload(
	value: unknown,
): value is PostMercTargetAlertPayload {
	return v.safeParse(postMercTargetAlertPayloadSchema, value).success;
}

export const updateMercTargetAlertPayloadSchema = v.object({
	guildId: nonEmptyStringSchema,
	channelName: nonEmptyStringSchema,
	messageId: nonEmptyStringSchema,
	contractId: nonEmptyStringSchema,
	target: mercTargetAlertDataSchema,
});

type _UpdateMercTargetAlertPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof updateMercTargetAlertPayloadSchema>,
	UpdateMercTargetAlertPayload
>;

export function isUpdateMercTargetAlertPayload(
	value: unknown,
): value is UpdateMercTargetAlertPayload {
	return v.safeParse(updateMercTargetAlertPayloadSchema, value).success;
}

const revivableMemberPayloadSchema = v.object({
	id: finiteNumberSchema,
	name: v.string(),
	level: finiteNumberSchema,
	statusState: v.string(),
	statusDescription: v.string(),
	statusUntil: v.optional(v.nullable(finiteNumberSchema)),
	lastActionRelative: optionalNullableStringSchema,
});

type _RevivableMemberPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof revivableMemberPayloadSchema>,
	RevivableMemberPayload
>;

export const updateMercRevivablesListPayloadSchema = v.object({
	guildId: nonEmptyStringSchema,
	contractId: nonEmptyStringSchema,
	channelName: nonEmptyStringSchema,
	factionName: nonEmptyStringSchema,
	factionId: finiteNumberSchema,
	members: v.array(revivableMemberPayloadSchema),
});

type _UpdateMercRevivablesListPayloadMatchesType = AssertEqual<
	v.InferOutput<typeof updateMercRevivablesListPayloadSchema>,
	UpdateMercRevivablesListPayload
>;

export function isUpdateMercRevivablesListPayload(
	value: unknown,
): value is UpdateMercRevivablesListPayload {
	return v.safeParse(updateMercRevivablesListPayloadSchema, value).success;
}
