/**
 * Merc Contract System — Hit Backfill & Recovery Script
 * -----------------------------------------------------
 * Recovers mercenary hits that were missed or skipped by the attack validator,
 * such as hits landed during an unintended pause window or skipped due to
 * watermark desynchronization.
 *
 * Every registered Subversive family master key is scanned (e.g. 2013 and
 * 27312), because members of either family faction can merc on the same
 * contract. Results are deduplicated by attack id.
 *
 * USAGE
 *   Scan all recent contracts (Dry Run):
 *     bun run merc:backfill
 *
 *   Scan a specific contract:
 *     bun run merc:backfill --contract <contract-id>
 *
 *   Apply changes (Inserts missed hits to DB & resets watermarks):
 *     bun run merc:backfill --apply
 *     bun run merc:backfill --contract <contract-id> --apply
 *     bun run merc:backfill --contract <contract-id> --apply --clear-pause-windows
 *
 *   Credit specific attack IDs already present in the faction attack feed:
 *     bun run merc:backfill --contract <contract-id> --attack-ids 12345678,12345679
 *     bun run merc:backfill --contract <contract-id> --apply --attack-ids 12345678,12345679
 *
 *   `--attack-ids` reads faction_attack_logs instead of /torn/{id}, which needs
 *   a higher Torn access level than the family keys normally carry. If an id
 *   is missing from the feed, the owning faction's key must be registered and
 *   its feed caught up before it can be credited.
 */

import {
	closeDatabase,
	db,
	eq,
	type FactionAttackLogRow,
	factionAttackLogs,
	guildApiKeys,
	inArray,
	isAttackProcessed,
	isMercResultCreditableForRules,
	mapRowToMercContract,
	type MercContract,
	type MercContractRule,
	mercContracts,
	mercMasterKeys,
	recordMercContractHit,
	resolveMercHitPayout,
	resolveMercHitRule,
	sql,
	sqlClient,
	synthesizeMercRuleFromLegacy,
} from "../packages/database";
import {
	decryptApiKey,
	getEncryptionKey,
	TornApiClient,
} from "../packages/torn-api";

const APPLY = process.argv.includes("--apply");
const CLEAR_PAUSE_WINDOWS = process.argv.includes("--clear-pause-windows");

/**
 * Same rule set the live validator uses at the moment of a hit. War-start
 * rules take over once the war starts; an empty set is a legacy single-term
 * contract synthesized into one rule.
 */
function effectiveRulesForHit(
	contract: MercContract,
	atSec: number,
): MercContractRule[] {
	const warStartActive = Boolean(
		contract.changeTermsOnWarStart &&
		contract.warStart &&
		atSec >= contract.warStart,
	);

	if (
		warStartActive &&
		contract.warStartRules &&
		contract.warStartRules.length > 0
	) {
		return contract.warStartRules;
	}
	if (contract.rules.length > 0) return contract.rules;

	return [
		synthesizeMercRuleFromLegacy({
			terms:
				warStartActive && contract.warStartTerms
					? contract.warStartTerms
					: contract.terms,
			mode: contract.mode,
			hitPrice:
				warStartActive && contract.warStartHitPrice != null
					? contract.warStartHitPrice
					: contract.hitPrice,
			strickenHitPrice:
				warStartActive && contract.warStartStrickenHitPrice != null
					? contract.warStartStrickenHitPrice
					: contract.strickenHitPrice,
		}),
	];
}

function getArgValue(flag: string): string | null {
	const idx = process.argv.indexOf(flag);
	if (idx !== -1 && process.argv[idx + 1]) {
		return process.argv[idx + 1] ?? null;
	}
	const prefix = `${flag}=`;
	const match = process.argv.find((arg) => arg.startsWith(prefix));
	if (match) {
		return match.slice(prefix.length);
	}
	return null;
}

const TARGET_CONTRACT_ID = getArgValue("--contract");
const ATTACK_IDS_ARG = getArgValue("--attack-ids");

interface OutgoingAttack {
	id: number;
	code?: string;
	/** `/faction/attacks` returns `started`/`ended`; `/torn/{id}` uses the timestamp_* names. */
	started?: number;
	ended?: number;
	timestamp_started?: number;
	timestamp_ended?: number;
	attacker?: {
		id: number;
		name: string;
		faction?: {
			id: number;
			name: string;
		} | null;
	} | null;
	defender?: {
		id: number;
		name: string;
		faction?: {
			id: number;
			name: string;
		} | null;
		faction_id?: number;
	} | null;
	result: string;
	finishing_hit_effects?: Array<{ name: string }>;
}

