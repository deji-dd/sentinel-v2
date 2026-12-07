import {
	loadPersonalBountyState,
	type PersonalBountyState,
	type PersonalBountyTarget,
	savePersonalBountyMeta,
	upsertPersonalBountyTarget,
} from "@sentinel/database";
import type { UserProfileResponse } from "@sentinel/schemas";
import { getPersonalKey, tornApi, UserRateLimiter } from "@sentinel/torn-api";
import { isInTornHospital } from "@sentinel/utils";
import { type Context, Elysia, t } from "elysia";

import { notifyBountyDefeated } from "../../lib/service-client";
import { resolveUserSession } from "./subversive-target-finder";

export interface ClientBountyTarget {
	id: number;
	name: string;
	level: number;
	reward: number;
	fairFight: number | null;
	status: {
		state: string;
		description?: string;
		until?: number | null;
	};
	attackUrl: string;
}

export function toClientTarget(
	target: PersonalBountyTarget,
	attackerBsScore?: number,
): ClientBountyTarget {
	let ff = target.fairFight;
	if (
		attackerBsScore &&
		attackerBsScore > 0 &&
		target.estimatedBs &&
		target.estimatedBs > 0
	) {
		const defenderScore = 2 * Math.sqrt(target.estimatedBs);
		const rawFF = 1 + (8 / 3) * (defenderScore / attackerBsScore);
		ff = Math.max(1.0, Number(rawFF.toFixed(2)));
	}

	return {
		id: target.id,
		name: target.name,
		level: target.level,
		reward: target.reward,
		fairFight: ff,
		status: target.status,
		attackUrl: target.attackUrl,
	};
}

const recheckRateLimiter = new UserRateLimiter(50, 60_000);

/**
 * How long the assembled bounty board is served from RAM.
 *
 * The userscript polls this endpoint while its panel is open, and the scheduler
 * only republishes the pool every 5 minutes. Rebuilding the board from two
 * database queries on every poll therefore bought no freshness: it just
 * multiplied one row read (plus the personal-key lookup in the auth check) by
 * every open panel. A few seconds bounds staleness well inside the scheduler
 * cadence while collapsing a burst of polls into one read. Set to 0 to disable.
 */
const BOUNTY_STATE_CACHE_MS = (() => {
	const configured = Number(process.env.SUBVERSIVE_BOUNTY_CACHE_MS);
	return Number.isFinite(configured) && configured >= 0 ? configured : 3_000;
})();

let inMemoryBountyStateCache: PersonalBountyState | null = null;
let bountyStateCachedAt = 0;
let bountyStateLoad: Promise<PersonalBountyState> | null = null;
let bountyStateGeneration = 0;
let isMockOverride = false;

export function setMockBountyStateObject(
	state: PersonalBountyState | null,
): void {
	inMemoryBountyStateCache = state;
	isMockOverride = state !== null;
}

export const setBountyStateObject = setMockBountyStateObject;

/**
 * Drops the short-lived board cache so the next read sees rows written by this
 * process (the scheduler's writes are picked up when the window expires).
 */
export function invalidateBountyStateObject(): void {
	bountyStateGeneration++;
	bountyStateCachedAt = 0;
	bountyStateLoad = null;
}

export async function getBountyStateObject(): Promise<PersonalBountyState> {
	if (isMockOverride && inMemoryBountyStateCache) {
		return inMemoryBountyStateCache;
	}

	if (
		inMemoryBountyStateCache &&
		Date.now() - bountyStateCachedAt < BOUNTY_STATE_CACHE_MS
	) {
		return inMemoryBountyStateCache;
	}

	// Coalesce concurrent polls: one database read feeds every request that
	// arrives while it is in flight, instead of one read per request.
	if (bountyStateLoad) return bountyStateLoad;

	const generation = bountyStateGeneration;
	const load = (async () => {
		try {
			// Targets are rows in `personal_bounty_targets`; the counters live in
			// `worker_state`. The cache below is only a fallback for a DB outage.
			const state = await loadPersonalBountyState();
			if (generation === bountyStateGeneration) {
				inMemoryBountyStateCache = state;
			}
		} catch {
			// Fallback to in-memory cache if DB is offline
		} finally {
			// Cache successes and failures alike for the window: a struggling
			// database must not be retried by every open panel once a second.
			// A read superseded by `invalidateBountyStateObject` must not stamp a
			// fresh window on state that predates the write that invalidated it.
			if (generation === bountyStateGeneration) {
				bountyStateCachedAt = Date.now();
			}
		}

		return (
			inMemoryBountyStateCache ?? {
				readyTargets: [],
				hospitalQueue: [],
				lastSyncTimestamp: 0,
				targetCount: 0,
			}
		);
	})();

	bountyStateLoad = load;
	void load.finally(() => {
		if (bountyStateLoad === load) bountyStateLoad = null;
	});
	return load;
}

