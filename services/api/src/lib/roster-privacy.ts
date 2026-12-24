import { createHash, createHmac } from "node:crypto";

import { getEncryptionKey } from "@sentinel/torn-api";

/**
 * Opaque, stable pseudo-id for an anonymous roster row.
 *
 * Audit M6: `/users`, `/api/users`, `/v2/elims/users` and `/api/elims/users`
 * returned Discord ids (and Torn ids / Discord names) to anyone. Anonymous
 * callers now get a redacted view; rows that have no Torn id still need a
 * stable key for clients, so we derive a keyed, non-reversible pseudonym
 * instead of handing out the Discord snowflake.
 *
 * Keyed with the deployment's ENCRYPTION_KEY when configured so the mapping
 * cannot be recomputed by an outsider holding a guessed Discord id. Without a
 * key we fail closed to a hash under a fixed domain separator rather than
 * leaking the original id.
 */
export function anonymousRosterId(discordId: string): string {
	const input = `sentinel:elims-roster:${discordId}`;
	const key = getEncryptionKey();
	const digest = key
		? createHmac("sha256", key).update(input).digest("hex")
		: createHash("sha256").update(input).digest("hex");
	return `anon_${digest.slice(0, 16)}`;
}
