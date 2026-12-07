import { describe, expect, it, spyOn } from "bun:test";

import {
	decryptApiKey,
	encryptApiKey,
	hashApiKey,
	isValidApiKey,
	isValidMasterKey,
	requireEncryptionKey,
	resetLegacyPlaintextWarningForTests,
	tryDecryptApiKey,
} from "../src/crypto";

const MASTER_KEY = "12345678901234567890123456789012";
const VALID_KEY = "abcde12345ABCDE6";

describe("Crypto Utils", () => {
	it("encrypts and decrypts keys using standard 12-byte IV (88 hex chars)", () => {
		const encrypted = encryptApiKey(VALID_KEY, MASTER_KEY);
		expect(encrypted.length).toBe(88); // 24 (IV) + 32 (Tag) + 32 (Cipher)

		const decrypted = decryptApiKey(encrypted, MASTER_KEY);
		expect(decrypted).toBe(VALID_KEY);
	});

	it("returns original string if key is already unencrypted", () => {
		expect(decryptApiKey(VALID_KEY, MASTER_KEY)).toBe(VALID_KEY);
		// Legacy plaintext works even with no master key configured.
		expect(decryptApiKey(VALID_KEY, "")).toBe(VALID_KEY);
	});

	it("fails closed instead of treating ciphertext as plaintext", () => {
		const encrypted = encryptApiKey(VALID_KEY, MASTER_KEY);
		// Empty master key: previously returned the ciphertext verbatim.
		expect(() => decryptApiKey(encrypted, "")).toThrow("ENCRYPTION_KEY");
		// Wrong master key: previously returned the ciphertext verbatim.
		expect(() =>
			decryptApiKey(encrypted, "ffffffffffffffffffffffffffffffff"),
		).toThrow("Failed to decrypt");
		// Encrypting without a master key is likewise refused.
		expect(() => encryptApiKey(VALID_KEY, "")).toThrow("ENCRYPTION_KEY");
		// ...and so is a short one passed directly, bypassing
		// `requireEncryptionKey` (the ≥32 rule lives in encrypt itself).
		expect(() => encryptApiKey(VALID_KEY, "too-short")).toThrow(
			"shorter than 32 characters",
		);
	});

	it("tryDecryptApiKey returns null for undecryptable ciphertext (pool resolution)", () => {
		const encrypted = encryptApiKey(VALID_KEY, MASTER_KEY);
		expect(tryDecryptApiKey(encrypted, MASTER_KEY)).toBe(VALID_KEY);
		expect(tryDecryptApiKey(encrypted, "")).toBeNull();
		expect(
			tryDecryptApiKey(encrypted, "ffffffffffffffffffffffffffffffff"),
		).toBeNull();
		// Legacy plaintext passes through untouched.
		expect(tryDecryptApiKey(VALID_KEY, "")).toBe(VALID_KEY);
		expect(tryDecryptApiKey("", MASTER_KEY)).toBeNull();
	});

	it("hashes API keys consistently", () => {
		const hash1 = hashApiKey(VALID_KEY, "pepper");
		const hash2 = hashApiKey(VALID_KEY, "pepper");
		expect(hash1).toBe(hash2);
		expect(hash1.length).toBe(64); // SHA-256 hex length
	});

	it("validates API keys and master keys correctly", () => {
		expect(isValidApiKey(VALID_KEY)).toBe(true);
		expect(isValidApiKey("invalid-key")).toBe(false);
		expect(isValidMasterKey(MASTER_KEY)).toBe(true);
		expect(isValidMasterKey("short")).toBe(false);
	});

	// Crypto-residue regression: requireEncryptionKey previously accepted
	// any non-empty key, weaker than validateCryptoEnv's ≥32-char rule.
	it("requireEncryptionKey enforces the ≥32-character rule", () => {
		const original = process.env.ENCRYPTION_KEY;
		try {
			process.env.ENCRYPTION_KEY = "too-short";
			expect(() => requireEncryptionKey()).toThrow(
				"shorter than 32 characters",
			);

			delete process.env.ENCRYPTION_KEY;
			expect(() => requireEncryptionKey()).toThrow("is not set");

			process.env.ENCRYPTION_KEY = MASTER_KEY;
			expect(requireEncryptionKey()).toBe(MASTER_KEY);
		} finally {
			if (original === undefined) delete process.env.ENCRYPTION_KEY;
			else process.env.ENCRYPTION_KEY = original;
		}
	});

	// Legacy acceptance is on the hot pool-resolution path: warn, but at
	// most once a minute however many plaintext rows are resolved.
	it("warns (throttled) when accepting legacy plaintext", () => {
		resetLegacyPlaintextWarningForTests();
		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(decryptApiKey(VALID_KEY, MASTER_KEY)).toBe(VALID_KEY);
			expect(decryptApiKey(VALID_KEY, MASTER_KEY)).toBe(VALID_KEY);
			expect(decryptApiKey(VALID_KEY, "")).toBe(VALID_KEY);

			const legacyWarnings = warnSpy.mock.calls.filter(([line]) =>
				String(line).includes("legacy plaintext"),
			);
			expect(legacyWarnings).toHaveLength(1);
			expect(String(legacyWarnings[0]?.[0])).toContain("2027-03-01");
		} finally {
			warnSpy.mockRestore();
			resetLegacyPlaintextWarningForTests();
		}
	});

	// Garbage that is neither ciphertext nor a valid plaintext key is
	// still passed through pre-deadline, but must not be warned about
	// as if it were a plaintext key.
	it("does not mislabel garbage values as legacy plaintext in the warning", () => {
		resetLegacyPlaintextWarningForTests();
		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(decryptApiKey("garbage!!not-a-key", MASTER_KEY)).toBe(
				"garbage!!not-a-key",
			);

			const warnings = warnSpy.mock.calls.map(([line]) => String(line));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("neither ciphertext-shaped");
			expect(warnings[0]).not.toContain("as legacy plaintext");
		} finally {
			warnSpy.mockRestore();
			resetLegacyPlaintextWarningForTests();
		}
	});

	// Past the migration deadline the pass-through is enforced closed:
	// valid-shaped plaintext and garbage alike fail closed (and
	// `tryDecryptApiKey` excludes them), instead of being returned.
	it("fails closed for non-ciphertext values past the legacy migration deadline", () => {
		const nowSpy = spyOn(Date, "now").mockImplementation(() =>
			Date.parse("2027-03-02T00:00:00.000Z"),
		);
		try {
			expect(() => decryptApiKey(VALID_KEY, MASTER_KEY)).toThrow(
				"pass-through ended",
			);
			expect(() => decryptApiKey("garbage!!not-a-key", MASTER_KEY)).toThrow(
				"pass-through ended",
			);
			expect(tryDecryptApiKey(VALID_KEY, MASTER_KEY)).toBeNull();
			// Real ciphertext is unaffected by the deadline.
			const encrypted = encryptApiKey(VALID_KEY, MASTER_KEY);
			expect(decryptApiKey(encrypted, MASTER_KEY)).toBe(VALID_KEY);
		} finally {
			nowSpy.mockRestore();
		}
	});
});
