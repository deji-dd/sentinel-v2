/**
 * Mercenary contract rules.
 *
 * A contract used to have exactly one term set: one mode, one price and one set
 * of target filters that applied to every target. A rule set replaces that with
 * an ordered list of full mini-contracts. Each rule has its own filters and its
 * own mode/price, and the first rule whose filters match a target is the rule
 * that target is posted and paid under.
 *
 * This module is the single definition of the rule shape and of rule matching,
 * shared by the scheduler worker (which decides which targets to post), the
 * attack validator (which decides what a landed hit is worth) and the backfill
 * script (which must recover a missed hit at the same rate as the live path).
 */

import {
	isAssistResult,
	isHospitalizedResult,
	isLandedHit,
	isMercModePrimaryResult,
	isMuggedResult,
	type MercContractMode,
	type MercStrickenMode,
	normalizeMercContractMode,
	normalizeMercStrickenMode,
} from "./merc-hit-policy";

export interface MercRuleStatuses {
	online: boolean;
	idle: boolean;
	offline: boolean;
}

/** One full mini-contract inside a contract's ordered rule set. */
export interface MercContractRule {
	/** Stable identity used to follow a rule across edits and reorders. */
	id: string;
	name?: string | null;
	statuses: MercRuleStatuses;
	idleDurationMinutes: number | null;
	offlineDurationMinutes: number | null;
	strickenMode: MercStrickenMode;
	levelRange: [number, number];
	mode: MercContractMode;
	hitPrice: number;
	strickenHitPrice: number | null;
	/** Optional start offset for this rule (minutes before war start).
	 *  When set, targets matching this rule only become eligible after this offset.
	 *  Null means use contract-level startMinutesBeforeWar default. */
	startMinutesBeforeWar?: number | null;

	/** Members of the contract faction excluded specifically by this rule. */
	excludedMembers?: number[];
}

/** The target facts a rule is evaluated against. */
export interface MercRuleTargetContext {
	level: number;
	/** Torn activity status: Online, Idle or Offline. */
	status: string;
	id?: number;
	idleMinutes?: number;
	offlineMinutes?: number;
	/** False while an offline reading is still inside the jitter window. */
	offlineEstablished?: boolean;
}