/**
 * Resolves when an attack finished, accepting either endpoint's field naming.
 *
 * `/faction/attacks` returns `started`/`ended`, whereas `/torn/{id}` returns
 * `timestamp_started`/`timestamp_ended`. Reading only the timestamp_* names made
 * every faction-feed attack look timestamp-less, so the contract timeframe window
 * was never applied and every hit was stamped with the moment the script ran.
 */
function resolveAttackEnded(attack: OutgoingAttack): number {
	return (
		attack.ended ??
		attack.timestamp_ended ??
		attack.started ??
		attack.timestamp_started ??
		0
	);
}

/**
 * A stored feed row is already normalised to the same shape the validator
 * consumes. Rebuilding an `OutgoingAttack` from it lets `--attack-ids` recover
 * historical hits without `/torn/{id}`, which requires a higher Torn access
 * level than the family keys normally carry (error 16).
 */
function attackFromFeedRow(row: FactionAttackLogRow): OutgoingAttack {
	return {
		id: row.attackId,
		started: row.startedAt ?? undefined,
		ended: row.endedAt ?? undefined,
		attacker:
			row.attackerId == null
				? null
				: {
						id: row.attackerId,
						name: row.attackerName ?? `Player ${row.attackerId}`,
						faction:
							row.attackerFactionId == null
								? null
								: {
										id: row.attackerFactionId,
										name:
											row.attackerFactionName ??
											`Faction ${row.attackerFactionId}`,
									},
					},
		defender: {
			id: row.defenderId,
			name: row.defenderName ?? `Player ${row.defenderId}`,
			faction:
				row.defenderFactionId == null
					? null
					: {
							id: row.defenderFactionId,
							name:
								row.defenderFactionName ?? `Faction ${row.defenderFactionId}`,
						},
			faction_id: row.defenderFactionId ?? null,
		},
		result: row.result ?? "",
		finishing_hit_effects: row.isStricken ? [{ name: "stricken" }] : [],
	};
}

async function getAttacksFromFeedByIds(
	ids: number[],
): Promise<{ attacks: OutgoingAttack[]; missingIds: number[] }> {
	if (ids.length === 0) return { attacks: [], missingIds: [] };

	const rows = await db
		.select()
		.from(factionAttackLogs)
		.where(inArray(factionAttackLogs.attackId, ids));
	const rowsById = new Map(rows.map((row) => [row.attackId, row]));

	const attacks: OutgoingAttack[] = [];
	const missingIds: number[] = [];
	for (const id of ids) {
		const row = rowsById.get(id);
		if (row) attacks.push(attackFromFeedRow(row));
		else missingIds.push(id);
	}
	return { attacks, missingIds };
}

/**
 * One family key sees only its own faction's outgoing feed. Both Subversive
 * family factions can merc on the same contract, so every registered key has
 * to be walked and the results deduplicated by attack id.
 */
async function fetchOutgoingAttacksForKey(
	apiKey: string,
	contractStartSec: number,
	contractEndSec: number | null,
): Promise<OutgoingAttack[]> {
	const apiClient = new TornApiClient({ defaultApiKey: apiKey });
	const found: OutgoingAttack[] = [];
	let currentQueryParams: Record<string, unknown> = {
		filters: "outgoing",
		sort: "DESC",
		limit: 100,
	};
	let page = 1;
	const MAX_PAGES = 10;
	let reachedStop = false;

	while (page <= MAX_PAGES && !reachedStop) {
		const attacksRes = (await apiClient.get("/faction/attacks", {
			apiKey,
			queryParams: currentQueryParams,
		})) as {
			attacks?: OutgoingAttack[];
			_metadata?: { links?: { next?: string } };
		};

		const attacks = attacksRes.attacks ?? [];
		if (attacks.length === 0) break;

		for (const attack of attacks) {
			const attackEnded = resolveAttackEnded(attack);
			if (attackEnded > 0 && attackEnded < contractStartSec) {
				reachedStop = true;
				break;
			}
			if (contractEndSec && attackEnded > contractEndSec) continue;
			found.push(attack);
		}

		if (reachedStop) break;

		const nextLink = attacksRes._metadata?.links?.next;
		if (!nextLink) break;

		try {
			const url = new URL(nextLink, "https://api.torn.com");
			const nextParams: Record<string, unknown> = {
				filters: "outgoing",
				sort: "DESC",
				limit: 100,
			};
			for (const [key, value] of url.searchParams.entries()) {
				if (key === "key" || key === "comment" || key === "timestamp") continue;
				const numeric = Number(value);
				nextParams[key] =
					!Number.isNaN(numeric) && String(numeric) === value ? numeric : value;
			}
			currentQueryParams = nextParams;
		} catch {
			break;
		}

		page++;
	}

	return found;
}

