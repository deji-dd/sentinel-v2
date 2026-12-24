import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Header the Discord bot sends on the internal endpoints whose handlers trust
 * a caller-supplied Discord user id ("bot-only" writes: dibs request/claim/
 * release/record-message and merc target claim/release).
 *
 * Audit H5: those routes previously accepted any caller who knew a Discord id,
 * and Discord ids are public. The shared secret below is the actual credential;
 * the body's `discordUserId` is only an identity claim the bot is allowed to
 * make once it has proven it is the bot.
 */
export const INTERNAL_BOT_TOKEN_HEADER = "x-internal-bot-token";

/** Env var holding the shared API <-> bot internal credential. */
export const INTERNAL_BOT_TOKEN_ENV = "BOT_INTERNAL_TOKEN";

type HeaderSource =
	Headers | Record<string, string | string[] | undefined> | null | undefined;

function readHeader(headers: HeaderSource, name: string): string | null {
	if (!headers) return null;

	const maybeHeaders = headers as Headers;
	if (typeof maybeHeaders.get === "function") {
		const value = maybeHeaders.get(name);
		return typeof value === "string" ? value : null;
	}

	const wanted = name.toLowerCase();
	for (const [key, raw] of Object.entries(headers)) {
		if (key.toLowerCase() !== wanted) continue;
		if (Array.isArray(raw)) return raw[0] ?? null;
		return typeof raw === "string" ? raw : null;
	}
	return null;
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Timing-safe comparison of a caller-supplied token with BOT_INTERNAL_TOKEN.
 *
 * Fails closed: when the env var is unset, blank, or only whitespace NO token
 * is accepted. That is deliberate — a missing secret must never turn these
 * routes into a public API (the pre-hardening behaviour). Both sides are
 * hashed to a fixed 32-byte digest first so a wrong-length guess still pays
 * for a full timing-safe comparison.
 */
export function isValidInternalBotToken(
	token: string | null | undefined,
): boolean {
	const expected = (process.env[INTERNAL_BOT_TOKEN_ENV] ?? "").trim();
	if (!expected) return false;
	if (typeof token !== "string" || token.length === 0) return false;

	return timingSafeEqual(digest(token), digest(expected));
}

/** True only when the request carries the configured internal bot token. */
export function isInternalBotRequest(
	headers: HeaderSource,
	explicitToken?: string | null,
): boolean {
	const supplied =
		explicitToken !== undefined
			? explicitToken
			: readHeader(headers, INTERNAL_BOT_TOKEN_HEADER);
	return isValidInternalBotToken(supplied);
}
