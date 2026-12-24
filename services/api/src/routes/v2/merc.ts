import {
	createMercContract,
	db,
	DEFAULT_MERC_CONTRACT_MODE,
	eq,
	getMercChannelConfig,
	getMercContractHits,
	getMercContracts,
	getMercContractSummary,
	getMercContractToken,
	guildConfigs,
	mapRowToMercContract,
	markMercContractTokenUsed,
	mercContracts,
	normalizeMercRules,
	resolveMercStrickenMode,
	resolveMercStrickenTerms,
	updateMercContract,
} from "@sentinel/database";
import {
	getNextSubversiveUserKey,
	markSubversiveKeyDisabled,
	recordSubversiveKeySuccess,
} from "@sentinel/torn-api";
import { Elysia, t } from "elysia";

import { env } from "../../config/env";
import { notifyBotAction } from "../../lib/bot-events";
import { isInternalBotRequest } from "../../lib/internal-bot-auth";
import {
	issueMercControlToken,
	MERC_CONTROL_COOKIE,
	MERC_CONTROL_HEADER,
	MERC_CONTROL_TTL_MS,
	verifyMercControlToken,
} from "../../lib/merc-control";
import { resolveDiscordTornUser } from "../../lib/resolve-discord-torn-user";
import {
	requestMercClaimTarget,
	requestMercReleaseTarget,
} from "../../lib/service-client";
import { authPlugin } from "../../middleware/auth";
import { isTrustedMutationOrigin } from "../../middleware/cors";
import { verifyGuildAdmin } from "./guilds";

interface ParsedWar {
	id: number;
	start: number;
	end: number | null;
	target: number;
	winner: number | null;
	factions: Array<{ id: number; name: string }>;
}

/**
 * One full mini-contract in a contract's ordered rule set. Mode and price are
 * per rule so different target buckets can be bought on different terms.
 */
const mercRuleSchema = t.Object({
	id: t.Optional(t.String()),
	name: t.Optional(t.Nullable(t.String())),
	statuses: t.Object({
		online: t.Boolean(),
		idle: t.Boolean(),
		offline: t.Boolean(),
	}),
	idleDurationMinutes: t.Optional(t.Nullable(t.Number())),
	offlineDurationMinutes: t.Optional(t.Nullable(t.Number())),
	strickenMode: t.Optional(
		t.Union([
			t.Literal("none"),
			t.Literal("allowed"),
			t.Literal("preferred"),
			t.Literal("only"),
		]),
	),
	levelRange: t.Tuple([t.Number(), t.Number()]),
	mode: t.Union([
		t.Literal("hospitalize"),
		t.Literal("assist"),
		t.Literal("mug"),
	]),
	hitPrice: t.Number(),
	strickenHitPrice: t.Optional(t.Nullable(t.Number())),
	// A rule is a full mini-contract: its own pre-war start offset and its own
	// exclusion list must survive client submission just like the admin path.
	startMinutesBeforeWar: t.Optional(t.Nullable(t.Number())),
	excludedMembers: t.Optional(t.Array(t.Number())),
});

/**
 * Session-auth path for contract pause/resume (audit M5): a Sentinel
 * owner/admin, or someone who is a Discord admin of the contract's guild.
 * The separate capability token path is verified in the toggle handler.
 */
async function canManageMercContract(
	user: { role?: string; discordId?: string | null } | null | undefined,
	guildId: string,
): Promise<boolean> {
	if (!user) return false;
	if (user.role === "owner" || user.role === "admin") return true;
	return verifyGuildAdmin(user, guildId);
}

type MercControlSource = "header" | "cookie" | "body";

/**
 * Extracts the scoped control token from header, cookie or body, and remembers
 * where it came from: a cookie is an ambient browser credential and therefore
 * needs an Origin check, while an explicit header/body token is not. Query
 * strings are deliberately not accepted (they leak into access logs/history).
 */
function readMercControlToken(
	headers: unknown,
	cookie: unknown,
	body: unknown,
): { token: string; source: MercControlSource } | null {
	const headerToken = (headers as Record<string, unknown>)[MERC_CONTROL_HEADER];
	if (typeof headerToken === "string" && headerToken.length > 0) {
		return { token: headerToken, source: "header" };
	}

	const cookieValue = (
		cookie as Record<string, { value?: unknown } | undefined>
	)[MERC_CONTROL_COOKIE]?.value;
	if (typeof cookieValue === "string" && cookieValue.length > 0) {
		return { token: cookieValue, source: "cookie" };
	}

	const bodyToken = (body as { controlToken?: unknown } | null | undefined)
		?.controlToken;
	if (typeof bodyToken === "string" && bodyToken.length > 0) {
		return { token: bodyToken, source: "body" };
	}

	return null;
}