// Result eligibility and payout both come from the shared policy in
// `@sentinel/database`. This script used to carry its own copy of the
// disqualifying-result list and its own hospitalize-only payout rule, which is
// exactly how a backfill ends up paying a different rate than the live
// validator it is recovering hits for.

async function getMasterApiKeys(
	guildId: string,
): Promise<Array<{ factionId?: number; apiKey: string }>> {
	const keys: Array<{ factionId?: number; apiKey: string }> = [];
	const masterKey = getEncryptionKey();

	try {
		// Master keys are rows now. This used to read the
		// `merc:master_keys:<guildId>` JSON blob, which nothing writes any more, so
		// it silently found no keys at all and the script fell back to TORN_API_KEY.
		const masterKeyRows = await db
			.select({
				keyId: mercMasterKeys.keyId,
				factionId: mercMasterKeys.factionId,
			})
			.from(mercMasterKeys)
			.where(eq(mercMasterKeys.guildId, guildId));

		const factionByKeyId = new Map(
			masterKeyRows.map((row) => [row.keyId, row.factionId]),
		);
		const keyIds = masterKeyRows.map((row) => row.keyId);

		if (keyIds.length > 0) {
			const rows = await db
				.select()
				.from(guildApiKeys)
				.where(inArray(guildApiKeys.id, keyIds));

			for (const r of rows) {
				if (r.apiKeyEncrypted) {
					try {
						const plain = decryptApiKey(r.apiKeyEncrypted, masterKey);
						keys.push({ factionId: factionByKeyId.get(r.id), apiKey: plain });
					} catch {}
				}
			}
		}
	} catch {}

	if (keys.length === 0 && process.env.TORN_API_KEY) {
		keys.push({ apiKey: process.env.TORN_API_KEY });
	}

	return keys;
}

