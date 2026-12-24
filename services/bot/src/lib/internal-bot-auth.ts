import { logger } from "./logger";

/**
 * Shared credential for Sentinel API routes whose handlers trust a
 * caller-supplied Discord user id (dibs + merc interactive-button writes).
 *
 * Audit H5: those routes must only accept the Discord bot. The API requires
 * `X-Internal-Bot-Token` matching its own `BOT_INTERNAL_TOKEN`; the bot sends
 * the same env value. If the var is missing the bot keeps its normal UX but
 * the API rejects the write (fail closed) — the warning below makes the
 * misconfiguration visible in the bot logs.
 */
export const INTERNAL_BOT_TOKEN_HEADER = "X-Internal-Bot-Token";

let warnedMissingToken = false;

/** Fetch headers for an internal bot-only API call. */
export function internalBotHeaders(
	extra: Record<string, string> = {},
): Record<string, string> {
	const token = (process.env.BOT_INTERNAL_TOKEN ?? "").trim();
	if (!token) {
		if (!warnedMissingToken) {
			warnedMissingToken = true;
			logger.warn(
				"BOT_INTERNAL_TOKEN is not set; internal dibs/merc actions will be rejected by the Sentinel API (401).",
			);
		}
		return { ...extra };
	}

	return { ...extra, [INTERNAL_BOT_TOKEN_HEADER]: token };
}
