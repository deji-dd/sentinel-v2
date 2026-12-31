import {
	and,
	capitalAccess,
	capitalAuditLog,
	type CapitalBook,
	capitalEngineRuns,
	capitalInvestments,
	capitalInvestorContacts,
	capitalInvestors,
	capitalOperatingBooks,
	capitalPaymentIntents,
	capitalPayoutObligations,
	capitalWithdrawalRequests,
	db,
	eq,
	getCapitalAlertDelivery,
	getCapitalAlertPreferences,
	getCapitalConfig,
	getCapitalEngineRuns,
	getCapitalInvestors,
	getCapitalIssues,
	getCapitalOrders,
	getCapitalPaymentIntents,
	getCapitalPayouts,
	getCapitalState,
	getCapitalWithdrawals,
	isCapitalBook,
	or,
	recordCapitalAudit,
	resolveCapitalIssue,
	updateCapitalAlertPreferences,
} from "@sentinel/database";
import {
	CAPITAL_DECIMAL_PATTERN,
	type CapitalBook as CapitalBookSchema,
	type CapitalPayoutView,
	type CapitalWithdrawalView,
	isCapitalPayoutFrequency,
} from "@sentinel/schemas";
import {
	depositMinimumError,
	formatMoney,
	makeReferenceCode,
	parseMoney,
	toNumber,
} from "@sentinel/utils";
import { Elysia, t } from "elysia";

import { env } from "../../config/env";
import {
	canInvestCapital,
	canManageInvestor,
	canReadCapital,
	canReadInvestor,
	resolveCapitalAccess,
} from "../../lib/capital-access";
import {
	CAPITAL_CARD_CACHE_CONTROL,
	capitalCardEtag,
	rasterizeCardPng,
	renderPublicCardSvgCached,
} from "../../lib/capital-card";
import {
	notifyDepositCredited,
	notifyInvestorAdded,
	notifyWithdrawalUpdated,
} from "../../lib/capital-investor-notifications";
import {
	addInvestorContact,
	CapitalServiceError,
	createAdminWithdrawalQuote,
	createAdminWithdrawalRequest,
	createDepositLot,
	createInvestor,
	createWithdrawalQuote,
	createWithdrawalRequest,
	findInvestorByTornId,
	getCapitalAdminFills,
	getCapitalAdminOverview,
	getCapitalAdminPerformance,
	getCapitalAdminPositionPnlHistory,
	getCapitalPublicOverview,
	getCapitalPublicPositionPnlHistory,
	getInvestorPortfolios,
	payPayout,
	payWithdrawal,
	recordManualFill,
	resetPaperBook,
	toCapitalSettings,
	updateInvestor,
} from "../../lib/capital-service";
import {
	CAPITAL_TERMS_CACHE_CONTROL,
	capitalTermsEtag,
	rasterizeTermsPng,
	renderPublicTermsSvgCached,
} from "../../lib/capital-terms";
import {
	notifySchedulerForceRun,
	sendCapitalTestAlert,
} from "../../lib/service-client";
import { lookupFactionName, lookupTornUserName } from "../../lib/torn-lookup";
import { authPlugin, type AuthUser } from "../../middleware/auth";

/**
 * Resolves the investor an alert request applies to. An explicit id must be
 * one of the caller's linked portfolios (a platform admin may target any).
 * Writes require a managing role on that specific portfolio: a `viewer`
 * stays read-only even if another portfolio gives the account a stronger
 * overall role.
 */
async function investorIdFor(
	user: AuthUser,
	requested?: string,
	mode: "read" | "manage" = "read",
): Promise<string | null> {
	const access = await resolveCapitalAccess(user, "live", env.DISCORD_USER_ID);
	if (!canReadCapital(access)) return null;
	const canUse = mode === "manage" ? canManageInvestor : canReadInvestor;
	if (requested) {
		return canUse(access, requested) ? requested : null;
	}
	if (mode === "manage") {
		const manageable = access.portfolios.find((portfolio) =>
			canManageInvestor(access, portfolio.investorId),
		);
		if (manageable) return manageable.investorId;
		const resolved = access.tornId
			? await findInvestorByTornId("live", access.tornId)
			: null;
		return resolved && canManageInvestor(access, resolved) ? resolved : null;
	}
	if (access.investorId) return access.investorId;
	return access.tornId ? findInvestorByTornId("live", access.tornId) : null;
}

function isOwner(
	user: { role: string; discordId: string | null } | null,
): boolean {
	if (!user) return false;
	if (user.role === "owner" || user.role === "admin") return true;
	return Boolean(env.DISCORD_USER_ID) && user.discordId === env.DISCORD_USER_ID;
}

function parseBook(
	value: string | undefined,
	set: { status?: number | string },
): CapitalBook | null {
	if (!isCapitalBook(value) || !capitalOperatingBooks().includes(value)) {
		set.status = 400;
		return null;
	}
	return value;
}

/** Paper links are only honoured by the isolated test fixture. */
function publicBook(value: string | undefined): CapitalBook {
	return value === "paper" && capitalOperatingBooks().includes("paper")
		? "paper"
		: "live";
}