/**
 * Authenticates request against the registered personal key or an active Subversive session token.
 */
async function authenticatePersonalRequest(
	authHeader?: string | null,
	apiKeyHeader?: string | null,
): Promise<boolean> {
	let providedKey = "";
	if (apiKeyHeader) {
		providedKey = apiKeyHeader.trim();
	} else if (authHeader) {
		const parts = authHeader.split(" ");
		if (parts.length === 2 && parts[0]?.toLowerCase() === "bearer") {
			providedKey = parts[1]?.trim() ?? "";
		} else {
			providedKey = authHeader.trim();
		}
	}

	if (!providedKey) return false;

	// 1. Validate against Subversive Target Finder session token first.
	//
	// The userscript's hot polling path is always a `satf_` token, and its
	// sessions live in RAM. Checking the personal key first made every one of
	// those polls pay a `api_keys` lookup for a key it could never match.
	if (providedKey.startsWith("satf_")) {
		const session = await resolveUserSession(providedKey);
		if (session?.isActive) {
			return true;
		}
	}

	// 2. Validate against personal API key
	const personalKey = await getPersonalKey();
	if (personalKey?.apiKey && providedKey === personalKey.apiKey) {
		return true;
	}

	return false;
}

export const personalBountiesRoutes = new Elysia({
	prefix: "/personal/bounties",
})
	// ─── GET /v2/personal/bounties ───────────────────────────
	.get(
		"/",
		async ({ headers, query, set }) => {
			const authHeader = headers.authorization;
			const apiKeyHeader = headers["x-api-key"];

			let providedKey = "";
			if (apiKeyHeader) {
				providedKey = apiKeyHeader.trim();
			} else if (authHeader) {
				const parts = authHeader.split(" ");
				if (parts.length === 2 && parts[0]?.toLowerCase() === "bearer") {
					providedKey = parts[1]?.trim() ?? "";
				} else {
					providedKey = authHeader.trim();
				}
			}

			const isAuthorized = await authenticatePersonalRequest(
				authHeader,
				apiKeyHeader,
			);
			if (!isAuthorized) {
				set.status = 401;
				return {
					error: "Unauthorized. Valid personal API key required.",
				};
			}

			let attackerBsScore = 0;
			if (providedKey.startsWith("satf_")) {
				const session = await resolveUserSession(providedKey);
				if (session?.bsScore) {
					attackerBsScore = session.bsScore;
				}
			}

			const state = await getBountyStateObject();
			const minBounty = Number(query.minBounty ?? 100_000);
			const maxFF = Number(query.maxFF ?? 4.0);
			const nowSec = Math.floor(Date.now() / 1000);

			// Filter ready targets
			const readyTargets = state.readyTargets
				.map((t) => toClientTarget(t, attackerBsScore))
				.filter((t) => {
					if (t.reward < minBounty) return false;
					if (t.fairFight !== null && t.fairFight > maxFF) return false;
					return true;
				});

			// Filter and update remaining seconds for hospital queue
			const hospitalQueue = state.hospitalQueue
				.map((t) => {
					const until = t.status.until ?? nowSec;
					return {
						...toClientTarget(t, attackerBsScore),
						secondsRemaining: Math.max(0, until - nowSec),
					};
				})
				.filter((t) => {
					if (t.reward < minBounty) return false;
					if (t.fairFight !== null && t.fairFight > maxFF) return false;
					return true;
				})
				.sort((a, b) => a.secondsRemaining - b.secondsRemaining);

			return {
				readyTargets,
				hospitalQueue,
				lastSyncTimestamp: state.lastSyncTimestamp,
				totalCount: readyTargets.length + hospitalQueue.length,
				pendingCount: state.pendingCount ?? 0,
			};
		},
		{
			query: t.Object({
				minBounty: t.Optional(t.String()),
				maxFF: t.Optional(t.String()),
			}),
			headers: t.Object({
				authorization: t.Optional(t.String()),
				"x-api-key": t.Optional(t.String()),
			}),
			detail: {
				summary: "Get Personal Bounty Targets",
				description:
					"Returns active ready targets and hospital countdown queue filtered by min bounty and max Fair Fight.",
			},
		},
	)

	// ─── POST /v2/personal/bounties/recheck ──────────────────
	.post(
		"/recheck",
		async ({ headers, body, set }) => {
			const authHeader = headers.authorization;
			const apiKeyHeader = headers["x-api-key"];

			const isAuthorized = await authenticatePersonalRequest(
				authHeader,
				apiKeyHeader,
			);
			if (!isAuthorized) {
				set.status = 401;
				return {
					error: "Unauthorized. Valid personal API key required.",
				};
			}

			const personalKey = await getPersonalKey();
			if (!personalKey?.apiKey) {
				set.status = 500;
				return { error: "Personal API key not configured on server." };
			}

			const targetId = Number(body.targetId);
			if (!targetId || targetId <= 0) {
				set.status = 400;
				return { error: "Invalid targetId provided." };
			}

			const nowSec = Math.floor(Date.now() / 1000);
			try {
				await recheckRateLimiter.waitIfNeeded(personalKey.userId);
				const profileRes = (await tornApi.getPersonal("/user/{id}/profile", {
					pathParams: { id: targetId },
				})) as UserProfileResponse;

				const profile = profileRes.profile;
				if (!profile) {
					set.status = 404;
					return { error: "Target profile not found." };
				}

				const state = await getBountyStateObject();
				const existing =
					state.readyTargets.find((t) => t.id === targetId) ??
					state.hospitalQueue.find((t) => t.id === targetId);

				const updatedTarget: PersonalBountyTarget = {
					id: targetId,
					name: profile.name,
					level: profile.level,
					reward: existing?.reward ?? 0,
					fairFight: existing?.fairFight ?? null,
					estimatedBs: existing?.estimatedBs ?? null,
					age: profile.age,
					status: {
						state: profile.status.state,
						description: profile.status.description,
						until: profile.status.until,
					},
					attackUrl: `https://www.torn.com/page.php?sid=attack&user2ID=${targetId}`,
					lastCheckedAt: nowSec,
				};

				// Re-place the target into whichever queue its new status implies.
				const nextReady = state.readyTargets.filter((t) => t.id !== targetId);
				const nextHosp = state.hospitalQueue.filter((t) => t.id !== targetId);

				// Only a stay inside Torn is a wait-for-the-exit target: Torn reports a
				// member hospitalised abroad with the same Hospital state and a live
				// timer, and that timer ends somewhere the user cannot attack from Torn.
				// Traveling, Abroad and Jail bounties are already dropped from both lists;
				// an overseas hospital now behaves the same way.
				const stLower = (profile.status.state || "").toLowerCase();
				if (stLower === "okay") {
					nextReady.push(updatedTarget);
				} else if (isInTornHospital(profile.status)) {
					const until = profile.status.until ?? nowSec;
					nextHosp.push({
						...updatedTarget,
						secondsRemaining: Math.max(0, until - nowSec),
					});
				}

				nextReady.sort((a, b) => b.reward - a.reward);
				nextHosp.sort((a, b) => a.secondsRemaining - b.secondsRemaining);

				// One row moves between the queues; no other target is rewritten,
				// and a concurrent scheduler cycle cannot be reverted by this write.
				const reProfiledQueue: "ready" | "hospital" = nextReady.some(
					(t) => t.id === targetId,
				)
					? "ready"
					: "hospital";
				const reProfiledSeconds = nextHosp.find(
					(t) => t.id === targetId,
				)?.secondsRemaining;
				await upsertPersonalBountyTarget(
					updatedTarget,
					reProfiledQueue,
					reProfiledSeconds ?? null,
				);
				await savePersonalBountyMeta({
					lastSyncTimestamp: nowSec,
					pendingCount: state.pendingCount ?? 0,
				});
				// The target may have moved between queues, so the next poll must
				// rebuild the board rather than serve the previous window's copy.
				invalidateBountyStateObject();

				return {
					success: true,
					target: toClientTarget(updatedTarget),
				};
			} catch (err) {
				set.status = 500;
				return {
					error:
						err instanceof Error
							? err.message
							: "Failed to recheck target status.",
				};
			}
		},
		{
			body: t.Object({
				targetId: t.Number(),
			}),
			headers: t.Object({
				authorization: t.Optional(t.String()),
				"x-api-key": t.Optional(t.String()),
			}),
			detail: {
				summary: "Recheck Target Status",
				description:
					"Executes an on-demand profile query for instant hospital and state accuracy.",
			},
		},
	)

	// ─── POST /v2/personal/bounties/defeat ────────────────────
	.post(
		"/defeat",
		async ({ body, headers, set }) => {
			const authHeader = headers.authorization;
			const apiKeyHeader = headers["x-api-key"];

			const isAuthorized = await authenticatePersonalRequest(
				authHeader,
				apiKeyHeader,
			);
			if (!isAuthorized) {
				set.status = 401;
				return {
					error: "Unauthorized. Valid personal API key required.",
				};
			}

			const targetId = Number(body.targetId);
			if (!targetId || Number.isNaN(targetId)) {
				set.status = 400;
				return { error: "targetId is required and must be a valid number." };
			}

			const outcome = body.outcome ? String(body.outcome) : "Hospitalized";
			const nowSec = Math.floor(Date.now() / 1000);
			const defaultHospitalDuration = 1800; // 30 minutes

			const state = await getBountyStateObject();
			const existing =
				state.readyTargets.find((t) => t.id === targetId) ??
				state.hospitalQueue.find((t) => t.id === targetId);

			const nextReady = state.readyTargets.filter((t) => t.id !== targetId);
			const nextHosp = state.hospitalQueue.filter((t) => t.id !== targetId);

			if (existing) {
				nextHosp.push({
					...existing,
					status: {
						state: "Hospital",
						description: outcome,
						until: nowSec + defaultHospitalDuration,
					},
					secondsRemaining: defaultHospitalDuration,
					lastCheckedAt: nowSec,
				});
			}

			nextReady.sort((a, b) => b.reward - a.reward);
			nextHosp.sort((a, b) => a.secondsRemaining - b.secondsRemaining);

			inMemoryBountyStateCache = {
				readyTargets: nextReady,
				hospitalQueue: nextHosp,
				lastSyncTimestamp: nowSec,
				targetCount: nextReady.length + nextHosp.length,
				pendingCount: state.pendingCount ?? 0,
			};
			bountyStateCachedAt = Date.now();

			try {
				// Only the defeated target's row changes; every other target is
				// left exactly as the scheduler last wrote it.
				const defeated = nextHosp.find((t) => t.id === targetId);
				if (defeated) {
					await upsertPersonalBountyTarget(
						defeated,
						"hospital",
						defeated.secondsRemaining,
					);
				}
				await savePersonalBountyMeta({
					lastSyncTimestamp: nowSec,
					pendingCount: state.pendingCount ?? 0,
				});
			} catch {
				// Non-fatal if DB is unreachable in tests
			}

			// Notify worker over the worker-events queue
			await notifyBountyDefeated(targetId, outcome).catch(() => false);

			return {
				success: true,
				targetId,
				message: `Target ${targetId} marked as defeated.`,
			};
		},
		{
			body: t.Object({
				targetId: t.Number(),
				outcome: t.Optional(t.String()),
			}),
			headers: t.Object({
				authorization: t.Optional(t.String()),
				"x-api-key": t.Optional(t.String()),
			}),
			detail: {
				summary: "Record Target Defeat",
				description:
					"Notifies system that user defeated a bounty target, instantly moving them to hospitalQueue.",
			},
		},
	)

	// ─── GET /script & /script.user.js (Serve Userscript for 1-Click Install) ──────
	.get(
		"/script",
		async ({ query, set }) => {
			return servePersonalUserscript(query, set);
		},
		{
			query: t.Object({
				env: t.Optional(t.String()),
			}),
			detail: {
				summary: "Serve Userscript",
				description:
					"Serves the Personal Bounty Finder userscript with optional dev environment override.",
			},
		},
	)
	.get(
		"/script.user.js",
		async ({ query, set }) => {
			return servePersonalUserscript(query, set);
		},
		{
			query: t.Object({
				env: t.Optional(t.String()),
			}),
			detail: {
				summary: "Serve Userscript directly for Tampermonkey",
				description:
					"Serves the Personal Bounty Finder userscript with .user.js extension for direct installation.",
			},
		},
	);

