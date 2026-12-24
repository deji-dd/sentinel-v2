import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { db, eq, users, userSessions } from "@sentinel/database";
import { Elysia, t } from "elysia";

import { env } from "../../config/env";
import { verifyUserSharesGuildWithBot } from "../../lib/discord-auth";
import type { AuthSession, AuthUser } from "../../middleware/auth";

// ─── OAuth state signing (audit M1) ─────────────────────────────────────────
// The OAuth `state` used to be unsigned base64url JSON, so callers could
// rewrite `returnTo`/`redirectUri`/`clientOrigin` at will (login CSRF + open
// redirect). The state is now an HMAC-signed, short-lived payload bound to a
// random nonce stored in an HttpOnly cookie set on the same response that
// redirects to Discord. The callback only accepts a state whose signature
// verifies, whose nonce matches the cookie, and which has not expired.
const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const OAUTH_STATE_VERSION = 1;
/** Host-only, path-scoped nonce cookie (never readable by JS). */
const OAUTH_NONCE_COOKIE = "sentinel_oauth_nonce";
const OAUTH_NONCE_COOKIE_PATH = "/v2/auth";

export interface OAuthStatePayload {
	v: 1;
	returnTo: string;
	redirectUri: string;
	clientOrigin: string;
	nonce: string;
	iat: number;
	exp: number;
}

export type OAuthStateVerification =
	| { ok: true; payload: OAuthStatePayload }
	| {
			ok: false;
			reason: "missing" | "malformed" | "bad_signature" | "expired";
	  };

/**
 * Signing key: the Discord client secret is already required for the token
 * exchange; ENCRYPTION_KEY is a fallback if a deployment only configured that.
 * With neither set the state cannot be signed and login fails closed.
 */
function oauthStateSecret(): string {
	return process.env.DISCORD_CLIENT_SECRET || process.env.ENCRYPTION_KEY || "";
}

function hmacState(encodedPayload: string, secret: string): string {
	return createHmac("sha256", secret)
		.update(encodedPayload)
		.digest("base64url");
}

function timingSafeStringEqual(a: string, b: string): boolean {
	const aBuf = Buffer.from(a, "utf8");
	const bBuf = Buffer.from(b, "utf8");
	return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

export interface SignedOAuthState {
	state: string;
	nonce: string;
}

/**
 * Sign an OAuth state payload. `nonce`/`now`/`secret` are injectable for
 * tests; production callers rely on the random nonce and current clock.
 */
export function signOAuthState(
	data: { returnTo: string; redirectUri: string; clientOrigin?: string },
	options: {
		secret?: string;
		now?: number;
		nonce?: string;
		ttlSeconds?: number;
	} = {},
): SignedOAuthState | null {
	const secret = options.secret ?? oauthStateSecret();
	if (!secret) return null;

	const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
	const nonce = options.nonce ?? randomBytes(16).toString("hex");
	const payload: OAuthStatePayload = {
		v: OAUTH_STATE_VERSION,
		returnTo: data.returnTo,
		redirectUri: data.redirectUri,
		clientOrigin: data.clientOrigin ?? "",
		nonce,
		iat: nowSeconds,
		exp: nowSeconds + (options.ttlSeconds ?? OAUTH_STATE_TTL_SECONDS),
	};
	const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
		"base64url",
	);
	return {
		state: `${encodedPayload}.${hmacState(encodedPayload, secret)}`,
		nonce,
	};
}

