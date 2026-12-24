import { createHmac, timingSafeEqual } from "node:crypto";

import { getEncryptionKey } from "@sentinel/torn-api";

/**
 * Scoped capability for the mercenary-contract receipt pause/resume control.
 *
 * Audit M5: the contract UUID alone was a bearer capability for
 * `POST /v2/merc/contracts/:contractId/receipt/toggle-pause`. Receipt URLs are
 * shared, so anyone holding the link could pause or resume a client's contract.
 *
 * A contract creator now receives a separate, contract-scoped, expiring HMAC
 * token. It is set as an HttpOnly cookie on the creation response and also
 * returned as `controlToken` (so automation can send it explicitly). The UUID
 * is still enough to READ the public receipt — it is no longer enough to
 * mutate the contract.
 *
 * Token format: `mcc_<contractId>_<expiresAtMs>_<hmac>`
 */
export const MERC_CONTROL_COOKIE = "merc_control";
export const MERC_CONTROL_HEADER = "x-merc-control-token";
export const MERC_CONTROL_TOKEN_PREFIX = "mcc_";
/** How long after creation the receipt control capability stays usable. */
export const MERC_CONTROL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MERC_CONTROL_TOKEN_RE = /^mcc_([0-9A-Za-z-]+)_(\d+)_([a-f0-9]{32})$/;

export interface MercControlToken {
	contractId: string;
	expiresAt: number;
}

function signMercControlToken(
	masterKey: string,
	contractId: string,
	expiresAt: number,
): string {
	return createHmac("sha256", masterKey)
		.update(`merc-control:v1:${contractId}:${expiresAt}`)
		.digest("hex")
		.slice(0, 32);
}

/**
 * Mints a capability bound to one contract. Returns null (fail closed) when no
 * encryption key is configured; the create response then simply omits the
 * token and only a session-authenticated admin can toggle the contract.
 */
export function issueMercControlToken(
	contractId: string,
	now: number = Date.now(),
): { token: string; expiresAt: number } | null {
	const masterKey = getEncryptionKey();
	if (!masterKey) return null;

	const expiresAt = now + MERC_CONTROL_TTL_MS;
	return {
		token: `${MERC_CONTROL_TOKEN_PREFIX}${contractId}_${expiresAt}_${signMercControlToken(masterKey, contractId, expiresAt)}`,
		expiresAt,
	};
}

/**
 * True only for a well-formed, unexpired token signed for exactly this
 * contract. Fails closed when no key is configured or the token is expired.
 */
export function verifyMercControlToken(
	token: string | null | undefined,
	expectedContractId: string,
	now: number = Date.now(),
): boolean {
	if (typeof token !== "string" || token.length === 0) return false;
	const masterKey = getEncryptionKey();
	if (!masterKey) return false;

	const match = MERC_CONTROL_TOKEN_RE.exec(token);
	if (!match) return false;

	const contractId = match[1] ?? "";
	const expiresAt = Number.parseInt(match[2] ?? "", 10);
	const signature = match[3] ?? "";
	if (contractId !== expectedContractId) return false;
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;

	const expected = signMercControlToken(masterKey, contractId, expiresAt);
	const providedBuf = Buffer.from(signature, "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	if (
		providedBuf.length !== expectedBuf.length ||
		!timingSafeEqual(providedBuf, expectedBuf)
	) {
		return false;
	}

	return true;
}
