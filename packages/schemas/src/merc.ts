/**
 * Shared payload contracts for the mercenary ("merc") queue traffic that
 * previously had no schemas-package guard: the bot/worker target alerts and
 * revivables list, the API→worker claim/release RPCs, and the bot→worker
 * message-recorded event. The valibot schemas and guards for these live in
 * `validate.ts`; the shapes here are the single source the schemas are
 * asserted against at compile time.
 *
 * `MercClaimant` and `MercTargetAlertData` intentionally mirror the
 * interfaces the worker (`contract.handler.ts`) and bot
 * (`merc-alert-distributor.ts`) already declare — those now alias these
 * definitions instead of keeping a second copy to drift.
 */

/** Who claimed a merc target. Discord identity always present; Torn optional. */
export interface MercClaimant {
	discordId: string;
	discordTag: string;
	tornId?: number;
	tornName?: string;
}

/** `merc_claim_target` worker-rpc payload (API → worker, via the bot). */
export interface MercClaimTargetPayload {
	contractId: string;
	targetId: number;
	claimant: MercClaimant;
}

/** `merc_release_target` worker-rpc payload. */
export interface MercReleaseTargetPayload {
	contractId: string;
	targetId: number;
	discordUserId?: string;
}

/** `merc_target_message_recorded` worker-event payload (bot → worker). */
export interface MercTargetMessageRecordedPayload {
	contractId: string;
	targetId: number;
	messageId: string;
	channelName: string;
}

/**
 * Contract modes a target alert can carry. Mirrors `MERC_CONTRACT_MODES` in
 * `@sentinel/database` — schemas must not depend on the database package, so
 * the vocabulary is repeated here and pinned by the drift test in
 * `packages/schemas/tests/validate.test.ts`. A new database mode would make
 * the worker emit alerts this schema rejects loudly (a failed job) rather
 * than silently misrendering them.
 */
export const MERC_TARGET_ALERT_MODES = [
	"hospitalize",
	"assist",
	"mug",
] as const;
export type MercTargetAlertMode = (typeof MERC_TARGET_ALERT_MODES)[number];

/** Stricken modes a target alert can carry; see `MERC_TARGET_ALERT_MODES`. */
export const MERC_TARGET_ALERT_STRICKEN_MODES = [
	"none",
	"preferred",
	"only",
] as const;
export type MercTargetAlertStrickenMode =
	(typeof MERC_TARGET_ALERT_STRICKEN_MODES)[number];

/** The target snapshot carried by post/update merc target alert events. */
export interface MercTargetAlertData {
	targetId: number;
	targetName: string;
	targetLevel: number;
	estimatedBs: number;
	hospitalUntil: number | null;
	status: "open" | "claimed";
	claimedBy?: MercClaimant;
	claimedAt?: number;
	strickenMode?: MercTargetAlertStrickenMode;
	mode?: MercTargetAlertMode;
	ruleId?: string | null;
	ruleName?: string | null;
	hitPrice?: number;
	strickenHitPrice?: number | null;
	rwCooldownUntil?: number | null;
}

/** `post_merc_target_alert` bot-event payload (worker → bot). */
export interface PostMercTargetAlertPayload {
	guildId: string;
	channelName: string;
	contractId: string;
	mercRoleId?: string | null;
	target: MercTargetAlertData;
}

/** `update_merc_target_alert` bot-event payload (worker → bot). */
export interface UpdateMercTargetAlertPayload {
	guildId: string;
	channelName: string;
	messageId: string;
	contractId: string;
	target: MercTargetAlertData;
}

/** One revivable member in an `update_merc_revivables_list` payload. */
export interface RevivableMemberPayload {
	id: number;
	name: string;
	level: number;
	statusState: string;
	statusDescription: string;
	statusUntil?: number | null;
	lastActionRelative?: string | null;
}

/** `update_merc_revivables_list` bot-event payload (worker → bot). */
export interface UpdateMercRevivablesListPayload {
	guildId: string;
	contractId: string;
	channelName: string;
	factionName: string;
	factionId: number;
	members: RevivableMemberPayload[];
}