/** Position P/L defaults to the full minute record when no granularity is sent. */
function positionPnlGranularity(
	value: string | undefined,
): "minute" | "hourly" | "daily" {
	return value === "hourly" || value === "daily" ? value : "minute";
}

function asDate(value: unknown): Date {
	if (value instanceof Date && Number.isFinite(value.getTime())) return value;
	if (typeof value === "string" || typeof value === "number") {
		const parsed = new Date(value);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	return new Date();
}

/** The investor holding a lot, or null when the lot does not exist. */
async function investorForLot(
	book: CapitalBook,
	investmentId: string,
): Promise<string | null> {
	const [lot] = await db
		.select({ investorId: capitalInvestments.investorId })
		.from(capitalInvestments)
		.where(
			and(
				eq(capitalInvestments.id, investmentId),
				eq(capitalInvestments.book, book),
			),
		)
		.limit(1);
	return lot?.investorId ?? null;
}

const cardQuery = t.Object({
	theme: t.Optional(t.String()),
});

export const capitalRoutes = new Elysia({ prefix: "/capital" })
	.use(authPlugin)
	.onBeforeHandle(({ request, set }) => {
		// Host isolation for browser callers. The capital API is shared by the
		// `stocks` app and the API host itself; another dashboard's origin must
		// not be able to read this feature through the shared session cookie.
		const origin = request.headers.get("origin");
		if (!origin) return;
		const allowed = new Set([
			"https://stocks.blasted-labs.tech",
			"https://api.blasted-labs.tech",
			"http://localhost:5177",
			"http://127.0.0.1:5177",
			"http://localhost:3000",
			"http://127.0.0.1:3000",
		]);
		if (!allowed.has(origin)) {
			set.status = 403;
			return {
				success: false,
				error: "Capital API is not available from this origin.",
			};
		}
	})
	.get(
		"/public",
		async ({ query }) =>
			getCapitalPublicOverview(
				publicBook(query.book),
				query.granularity === "minute"
					? "minute"
					: query.granularity === "hourly"
						? "hourly"
						: "daily",
			),
		{
			query: t.Object({
				book: t.Optional(t.String()),
				granularity: t.Optional(
					t.Union([
						t.Literal("minute"),
						t.Literal("hourly"),
						t.Literal("daily"),
					]),
				),
			}),
		},
	)
	.get(
		"/public/card.svg",
		async ({ query, request, set }) => {
			const svg = await renderPublicCardSvgCached(
				query.theme === "dark" ? "dark" : "light",
			);
			const etag = capitalCardEtag(svg);
			set.headers["cache-control"] = CAPITAL_CARD_CACHE_CONTROL;
			set.headers["etag"] = etag;
			if (request.headers.get("if-none-match") === etag) {
				set.status = 304;
				return "";
			}
			set.headers["content-type"] = "image/svg+xml; charset=utf-8";
			return svg;
		},
		{ query: cardQuery },
	)
	.get(
		"/public/card.png",
		async ({ query, request }) => {
			const svg = await renderPublicCardSvgCached(
				query.theme === "dark" ? "dark" : "light",
			);
			const etag = capitalCardEtag(svg);
			const headers = {
				"cache-control": CAPITAL_CARD_CACHE_CONTROL,
				etag,
			};
			if (request.headers.get("if-none-match") === etag) {
				return new Response(null, { status: 304, headers });
			}
			return new Response(rasterizeCardPng(svg), {
				headers: {
					...headers,
					"content-type": "image/png",
				},
			});
		},
		{ query: cardQuery },
	)
	.get("/public/terms.svg", async ({ request, set }) => {
		const svg = await renderPublicTermsSvgCached();
		const etag = capitalTermsEtag(svg);
		set.headers["cache-control"] = CAPITAL_TERMS_CACHE_CONTROL;
		set.headers["etag"] = etag;
		if (request.headers.get("if-none-match") === etag) {
			set.status = 304;
			return "";
		}
		set.headers["content-type"] = "image/svg+xml; charset=utf-8";
		return svg;
	})
	.get("/public/terms.png", async ({ request }) => {
		const svg = await renderPublicTermsSvgCached();
		const etag = capitalTermsEtag(svg);
		const headers = {
			"cache-control": CAPITAL_TERMS_CACHE_CONTROL,
			etag,
		};
		if (request.headers.get("if-none-match") === etag) {
			return new Response(null, { status: 304, headers });
		}
		return new Response(rasterizeTermsPng(svg), {
			headers: {
				...headers,
				"content-type": "image/png",
			},
		});
	})
	.get(
		"/public/positions/:stockId/pnl-history",
		async ({ params, query }) =>
			getCapitalPublicPositionPnlHistory(
				publicBook(query.book),
				params.stockId,
				positionPnlGranularity(query.granularity),
			),
		{
			params: t.Object({ stockId: t.Numeric() }),
			query: t.Object({
				book: t.Optional(t.String()),
				granularity: t.Optional(
					t.Union([
						t.Literal("minute"),
						t.Literal("hourly"),
						t.Literal("daily"),
					]),
				),
			}),
		},
	)
	.get("/me", async ({ user, set }) => {
		if (!user) {
			set.status = 401;
			return { success: false, error: "Unauthorized" };
		}
		const access = await resolveCapitalAccess(
			user,
			"live",
			env.DISCORD_USER_ID,
		);
		if (!canReadCapital(access)) {
			set.status = 403;
			return { success: false, error: "Capital access denied." };
		}
		const linked = [...access.portfolios];
		if (linked.length === 0 && access.tornId) {
			const fallbackId = await findInvestorByTornId("live", access.tornId);
			if (fallbackId) {
				linked.push({
					investorId: fallbackId,
					role: access.role === "admin" ? "admin" : "investor",
				});
			}
		}
		return getInvestorPortfolios("live", linked);
	})
	.get(
		"/me/alerts",
		async ({ user, query, set }) => {
			if (!user) {
				set.status = 401;
				return { success: false, error: "Unauthorized" };
			}
			const investorId = await investorIdFor(user, query.investorId);
			if (!investorId) {
				return {
					success: true,
					preferences: null,
					delivery: null,
					botUserId: env.DISCORD_CLIENT_ID,
				};
			}
			return {
				success: true,
				investorId,
				preferences: user.discordId
					? await getCapitalAlertPreferences(investorId, user.discordId)
					: null,
				delivery: user.discordId
					? await getCapitalAlertDelivery(user.discordId)
					: null,
				botUserId: env.DISCORD_CLIENT_ID,
			};
		},
		{
			query: t.Object({
				investorId: t.Optional(t.String()),
			}),
		},
	)
	.put(
		"/me/alerts",
		async ({ user, body, set }) => {
			if (!user) {
				set.status = 401;
				return { success: false, error: "Unauthorized" };
			}
			const requestedInvestorId =
				typeof body.investorId === "string" ? body.investorId : undefined;
			const investorId = await investorIdFor(
				user,
				requestedInvestorId,
				"manage",
			);
			if (!investorId) {
				set.status = 403;
				return { success: false, error: "No linked investment is available." };
			}
			if (!user.discordId) {
				set.status = 400;
				return { success: false, error: "A Discord identity is required." };
			}
			const patch: {
				payoutsEnabled?: boolean;
				returnEnabled?: boolean;
				digestEnabled?: boolean;
			} = {};
			if (typeof body.payoutsEnabled === "boolean") {
				patch.payoutsEnabled = body.payoutsEnabled;
			}
			if (typeof body.returnEnabled === "boolean") {
				patch.returnEnabled = body.returnEnabled;
			}
			if (typeof body.digestEnabled === "boolean") {
				patch.digestEnabled = body.digestEnabled;
			}
			return {
				success: true,
				investorId,
				preferences: await updateCapitalAlertPreferences(
					investorId,
					user.discordId,
					patch,
				),
			};
		},
		{ body: t.Record(t.String(), t.Unknown()) },
	)
	.post(
		"/me/withdrawals/quote",
		async ({ body, user, set }) => {
			if (!user) {
				set.status = 401;
				return { success: false, error: "Unauthorized" };
			}
			const access = await resolveCapitalAccess(
				user,
				"live",
				env.DISCORD_USER_ID,
			);
			if (!canInvestCapital(access)) {
				set.status = 403;
				return { success: false, error: "No capital access." };
			}
			const investmentId = body.investmentId;
			const lotInvestorId = await investorForLot("live", investmentId);
			if (!canManageInvestor(access, lotInvestorId)) {
				set.status = 403;
				return { success: false, error: "That lot does not belong to you." };
			}
			try {
				const quote = await createWithdrawalQuote({
					book: "live",
					investmentId,
					requestedAmount: body.amount ?? null,
				});
				// The liquidity mechanics are internal; the investor only needs
				// the locked amounts and expiry.
				return { ...quote, liquidityWarning: null };
			} catch (error) {
				if (error instanceof CapitalServiceError) {
					set.status = error.status;
					return { success: false, error: error.message };
				}
				set.status = 400;
				return {
					success: false,
					error:
						error instanceof Error
							? error.message
							: "Could not quote withdrawal.",
				};
			}
		},
		{
			body: t.Object({
				investmentId: t.String(),
				amount: t.Optional(t.String({ pattern: CAPITAL_DECIMAL_PATTERN })),
			}),
		},
	)
	.post(
		"/me/withdrawals",
		async ({ body, user, set }) => {
			if (!user) {
				set.status = 401;
				return { success: false, error: "Unauthorized" };
			}
			const access = await resolveCapitalAccess(
				user,
				"live",
				env.DISCORD_USER_ID,
			);
			if (!canInvestCapital(access)) {
				set.status = 403;
				return { success: false, error: "No capital access." };
			}
			const investorId = await investorForLot("live", body.investmentId);
			if (!investorId || !canManageInvestor(access, investorId)) {
				set.status = 403;
				return { success: false, error: "That lot does not belong to you." };
			}
			try {
				const request = await createWithdrawalRequest({
					book: "live",
					investmentId: body.investmentId,
					quoteId: body.quoteId,
					actor: user.discordId ?? user.username,
				});
				await notifyWithdrawalUpdated({
					book: "live",
					requestId: request.id,
					stage: "requested",
				});
				return {
					success: true,
					request: { ...request, liquidityWarning: null },
				};
			} catch (error) {
				if (error instanceof CapitalServiceError) {
					set.status = error.status;
					return { success: false, error: error.message };
				}
				set.status = 400;
				return {
					success: false,
					error:
						error instanceof Error
							? error.message
							: "Withdrawal request failed.",
				};
			}
		},
		{
			body: t.Object({
				investmentId: t.String(),
				quoteId: t.String(),
			}),
		},
	)
	.get("/admin/:book/overview", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return getCapitalAdminOverview(book);
	})
	.get(
		"/admin/:book/performance",
		async ({ params, query, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			return {
				success: true,
				performance: await getCapitalAdminPerformance(
					book,
					query.granularity === "minute"
						? "minute"
						: query.granularity === "daily"
							? "daily"
							: "hourly",
				),
			};
		},
		{
			query: t.Object({
				granularity: t.Optional(
					t.Union([
						t.Literal("minute"),
						t.Literal("hourly"),
						t.Literal("daily"),
					]),
				),
			}),
		},
	)
	.get(
		"/admin/:book/positions/:stockId/pnl-history",
		async ({ params, query, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			return getCapitalAdminPositionPnlHistory(
				book,
				params.stockId,
				positionPnlGranularity(query.granularity),
			);
		},
		{
			params: t.Object({ book: t.String(), stockId: t.Numeric() }),
			query: t.Object({
				granularity: t.Optional(
					t.Union([
						t.Literal("minute"),
						t.Literal("hourly"),
						t.Literal("daily"),
					]),
				),
			}),
		},
	)
	.get("/admin/:book/settings", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return {
			success: true,
			settings: toCapitalSettings(await getCapitalConfig(book)),
		};
	})
	.get("/admin/:book/investors", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const overview = await getCapitalAdminOverview(book);
		return { success: true, investors: overview.investors };
	})
	.post(
		"/admin/:book/investors",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			const kind = book === "paper" ? "test" : (body.kind ?? "user");
			if (book === "live") {
				if (kind !== "user" && kind !== "faction" && kind !== "operator") {
					set.status = 400;
					return {
						success: false,
						error:
							"Live investors must be users, factions or operators. Test investors belong on the paper desk.",
					};
				}
				if (kind === "operator") {
					const [existingOperator] = await db
						.select({ id: capitalInvestors.id })
						.from(capitalInvestors)
						.where(
							and(
								eq(capitalInvestors.book, book),
								eq(capitalInvestors.kind, "operator"),
							),
						)
						.limit(1);
					if (existingOperator) {
						set.status = 400;
						return {
							success: false,
							error: "The operator investor already exists for this book.",
						};
					}
				}
				if (kind === "faction") {
					if (!Number.isInteger(body.factionId) || (body.factionId ?? 0) <= 0) {
						set.status = 400;
						return {
							success: false,
							error: "A valid faction ID is required.",
						};
					}
					const [existingFaction] = await db
						.select({ id: capitalInvestors.id })
						.from(capitalInvestors)
						.where(
							and(
								eq(capitalInvestors.book, book),
								eq(capitalInvestors.factionId, body.factionId ?? 0),
							),
						)
						.limit(1);
					if (existingFaction) {
						set.status = 400;
						return {
							success: false,
							error: "That faction already has an investor in this book.",
						};
					}
				} else if (!Number.isInteger(body.tornId) || (body.tornId ?? 0) <= 0) {
					set.status = 400;
					return { success: false, error: "A valid Torn ID is required." };
				}
			} else if (
				body.tornId !== undefined &&
				(!Number.isInteger(body.tornId) || body.tornId <= 0)
			) {
				set.status = 400;
				return { success: false, error: "Invalid Torn ID." };
			}
			const tornId =
				kind !== "faction" &&
				Number.isInteger(body.tornId) &&
				(body.tornId ?? 0) > 0
					? body.tornId
					: null;
			const factionId =
				Number.isInteger(body.factionId) && (body.factionId ?? 0) > 0
					? body.factionId
					: null;
			// The desk sends only the ID: resolve the display name from Torn, and
			// fall back to a readable ID label if the lookup fails.
			const providedName = body.displayName?.trim();
			const displayName =
				providedName ||
				(kind === "faction" && factionId
					? ((await lookupFactionName(factionId)) ?? `Faction #${factionId}`)
					: tornId
						? ((await lookupTornUserName(tornId)) ?? `Player #${tornId}`)
						: kind === "operator"
							? "Operator"
							: "Investor");
			const contacts = body.contacts ?? [];
			for (const contact of contacts) {
				const hasTornId =
					Number.isInteger(contact.tornId) && (contact.tornId ?? 0) > 0;
				const hasDiscordId = Boolean(contact.discordId?.trim());
				if (!hasTornId && !hasDiscordId) {
					set.status = 400;
					return {
						success: false,
						error: "Each contact needs a Torn ID or a Discord ID.",
					};
				}
			}
			const frequency = isCapitalPayoutFrequency(body.frequency)
				? body.frequency
				: "weekly";
			const payoutMode = body.payoutMode === "reinvest" ? "reinvest" : "cash";
			const investor = await createInvestor({
				book,
				kind,
				tornId,
				factionId,
				displayName,
				frequency,
				payoutMode,
				actor: user?.discordId ?? null,
			});
			for (const contact of contacts) {
				const contactTornId =
					Number.isInteger(contact.tornId) && (contact.tornId ?? 0) > 0
						? contact.tornId
						: null;
				await addInvestorContact({
					book,
					investorId: investor.id,
					tornId: contactTornId,
					discordId: contact.discordId?.trim() || null,
					// The form only asks for the ID; resolve the chip label from Torn.
					name:
						contact.name?.trim() ||
						(contactTornId ? await lookupTornUserName(contactTornId) : null),
				});
			}
			if (investor.tornId) {
				await db
					.insert(capitalAccess)
					.values({
						book,
						tornId: investor.tornId,
						role: "investor",
						investorId: investor.id,
						note: "Auto-whitelisted on investor creation.",
					})
					.onConflictDoNothing();
			}
			await recordCapitalAudit({
				book,
				actorDiscordId: user?.discordId ?? null,
				action: "investor.create",
				entityType: "capital_investor",
				entityId: investor.id,
				after: investor as unknown as Record<string, unknown>,
			});
			await notifyInvestorAdded({ book, investorId: investor.id });
			return { success: true, investor };
		},
		{
			body: t.Object({
				kind: t.Optional(t.String()),
				tornId: t.Optional(t.Number()),
				factionId: t.Optional(t.Number()),
				displayName: t.Optional(t.String()),
				frequency: t.Optional(t.String()),
				payoutMode: t.Optional(t.String()),
				contacts: t.Optional(
					t.Array(
						t.Object({
							tornId: t.Optional(t.Number()),
							discordId: t.Optional(t.String()),
							name: t.Optional(t.String()),
						}),
					),
				),
			}),
		},
	)
	.patch(
		"/admin/:book/investors/:id",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			if (
				body.frequency !== undefined &&
				!isCapitalPayoutFrequency(body.frequency)
			) {
				set.status = 400;
				return { success: false, error: "Invalid payout frequency." };
			}
			if (
				body.payoutMode !== undefined &&
				body.payoutMode !== "cash" &&
				body.payoutMode !== "reinvest"
			) {
				set.status = 400;
				return { success: false, error: "Invalid payout mode." };
			}
			const investor = await updateInvestor({
				book,
				investorId: params.id,
				displayName: body.displayName?.trim() || undefined,
				frequency: isCapitalPayoutFrequency(body.frequency)
					? body.frequency
					: undefined,
				payoutMode:
					body.payoutMode === "cash" || body.payoutMode === "reinvest"
						? body.payoutMode
						: undefined,
				status: body.status === undefined ? undefined : body.status,
			});
			await recordCapitalAudit({
				book,
				actorDiscordId: user?.discordId ?? null,
				action: "investor.update",
				entityType: "capital_investor",
				entityId: investor.id,
				after: investor as unknown as Record<string, unknown>,
			});
			return { success: true, investor };
		},
		{
			body: t.Object({
				displayName: t.Optional(t.String()),
				frequency: t.Optional(t.String()),
				payoutMode: t.Optional(t.String()),
				status: t.Optional(t.String()),
			}),
		},
	)
	.post(
		"/admin/:book/investors/:id/contacts",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			if (!body.tornId && !body.discordId?.trim()) {
				set.status = 400;
				return {
					success: false,
					error: "A Torn ID or Discord ID is required.",
				};
			}
			if (
				body.tornId !== undefined &&
				(!Number.isInteger(body.tornId) || body.tornId <= 0)
			) {
				set.status = 400;
				return { success: false, error: "Invalid Torn ID." };
			}
			const contact = await addInvestorContact({
				book,
				investorId: params.id,
				tornId: body.tornId ?? null,
				discordId: body.discordId?.trim() || null,
				// The form only asks for the ID; resolve the chip label from Torn.
				name:
					body.name?.trim() ||
					(body.tornId ? await lookupTornUserName(body.tornId) : null),
			});
			await notifyInvestorAdded({
				book,
				investorId: params.id,
				contactId: contact.id,
			});
			return { success: true, contact };
		},
		{
			body: t.Object({
				tornId: t.Optional(t.Number()),
				discordId: t.Optional(t.String()),
				name: t.Optional(t.String()),
			}),
		},
	)
	.delete("/admin/:book/contacts/:id", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const [contact] = await db
			.select()
			.from(capitalInvestorContacts)
			.where(
				and(
					eq(capitalInvestorContacts.id, params.id),
					eq(capitalInvestorContacts.book, book),
				),
			)
			.limit(1);
		if (!contact) {
			set.status = 404;
			return { success: false, error: "Contact not found." };
		}
		await db
			.delete(capitalInvestorContacts)
			.where(eq(capitalInvestorContacts.id, contact.id));
		// Older rows created an access entry for every contact. Revoke the ones
		// that match this contact so removing an admin really removes access.
		const identity = [];
		if (contact.tornId) identity.push(eq(capitalAccess.tornId, contact.tornId));
		if (contact.discordId) {
			identity.push(eq(capitalAccess.discordId, contact.discordId));
		}
		if (identity.length > 0) {
			await db
				.delete(capitalAccess)
				.where(
					and(
						eq(capitalAccess.book, book),
						eq(capitalAccess.investorId, contact.investorId),
						or(...identity),
					),
				);
		}
		return { success: true };
	})
	.post(
		"/admin/:book/investors/:id/deposits",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			try {
				const result = await createDepositLot({
					book,
					investorId: params.id,
					amount: body.amount,
					occurredAt: asDate(body.occurredAt),
					actor: user?.discordId ?? null,
					note: body.note ?? null,
				});
				await recordCapitalAudit({
					book,
					actorDiscordId: user?.discordId ?? null,
					action: "deposit.create",
					entityType: "capital_investment",
					entityId: result.investmentId,
					after: result as unknown as Record<string, unknown>,
				});
				await notifyDepositCredited({
					book,
					investorId: params.id,
					investmentId: result.investmentId,
					amount: body.amount,
					navPerUnit: result.navPerUnit,
				});
				return { success: true, ...result };
			} catch (error) {
				set.status = error instanceof CapitalServiceError ? error.status : 400;
				return {
					success: false,
					error: error instanceof Error ? error.message : "Deposit failed.",
				};
			}
		},
		{
			body: t.Object({
				amount: t.String({ pattern: CAPITAL_DECIMAL_PATTERN }),
				occurredAt: t.Optional(t.String()),
				note: t.Optional(t.String()),
			}),
		},
	)
	.get("/admin/:book/payouts", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const rows = await getCapitalPayouts(book);
		return { success: true, payouts: rows };
	})
	.post(
		"/admin/:book/payouts/pay",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			const payout = await payPayout({
				book,
				obligationId: body.obligationId,
				amount: body.amount ?? null,
				idempotencyKey: body.idempotencyKey ?? crypto.randomUUID(),
				actor: user?.discordId ?? null,
				note: body.note ?? null,
			});
			await recordCapitalAudit({
				book,
				actorDiscordId: user?.discordId ?? null,
				action: "payout.pay",
				entityType: "capital_payout_obligation",
				entityId: payout.id,
				after: payout as unknown as Record<string, unknown>,
			});
			return { success: true, payout };
		},
		{
			body: t.Object({
				obligationId: t.String(),
				amount: t.Optional(t.String({ pattern: CAPITAL_DECIMAL_PATTERN })),
				idempotencyKey: t.Optional(t.String()),
				note: t.Optional(t.String()),
			}),
		},
	)
	.get("/admin/:book/withdrawals", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const rows = await getCapitalWithdrawals(book);
		return { success: true, withdrawals: rows };
	})
	.post(
		"/admin/:book/withdrawals/quote",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			try {
				return await createAdminWithdrawalQuote({
					book,
					investorId: body.investorId,
					investmentId: body.investmentId ?? null,
					requestedAmount: body.amount,
				});
			} catch (error) {
				set.status = error instanceof CapitalServiceError ? error.status : 400;
				return {
					success: false,
					error:
						error instanceof Error
							? error.message
							: "Could not quote withdrawal.",
				};
			}
		},
		{
			body: t.Object({
				investorId: t.String(),
				investmentId: t.Optional(t.String()),
				amount: t.String({ pattern: CAPITAL_DECIMAL_PATTERN }),
			}),
		},
	)
	.post(
		"/admin/:book/withdrawals",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			try {
				const request = await createAdminWithdrawalRequest({
					book,
					quoteId: body.quoteId,
					actor: user?.discordId ?? null,
				});
				await recordCapitalAudit({
					book,
					actorDiscordId: user?.discordId ?? null,
					action: "withdrawal.request",
					entityType: "capital_withdrawal_request",
					entityId: request.id,
					after: request as unknown as Record<string, unknown>,
				});
				await notifyWithdrawalUpdated({
					book,
					requestId: request.id,
					stage: "requested",
				});
				return { success: true, request };
			} catch (error) {
				set.status = error instanceof CapitalServiceError ? error.status : 400;
				return {
					success: false,
					error: error instanceof Error ? error.message : "Withdrawal failed.",
				};
			}
		},
		{
			body: t.Object({
				quoteId: t.String(),
			}),
		},
	)
	.post(
		"/admin/:book/withdrawals/:id/approve",
		async ({ params, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			await db
				.update(capitalWithdrawalRequests)
				.set({
					status: "approved",
					approvedAt: new Date(),
					approvedBy: user?.discordId ?? null,
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(capitalWithdrawalRequests.id, params.id),
						eq(capitalWithdrawalRequests.book, book),
					),
				);
			const [request] = await db
				.select()
				.from(capitalWithdrawalRequests)
				.where(
					and(
						eq(capitalWithdrawalRequests.id, params.id),
						eq(capitalWithdrawalRequests.book, book),
					),
				)
				.limit(1);
			if (request) {
				const [investor] = await db
					.select()
					.from(capitalInvestors)
					.where(eq(capitalInvestors.id, request.investorId))
					.limit(1);
				if (investor?.tornId && request.referenceCode) {
					await db
						.insert(capitalPaymentIntents)
						.values({
							book,
							kind: "withdrawal",
							investorId: request.investorId,
							investmentId: request.investmentId,
							counterpartyTornId: investor.tornId,
							expectedAmount: request.netAmount,
							referenceCode: request.referenceCode,
							expiresAt: new Date(Date.now() + 7 * 86_400_000),
							note: "Withdrawal verification code; include this in the Torn transfer message.",
						})
						.onConflictDoNothing();
				}
			}
			await recordCapitalAudit({
				book,
				actorDiscordId: user?.discordId ?? null,
				action: "withdrawal.approve",
				entityType: "capital_withdrawal_request",
				entityId: params.id,
			});
			await notifyWithdrawalUpdated({
				book,
				requestId: params.id,
				stage: "approved",
			});
			return { success: true };
		},
	)
	.post(
		"/admin/:book/withdrawals/:id/reject",
		async ({ params, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			await db
				.update(capitalWithdrawalRequests)
				.set({
					status: "rejected",
					rejectedAt: new Date(),
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(capitalWithdrawalRequests.id, params.id),
						eq(capitalWithdrawalRequests.book, book),
					),
				);
			await notifyWithdrawalUpdated({
				book,
				requestId: params.id,
				stage: "rejected",
			});
			return { success: true };
		},
	)
	.post("/admin/:book/withdrawals/:id/pay", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const request = await payWithdrawal({
			book,
			requestId: params.id,
			actor: user?.discordId ?? null,
		});
		await recordCapitalAudit({
			book,
			actorDiscordId: user?.discordId ?? null,
			action: "withdrawal.pay",
			entityType: "capital_withdrawal_request",
			entityId: request.id,
			after: request as unknown as Record<string, unknown>,
		});
		await notifyWithdrawalUpdated({
			book,
			requestId: request.id,
			stage: "paid",
		});
		return { success: true, withdrawal: request };
	})
	.get("/admin/:book/reconciliation", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return { success: true, issues: await getCapitalIssues(book) };
	})
	.get("/admin/:book/issues", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return { success: true, issues: await getCapitalIssues(book) };
	})
	.post(
		"/admin/:book/issues/:id/resolve",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			const status = body.status === "ignored" ? "ignored" : "resolved";
			await resolveCapitalIssue(
				params.id,
				status,
				user?.discordId ?? null,
				body.note ?? null,
			);
			await recordCapitalAudit({
				book,
				actorDiscordId: user?.discordId ?? null,
				action: "issue.resolve",
				entityType: "capital_reconciliation_issue",
				entityId: params.id,
				note: body.note ?? null,
			});
			return { success: true };
		},
		{
			body: t.Object({
				status: t.Optional(t.String()),
				note: t.Optional(t.String()),
			}),
		},
	)
	.get("/admin/:book/payment-intents", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return { success: true, intents: await getCapitalPaymentIntents(book) };
	})
	.post(
		"/admin/:book/payment-intents",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			if (book === "live" && body.kind === "deposit" && body.investorId) {
				const [investor] = await db
					.select({ kind: capitalInvestors.kind })
					.from(capitalInvestors)
					.where(
						and(
							eq(capitalInvestors.book, book),
							eq(capitalInvestors.id, body.investorId),
						),
					)
					.limit(1);
				const [priorLot] = await db
					.select({ id: capitalInvestments.id })
					.from(capitalInvestments)
					.where(
						and(
							eq(capitalInvestments.book, book),
							eq(capitalInvestments.investorId, body.investorId),
						),
					)
					.limit(1);
				const isOperator = investor?.kind === "operator";
				// There is no dated entry gate: the operator can create a deposit
				// intent for any investor at any time.
				const minimumError = depositMinimumError({
					amount: parseMoney(body.expectedAmount),
					hasPriorLot: Boolean(priorLot),
					isOperator,
				});
				if (minimumError) {
					set.status = 400;
					return { success: false, error: minimumError };
				}
			}
			const prefix =
				body.kind === "payout"
					? "PAY"
					: body.kind === "withdrawal"
						? "WDR"
						: "DEP";
			const [intent] = await db
				.insert(capitalPaymentIntents)
				.values({
					book,
					kind: body.kind,
					investorId: body.investorId ?? null,
					investmentId: body.investmentId ?? null,
					payoutIds: body.payoutIds ?? [],
					counterpartyTornId: body.counterpartyTornId ?? null,
					expectedAmount: formatMoney(parseMoney(body.expectedAmount)),
					tolerancePct: body.tolerancePct ?? 1,
					referenceCode: makeReferenceCode(prefix),
					expiresAt: new Date(Date.now() + 7 * 86_400_000),
					note: body.note ?? null,
					createdBy: user?.discordId ?? null,
				})
				.returning();
			return { success: true, intent };
		},
		{
			body: t.Object({
				kind: t.String(),
				investorId: t.Optional(t.String()),
				investmentId: t.Optional(t.String()),
				payoutIds: t.Optional(t.Array(t.String())),
				counterpartyTornId: t.Optional(t.Number()),
				expectedAmount: t.String(),
				tolerancePct: t.Optional(t.Number()),
				note: t.Optional(t.String()),
			}),
		},
	)
	.get("/admin/:book/orders", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return { success: true, orders: await getCapitalOrders(book) };
	})
	.get(
		"/admin/:book/fills",
		async ({ params, query, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			return getCapitalAdminFills(book, {
				page: Number(query.page),
				pageSize: Number(query.pageSize),
			});
		},
		{
			query: t.Object({
				page: t.Optional(t.String()),
				pageSize: t.Optional(t.String()),
			}),
		},
	)
	.post(
		"/admin/:book/fills",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			if (body.side !== "buy" && body.side !== "sell") {
				set.status = 400;
				return { success: false, error: "Invalid side." };
			}
			if (!Number.isInteger(body.shares) || body.shares <= 0) {
				set.status = 400;
				return { success: false, error: "Shares must be a positive integer." };
			}
			try {
				const fill = await recordManualFill({
					book,
					stockId: body.stockId,
					side: body.side,
					shares: body.shares,
					price: body.price,
					fees: body.fees ?? "0",
					orderId: body.orderId ?? null,
					actor: user?.discordId ?? null,
					note: body.note ?? null,
				});
				return { success: true, fill };
			} catch (error) {
				if (error instanceof CapitalServiceError) {
					set.status = error.status;
					return { success: false, error: error.message };
				}
				throw error;
			}
		},
		{
			body: t.Object({
				stockId: t.Number(),
				side: t.String(),
				shares: t.Number(),
				price: t.String(),
				fees: t.Optional(t.String()),
				orderId: t.Optional(t.String()),
				note: t.Optional(t.String()),
			}),
		},
	)
	.get("/admin/:book/access", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const rows = await db
			.select()
			.from(capitalAccess)
			.where(eq(capitalAccess.book, book));
		return { success: true, access: rows };
	})
	.post(
		"/admin/:book/access",
		async ({ params, body, user, set }) => {
			if (!isOwner(user)) {
				set.status = 403;
				return { success: false, error: "Admin access required." };
			}
			const book = parseBook(params.book, set);
			if (!book) return { success: false, error: "Invalid book." };
			const [row] = await db
				.insert(capitalAccess)
				.values({
					book,
					tornId: body.tornId ?? null,
					discordId: body.discordId ?? null,
					role: body.role,
					investorId: body.investorId ?? null,
					note: body.note ?? null,
					createdBy: user?.discordId ?? null,
				})
				.returning();
			return { success: true, access: row };
		},
		{
			body: t.Object({
				tornId: t.Optional(t.Number()),
				discordId: t.Optional(t.String()),
				role: t.String(),
				investorId: t.Optional(t.String()),
				note: t.Optional(t.String()),
			}),
		},
	)
	.delete("/admin/:book/access/:id", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		await db
			.delete(capitalAccess)
			.where(
				and(eq(capitalAccess.id, params.id), eq(capitalAccess.book, book)),
			);
		return { success: true };
	})
	.get("/admin/:book/audit", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const rows = await db
			.select()
			.from(capitalAuditLog)
			.where(eq(capitalAuditLog.book, book))
			.orderBy(capitalAuditLog.createdAt);
		return { success: true, audit: rows };
	})
	.get("/admin/:book/engine/runs", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		return { success: true, runs: await getCapitalEngineRuns(book) };
	})
	.post("/admin/:book/engine/run", async ({ params, user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		const book = parseBook(params.book, set);
		if (!book) return { success: false, error: "Invalid book." };
		const delivered = await notifySchedulerForceRun("stocks:engine").catch(
			() => false,
		);
		return { success: delivered, book };
	})
	.post("/me/test-alert", async ({ user, set }) => {
		if (!user?.discordId) {
			set.status = 401;
			return {
				success: false,
				error: "Sign in with Discord to test your DM alerts.",
			};
		}
		try {
			const result = await sendCapitalTestAlert(user.discordId);
			return { success: true, result };
		} catch (error) {
			set.status = 503;
			return {
				success: false,
				error: error instanceof Error ? error.message : "Bot is unreachable.",
			};
		}
	})
	.post("/admin/paper/reset", async ({ user, set }) => {
		if (!isOwner(user)) {
			set.status = 403;
			return { success: false, error: "Admin access required." };
		}
		if (!capitalOperatingBooks().includes("paper")) {
			set.status = 404;
			return { success: false, error: "Not found." };
		}
		// Clears every paper row and seeds nothing. The owner adds investors and
		// records their deposits on the desk. The live book is never touched.
		await resetPaperBook(user?.discordId ?? null);
		return { success: true };
	});