async function processSingleContract(
	contractRow: typeof mercContracts.$inferSelect,
) {
	const contract = mapRowToMercContract(contractRow);
	const line = "-".repeat(60);
	console.log(`\n${line}`);
	console.log(`Contract ID : ${contract.id}`);
	console.log(`Target      : ${contract.factionName} [${contract.factionId}]`);
	console.log(`Guild ID    : ${contract.guildId}`);
	console.log(
		`Status in DB: ${contractRow.status} (mapped: ${contract.status})`,
	);
	console.log(`Start Time  : ${contract.startTime}`);
	console.log(`End Time    : ${contract.endTime ?? "ongoing"}`);
	console.log(
		`Hit Price   : $${contract.hitPrice.toLocaleString()}${contract.strickenHitPrice ? ` (Stricken: $${contract.strickenHitPrice.toLocaleString()})` : ""}`,
	);
	const pauseCount = contract.pausedWindows?.length ?? 0;
	console.log(
		`Pause Windows: ${pauseCount > 0 ? JSON.stringify(contract.pausedWindows) : "none"}`,
	);
	console.log(`${line}`);

	if (APPLY && (CLEAR_PAUSE_WINDOWS || pauseCount > 0)) {
		console.log(`Clearing pause windows on contract ${contract.id}...`);
		await db
			.update(mercContracts)
			.set({
				pausedWindows: [],
				updatedAt: new Date(),
			})
			.where(eq(mercContracts.id, contract.id));
		console.log(`Cleared pause windows.`);
	}

	const keys = await getMasterApiKeys(contract.guildId);
	if (keys.length === 0) {
		console.warn(
			`  No master Torn API keys found for guild ${contract.guildId}. Skipping.`,
		);
		return;
	}

	const contractStartSec = Math.floor(
		new Date(contract.startTime).getTime() / 1000,
	);
	// 15-minute grace window after end_time to capture hits landed right at conclusion
	const contractEndSec = contract.endTime
		? Math.floor(new Date(contract.endTime).getTime() / 1000) + 900
		: null;

	const candidateById = new Map<number, OutgoingAttack>();

	if (ATTACK_IDS_ARG) {
		const ids = ATTACK_IDS_ARG.split(",")
			.map((s) => Number(s.trim()))
			.filter((n) => Number.isInteger(n) && n > 0);

		console.log(
			`  Loading ${ids.length} specified attack(s) from the faction attack feed: ${ids.join(", ")}`,
		);
		const { attacks, missingIds } = await getAttacksFromFeedByIds(ids);
		for (const attack of attacks) candidateById.set(attack.id, attack);
		if (missingIds.length > 0) {
			console.warn(
				`  ${missingIds.length} attack(s) not in faction_attack_logs: ${missingIds.join(", ")}. Register/refresh the owning family faction's key so the feed ingests them, then retry.`,
			);
		}
	} else {
		console.log(
			`  Fetching outgoing attacks for ${keys.length} family key(s) [${keys.map((key) => key.factionId).join(", ")}]...`,
		);
		for (const key of keys) {
			try {
				const attacks = await fetchOutgoingAttacksForKey(
					key.apiKey,
					contractStartSec,
					contractEndSec,
				);
				for (const attack of attacks) candidateById.set(attack.id, attack);
				console.log(
					`  Faction ${key.factionId}: ${attacks.length} attack(s) in contract timeframe.`,
				);
			} catch (err) {
				// One bad key must not hide hits visible through the others.
				console.warn(`  Faction ${key.factionId}: feed scan failed:`, err);
			}
		}
	}

	const candidateAttacks = [...candidateById.values()];
	console.log(
		`  Scanned ${candidateAttacks.length} unique attack(s) across ${keys.length} key(s) in contract timeframe.`,
	);

	const missedHitsToCredit: Array<{
		attackId: number;
		attackerId: number;
		attackerName: string;
		attackerFactionId?: number | null;
		attackerFactionName?: string | null;
		defenderId: number;
		defenderName: string;
		result: string;
		isStricken: boolean;
		ruleId?: string | null;
		payoutValue: number;
		timestamp: Date;
	}> = [];

	// Diagnostics: tally every reason a qualifying attack was dropped so a dry run
	// explains itself instead of silently reporting only what survived.
	const dropReasons: Record<string, number> = {
		no_participants: 0,
		outside_timeframe: 0,
		disqualifying_result: 0,
		wrong_defender_faction: 0,
		excluded_member: 0,
		already_recorded: 0,
	};
	let qualifying = 0;

	for (const attack of candidateAttacks) {
		if (!attack.attacker || !attack.defender) {
			dropReasons.no_participants++;
			continue;
		}
		const attackEndedForRules = resolveAttackEnded(attack);
		// Feed-sourced ids bypass the API's timeframe paging, so the window has
		// to be enforced here too or `--attack-ids` could credit an unrelated hit.
		if (
			attackEndedForRules > 0 &&
			(attackEndedForRules < contractStartSec ||
				(contractEndSec !== null && attackEndedForRules > contractEndSec))
		) {
			dropReasons.outside_timeframe++;
			continue;
		}
		const rules = effectiveRulesForHit(
			contract,
			attackEndedForRules > 0
				? attackEndedForRules
				: Math.floor(Date.now() / 1000),
		);

		if (!isMercResultCreditableForRules(rules, contract.mode, attack.result)) {
			dropReasons.disqualifying_result++;
			continue;
		}

		// The DEFENDER must belong to the target faction
		const defenderFactionId =
			attack.defender.faction?.id ?? attack.defender.faction_id ?? null;
		if (defenderFactionId !== contract.factionId) {
			dropReasons.wrong_defender_faction++;
			continue;
		}

		// Excluded members check
		if (contract.excludedMembers?.includes(attack.defender.id)) {
			dropReasons.excluded_member++;
			continue;
		}

		qualifying++;

		// Check if already recorded in database
		const alreadyInDb = await isAttackProcessed(attack.id, contract.id);
		if (alreadyInDb) {
			dropReasons.already_recorded++;
			continue;
		}

		const isStricken = Boolean(
			attack.finishing_hit_effects?.some(
				(e) => e.name.toLowerCase() === "stricken",
			),
		);

		// Same rule-aware payout the live validator applies, so a recovered hit
		// is worth exactly what it would have been worth live. Historical attacks
		// have no surviving alert, so the result identifies the rule.
		const resolved = resolveMercHitRule({
			rules,
			result: attack.result,
			fallback: {
				mode: contract.mode,
				hitPrice: contract.hitPrice,
				strickenHitPrice: contract.strickenHitPrice,
				strickenMode: contract.terms.strickenMode,
			},
		});
		// Rule-level exclusions matter when crediting too: historical attacks
		// have no surviving alert, so the resolved rule is all we have to decide
		// whether this defender was ever payable under these terms.
		if (resolved.rule?.excludedMembers?.includes(attack.defender.id)) {
			dropReasons.excluded_member++;
			continue;
		}

		const payoutValue = resolveMercHitPayout({
			mode: resolved.mode,
			result: attack.result,
			isStricken,
			hitPrice: resolved.hitPrice,
			strickenHitPrice: resolved.strickenHitPrice,
			strickenMode: resolved.strickenMode,
		});

		const resolvedEnded = resolveAttackEnded(attack);
		// Never fall back to "now": a fabricated timestamp silently corrupts the
		// hit history and any payout period derived from it.
		if (resolvedEnded <= 0) {
			console.warn(
				`  Attack ${attack.id} has no usable timestamp; skipping rather than stamping it with the current time.`,
			);
			continue;
		}
		const attackTimestampSec = resolvedEnded;

		missedHitsToCredit.push({
			attackId: attack.id,
			attackerId: attack.attacker.id,
			attackerName: attack.attacker.name,
			attackerFactionId: attack.attacker.faction?.id ?? null,
			attackerFactionName: attack.attacker.faction?.name ?? null,
			defenderId: attack.defender.id,
			defenderName: attack.defender.name,
			result: attack.result,
			isStricken,
			ruleId: resolved.rule?.id ?? null,
			payoutValue,
			timestamp: new Date(attackTimestampSec * 1000),
		});
	}

	console.log(
		`  ${qualifying} attack(s) hit the target faction and passed all contract rules.`,
	);
	console.log(`  Drop reasons: ${JSON.stringify(dropReasons)}`);

	if (missedHitsToCredit.length === 0) {
		console.log(`  No missed hits found for this contract.`);
		return;
	}

	console.log(
		`\n  FOUND ${missedHitsToCredit.length} MISSED HIT(S) FOR CONTRACT ${contract.id}:`,
	);

	// Decisive diagnostic: was the attack ever ingested into the shared feed?
	// Absent  -> the ingestion layer never saw it (backfill/watermark problem).
	// Present -> ingestion was fine and the validator chose not to credit it
	//            (contract gating problem). These need completely different fixes.
	const ingestRows = await db
		.select({
			attackId: factionAttackLogs.attackId,
			factionId: factionAttackLogs.factionId,
			direction: factionAttackLogs.direction,
			result: factionAttackLogs.result,
			startedAt: factionAttackLogs.startedAt,
			endedAt: factionAttackLogs.endedAt,
		})
		.from(factionAttackLogs)
		.where(
			inArray(
				factionAttackLogs.attackId,
				missedHitsToCredit.map((h) => h.attackId),
			),
		);
	const ingestedById = new Map(ingestRows.map((r) => [r.attackId, r]));

	console.table(
		missedHitsToCredit.map((h) => {
			const ingested = ingestedById.get(h.attackId);
			return {
				"Attack ID": h.attackId,
				Attacker: `${h.attackerName} [${h.attackerId}]`,
				Defender: `${h.defenderName} [${h.defenderId}]`,
				Result: h.result,
				Payout: `$${h.payoutValue.toLocaleString()}`,
				"Timestamp (TCT)": h.timestamp
					.toISOString()
					.replace("T", " ")
					.slice(0, 19),
				"Ingested?": ingested ? "YES" : "NO — never ingested",
				"Ingested as": ingested
					? `${ingested.direction} via faction ${ingested.factionId}`
					: "-",
			};
		}),
	);

	const neverIngested = missedHitsToCredit.filter(
		(h) => !ingestedById.has(h.attackId),
	).length;
	console.log(
		`  ${neverIngested} of ${missedHitsToCredit.length} were NEVER ingested (ingestion gap); ${missedHitsToCredit.length - neverIngested} were ingested but not credited (validator gating).`,
	);

	if (!APPLY) {
		console.log(
			`  Run with \`--apply --contract ${contract.id}\` to insert these hits.`,
		);
		return;
	}

	console.log(
		`  Inserting ${missedHitsToCredit.length} hit(s) into \`merc_contract_hits\`...`,
	);
	let creditedCount = 0;
	for (const hit of missedHitsToCredit) {
		const success = await recordMercContractHit({
			contractId: contract.id,
			guildId: contract.guildId,
			attackId: hit.attackId,
			attackerId: hit.attackerId,
			attackerName: hit.attackerName,
			attackerFactionId: hit.attackerFactionId,
			attackerFactionName: hit.attackerFactionName,
			defenderId: hit.defenderId,
			defenderName: hit.defenderName,
			result: hit.result,
			isStricken: hit.isStricken,
			ruleId: hit.ruleId,
			payoutValue: hit.payoutValue,
			timestamp: hit.timestamp,
		});

		if (success) {
			creditedCount++;
			console.log(
				`  Credited attack ${hit.attackId}: ${hit.attackerName} -> ${hit.defenderName} ($${hit.payoutValue.toLocaleString()})`,
			);
		}
	}

	// Currently a no-op: nothing writes
	// `merc:attack_validator:<guildId>:<contractId>:*` rows any more. The validator
	// consumes the shared faction attack feed and persists per-faction watermarks
	// in `worker_state`, so this is kept only so the reset still happens if that
	// key is ever reintroduced. Left as raw SQL because it targets the legacy
	// `system_states` table directly.
	await sqlClient`
		DELETE FROM system_states WHERE id LIKE ${`merc:attack_validator:${contract.guildId}:${contract.id}:%`}
	`;
	console.log(`  Reset validator watermark for contract ${contract.id}.`);
	console.log(`  Successfully credited ${creditedCount} hit(s)!`);
}

