/**
 * Mercenary contract hit policy: the single definition of which attack results
 * earn a mercenary money, for each contract mode.
 *
 * This lives here, not in the scheduler worker, because the payout rule was
 * previously written out twice — once in the validator that credits live hits
 * (`merc-attack-validator-worker`) and once in the backfill script that
 * recovers missed ones — alongside a third hand-copied list of disqualifying
 * results. Three copies of the same business rule is how a backfill silently
 * pays a different rate than the live path.
 *
 * ## Modes
 *
 * - `hospitalize` (the original, and the default for every pre-existing
 *   contract): the mercenary lands the finishing hit. Only `Hospitalized`
 *   pays; every other landed result is still recorded, at $0.
 * - `assist`: the mercenary chips the target's life down and the client lands
 *   the finishing hit, so the mercenary's own attack is logged by Torn as
 *   `Assist`. `Assist` pays the standard hit price. A `Hospitalized` result
 *   means the mercenary finished the target themselves, which is not what was
 *   bought: it is recorded for the client's visibility but pays nothing.
 *
 * Assists are priced at the contract's standard `hitPrice` deliberately — an
 * assist is the standard unit of work in that mode, so it needs no separate
 * rate, and a `stricken` bonus can never apply to one (stricken is a
 * finishing-hit effect, and the mercenary is by definition not the finisher).
 *
 * ## What the live attack feed actually shows
 *
 * Verified against `/v2/faction/attacks` for the mercenary faction (a window of
 * 1,189 attacks, 18 of them assists — roughly 1.5%), so the assumptions above
 * rest on observed rows rather than on the API's enum alone:
 *
 *   - `Assist` is a real `result` value in the feed, and frequent enough to
 *     price as a primary outcome rather than an edge case.
 *   - Every one of those 18 assists carried `finishing_hit_effects: []`, so a
 *     stricken bonus genuinely cannot attach to an assist. The payout ignores
 *     `isStricken` for assists because the input is always empty.
 *   - Every one had `respect_gain: 0`. In the same window the only results that
 *     deal damage and earn no respect are assists: `Hospitalized` was 92/92
 *     respect-positive, `Attacked` 47/47, `Mugged` 184/186, `Special` 3/3.
 *   - The defender was factionless in 9 of the 18, so assists are ordinary;
 *     the other 9 were against factioned players, which is the shape a
 *     contract's target-faction match requires.
 *
 * ## Why eligibility keys on the mercenary's own result and nothing else
 *
 * A result string is mutually exclusive by construction, which the respect data
 * above confirms from an independent angle: `Assist` means the mercenary did not
 * land the finishing hit, and `Hospitalized` means they did. A mercenary who
 * finished the target is *never* reported as an assist — they are reported as
 * `Hospitalized`, with the respect to prove it — so there is no overlap to
 * disambiguate and no need to identify who actually landed the blow.
 *
 * That matters because the finisher is usually invisible to us anyway: the feed
 * covers the mercenary faction's own attacks, and the client's members (or any
 * other player who finishes the target) belong to a different faction, so their
 * finishing hit appears in some other faction's feed. In the sampled window not
 * one of the 18 assists had a matching `Hospitalized` on the same defender by
 * another member of the mercenary faction. A design that tried to verify "the
 * client finished it" would therefore be checking something unobtainable.
 *
 * One contract is also exactly one mode: `mode` is a single per-contract column
 * with no war-start override, and it is locked once the contract has started.
 * So the mode plus the mercenary's own result fully determine the payout, and
 * no cross-attack correlation is involved.
 */

/** How a mercenary earns on a contract. */
export type MercContractMode = "hospitalize" | "assist" | "mug";

/** Every valid mode, for validation and UI enumeration. */
export const MERC_CONTRACT_MODES: readonly MercContractMode[] = [
	"hospitalize",
	"assist",
	"mug",
];

export const DEFAULT_MERC_CONTRACT_MODE: MercContractMode = "hospitalize";

/**
 * Narrows an arbitrary stored value to a known mode.
 *
 * Rows written before the `mode` column existed, and any row whose column is
 * somehow null, must read back as the original hospitalize behaviour rather
 * than as "unknown" — an unrecognised mode must never widen what gets paid.
 */
export function normalizeMercContractMode(
	value: string | null | undefined,
): MercContractMode {
	if (value === "assist") return "assist";
	if (value === "mug") return "mug";
	return DEFAULT_MERC_CONTRACT_MODE;
}

/**
 * How a contract treats the Stricken finishing-hit bonus.
 *
 * There are exactly three states:
 *
 * - `none`: stricken is not needed. No premium is offered, and a standard
 *   finishing hit pays the standard rate.
 * - `preferred`: stricken is needed, but normal finishing hits are still
 *   allowed. A stricken hit earns the higher `strickenHitPrice`; a standard hit
 *   still pays the standard rate. Mercenary-facing messaging asks for stricken.
 * - `only`: only stricken finishing hits are paid. A standard finishing hit is
 *   still recorded on the receipt, but at $0.
 *
 * The old `allowed` value was a duplicate of `preferred` for payout purposes,
 * so it is normalized to `preferred` for backward compatibility.
 *
 * This is deliberately independent of {@link MercContractMode}: an assist is
 * never the finishing hit, so assist-mode contracts are always `none`.
 */
