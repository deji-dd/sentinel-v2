import { env } from "../config/env";
import {
	type AuthUser,
	resolveAuthSession,
	type ResolvedAuthSession,
} from "./auth";

export type SystemAdminUser = Pick<AuthUser, "role" | "discordId">;

type CookieLike = Record<string, { value?: unknown } | undefined>;

/**
 * The owner/admin predicate used by the system administration surface.
 *
 * Mirrors the sibling admin checks (`verifyGuildAdmin`, `isQueueAdminUser`):
 * an `owner`/`admin` session role, or the configured Discord owner id.
 */
export function isSystemAdminUser(
	user: SystemAdminUser | null | undefined,
): boolean {
	if (!user) return false;
	return (
		user.role === "owner" ||
		user.role === "admin" ||
		(Boolean(env.DISCORD_USER_ID) && user.discordId === env.DISCORD_USER_ID)
	);
}

/**
 * Read the session token from the login cookie.
 *
 * Login sets `session` (see routes/v2/auth.ts). `sentinel_session` is only a
 * legacy fallback for callers that still send the old name; a request with
 * neither name gets no token and fails closed.
 */
export function readSessionToken(cookie: CookieLike): string | undefined {
	for (const name of ["session", "sentinel_session"] as const) {
		const value = cookie[name]?.value;
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}
	return undefined;
}

/**
 * Resolve the DB-backed session for a system request using the canonical
 * login cookie. `resolveAuthSession` validates expiry and promotes the
 * configured Discord owner, so callers never trust a client-supplied role.
 */
export async function resolveSessionFromCookie(
	cookie: CookieLike,
): Promise<ResolvedAuthSession> {
	return resolveAuthSession(readSessionToken(cookie));
}