async function servePersonalUserscript(
	query: { env?: string },
	set: Context["set"],
) {
	const candidates = [
		`${process.cwd()}/scripts/personal-bounty-finder.user.js`,
		`${process.cwd()}/../../scripts/personal-bounty-finder.user.js`,
	];
	let file = Bun.file(candidates[0] ?? "");
	if (!(await file.exists())) {
		file = Bun.file(candidates[1] ?? "");
	}
	if (!(await file.exists())) {
		set.status = 404;
		return "Userscript file not found.";
	}

	let content = await file.text();
	if (query.env === "dev") {
		content = content
			.replace(
				/apiUrl:\s*"https:\/\/sentinel\.blasted-labs\.tech"/g,
				'apiUrl: "http://localhost:3000"',
			)
			.replace(
				/@name\s+Bounty Target Finder/,
				"@name         Bounty Target Finder (DEV)",
			)
			.replace(
				/@downloadURL\s+https:\/\/sentinel\.blasted-labs\.tech\/api\/v1\/personal\/bounties\/script\.user\.js/,
				"@downloadURL  http://localhost:3000/v2/personal/bounties/script.user.js?env=dev",
			)
			.replace(
				/@updateURL\s+https:\/\/sentinel\.blasted-labs\.tech\/api\/v1\/personal\/bounties\/script\.user\.js/,
				"@updateURL    http://localhost:3000/v2/personal/bounties/script.user.js?env=dev",
			);
	}

	set.headers["content-type"] = "text/javascript; charset=utf-8";
	set.headers["cache-control"] = "no-cache";
	return content;
}