/** A rule with no filters enabled; callers must fill in at least one status. */
export function createDefaultMercRule(
	overrides: Partial<MercContractRule> = {},
): MercContractRule {
	return {
		id: overrides.id ?? crypto.randomUUID(),
		name: overrides.name ?? null,
		statuses: overrides.statuses ?? {
			online: true,
			idle: true,
			offline: false,
		},
		idleDurationMinutes: overrides.idleDurationMinutes ?? 15,
		offlineDurationMinutes: overrides.offlineDurationMinutes ?? null,
		strickenMode: normalizeMercStrickenMode(overrides.strickenMode),
		levelRange: overrides.levelRange ?? [1, 100],
		mode: normalizeMercContractMode(overrides.mode),
		hitPrice: Math.max(0, Number(overrides.hitPrice ?? 0)),
		strickenHitPrice:
			overrides.strickenHitPrice === undefined
				? null
				: overrides.strickenHitPrice === null
					? null
					: Math.max(0, Number(overrides.strickenHitPrice)),
		startMinutesBeforeWar: overrides.startMinutesBeforeWar ?? null,
		excludedMembers: (overrides.excludedMembers ?? [])
			.map(Number)
			.filter(Number.isFinite),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes one arbitrary stored/API rule. Invalid input returns null rather
 * than a partially-defaulted rule, so a malformed row cannot silently become a
 * rule that pays for something the client never configured.
 */
export function normalizeMercRule(value: unknown): MercContractRule | null {
	if (!isRecord(value)) return null;

	const statusesRaw = isRecord(value.statuses) ? value.statuses : null;
	if (!statusesRaw) return null;

	const levelRangeRaw = value.levelRange;
	const levelRange: [number, number] = Array.isArray(levelRangeRaw)
		? [
				Math.max(1, Number(levelRangeRaw[0] ?? 1)),
				Math.min(100, Number(levelRangeRaw[1] ?? 100)),
			]
		: [1, 100];

	const mode = normalizeMercContractMode(
		typeof value.mode === "string" ? value.mode : undefined,
	);

	const strickenMode =
		mode === "assist"
			? "none"
			: normalizeMercStrickenMode(
					typeof value.strickenMode === "string"
						? value.strickenMode
						: undefined,
				);

	const idleDurationRaw = value.idleDurationMinutes;
	const offlineDurationRaw = value.offlineDurationMinutes;
	const hitPriceRaw = value.hitPrice;
	const strickenHitPriceRaw = value.strickenHitPrice;
	const startMinutesBeforeWarRaw = value.startMinutesBeforeWar;

	const excludedMembersRaw = value.excludedMembers;

	return {
		id:
			typeof value.id === "string" && value.id.trim()
				? value.id
				: crypto.randomUUID(),
		name: typeof value.name === "string" ? value.name : null,
		statuses: {
			online: Boolean(statusesRaw.online),
			idle: Boolean(statusesRaw.idle),
			offline: Boolean(statusesRaw.offline),
		},
		idleDurationMinutes:
			idleDurationRaw === null || idleDurationRaw === undefined
				? null
				: Math.max(1, Number(idleDurationRaw)),
		offlineDurationMinutes:
			offlineDurationRaw === null || offlineDurationRaw === undefined
				? null
				: Math.max(1, Number(offlineDurationRaw)),
		strickenMode,
		levelRange,
		mode,
		hitPrice: Math.max(0, Number(hitPriceRaw ?? 0)),
		strickenHitPrice:
			strickenHitPriceRaw === null || strickenHitPriceRaw === undefined
				? null
				: Math.max(0, Number(strickenHitPriceRaw)),
		startMinutesBeforeWar:
			startMinutesBeforeWarRaw === null ||
			startMinutesBeforeWarRaw === undefined
				? null
				: Math.max(0, Number(startMinutesBeforeWarRaw)),
		excludedMembers: Array.isArray(excludedMembersRaw)
			? excludedMembersRaw.map(Number).filter(Number.isFinite)
			: [],
	};
}

/** Normalizes a stored/API rule array, dropping malformed entries. */
export function normalizeMercRules(value: unknown): MercContractRule[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((entry) => normalizeMercRule(entry))
		.filter((rule): rule is MercContractRule => rule !== null);
}

export interface MercLegacyTerms {
	statuses: MercRuleStatuses;
	idleDurationMinutes: number | null;
	offlineDurationMinutes: number | null;
	strickenMode: MercStrickenMode;
	levelRange: [number, number];
}

/**
 * Builds the single implicit rule a legacy (pre-rules) contract behaves as.
 *
 * Keeping this in one place means the worker and the validator cannot disagree
 * about how an old contract is evaluated after the rule engine is introduced.
 */
export function synthesizeMercRuleFromLegacy(input: {
	terms: MercLegacyTerms;
	mode: MercContractMode;
	hitPrice: number | null | undefined;
	strickenHitPrice: number | null | undefined;
	id?: string;
}): MercContractRule {
	return createDefaultMercRule({
		id: input.id ?? "legacy",
		statuses: input.terms.statuses,
		idleDurationMinutes: input.terms.idleDurationMinutes,
		offlineDurationMinutes: input.terms.offlineDurationMinutes,
		strickenMode: input.mode === "assist" ? "none" : input.terms.strickenMode,
		levelRange: input.terms.levelRange,
		mode: input.mode,
		hitPrice: input.hitPrice ?? 0,
		strickenHitPrice: input.strickenHitPrice ?? null,
		startMinutesBeforeWar: null, // Legacy rules use contract-level default
		excludedMembers: [],
	});
}

/**
 * Whether a target currently satisfies a rule.
 *
 * Rules are evaluated in list order, so this deliberately answers only "does
 * this rule match?"; the caller stops at the first true result.
 */
export function doesMercRuleMatchTarget(
	rule: MercContractRule,
	target: MercRuleTargetContext,
): boolean {
	if (
		target.id !== undefined &&
		(rule.excludedMembers ?? []).includes(target.id)
	) {
		return false;
	}

	const [minLevel, maxLevel] = rule.levelRange;
	if (target.level < minLevel || target.level > maxLevel) return false;

	const status = target.status.toLowerCase();
	if (status === "online") return rule.statuses.online;

	if (status === "idle") {
		if (!rule.statuses.idle) return false;
		const minIdle = rule.idleDurationMinutes ?? 15;
		return (target.idleMinutes ?? 0) >= minIdle;
	}

	if (status === "offline") {
		if (!rule.statuses.offline) return false;
		const minOffline = rule.offlineDurationMinutes ?? null;
		if (minOffline !== null && (target.offlineMinutes ?? 0) < minOffline) {
			return false;
		}
		return target.offlineEstablished !== false;
	}

	return false;
}

/**
 * Whether two rules can both match the same target. Used to warn an operator
 * that an earlier rule shadows a later one; first-match order still decides.
 */
export function doMercRulesClash(
	a: MercContractRule,
	b: MercContractRule,
): boolean {
	const [aMin, aMax] = a.levelRange;
	const [bMin, bMax] = b.levelRange;
	if (aMax < bMin || bMax < aMin) return false;

	const shareOnline = a.statuses.online && b.statuses.online;
	const shareIdle = a.statuses.idle && b.statuses.idle;
	const shareOffline = a.statuses.offline && b.statuses.offline;
	return shareOnline || shareIdle || shareOffline;
}

export interface ResolvedMercHitRule {
	rule: MercContractRule | null;
	mode: MercContractMode;
	hitPrice: number;
	strickenHitPrice: number | null;
	strickenMode: MercStrickenMode;
}

/**
 * Resolves which rule a landed attack is paid under.
 *
 * The target's alert carries the rule that was posted, so that is authoritative
 * when available: it preserves the price of the rule the mercenary actually
 * accepted, even if the target's status later changed. When the alert is gone
 * (already taken down, or the contract started after the attack), the attack
 * result identifies the mode and the first rule with that mode is used.
 */
export function resolveMercHitRule(input: {
	rules: readonly MercContractRule[];
	result: string | null | undefined;
	ruleId?: string | null;
	fallback: {
		mode: MercContractMode;
		hitPrice: number | null | undefined;
		strickenHitPrice: number | null | undefined;
		strickenMode: MercStrickenMode | null | undefined;
	};
}): ResolvedMercHitRule {
	const { rules, result, ruleId, fallback } = input;

	if (ruleId) {
		const byId = rules.find((rule) => rule.id === ruleId);
		if (byId) {
			return {
				rule: byId,
				mode: byId.mode,
				hitPrice: byId.hitPrice,
				strickenHitPrice: byId.strickenHitPrice,
				strickenMode: byId.mode === "assist" ? "none" : byId.strickenMode,
			};
		}
	}

	const byResult = rules.find((rule) =>
		isMercModePrimaryResult(rule.mode, result),
	);
	if (byResult) {
		return {
			rule: byResult,
			mode: byResult.mode,
			hitPrice: byResult.hitPrice,
			strickenHitPrice: byResult.strickenHitPrice,
			strickenMode: byResult.mode === "assist" ? "none" : byResult.strickenMode,
		};
	}

	return {
		rule: null,
		mode: fallback.mode,
		hitPrice: fallback.hitPrice ?? 0,
		strickenHitPrice: fallback.strickenHitPrice ?? null,
		strickenMode:
			fallback.mode === "assist"
				? "none"
				: normalizeMercStrickenMode(fallback.strickenMode),
	};
}

/**
 * Whether an attack result should be recorded against a rule-based contract.
 *
 * This mirrors the legacy rule exactly: every landed result is recorded (paid
 * or not, so the client's receipt shows attempts), and `Assist` is additionally
 * recorded when any rule is an assist rule.
 */
export function isMercResultCreditableForRules(
	rules: readonly MercContractRule[],
	fallbackMode: MercContractMode,
	result: string | null | undefined,
): boolean {
	if (!result) return false;
	if (rules.some((rule) => isMercModePrimaryResult(rule.mode, result))) {
		return true;
	}
	if (fallbackMode === "assist" && isAssistResult(result)) return true;
	return isLandedHit(result);
}

/** Human-readable label for a mode, used in alerts and announcements. */
export function describeMercContractMode(mode: MercContractMode): string {
	if (mode === "assist") return "Assist";
	if (mode === "mug") return "Mug";
	return "Hospitalize";
}

/** Human-readable label for the result a mode requires. */
export function describeMercRequiredResult(mode: MercContractMode): string {
	if (mode === "assist") return "Assist";
	if (mode === "mug") return "Mugged";
	return "Hospitalized";
}

/** Re-exported so consumers do not need to import the policy module directly. */
export {
	isAssistResult,
	isHospitalizedResult,
	isLandedHit,
	isMuggedResult,
	isMercModePrimaryResult,
};

/**
 * Checks if a contract is an upcoming war contract (has warStart timestamp and is upcoming/active).
 */
export function isUpcomingWarContract(contract: {
	warStart: number | null;
	warStatusAtCreation: "no_war" | "upcoming" | "active";
}): boolean {
	return (
		contract.warStart !== null &&
		(contract.warStatusAtCreation === "upcoming" ||
			contract.warStatusAtCreation === "active")
	);
}

/**
 * Gets the effective start minutes before war for a rule.
 * If the rule has its own startMinutesBeforeWar, use that.
 * Otherwise fall back to the contract-level startMinutesBeforeWar.
 */
export function getEffectiveStartMinutesBeforeWar(
	rule: MercContractRule,
	contractStartMinutesBeforeWar: number | null,
): number | null {
	return rule.startMinutesBeforeWar ?? contractStartMinutesBeforeWar;
}

/**
 * Checks if a target matching a rule is eligible for alerting based on war start time.
 * Returns true if the rule's start offset has elapsed (or if no war/offset).
 */
export function isRuleStartOffsetElapsed(
	rule: MercContractRule,
	contract: {
		warStart: number | null;
		startMinutesBeforeWar: number | null;
		warStatusAtCreation: "no_war" | "upcoming" | "active";
	},
	nowSec: number,
): boolean {
	// Not a war contract or no war start time = always eligible
	if (!isUpcomingWarContract(contract)) return true;
	if (contract.warStart === null) return true;

	const effectiveOffset = getEffectiveStartMinutesBeforeWar(
		rule,
		contract.startMinutesBeforeWar,
	);
	if (effectiveOffset === null) return true; // No offset = eligible immediately at contract start

	const eligibleAtSec = contract.warStart - effectiveOffset * 60;
	return nowSec >= eligibleAtSec;
}