/** Verify signature, expiry, and shape of an OAuth state token. */
export function verifyOAuthState(
	state: string | undefined | null,
	options: { secret?: string; now?: number } = {},
): OAuthStateVerification {
	if (!state) return { ok: false, reason: "missing" };
	const secret = options.secret ?? oauthStateSecret();
	if (!secret) return { ok: false, reason: "malformed" };

	const parts = state.split(".");
	if (parts.length !== 2) return { ok: false, reason: "malformed" };
	const [encodedPayload, providedSignature] = parts;
	if (!encodedPayload || !providedSignature) {
		return { ok: false, reason: "malformed" };
	}

	const expectedSignature = hmacState(encodedPayload, secret);
	if (!timingSafeStringEqual(providedSignature, expectedSignature)) {
		return { ok: false, reason: "bad_signature" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(
			Buffer.from(encodedPayload, "base64url").toString("utf-8"),
		);
	} catch {
		return { ok: false, reason: "malformed" };
	}

	if (typeof parsed !== "object" || parsed === null) {
		return { ok: false, reason: "malformed" };
	}
	const candidate = parsed as Partial<OAuthStatePayload>;
	if (
		candidate.v !== OAUTH_STATE_VERSION ||
		typeof candidate.returnTo !== "string" ||
		typeof candidate.redirectUri !== "string" ||
		typeof candidate.clientOrigin !== "string" ||
		typeof candidate.nonce !== "string" ||
		candidate.nonce.length < 16 ||
		candidate.nonce.length > 128 ||
		typeof candidate.iat !== "number" ||
		typeof candidate.exp !== "number" ||
		!Number.isFinite(candidate.iat) ||
		!Number.isFinite(candidate.exp) ||
		candidate.exp <= candidate.iat
	) {
		return { ok: false, reason: "malformed" };
	}

	const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
	// Small clock skew allowance on `iat`; never accept a future-issued state.
	if (candidate.iat > nowSeconds + 60) {
		return { ok: false, reason: "malformed" };
	}
	if (candidate.exp <= nowSeconds) {
		return { ok: false, reason: "expired" };
	}

	return { ok: true, payload: candidate as OAuthStatePayload };
}

// ─── Post-login redirect allowlist (audit M1) ───────────────────────────────
const ALLOWED_LOGIN_ORIGINS = new Set(
	env.ALLOWED_ORIGINS.flatMap((origin) => {
		try {
			return [new URL(origin).origin];
		} catch {
			return [];
		}
	}),
);

/**
 * Whether an origin is a permitted post-login destination. Only the exact
 * app origins configured in ALLOWED_ORIGINS qualify; in production the
 * set is further restricted to HTTPS non-localhost origins.
 */
export function isAllowedPostLoginOrigin(origin: string): boolean {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}
	const normalized = url.origin;
	if (!ALLOWED_LOGIN_ORIGINS.has(normalized)) return false;
	if (
		env.NODE_ENV === "production" &&
		(url.protocol !== "https:" ||
			url.hostname === "localhost" ||
			url.hostname === "127.0.0.1")
	) {
		return false;
	}
	return true;
}

/**
 * Sanitize the caller-supplied `redirect_to` to a relative in-app path or an
 * absolute URL on an allowlisted origin. Anything else falls back to `/`.
 */
export function sanitizeReturnTo(raw: string | undefined | null): string {
	if (!raw) return "/";
	const trimmed = raw.trim();
	// Reject control characters (CR/LF header-injection attempts, NUL, etc.).
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "/";
	if (
		trimmed.startsWith("/") &&
		!trimmed.startsWith("//") &&
		!trimmed.startsWith("/\\")
	) {
		return trimmed;
	}
	try {
		const url = new URL(trimmed);
		if (
			(url.protocol === "https:" || url.protocol === "http:") &&
			isAllowedPostLoginOrigin(url.origin)
		) {
			return trimmed;
		}
	} catch {
		// Not an absolute URL — reject rather than guess.
	}
	return "/";
}

/** Domain shared by the session/avatar cookies (unchanged from login). */
function authCookieDomain(request: Request): string | undefined {
	const host = request.headers.get("host") ?? "";
	if (env.NODE_ENV === "production") return ".blasted-labs.tech";
	return host.includes(".localhost") ? ".localhost" : undefined;
}

