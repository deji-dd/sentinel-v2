/**
 * Best-effort Torn display names for desk forms.
 *
 * The desk asks for a Torn ID or a faction ID only, so the name is resolved
 * here instead of being typed by hand. Any failure (no system key, Torn
 * hiccup) returns null and the caller falls back to an ID label: a name is a
 * convenience, never a reason to block the action.
 */
import { tornApi } from "@sentinel/torn-api";

function systemKey(): string | null {
	const key = process.env.TORN_API_KEY?.trim();
	return key ? key : null;
}

/** Torn player name for `tornId`, or null when it cannot be resolved. */
export async function lookupTornUserName(
	tornId: number,
): Promise<string | null> {
	const apiKey = systemKey();
	if (!apiKey) return null;
	try {
		const response = (await tornApi.get("/user/{id}/profile", {
			apiKey,
			pathParams: { id: tornId },
			// Opportunistic lookup: no retries, the fallback label is fine.
			maxAttempts: 1,
		})) as { profile?: { name?: string }; name?: string };
		const name = response?.profile?.name ?? response?.name;
		return typeof name === "string" && name.trim() ? name.trim() : null;
	} catch {
		return null;
	}
}

/** Faction name for `factionId`, or null when it cannot be resolved. */
export async function lookupFactionName(
	factionId: number,
): Promise<string | null> {
	const apiKey = systemKey();
	if (!apiKey) return null;
	try {
		const response = (await tornApi.get("/faction/{id}/basic", {
			apiKey,
			pathParams: { id: factionId },
			// Retry transient failures: callers use this to resolve missing
			// names (for example live territory ownership) before falling back.
			maxAttempts: 3,
		})) as { basic?: { name?: string }; name?: string };
		const name = response?.basic?.name ?? response?.name;
		return typeof name === "string" && name.trim() ? name.trim() : null;
	} catch {
		return null;
	}
}
