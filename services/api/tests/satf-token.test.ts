import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import {
	generateSatfToken,
	parseSatfToken,
	SATF_TOKEN_CLOCK_SKEW_MS,
	SATF_TOKEN_TTL_MS,
	verifySatfToken,
} from "../src/lib/satf-token";
import { subversiveTargetCache } from "../src/lib/subversive-target-cache";
import { resolveUserSession } from "../src/routes/v2/subversive-target-finder";

/**
 * Audit M4: target-finder `satf_` tokens never expired. The token now carries
 * its issuance timestamp and has a hard 30-day lifetime.
 */
describe("satf token format and lifetime", () => {
	const previousEncryptionKey = process.env.ENCRYPTION_KEY;
	const MASTER_KEY = "satf-token-test-master-key-0123456789";

	beforeAll(() => {
		process.env.ENCRYPTION_KEY = MASTER_KEY;
	});

	afterAll(() => {
		if (previousEncryptionKey === undefined) {
			delete process.env.ENCRYPTION_KEY;
		} else {
			process.env.ENCRYPTION_KEY = previousEncryptionKey;
		}
	});

	it("mints a timestamped token valid for 30 days from issuance", () => {
		const issuedAt = 1_800_000_000_000;
		const token = generateSatfToken(123456, "api-key-hash", issuedAt);

		expect(token).toMatch(/^satf_\d+_\d+_[a-f0-9]{32}$/);
		const parsed = parseSatfToken(token, issuedAt + 1_000);
		expect(parsed).not.toBeNull();
		expect(parsed?.tornId).toBe(123456);
		expect(parsed?.issuedAt).toBe(issuedAt);
		expect(parsed?.expiresAt).toBe(issuedAt + SATF_TOKEN_TTL_MS);

		const verified = verifySatfToken(token, "api-key-hash", issuedAt + 1_000);
		expect(verified.ok).toBe(true);
	});

	it("rejects an expired token even with a valid signature", () => {
		const now = 1_800_000_000_000;
		const token = generateSatfToken(
			123456,
			"api-key-hash",
			now - SATF_TOKEN_TTL_MS - 1,
		);

		expect(parseSatfToken(token, now)).toBeNull();
		const verified = verifySatfToken(token, "api-key-hash", now);
		expect(verified.ok).toBe(false);
		if (!verified.ok) expect(verified.reason).toBe("expired");
	});

	it("still accepts a token that is about to expire", () => {
		const now = 1_800_000_000_000;
		const token = generateSatfToken(
			123456,
			"api-key-hash",
			now - SATF_TOKEN_TTL_MS + 5_000,
		);
		expect(verifySatfToken(token, "api-key-hash", now).ok).toBe(true);
	});

	it("rejects tokens whose signature is bound to another API-key hash", () => {
		const now = 1_800_000_000_000;
		const token = generateSatfToken(123456, "hash-before-rotation", now);

		const verified = verifySatfToken(token, "hash-after-rotation", now + 1);
		expect(verified.ok).toBe(false);
		if (!verified.ok) expect(verified.reason).toBe("invalid");
	});

	it("rejects tampered signatures and old un-timestamped tokens", () => {
		const now = 1_800_000_000_000;
		const token = generateSatfToken(123456, "api-key-hash", now);
		const tampered = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
		expect(verifySatfToken(tampered, "api-key-hash", now + 1).ok).toBe(false);

		// Pre-hardening shape: satf_<tornId>_<hmac>, no issuance time.
		const legacy = `satf_123456_${"a".repeat(32)}`;
		expect(parseSatfToken(legacy, now)).toBeNull();
		expect(verifySatfToken(legacy, "api-key-hash", now).ok).toBe(false);
	});

	it("rejects tokens issued implausibly far in the future", () => {
		const now = 1_800_000_000_000;
		const token = generateSatfToken(
			123456,
			"api-key-hash",
			now + SATF_TOKEN_CLOCK_SKEW_MS + 60_000,
		);
		expect(parseSatfToken(token, now)).toBeNull();
	});

	it("fails closed when ENCRYPTION_KEY is unset", () => {
		const now = 1_800_000_000_000;
		const token = generateSatfToken(123456, "api-key-hash", now);
		const previous = process.env.ENCRYPTION_KEY;
		delete process.env.ENCRYPTION_KEY;
		try {
			const verified = verifySatfToken(token, "api-key-hash", now + 1);
			expect(verified.ok).toBe(false);
			if (!verified.ok) expect(verified.reason).toBe("unconfigured");
			expect(() => generateSatfToken(123456, "api-key-hash", now)).toThrow();
		} finally {
			process.env.ENCRYPTION_KEY = previous;
		}
	});
});

describe("target-finder session cache honours expiry", () => {
	const makeSession = (tornId: number, token: string, expiresAt: number) => ({
		tornId,
		tornName: `Member ${tornId}`,
		factionId: 2013,
		factionName: "Subversive Alliance",
		bsScore: 1000,
		token,
		isActive: true,
		expiresAt,
		statsCachedAt: Date.now(),
	});

	it("returns an active, unexpired cached session", async () => {
		const tornId = 999_101;
		const token = `satf_${tornId}_${Date.now()}_${"a".repeat(32)}`;
		subversiveTargetCache.setUserSession(
			makeSession(tornId, token, Date.now() + 60_000),
		);
		try {
			const session = await resolveUserSession(token);
			expect(session?.tornId).toBe(tornId);
		} finally {
			subversiveTargetCache.revokeUser(tornId);
		}
	});

	it("rejects a cached session whose lifetime elapsed", async () => {
		const tornId = 999_102;
		const token = `satf_${tornId}_${Date.now()}_${"b".repeat(32)}`;
		subversiveTargetCache.setUserSession(
			makeSession(tornId, token, Date.now() - 1),
		);
		try {
			expect(await resolveUserSession(token)).toBeNull();
		} finally {
			subversiveTargetCache.revokeUser(tornId);
		}
	});
});