export const authRoutes = new Elysia({ prefix: "/auth" })
	.derive(async ({ cookie }) => {
		const sessionToken = cookie.session?.value;

		if (typeof sessionToken !== "string" || !sessionToken) {
			return {
				user: null as AuthUser | null,
				session: null as AuthSession | null,
			};
		}

		try {
			const [result] = await db
				.select({
					user: {
						id: users.id,
						discordId: users.discordId,
						tornId: users.tornId,
						username: users.username,
						avatar: users.avatar,
						role: users.role,
					},
					session: {
						id: userSessions.id,
						userId: userSessions.userId,
						expiresAt: userSessions.expiresAt,
					},
				})
				.from(userSessions)
				.innerJoin(users, eq(userSessions.userId, users.id))
				.where(eq(userSessions.id, sessionToken));

			if (!result) {
				return {
					user: null as AuthUser | null,
					session: null as AuthSession | null,
				};
			}

			const expiresAt = result.session.expiresAt;
			const expiresAtMs =
				expiresAt instanceof Date
					? expiresAt.getTime()
					: typeof expiresAt === "number"
						? expiresAt < 1e11
							? expiresAt * 1000
							: expiresAt
						: 0;

			if (expiresAtMs < Date.now()) {
				await db.delete(userSessions).where(eq(userSessions.id, sessionToken));
				cookie.session?.remove();

				return {
					user: null as AuthUser | null,
					session: null as AuthSession | null,
				};
			}

			if (
				result.user.discordId &&
				env.DISCORD_USER_ID &&
				result.user.discordId === env.DISCORD_USER_ID &&
				result.user.role !== "owner"
			) {
				await db
					.update(users)
					.set({ role: "owner" })
					.where(eq(users.id, result.user.id));
				result.user.role = "owner";
			}

			return {
				user: result.user as AuthUser,
				session: result.session as AuthSession,
			};
		} catch (error) {
			console.error("Error retrieving session from database:", error);
			return {
				user: null as AuthUser | null,
				session: null as AuthSession | null,
			};
		}
	})
	.get(
		"/me",
		({ user }) => {
			return {
				authenticated: Boolean(user),
				user: user ?? null,
			};
		},
		{
			detail: {
				summary: "Current User",
				description: "Returns active user session info.",
			},
		},
	)
	.post(
		"/logout",
		async ({ session, cookie, request }) => {
			if (session) {
				await db.delete(userSessions).where(eq(userSessions.id, session.id));
			}

			// Clear every cookie login sets. The session and avatar cookies are
			// scoped to the shared parent domain in production, so an expired
			// Set-Cookie has to repeat that Domain to actually remove them.
			const domain = authCookieDomain(request);
			const expired = {
				value: "",
				path: "/",
				secure: env.NODE_ENV === "production",
				sameSite: "lax" as const,
				maxAge: 0,
				expires: new Date(0),
			};
			cookie.session?.set({
				...expired,
				httpOnly: true,
				...(domain ? { domain } : {}),
			});
			cookie.discord_meta?.set({
				...expired,
				httpOnly: false,
				...(domain ? { domain } : {}),
			});
			// The Discord access token cookie is host-only and HttpOnly.
			cookie.discord_access?.set({ ...expired, httpOnly: true });

			return {
				success: true,
				message: "Logged out successfully",
			};
		},
		{
			detail: {
				summary: "Logout",
				description: "Deletes session from database and clears cookie.",
			},
		},
	)
	// ─── Discord OAuth2 ───────────────────────────────────────────────────────
	.get(
		"/discord",
		({ query, redirect, request, cookie, set }) => {
			const redirectTo = sanitizeReturnTo(query.redirect_to ?? "/");
			const url = new URL(request.url);
			const host = request.headers.get("host") ?? "localhost:3000";
			const protocol =
				url.protocol ||
				(request.headers.get("x-forwarded-proto")
					? `${request.headers.get("x-forwarded-proto")}:`
					: "http:");

			const callbackPath = "/v2/auth/discord/callback";

			// If DISCORD_REDIRECT_URI is explicitly set, use it; otherwise compute based on current host
			const redirectUri =
				env.DISCORD_REDIRECT_URI || `${protocol}//${host}${callbackPath}`;

			// Capture client origin to properly redirect back in development.
			// Only allowlisted origins are kept: a caller-supplied Referer or
			// X-Client-Origin header must never steer the post-login redirect.
			let clientOrigin = "";
			if (
				redirectTo.startsWith("http://") ||
				redirectTo.startsWith("https://")
			) {
				try {
					clientOrigin = new URL(redirectTo).origin;
				} catch {
					// ignore
				}
			}
			if (!clientOrigin) {
				const referer = request.headers.get("referer");
				if (referer) {
					try {
						const origin = new URL(referer).origin;
						if (isAllowedPostLoginOrigin(origin)) clientOrigin = origin;
					} catch {
						// ignore
					}
				}
			}
			if (!clientOrigin) {
				const clientHeader =
					request.headers.get("x-client-origin") ||
					request.headers.get("origin");
				if (clientHeader) {
					try {
						const origin = new URL(clientHeader).origin;
						if (isAllowedPostLoginOrigin(origin)) clientOrigin = origin;
					} catch {
						// ignore
					}
				} else if (env.NODE_ENV !== "production") {
					clientOrigin = "http://localhost:5176";
				}
			}

			const signed = signOAuthState({
				returnTo: redirectTo,
				redirectUri,
				clientOrigin,
			});
			if (!signed) {
				set.status = 500;
				return {
					success: false,
					error: "OAuth is not configured",
				};
			}

			cookie.sentinel_oauth_nonce?.set({
				value: signed.nonce,
				httpOnly: true,
				secure: env.NODE_ENV === "production",
				sameSite: "lax",
				path: OAUTH_NONCE_COOKIE_PATH,
				maxAge: OAUTH_STATE_TTL_SECONDS,
			});

			const params = new URLSearchParams({
				client_id: env.DISCORD_CLIENT_ID,
				redirect_uri: redirectUri,
				response_type: "code",
				scope: "identify guilds",
				state: signed.state,
			});

			return redirect(
				`https://discord.com/api/oauth2/authorize?${params.toString()}`,
				302,
			);
		},
		{
			query: t.Object({
				redirect_to: t.Optional(t.String()),
			}),
			detail: {
				summary: "Discord OAuth2 Redirect",
				description: "Redirects the user to Discord OAuth2 authorization page.",
			},
		},
	)
	.get(
		"/discord/callback",
		async ({ query, cookie, redirect, request }) => {
			const code = query.code;
			const error = query.error;

			const clearNonceCookie = () => {
				cookie.sentinel_oauth_nonce?.set({
					value: "",
					httpOnly: true,
					secure: env.NODE_ENV === "production",
					sameSite: "lax",
					path: OAUTH_NONCE_COOKIE_PATH,
					maxAge: 0,
					expires: new Date(0),
				});
			};

			// Reject before any token exchange unless the state was signed by
			// us, is unexpired, and matches the nonce cookie set at /discord.
			const stateResult = verifyOAuthState(query.state);
			const nonceCookieValue = cookie.sentinel_oauth_nonce?.value;
			if (
				!stateResult.ok ||
				typeof nonceCookieValue !== "string" ||
				!timingSafeStringEqual(nonceCookieValue, stateResult.payload.nonce)
			) {
				clearNonceCookie();
				const fallbackBase =
					env.NODE_ENV === "production"
						? "https://dashboard.blasted-labs.tech"
						: "";
				return redirect(
					`${fallbackBase}/#/login?error=${encodeURIComponent("invalid_state")}`,
					302,
				);
			}
			clearNonceCookie();

			const state = stateResult.payload;
			let returnTo = sanitizeReturnTo(state.returnTo);
			let redirectUri = state.redirectUri || env.DISCORD_REDIRECT_URI;
			let clientOrigin =
				state.clientOrigin && isAllowedPostLoginOrigin(state.clientOrigin)
					? state.clientOrigin
					: "";

			if (
				!clientOrigin &&
				(returnTo.startsWith("http://") || returnTo.startsWith("https://"))
			) {
				try {
					clientOrigin = new URL(returnTo).origin;
				} catch {
					// ignore
				}
			}

			if (!clientOrigin && env.NODE_ENV !== "production") {
				clientOrigin = "http://localhost:5176";
			}

			const getBaseUrl = () => {
				if (clientOrigin) return clientOrigin;
				return env.NODE_ENV === "production"
					? "https://dashboard.blasted-labs.tech"
					: "";
			};

			const makeErrorRedirect = (errorCode: string) => {
				const base = getBaseUrl();
				return redirect(
					`${base}/#/login?error=${encodeURIComponent(errorCode)}`,
					302,
				);
			};

			if (error || !code) {
				return makeErrorRedirect("access_denied");
			}

			// Exchange code for tokens
			const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: env.DISCORD_CLIENT_ID,
					client_secret: env.DISCORD_CLIENT_SECRET,
					grant_type: "authorization_code",
					code,
					redirect_uri: redirectUri,
				}),
			});

			if (!tokenRes.ok) {
				return makeErrorRedirect("token_exchange_failed");
			}

			const tokens = (await tokenRes.json()) as {
				access_token: string;
				token_type: string;
				expires_in: number;
				refresh_token: string;
				scope: string;
			};

			// Fetch Discord user info
			const userRes = await fetch("https://discord.com/api/users/@me", {
				headers: { Authorization: `Bearer ${tokens.access_token}` },
			});

			if (!userRes.ok) {
				return makeErrorRedirect("user_fetch_failed");
			}

			const discordUser = (await userRes.json()) as {
				id: string;
				username: string;
				global_name: string | null;
				avatar: string | null;
				email: string | null;
			};

			const isOwner = Boolean(
				env.DISCORD_USER_ID && discordUser.id === env.DISCORD_USER_ID,
			);

			// Enforce server membership restriction: User must share a Discord server with Sentinel
			if (!isOwner) {
				const hasMutualGuild = await verifyUserSharesGuildWithBot(
					tokens.access_token,
					discordUser.id,
				);

				if (!hasMutualGuild) {
					return makeErrorRedirect("no_mutual_server");
				}
			}

			// Upsert user in our DB by discordId
			const [existingUser] = await db
				.select()
				.from(users)
				.where(eq(users.discordId, discordUser.id));

			let user = existingUser;
			const displayName = discordUser.global_name ?? discordUser.username;
			const avatarUrl = discordUser.avatar
				? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`
				: null;

			if (!user) {
				const [inserted] = await db
					.insert(users)
					.values({
						discordId: discordUser.id,
						username: displayName,
						avatar: avatarUrl,
						role: isOwner ? "owner" : "user",
					})
					.returning();
				user = inserted;
			} else {
				await db
					.update(users)
					.set({
						username: displayName,
						avatar: avatarUrl,
						...(isOwner && user.role !== "owner" && user.role !== "admin"
							? { role: "owner" }
							: {}),
					})
					.where(eq(users.discordId, discordUser.id));
				if (isOwner && user.role !== "owner" && user.role !== "admin") {
					user.role = "owner";
				}
			}

			if (!user) {
				return makeErrorRedirect("user_creation_failed");
			}

			// Store access token in session for guild fetching later
			const expiresAt = new Date(Date.now() + 7 * 86400 * 1000);
			const [newSession] = await db
				.insert(userSessions)
				.values({
					userId: user.id,
					expiresAt,
				})
				.returning();

			if (!newSession) {
				return makeErrorRedirect("session_creation_failed");
			}

			const cookieDomain = authCookieDomain(request);

			if (cookie.session) {
				cookie.session.set({
					value: newSession.id,
					httpOnly: true,
					secure: env.NODE_ENV === "production",
					sameSite: "lax",
					path: "/",
					domain: cookieDomain,
					maxAge: 7 * 86400,
				});
			}

			// Audit M2: the Discord access token must never live in a
			// JS-readable cookie. Keep it in a host-only HttpOnly cookie
			// (`discord_access`) so only the API can send it to Discord, and
			// keep the non-HttpOnly `discord_meta` cookie limited to the avatar
			// the dashboard renders. Both are cleared on logout.
			if (cookie.discord_access) {
				cookie.discord_access.set({
					value: tokens.access_token,
					httpOnly: true,
					secure: env.NODE_ENV === "production",
					sameSite: "lax",
					path: "/",
					maxAge: 7 * 86400,
				});
			}

			if (cookie.discord_meta) {
				cookie.discord_meta.set({
					value: JSON.stringify({ avatar: avatarUrl }),
					httpOnly: false,
					secure: env.NODE_ENV === "production",
					sameSite: "lax",
					path: "/",
					domain: cookieDomain,
					maxAge: 7 * 86400,
				});
			}

			let targetRedirect = returnTo;
			if (
				!targetRedirect.startsWith("http://") &&
				!targetRedirect.startsWith("https://")
			) {
				const relativePath = targetRedirect.startsWith("/")
					? targetRedirect
					: `/${targetRedirect}`;
				targetRedirect = `${getBaseUrl()}${relativePath}`;
			}

			targetRedirect = targetRedirect.replace(
				"https://sentinel.blasted-labs.tech",
				"https://dashboard.blasted-labs.tech",
			);

			if (targetRedirect.includes("#/login")) {
				targetRedirect = targetRedirect.replace(/#\/login.*/, "#/");
			}

			if (env.NODE_ENV !== "production") {
				const separator = targetRedirect.includes("#")
					? targetRedirect.includes("?")
						? "&"
						: "?"
					: "#/?";
				targetRedirect = `${targetRedirect}${separator}token=${newSession.id}`;
			}

			return redirect(targetRedirect, 302);
		},

		{
			query: t.Object({
				code: t.Optional(t.String()),
				error: t.Optional(t.String()),
				state: t.Optional(t.String()),
			}),
			detail: {
				summary: "Discord OAuth2 Callback",
				description:
					"Handles Discord OAuth2 callback, creates session, and redirects to dashboard.",
			},
		},
	);
