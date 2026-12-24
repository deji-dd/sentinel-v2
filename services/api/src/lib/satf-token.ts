import { createHmac, timingSafeEqual } from "node:crypto";

import { getEncryptionKey } from "@sentinel/torn-api";

/**
 * Subversive Target Finder session tokens (`satf_…`).
 *
 * Audit M4: the old token was `satf_<tornId>_<hmac>`, a deterministic value
 * derived only from `tornId` and the user's API-key hash. It was valid for as
 * long as the user stayed active — there was no issuance time and therefore no
 * expiry. Tokens are now bound to an issuance timestamp:
 *
 *     satf_<tornId>_<issuedAtMs>_<hmac(tornId:apiKeyHash:issuedAt)>
 *
 * The signature still binds the token to the active API-key hash (a re-enrolled
 * key, or a revoked user, invalidates every older token), and the timestamp
 * gives every token a hard 30-day lifetime. Tokens minted by the old scheme no
 * longer parse and are rejected — existing users re-authenticate once.
 */
export const SATF_TOKEN_PREFIX = "satf_";
export const SATF_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Tolerated clock skew for a timestamp that appears to be in the future. */
export const SATF_TOKEN_CLOCK_SKEW_MS = 5 * 60 * 1000;

const SATF_TOKEN_RE = /^satf_(\d+)_(\d+)_([a-f0-9]{32})$/;

export interface ParsedSatfToken {
	tornId: number;
	issuedAt: number;
	expiresAt: number;
	signature: string;
}

export type SatfTokenFailure =
	"malformed" | "expired" | "invalid" | "unconfigured";

export type SatfTokenVerification =
	| { ok: true; parsed: ParsedSatfToken }
	| { ok: false; reason: SatfTokenFailure };

function signSatfToken(
	masterKey: string,
	tornId: number,
	apiKeyHash: string,
	issuedAt: number,
): string {
	return createHmac("sha256", masterKey)
		.update(`satf:v2:${tornId}:${apiKeyHash}:${issuedAt}`)
		.digest("hex")
		.slice(0, 32);
}

/**
 * Mints a fresh session token for an authenticated member. Requires the real
 * (≥32 char) encryption key so a misconfigured deployment cannot mint tokens
 * with an empty HMAC key.
 */
export function generateSatfToken(
	tornId: number,
	apiKeyHash: string,
	now: number = Date.now(),
): string {
	const masterKey = getEncryptionKey();
	if (!masterKey || masterKey.length < 32) {
		throw new Error(
			"ENCRYPTION_KEY is not configured; refusing to mint target-finder tokens without a master key.",
		);
	}
	const issuedAt = Math.floor(now);
	return `${SATF_TOKEN_PREFIX}${tornId}_${issuedAt}_${signSatfToken(masterKey, tornId, apiKeyHash, issuedAt)}`;
}

/**
 * Parses the token envelope and enforces the lifetime. Signature verification
 * needs the user's current apiKeyHash, so that happens in verifySatfToken.
 * Returns null for malformed, future-dated, or expired tokens.
 */
export function parseSatfToken(
	token: string,
	now: number = Date.now(),
): ParsedSatfToken | null {
	if (typeof token !== "string") return null;
	const match = SATF_TOKEN_RE.exec(token);
	if (!match) return null;

	const tornId = Number.parseInt(match[1] ?? "", 10);
	const issuedAt = Number.parseInt(match[2] ?? "", 10);
	const signature = match[3] ?? "";
	if (!Number.isSafeInteger(tornId) || tornId <= 0) return null;
	if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) return null;
	if (issuedAt > now + SATF_TOKEN_CLOCK_SKEW_MS) return null;

	const expiresAt = issuedAt + SATF_TOKEN_TTL_MS;
	if (expiresAt <= now) return null;

	return { tornId, issuedAt, expiresAt, signature };
}

/**
 * Full verification: envelope, expiry, then timing-safe HMAC against the
 * member's current API-key hash. Fails closed when no encryption key is set.
 */
export function verifySatfToken(
	token: string,
	apiKeyHash: string,
	now: number = Date.now(),
): SatfTokenVerification {
	const parsed = parseSatfToken(token, now);
	if (!parsed) {
		// Distinguish "expired" from malformed for callers/logs without ever
		// accepting it: a token that matches the shape but is past its lifetime.
		const shape = SATF_TOKEN_RE.exec(typeof token === "string" ? token : "");
		if (shape) {
			const issuedAt = Number.parseInt(shape[2] ?? "", 10);
			if (
				Number.isSafeInteger(issuedAt) &&
				issuedAt > 0 &&
				issuedAt + SATF_TOKEN_TTL_MS <= now
			) {
				return { ok: false, reason: "expired" };
			}
		}
		return { ok: false, reason: "malformed" };
	}

	const masterKey = getEncryptionKey();
	if (!masterKey) return { ok: false, reason: "unconfigured" };

	const expected = signSatfToken(
		masterKey,
		parsed.tornId,
		apiKeyHash,
		parsed.issuedAt,
	);
	const providedBuf = Buffer.from(parsed.signature, "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	if (
		providedBuf.length !== expectedBuf.length ||
		!timingSafeEqual(providedBuf, expectedBuf)
	) {
		return { ok: false, reason: "invalid" };
	}

	return { ok: true, parsed };
}