async function main() {
	console.log(
		`\n================================================================`,
	);
	console.log(
		`  Merc Contract Hit Recovery & Backfill — ${APPLY ? "APPLY" : "DRY RUN"}`,
	);
	console.log(
		`================================================================`,
	);

	try {
		const allRecentRows = await db
			.select()
			.from(mercContracts)
			.orderBy(sql`${mercContracts.createdAt} DESC`)
			.limit(10);

		if (allRecentRows.length === 0) {
			console.log("\nNo mercenary contracts found in database.\n");
			return;
		}

		console.log(`\nRecent Contracts in Database:`);
		console.table(
			allRecentRows.map((r, i) => ({
				"#": i + 1,
				"Contract ID": r.id,
				Target: `${r.factionName} [${r.factionId}]`,
				Status: r.status,
				"Start Time": r.startTime.toISOString().replace("T", " ").slice(0, 19),
				"End Time": r.endTime
					? r.endTime.toISOString().replace("T", " ").slice(0, 19)
					: "ongoing",
				"Pause Windows": Array.isArray(r.pausedWindows)
					? r.pausedWindows.length
					: 0,
			})),
		);

		let targetRows: (typeof mercContracts.$inferSelect)[] = [];

		if (TARGET_CONTRACT_ID && TARGET_CONTRACT_ID !== "all") {
			const found = allRecentRows.filter((r) => r.id === TARGET_CONTRACT_ID);
			if (found.length === 0) {
				const [fetched] = await db
					.select()
					.from(mercContracts)
					.where(eq(mercContracts.id, TARGET_CONTRACT_ID))
					.limit(1);
				if (fetched) {
					targetRows = [fetched];
				} else {
					console.error(`\nContract ID "${TARGET_CONTRACT_ID}" not found.`);
					return;
				}
			} else {
				targetRows = found;
			}
		} else {
			// Scan all recent contracts (last 10)
			console.log(
				`\nScanning all ${allRecentRows.length} recent contract(s)...`,
			);
			targetRows = allRecentRows;
		}

		for (const row of targetRows) {
			await processSingleContract(row);
		}

		console.log("\nFinished processing.\n");
	} catch (err) {
		console.error("Backfill failed:", err);
		process.exitCode = 1;
	} finally {
		await closeDatabase();
	}
}

await main();