export const mercRoutes = new Elysia({ prefix: "/merc" })
	// session derive so the receipt control can also accept an admin login
	.use(authPlugin)
	// ─── GET /v2/merc/contract-session ─────────────────────────────────────────
	.get(
		"/contract-session",
		async ({ query, set }) => {
			const tokenStr = query.token?.trim();
			if (!tokenStr) {
				set.status = 400;
				return { valid: false, error: "Missing session token." };
			}

			const tokenRow = await getMercContractToken(tokenStr);
			if (!tokenRow) {
				set.status = 404;
				return {
					valid: false,
					error: "Contract session not found or invalid.",
				};
			}

			if (tokenRow.used) {
				set.status = 410;
				return {
					valid: false,
					error: "This contract creation link has already been used.",
				};
			}

			if (new Date() > new Date(tokenRow.expiresAt)) {
				set.status = 410;
				return {
					valid: false,
					error: "This contract creation link has expired.",
				};
			}

			// Check if faction already has an active or upcoming contract
			const existingContracts = await getMercContracts(tokenRow.guildId);
			const activeContract = existingContracts.find(
				(c) =>
					c.factionId === tokenRow.factionId &&
					(c.status === "active" || c.status === "upcoming"),
			);
			if (activeContract) {
				return {
					valid: false,
					error: `Faction ${tokenRow.factionId} already has an active or upcoming contract in progress. The initial contract must end before a new contract can be created.`,
				};
			}

			const [gConfig] = await db
				.select({
					mercDefaultHitPrice: guildConfigs.mercDefaultHitPrice,
					mercDefaultStrickenHitPrice: guildConfigs.mercDefaultStrickenHitPrice,
				})
				.from(guildConfigs)
				.where(eq(guildConfigs.guildId, tokenRow.guildId));

			const standardHitPrice = gConfig?.mercDefaultHitPrice ?? 3000000;
			const strickenHitPrice = gConfig?.mercDefaultStrickenHitPrice ?? 4000000;

			return {
				valid: true,
				token: tokenRow.token,
				guildId: tokenRow.guildId,
				channelId: tokenRow.channelId,
				discordUserId: tokenRow.discordUserId,
				discordUsername: tokenRow.discordUsername,
				factionId: tokenRow.factionId,
				factionName: tokenRow.factionName,
				standardHitPrice,
				strickenHitPrice,
				expiresAt: tokenRow.expiresAt.toISOString(),
			};
		},
		{
			query: t.Object({
				token: t.String(),
			}),
			detail: {
				summary: "Validate Contract Creation Session Token",
				description:
					"Validates a single-use token generated by the Discord bot for client contract creation.",
			},
		},
	)

	// ─── GET /v2/merc/factions/validate ────────────────────────────────────────
	.get(
		"/factions/validate",
		async ({ query, set }) => {
			const tokenStr = query.token?.trim();
			const factionIdNum = Number.parseInt(query.factionId ?? "", 10);

			if (Number.isNaN(factionIdNum) || factionIdNum <= 0) {
				set.status = 400;
				return {
					valid: false,
					error: "Please provide a valid numeric Faction ID.",
				};
			}

			// Validate token if provided
			if (tokenStr) {
				const tokenRow = await getMercContractToken(tokenStr);
				if (
					!tokenRow ||
					tokenRow.used ||
					new Date() > new Date(tokenRow.expiresAt)
				) {
					set.status = 401;
					return {
						valid: false,
						error: "Invalid or expired contract session token.",
					};
				}
			}

			const keyObj = await getNextSubversiveUserKey();
			const apiKey = keyObj?.apiKey ?? process.env.TORN_API_KEY;

			if (!apiKey) {
				set.status = 503;
				return {
					valid: false,
					error: "No active Torn API key available in key pool or environment.",
				};
			}

			try {
				const tornUrl = new URL("https://api.torn.com/v2/faction");
				tornUrl.searchParams.set("id", String(factionIdNum));
				tornUrl.searchParams.set("selections", "basic,rankedwars");
				tornUrl.searchParams.set("key", apiKey);
				tornUrl.searchParams.set("comment", "SentinelMerc");

				const response = await fetch(tornUrl.toString(), {
					headers: {
						Authorization: `ApiKey ${apiKey}`,
						"X-Http-Status-Codes": "true",
					},
					signal: AbortSignal.timeout(10_000),
				});

				const payload: unknown = await response.json().catch(() => null);
				const data =
					payload !== null && typeof payload === "object"
						? (payload as Record<string, unknown>)
						: null;

				// Torn v2 keeps the same error body but now also sends a real HTTP
				// status. Parse the body first so key-health bookkeeping still sees
				// the Torn error code instead of only the status.
				if (data?.error && typeof data.error === "object") {
					const err = data.error as { code?: number; error?: string };
					if (
						keyObj &&
						(err.code === 2 || err.code === 13 || err.code === 10)
					) {
						markSubversiveKeyDisabled(keyObj.apiKey, err.code);
					}
					return {
						valid: false,
						error:
							err.error ?? "Failed to fetch faction information from Torn.",
					};
				}

				if (!response.ok) {
					return {
						valid: false,
						error: `Torn API request failed with status ${response.status}`,
					};
				}

				if (!data) {
					return {
						valid: false,
						error: "Torn API returned an invalid response.",
					};
				}

				if (keyObj) {
					recordSubversiveKeySuccess(keyObj.apiKey);
				}

				const basic =
					(data.basic as Record<string, unknown> | undefined) ?? data;
				const factionName =
					typeof basic.name === "string" && basic.name
						? basic.name
						: `Faction ${factionIdNum}`;
				const tag = typeof basic.tag === "string" ? basic.tag : null;

				const parsedWars: ParsedWar[] = [];
				const rawRanked =
					data.rankedwars ??
					(data.wars as Record<string, unknown> | undefined)?.ranked ??
					data.warfareranked;

				if (Array.isArray(rawRanked)) {
					for (const item of rawRanked) {
						if (typeof item === "object" && item !== null) {
							const w = item as Record<string, unknown>;
							const id = Number(w.id ?? w.war_id ?? 0);
							const start = Number(w.start ?? 0);
							const end =
								w.end !== null && w.end !== undefined ? Number(w.end) : null;
							const target = Number(w.target ?? 0);
							const winner =
								w.winner !== null && w.winner !== undefined
									? Number(w.winner)
									: null;
							const facs = Array.isArray(w.factions)
								? (w.factions as Array<{ id: number; name: string }>)
								: [];
							parsedWars.push({
								id,
								start,
								end,
								target,
								winner,
								factions: facs,
							});
						}
					}
				} else if (typeof rawRanked === "object" && rawRanked !== null) {
					for (const [key, val] of Object.entries(rawRanked)) {
						if (typeof val === "object" && val !== null) {
							const v = val as Record<string, unknown>;
							const innerWar =
								(v.war as Record<string, unknown> | undefined) ?? v;
							const id = Number(innerWar.id ?? key);
							const start = Number(innerWar.start ?? 0);
							const end =
								innerWar.end !== null && innerWar.end !== undefined
									? Number(innerWar.end)
									: null;
							const target = Number(innerWar.target ?? 0);
							const winner =
								innerWar.winner !== null && innerWar.winner !== undefined
									? Number(innerWar.winner)
									: null;
							let facs: Array<{ id: number; name: string }> = [];
							if (Array.isArray(v.factions)) {
								facs = v.factions as Array<{ id: number; name: string }>;
							} else if (
								typeof v.factions === "object" &&
								v.factions !== null
							) {
								facs = Object.entries(v.factions).map(([fId, fObj]) => ({
									id: Number(fId),
									name:
										typeof (fObj as { name?: string }).name === "string"
											? (fObj as { name: string }).name
											: `Faction ${fId}`,
								}));
							}
							parsedWars.push({
								id,
								start,
								end,
								target,
								winner,
								factions: facs,
							});
						}
					}
				}

				const nowSec = Math.floor(Date.now() / 1000);
				const activeWar = parsedWars.find(
					(w) =>
						w.start <= nowSec &&
						(!w.end || w.end === 0 || w.end > nowSec) &&
						w.winner === null,
				);

				const upcomingWar = parsedWars
					.filter((w) => w.start > nowSec && w.winner === null)
					.sort((a, b) => a.start - b.start)[0];

				let warStatus: "no_war" | "upcoming" | "active" = "no_war";
				let chosenWar: ParsedWar | null = null;

				if (activeWar) {
					warStatus = "active";
					chosenWar = activeWar;
				} else if (upcomingWar) {
					warStatus = "upcoming";
					chosenWar = upcomingWar;
				}

				let opponent: { id: number; name: string } | null = null;
				if (chosenWar && Array.isArray(chosenWar.factions)) {
					const opp = chosenWar.factions.find((f) => f.id !== factionIdNum);
					if (opp) {
						opponent = { id: opp.id, name: opp.name };
					}
				}

				// Pre-fetch faction members for target exclusion list
				let members: Array<{ id: number; name: string; level: number }> = [];
				try {
					const memUrl = new URL(
						`https://api.torn.com/v2/faction/${factionIdNum}/members`,
					);
					memUrl.searchParams.set("key", apiKey);
					memUrl.searchParams.set("comment", "SentinelMerc");
					const memRes = await fetch(memUrl.toString(), {
						headers: {
							Authorization: `ApiKey ${apiKey}`,
							"X-Http-Status-Codes": "true",
						},
						signal: AbortSignal.timeout(10_000),
					});
					if (memRes.ok) {
						const memData = (await memRes.json()) as Record<string, unknown>;
						if (Array.isArray(memData.members)) {
							members = memData.members.map((m: unknown) => {
								const mem = m as Record<string, unknown>;
								return {
									id: Number(mem.id ?? 0),
									name: String(mem.name ?? `Member ${mem.id}`),
									level: Number(mem.level ?? 1),
								};
							});
						}
					}
				} catch {
					// Gracefully fall back if member pre-fetch fails
				}
				members.sort((a, b) => a.name.localeCompare(b.name));

				return {
					valid: true,
					id: factionIdNum,
					name: factionName,
					tag,
					warStatus,
					members,
					war: chosenWar
						? {
								id: chosenWar.id,
								start: chosenWar.start,
								end: chosenWar.end,
								target: chosenWar.target,
								opponent,
							}
						: null,
				};
			} catch (err) {
				return {
					valid: false,
					error:
						err instanceof Error
							? err.message
							: "Failed to validate faction war status.",
				};
			}
		},
		{
			query: t.Object({
				factionId: t.String(),
				token: t.Optional(t.String()),
			}),
			detail: {
				summary: "Validate Faction & Detect War Status (Client & Admin)",
				description:
					"Validates a Torn faction ID, pre-fetches member list for exclusions, and detects live or upcoming ranked wars.",
			},
		},
	)

	// ─── GET /v2/merc/factions/:factionId/members ──────────────────────────────
	.get(
		"/factions/:factionId/members",
		async ({ params, query, set }) => {
			const factionIdNum = Number.parseInt(params.factionId ?? "", 10);
			if (Number.isNaN(factionIdNum) || factionIdNum <= 0) {
				set.status = 400;
				return {
					members: [],
					error: "Please provide a valid numeric Faction ID.",
				};
			}

			const tokenStr = query.token?.trim();
			if (tokenStr) {
				const tokenRow = await getMercContractToken(tokenStr);
				if (
					!tokenRow ||
					tokenRow.used ||
					new Date() > new Date(tokenRow.expiresAt)
				) {
					set.status = 401;
					return {
						members: [],
						error: "Invalid or expired contract session token.",
					};
				}
			}

			const keyObj = await getNextSubversiveUserKey();
			const apiKey = keyObj?.apiKey ?? process.env.TORN_API_KEY;

			if (!apiKey) {
				set.status = 503;
				return { members: [], error: "No active Torn API key available." };
			}

			try {
				const memUrl = new URL(
					`https://api.torn.com/v2/faction/${factionIdNum}/members`,
				);
				memUrl.searchParams.set("key", apiKey);
				memUrl.searchParams.set("comment", "SentinelMerc");
				const memRes = await fetch(memUrl.toString(), {
					headers: {
						Authorization: `ApiKey ${apiKey}`,
						"X-Http-Status-Codes": "true",
					},
					signal: AbortSignal.timeout(10_000),
				});

				const memPayload: unknown = await memRes.json().catch(() => null);
				const memData =
					memPayload !== null && typeof memPayload === "object"
						? (memPayload as Record<string, unknown>)
						: null;

				if (memData?.error && typeof memData.error === "object") {
					const err = memData.error as { error?: string };
					return {
						members: [],
						error: err.error ?? "Failed to fetch members from Torn.",
					};
				}

				if (!memRes.ok) {
					return {
						members: [],
						error: `Failed to fetch members: ${memRes.status}`,
					};
				}

				if (!memData) {
					return {
						members: [],
						error: "Torn API returned an invalid response.",
					};
				}

				let members: Array<{ id: number; name: string; level: number }> = [];
				if (Array.isArray(memData.members)) {
					members = memData.members.map((m: unknown) => {
						const mem = m as Record<string, unknown>;
						return {
							id: Number(mem.id ?? 0),
							name: String(mem.name ?? `Member ${mem.id}`),
							level: Number(mem.level ?? 1),
						};
					});
				}
				members.sort((a, b) => a.name.localeCompare(b.name));
				return { members };
			} catch (err) {
				return {
					members: [],
					error:
						err instanceof Error ? err.message : "Failed to fetch members.",
				};
			}
		},
		{
			params: t.Object({
				factionId: t.String(),
			}),
			query: t.Object({
				token: t.Optional(t.String()),
			}),
			detail: {
				summary: "Get Faction Members (For Target Exclusion)",
				description:
					"Fetches full faction member list for pre-contract target exclusion.",
			},
		},
	)

	// ─── POST /v2/merc/contracts/client ───────────────────────────────────────
	.post(
		"/contracts/client",
		async ({ body, set, cookie }) => {
			const tokenStr = body.token.trim();
			const tokenRow = await getMercContractToken(tokenStr);

			if (!tokenRow) {
				set.status = 404;
				return { error: "Contract session not found or invalid." };
			}

			if (tokenRow.used) {
				set.status = 410;
				return { error: "This contract creation link has already been used." };
			}

			if (new Date() > new Date(tokenRow.expiresAt)) {
				set.status = 410;
				return { error: "This contract creation link has expired." };
			}

			if (tokenRow.factionId !== body.factionId) {
				set.status = 403;
				return {
					error: `Session authorized for Faction ${tokenRow.factionId}, but submitted for Faction ${body.factionId}.`,
				};
			}

			// Guard: Initial contract has to end first before new contract can be created
			const existingContracts = await getMercContracts(tokenRow.guildId);
			const activeContract = existingContracts.find(
				(c) =>
					c.factionId === body.factionId &&
					(c.status === "active" || c.status === "upcoming"),
			);

			if (activeContract) {
				set.status = 409;
				return {
					error: `Faction ${body.factionId} already has an active or upcoming mercenary contract (ID: ${activeContract.id}). The initial contract must end before a new contract can be created.`,
				};
			}

			// Mark token used atomically
			await markMercContractTokenUsed(tokenStr);

			const [gConfig] = await db
				.select({
					mercRoleId: guildConfigs.mercRoleId,
					mercDefaultHitPrice: guildConfigs.mercDefaultHitPrice,
					mercDefaultStrickenHitPrice: guildConfigs.mercDefaultStrickenHitPrice,
				})
				.from(guildConfigs)
				.where(eq(guildConfigs.guildId, tokenRow.guildId));

			const effectiveHitPrice = gConfig?.mercDefaultHitPrice ?? 3000000;
			const effectiveMode = body.mode ?? DEFAULT_MERC_CONTRACT_MODE;
			const rules = normalizeMercRules(body.rules);
			if (body.endOnWarStart && body.endOnWarEnd) {
				set.status = 400;
				return {
					error:
						"A contract cannot end on both war start and war end. Choose one.",
				};
			}
			if (body.endOnWarStart && !body.warStart) {
				set.status = 400;
				return {
					error: "Ending on war start requires a war with a known start time.",
				};
			}

			const effectiveStrickenMode =
				effectiveMode === "assist"
					? "none"
					: resolveMercStrickenMode(body.terms);
			const effectiveStrickenPrice =
				effectiveStrickenMode !== "none"
					? (gConfig?.mercDefaultStrickenHitPrice ?? 4000000)
					: null;

			const contract = await createMercContract(
				tokenRow.guildId,
				{
					factionId: body.factionId,
					factionName: body.factionName,
					warStatusAtCreation: body.warStatusAtCreation,
					warId: body.warId ?? null,
					warStart: body.warStart ?? null,
					warEnd: body.warEnd ?? null,
					warTarget: body.warTarget ?? null,
					warOpponent: body.warOpponent ?? null,
					startTime: body.startTime,
					startImmediately: body.startImmediately ?? false,
					startMinutesBeforeWar: body.startMinutesBeforeWar ?? null,
					endTime:
						body.endOnWarStart && body.warStart
							? new Date(body.warStart * 1000).toISOString()
							: (body.endTime ?? null),
					endOnWarEnd: body.endOnWarEnd ?? false,
					endOnWarStart: body.endOnWarStart ?? false,
					terms: {
						...resolveMercStrickenTerms(body.terms),
						strickenMode: effectiveStrickenMode,
						idleDurationMinutes: body.terms.idleDurationMinutes ?? null,
						offlineDurationMinutes: body.terms.offlineDurationMinutes ?? null,
					},
					mode: effectiveMode,
					rules,
					hitPrice: effectiveHitPrice,
					strickenHitPrice: effectiveStrickenPrice,
					warStartRules: normalizeMercRules(body.warStartRules),
					excludedMembers: body.excludedMembers ?? [],
					clientChannelId: tokenRow.channelId ?? null,
					clientDiscordId: tokenRow.discordUserId,
				},
				`Client (${tokenRow.discordUsername ?? tokenRow.discordUserId})`,
			);

			// Post announcement to upcoming contracts channel
			const channelConfig = await getMercChannelConfig(tokenRow.guildId);

			if (channelConfig.upcomingContracts) {
				void notifyBotAction("post_merc_contract_announcement", {
					guildId: tokenRow.guildId,
					channelName: channelConfig.upcomingContracts,
					contract,
					mercRoleId: gConfig?.mercRoleId ?? null,
				});
			}

			// Also post announcement embed to client's private channel without role ping
			if (tokenRow.channelId) {
				void notifyBotAction("post_merc_contract_announcement", {
					guildId: tokenRow.guildId,
					channelName: tokenRow.channelId,
					contract,
					mercRoleId: null, // Zero ping in private client channel
				});
			}

			const baseUrl =
				process.env.DASHBOARD_URL ||
				(process.env.NODE_ENV === "production"
					? "https://dashboard.blasted-labs.tech"
					: "http://localhost:3000");

			const receiptUrl = `${baseUrl}/#/merc/receipt/${contract.id}`;

			// Audit M5: mint a contract-scoped, expiring capability for the
			// pause/resume control and keep it out of the public receipt URL.
			// It travels in an HttpOnly cookie for the receipt page (same-site
			// fetch with credentials) and is returned once so non-browser
			// automation can send it as X-Merc-Control-Token.
			const control = issueMercControlToken(contract.id);
			if (control) {
				const controlCookie = cookie[MERC_CONTROL_COOKIE];
				if (controlCookie) {
					controlCookie.set({
						value: control.token,
						httpOnly: true,
						secure: env.NODE_ENV === "production",
						sameSite: "lax",
						path: "/v2/merc",
						maxAge: Math.floor(MERC_CONTROL_TTL_MS / 1000),
					});
				}
			}

			return {
				success: true,
				contractId: contract.id,
				receiptUrl,
				contract,
				...(control
					? {
							controlToken: control.token,
							controlTokenExpiresAt: new Date(control.expiresAt).toISOString(),
						}
					: {}),
			};
		},
		{
			body: t.Object({
				token: t.String(),
				factionId: t.Number(),
				factionName: t.String(),
				warStatusAtCreation: t.Union([
					t.Literal("no_war"),
					t.Literal("upcoming"),
					t.Literal("active"),
				]),
				warId: t.Optional(t.Nullable(t.Number())),
				warStart: t.Optional(t.Nullable(t.Number())),
				warEnd: t.Optional(t.Nullable(t.Number())),
				warTarget: t.Optional(t.Nullable(t.Number())),
				warOpponent: t.Optional(
					t.Nullable(
						t.Object({
							id: t.Number(),
							name: t.String(),
						}),
					),
				),
				startTime: t.String(),
				startImmediately: t.Optional(t.Boolean()),
				startMinutesBeforeWar: t.Optional(t.Nullable(t.Number())),
				endTime: t.Optional(t.Nullable(t.String())),
				endOnWarEnd: t.Optional(t.Boolean()),
				endOnWarStart: t.Optional(t.Boolean()),
				terms: t.Object({
					statuses: t.Object({
						online: t.Boolean(),
						idle: t.Boolean(),
						offline: t.Boolean(),
					}),
					idleDurationMinutes: t.Optional(t.Nullable(t.Number())),
					// Optional floor on minutes offline; omitted/null means "no minimum".
					offlineDurationMinutes: t.Optional(t.Nullable(t.Number())),
					strickenMode: t.Optional(
						t.Union([
							t.Literal("none"),
							t.Literal("allowed"),
							t.Literal("preferred"),
							t.Literal("only"),
						]),
					),
					// Legacy boolean still accepted from older clients.
					strickenHits: t.Optional(t.Boolean()),
					levelRange: t.Tuple([t.Number(), t.Number()]),
				}),
				// Omitted means "hospitalize" — the original behaviour.
				mode: t.Optional(
					t.Union([
						t.Literal("hospitalize"),
						t.Literal("assist"),
						t.Literal("mug"),
					]),
				),
				rules: t.Optional(t.Array(mercRuleSchema)),
				hitPrice: t.Optional(t.Number()),
				strickenHitPrice: t.Optional(t.Nullable(t.Number())),
				warStartRules: t.Optional(t.Array(mercRuleSchema)),
				excludedMembers: t.Optional(t.Array(t.Number())),
			}),
			detail: {
				summary: "Create Mercenary Contract (Client Tokenized Submission)",
				description:
					"Submits a new contract via client token, links the private channel, and announces it.",
			},
		},
	)

	// ─── GET /v2/merc/contracts/:contractId/receipt ───────────────────────────
	.get(
		"/contracts/:contractId/receipt",
		async ({ params, set }) => {
			const [row] = await db
				.select()
				.from(mercContracts)
				.where(eq(mercContracts.id, params.contractId));

			if (!row) {
				set.status = 404;
				return { error: "Contract receipt not found." };
			}

			const contract = mapRowToMercContract(row);
			const summary = await getMercContractSummary(params.contractId);
			const rawHits = await getMercContractHits(params.contractId);

			// Enrich target breakdown with the contract's rates for client
			// transparency. `totalCost` bills the target's actual recorded
			// payouts, not `hits x rate`: a recorded-but-unpaid hit (a
			// non-hospitalization, or a mercenary finishing the target themselves
			// under the assist mode) must never appear as a charge.
			const targetsWithCost = summary.targetBreakdown.map((target) => {
				const strickenRate =
					contract.strickenHitPrice ?? contract.hitPrice ?? 0;
				return {
					...target,
					standardRate: contract.hitPrice,
					strickenRate,
					totalCost: target.totalPayout,
				};
			});

			// Format individual hits history for client (strictly zero mercenary identities exposed)
			const formattedHits = rawHits.map((h) => ({
				id: h.id,
				attackId: h.attackId,
				targetId: h.defenderId,
				targetName: h.defenderName,
				result: h.result,
				isStricken: h.isStricken,
				cost: h.payoutValue,
				timestamp: h.timestamp.toISOString(),
			}));

			return {
				contract: {
					id: contract.id,
					guildId: contract.guildId,
					factionId: contract.factionId,
					factionName: contract.factionName,
					warStatusAtCreation: contract.warStatusAtCreation,
					warOpponent: contract.warOpponent,
					startTime: contract.startTime,
					endTime: contract.endTime,
					status: contract.status,
					mode: contract.mode,
					hitPrice: contract.hitPrice,
					strickenHitPrice: contract.strickenHitPrice,
					excludedMembers: contract.excludedMembers ?? [],
					createdAt: contract.createdAt,
				},
				summary: {
					totalHits: summary.totalHits,
					totalPayout: summary.totalPayout,
					targetsHitCount: summary.targetBreakdown.length,
					targetBreakdown: targetsWithCost,
					hits: formattedHits,
				},
			};
		},
		{
			params: t.Object({
				contractId: t.String(),
			}),
			detail: {
				summary: "Client Contract Receipt Viewer",
				description:
					"Provides unauthenticated breakdown of contract targets hit, counts, and costs for clients.",
			},
		},
	)

	// ─── POST /v2/merc/contracts/:contractId/receipt/toggle-pause ─────────────
	.post(
		"/contracts/:contractId/receipt/toggle-pause",
		async ({ params, set, headers, cookie, user, body, request }) => {
			// Audit M5: the contract UUID is NOT a capability for this mutation.
			// Accept either (a) an admin/owner session or a Discord admin of the
			// contract's guild, or (b) the scoped, expiring receipt control token
			// minted for the client when the contract was created.
			const control = readMercControlToken(headers, cookie, body);
			const controlToken = control?.token ?? null;

			// CSRF (audit M3): a session cookie or the HttpOnly control cookie is
			// ambient browser auth, so the mutation must come from a trusted
			// Origin. Explicit header/body/query tokens do not need this check.
			if (user || control?.source === "cookie") {
				if (
					!isTrustedMutationOrigin(request.headers.get("origin"), request.url)
				) {
					set.status = 403;
					return { error: "Forbidden: untrusted request origin" };
				}
			}

			if (!user && !controlToken) {
				set.status = 401;
				return {
					error:
						"Unauthorized: contract control token or guild admin session required.",
				};
			}

			// Reject a bogus token before touching the database (no contract
			// existence oracle for unauthenticated callers).
			if (!user && controlToken) {
				if (!verifyMercControlToken(controlToken, params.contractId)) {
					set.status = 401;
					return {
						error: "Unauthorized: invalid or expired contract control token.",
					};
				}
			}

			const [existingRow] = await db
				.select()
				.from(mercContracts)
				.where(eq(mercContracts.id, params.contractId))
				.limit(1);

			if (!existingRow) {
				set.status = 404;
				return { error: "Contract not found." };
			}

			const current = mapRowToMercContract(existingRow);

			const tokenOk =
				controlToken !== null
					? verifyMercControlToken(controlToken, current.id)
					: false;
			if (!tokenOk) {
				const sessionOk = await canManageMercContract(user, current.guildId);
				if (!sessionOk) {
					set.status = 403;
					return {
						error:
							"Forbidden: guild admin access or a valid contract control token required.",
					};
				}
			}
			if (current.status !== "active" && current.status !== "paused") {
				set.status = 400;
				return {
					error: `Cannot pause or resume contract in "${current.status}" state.`,
				};
			}

			const nextStatus = current.status === "active" ? "paused" : "active";
			const updated = await updateMercContract(current.guildId, current.id, {
				status: nextStatus,
			});

			if (!updated) {
				set.status = 500;
				return { error: "Failed to update contract status." };
			}

			const channelConfig = await getMercChannelConfig(current.guildId);

			if (nextStatus === "paused") {
				void notifyBotAction("delete_all_merc_target_alerts", {
					guildId: current.guildId,
					channelName: channelConfig.targets || "targets",
					contractId: current.id,
				});

				if (channelConfig.upcomingContracts) {
					void notifyBotAction("post_merc_contract_announcement", {
						guildId: current.guildId,
						channelName: channelConfig.upcomingContracts,
						contract: updated,
						mercRoleId: null,
					});
				}
			} else {
				if (channelConfig.upcomingContracts) {
					const [gConfig] = await db
						.select({ mercRoleId: guildConfigs.mercRoleId })
						.from(guildConfigs)
						.where(eq(guildConfigs.guildId, current.guildId));

					void notifyBotAction("post_merc_contract_announcement", {
						guildId: current.guildId,
						channelName: channelConfig.upcomingContracts,
						contract: updated,
						mercRoleId: gConfig?.mercRoleId ?? null,
					});
				}
			}

			return {
				success: true,
				status: updated.status,
			};
		},
		{
			params: t.Object({ contractId: t.String() }),
			detail: {
				summary: "Client Receipt Toggle Pause/Resume",
				description:
					"Allows client to toggle pause/resume state directly from their receipt page.",
			},
		},
	)

	// ─── POST /v2/merc/targets/claim-discord ──────────────────────────────────
	.post(
		"/targets/claim-discord",
		async ({ body, headers, set }) => {
			if (!isInternalBotRequest(headers)) {
				set.status = 401;
				return { error: "Unauthorized: internal bot credential required" };
			}

			const resolved = await resolveDiscordTornUser(body.discordUserId);

			const result = await requestMercClaimTarget(
				body.contractId,
				body.targetId,
				{
					discordId: body.discordUserId,
					discordTag: body.discordUsername,
					tornId: resolved?.tornId,
					tornName: resolved?.tornName,
				},
			);

			if (!result.success) {
				set.status = 400;
				return { error: result.reason ?? "Failed to claim mercenary target" };
			}

			return { success: true };
		},
		{
			body: t.Object({
				contractId: t.String(),
				targetId: t.Number(),
				discordUserId: t.String(),
				discordUsername: t.String(),
			}),
			detail: {
				summary: "Claim Mercenary Target (Discord)",
				description:
					"Claims a mercenary target via Discord interactive button click.",
			},
		},
	)

	// ─── POST /v2/merc/targets/release-discord ────────────────────────────────
	.post(
		"/targets/release-discord",
		async ({ body, headers, set }) => {
			if (!isInternalBotRequest(headers)) {
				set.status = 401;
				return { error: "Unauthorized: internal bot credential required" };
			}

			const result = await requestMercReleaseTarget(
				body.contractId,
				body.targetId,
				body.discordUserId,
			);

			if (!result.success) {
				set.status = 400;
				return { error: result.reason ?? "Failed to release target" };
			}

			return { success: true };
		},
		{
			body: t.Object({
				contractId: t.String(),
				targetId: t.Number(),
				discordUserId: t.String(),
			}),
			detail: {
				summary: "Release Mercenary Target (Discord)",
				description:
					"Releases a claimed mercenary target via Discord interactive button click.",
			},
		},
	);