export type MercStrickenMode = "none" | "preferred" | "only";

/** Every valid stricken mode, for validation and UI enumeration. */
export const MERC_STRICKEN_MODES: readonly MercStrickenMode[] = [
	"none",
	"preferred",
	"only",
];

export const DEFAULT_MERC_STRICKEN_MODE: MercStrickenMode = "none";

/**
 * Narrows an arbitrary stored value to a known stricken mode.
 *
 * An unrecognised value must fall back to `none`, never to one of the modes
 * that unlocks the stricken premium.
 */
export function normalizeMercStrickenMode(
	value: string | null | undefined,
): MercStrickenMode {
	// `allowed` is the retired duplicate of `preferred`; keep reading old rows
	// and old clients as "stricken needed, normal hits still allowed".
	if (value === "preferred" || value === "allowed") return "preferred";
	return value === "only" ? "only" : DEFAULT_MERC_STRICKEN_MODE;
}

/** Whether stricken finishing hits earn the contract's stricken rate. */
export function isMercStrickenAllowed(
	mode: MercStrickenMode | null | undefined,
): boolean {
	return normalizeMercStrickenMode(mode) !== "none";
}

/** Whether mercenary-facing messaging should ask for stricken hits. */
export function isMercStrickenPreferred(
	mode: MercStrickenMode | null | undefined,
): boolean {
	return normalizeMercStrickenMode(mode) === "preferred";
}

/** Whether only stricken finishing hits are payable. */
export function isMercStrickenOnly(
	mode: MercStrickenMode | null | undefined,
): boolean {
	return normalizeMercStrickenMode(mode) === "only";
}

/**
 * Resolves the persisted pair of booleans into the single mode the rest of the
 * application works with. `preferred` only applies when stricken is allowed;
 * the combination `allow=false, prefer=true` reads back as `none`.
 */
export function resolveStoredMercStrickenMode(input: {
	allowStrickenHits: boolean | null | undefined;
	preferStrickenHits: boolean | null | undefined;
	strickenOnly?: boolean | null | undefined;
}): MercStrickenMode {
	if (input.strickenOnly) return "only";
	if (!input.allowStrickenHits) return "none";
	// Stored `prefer=false` rows were the old `allowed` mode, which pays exactly
	// like `preferred`; the three-state model folds them together.
	return "preferred";
}

/** Splits a mode into the persisted boolean flags. */
export function mercStrickenFlagsFromMode(
	mode: MercStrickenMode | null | undefined,
): {
	allowStrickenHits: boolean;
	preferStrickenHits: boolean;
	strickenOnly: boolean;
} {
	const normalized = normalizeMercStrickenMode(mode);
	return {
		allowStrickenHits: normalized !== "none",
		preferStrickenHits: normalized === "preferred",
		strickenOnly: normalized === "only",
	};
}

/**
 * Resolves the current `strickenMode` field together with the legacy boolean
 * `strickenHits` field still accepted from older API clients.
 *
 * `strickenMode` wins when present so a caller that sends both cannot
 * accidentally downgrade a preference by also sending the old boolean.
 */
export function resolveMercStrickenMode(input: {
	strickenMode?: string | null;
	strickenHits?: boolean | null;
}): MercStrickenMode {
	if (input.strickenMode !== undefined && input.strickenMode !== null) {
		return normalizeMercStrickenMode(input.strickenMode);
	}
	return input.strickenHits ? "preferred" : DEFAULT_MERC_STRICKEN_MODE;
}

/**
 * Drops the legacy `strickenHits` key from an incoming terms object while
 * resolving it into `strickenMode`. Used at the API boundary so the domain
 * shape never carries both representations.
 */
export function resolveMercStrickenTerms<
	T extends { strickenMode?: string | null; strickenHits?: boolean | null },
>(terms: T): Omit<T, "strickenHits"> & { strickenMode: MercStrickenMode } {
	const { strickenHits: _legacyStrickenHits, ...rest } = terms;
	return {
		...rest,
		strickenMode: resolveMercStrickenMode(terms),
	} as Omit<T, "strickenHits"> & { strickenMode: MercStrickenMode };
}

/**
 * Attack results that represent no damage dealt at all, for the shared
 * "did this attack land?" question.
 *
 * `Assist` is listed here because an assist is not a finishing hit — this set
 * answers a different question from {@link isMercResultCreditable}, and it is
 * shared with the ranked-war hit counter, which must keep excluding assists.
 * Assist-mode contracts therefore opt in to the result explicitly rather than
 * by mutating this set.
 */
export const DISQUALIFYING_RESULTS: ReadonlySet<string> = new Set([
	"Lost",
	"Stalemate",
	"Escape",
	"Assist",
	"Interrupted",
	"Timeout",
]);

/**
 * Whether an attack result counts as damage actually dealt. A missing result
 * is not a landed hit: an attack we could not classify must never inflate a
 * member's tally.
 */
export function isLandedHit(result: string | null | undefined): boolean {
	if (!result) return false;
	return !DISQUALIFYING_RESULTS.has(result);
}

/**
 * Whether a hit should be *recorded* against a contract.
 *
 * A hospitalize-mode contract keeps the historical behaviour exactly: results
 * Torn does not classify as landed (including `Assist`) are not written at all,
 * while landed-but-unpaid results such as `Attacked` are written at $0 so the
 * client's receipt shows the attempt.
 *
 * An assist-mode contract additionally records `Assist`, which is the result it
 * exists to pay for.
 */
export function isMercResultCreditable(
	mode: MercContractMode,
	result: string | null | undefined,
): boolean {
	if (!result) return false;
	if (mode === "assist" && isAssistResult(result)) return true;
	return isLandedHit(result);
}

/** Case-insensitive match on Torn's `Assist` attack result. */
export function isAssistResult(result: string | null | undefined): boolean {
	return (result ?? "").toLowerCase() === "assist";
}

/** Case-insensitive match on Torn's `Hospitalized` attack result. */
export function isHospitalizedResult(
	result: string | null | undefined,
): boolean {
	return (result ?? "").toLowerCase() === "hospitalized";
}

/** Case-insensitive match on Torn's `Mugged` attack result. */
export function isMuggedResult(result: string | null | undefined): boolean {
	return (result ?? "").toLowerCase() === "mugged";
}

/**
 * The result a mode exists to pay for. Unlike {@link isMercResultCreditable},
 * which also admits landed-but-unpaid results so they can be recorded, this is
 * the single primary outcome of a mode and is what rule matching keys on.
 */
export function isMercModePrimaryResult(
	mode: MercContractMode,
	result: string | null | undefined,
): boolean {
	if (mode === "assist") return isAssistResult(result);
	if (mode === "mug") return isMuggedResult(result);
	return isHospitalizedResult(result);
}

export interface MercHitPayoutInput {
	mode: MercContractMode;
	result: string | null | undefined;
	/** The finishing hit carried the Stricken weapon bonus. */
	isStricken: boolean;
	/** Contract's standard per-hit rate. */
	hitPrice: number | null | undefined;
	/** Contract's premium rate for stricken finishing hits, if offered. */
	strickenHitPrice: number | null | undefined;
	/**
	 * How the applicable rule treats stricken hits. Omitted keeps the historical
	 * behaviour (`none`): stricken hits pay the premium when a rate is set, but
	 * standard hits remain payable.
	 */
	strickenMode?: MercStrickenMode | null;
}

/**
 * The payout for a single hit, in dollars. Returns 0 for any hit the contract
 * does not pay for, which is a recordable outcome rather than an error.
 */
export function resolveMercHitPayout(input: MercHitPayoutInput): number {
	const { mode, result, isStricken, hitPrice, strickenHitPrice, strickenMode } =
		input;

	const standardPrice = hitPrice ?? 0;

	if (mode === "assist") {
		// The assist is the paid unit; a mercenary finishing the kill themselves
		// is not, but is still recorded so the client can see it happened.
		return isAssistResult(result) ? standardPrice : 0;
	}

	const primary =
		mode === "mug" ? isMuggedResult(result) : isHospitalizedResult(result);
	if (!primary) return 0;

	// Stricken-only means a standard finishing hit is recorded but not paid.
	if (isMercStrickenOnly(strickenMode) && !isStricken) return 0;

	return isStricken && strickenHitPrice ? strickenHitPrice : standardPrice;
}

/**
 * Human-readable label for why a recorded hit paid nothing, for the mercenary
 * hit log. Returns null when the hit was paid.
 */
export function describeUnpaidMercHit(
	mode: MercContractMode,
	result: string | null | undefined,
	isStricken = false,
	strickenMode: MercStrickenMode | null | undefined = "none",
): string | null {
	if (mode === "assist") {
		if (isAssistResult(result)) return null;
		if (isHospitalizedResult(result)) {
			return "No payout - mercenary finished the target instead of assisting";
		}
		return "No payout - not an assist";
	}

	if (mode === "mug") {
		if (!isMuggedResult(result)) {
			return isHospitalizedResult(result)
				? "No payout - mercenary hospitalized the target instead of mugging"
				: "No payout - not a mug";
		}
	} else if (!isHospitalizedResult(result)) {
		return "No payout - not a hospitalization";
	}

	if (isMercStrickenOnly(strickenMode) && !isStricken) {
		return "No payout - a stricken hit is required";
	}

	return null;
}
