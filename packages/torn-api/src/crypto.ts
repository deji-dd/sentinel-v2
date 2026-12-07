import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";

import { Logger } from "../../utils";

const logger = new Logger("Crypto");

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // 96 bits (NIST standard)
const AUTH_TAG_LENGTH = 16; // 128 bits

/**
 * Memoised master-key derivation. `decryptApiKey` is called once per key per key
 * pool resolution, and pool resolutions happen in hot polling loops, so the
 * derived key is cached rather than recomputed on every call. Bounded to a handful
 * of entries because the master key is effectively a process-wide constant.
 *
 * Cache keys are the SHA-256 hex of the master key — which is also the
 * derived key's own hex form, so a miss reuses the same hash as the
 * derived key material instead of hashing twice. Be precise about what
 * that does and does not protect: the map key and the map value are the
 * *same* master-equivalent material (hex text vs the bytes it decodes
 * to), so enumerating this cache hands over a working derived key, not
 * a mere fingerprint. The win over retaining the raw master string is
 * narrower — the literal secret string itself is never stored here, so
 * it does not surface verbatim in a heap dump or an incidental log of
 * the configured key — but the derived key retained for these few
 * entries must be treated as the secret it is. Hashing costs one
 * SHA-256 of a short input per call, negligible next to the AES-GCM
 * decrypt it serves.
 */
const derivedKeyCache = new Map<string, Buffer>();
const MAX_DERIVED_KEY_ENTRIES = 4;

function deriveKeyFromMaster(masterKey: string): Buffer {
	const derivedKeyHex = createHash("sha256").update(masterKey).digest("hex");
	const cached = derivedKeyCache.get(derivedKeyHex);
	if (cached) return cached;

	const derived = Buffer.from(derivedKeyHex, "hex");
	if (derivedKeyCache.size >= MAX_DERIVED_KEY_ENTRIES) {
		const oldest = derivedKeyCache.keys().next().value;
		if (oldest !== undefined) derivedKeyCache.delete(oldest);
	}
	derivedKeyCache.set(derivedKeyHex, derived);
	return derived;
}

export function encryptApiKey(apiKey: string, masterKey: string): string {
	// Fail closed: honouring an empty/short master key here would
	// silently produce ciphertext no correctly-configured process can
	// decrypt. Enforced here, not only in `requireEncryptionKey`, so a
	// caller that passes a raw/short key directly (bypassing the
	// `require*` helper) cannot mint undecryptable rows either.
	if (!masterKey) {
		throw new Error(
			"ENCRYPTION_KEY is not set; refusing to encrypt an API key without a master key.",
		);
	}
	if (!isValidMasterKey(masterKey)) {
		throw new Error(
			"ENCRYPTION_KEY is shorter than 32 characters; refusing to encrypt an API key with a short master key.",
		);
	}
	const derivedKey = deriveKeyFromMaster(masterKey);
	const iv = randomBytes(IV_LENGTH);

	const cipher = createCipheriv(ALGORITHM, derivedKey, iv);
	let encrypted = cipher.update(apiKey, "utf8", "hex");
	encrypted += cipher.final("hex");

	const authTag = cipher.getAuthTag();

	return iv.toString("hex") + authTag.toString("hex") + encrypted;
}

/**
 * Whether a stored value has the shape of this module's ciphertext
 * (hex, at least IV + auth-tag + a 16-char key). Plaintext legacy keys
 * below that shape are returned untouched by {@link decryptApiKey};
 * anything matching the shape *is* ciphertext and must never be handed
 * back as if it were the key.
 */
function looksLikeCiphertext(value: string): boolean {
	const minExpectedLength = (IV_LENGTH + AUTH_TAG_LENGTH + 16) * 2;
	return (
		value.length >= minExpectedLength &&
		value.length % 2 === 0 &&
		/^[0-9a-fA-F]+$/.test(value)
	);
}

/**
 * Deadline for the legacy-plaintext acceptance in {@link decryptApiKey}:
 * stored keys written before encryption was introduced are still returned
 * as-is, but every write path encrypts today, so any remaining plaintext
 * rows are migration backlog, not a supported format. After this date the
 * plaintext pass-through is removed and non-ciphertext values fail closed
 * like undecryptable ciphertext (enforced in {@link decryptApiKey}, not
 * just warned about); the runbook in `docs/encryption-keys.md` tracks
 * the sweep (find rows whose stored value is not ciphertext-shaped and
 * re-enrol/re-encrypt them before the deadline).
 */
export const LEGACY_PLAINTEXT_MIGRATION_DEADLINE = "2027-03-01";

/** Start (UTC) of the migration-deadline day: the pass-through is over. */
const LEGACY_PLAINTEXT_MIGRATION_DEADLINE_MS = Date.parse(
	`${LEGACY_PLAINTEXT_MIGRATION_DEADLINE}T00:00:00.000Z`,
);

function legacyPassThroughEnded(): boolean {
	return Date.now() >= LEGACY_PLAINTEXT_MIGRATION_DEADLINE_MS;
}

function legacyPassThroughEndedError(): Error {
	return new Error(
		`Legacy plaintext pass-through ended at the ${LEGACY_PLAINTEXT_MIGRATION_DEADLINE} migration deadline; ` +
			"refusing to return a non-ciphertext stored API key as plaintext. " +
			"Re-enrol/re-encrypt remaining rows (see docs/encryption-keys.md).",
	);
}

/** Minimum gap between legacy-acceptance warnings (per acceptance kind). */
const LEGACY_PLAINTEXT_WARNING_INTERVAL_MS = 60_000;
const lastLegacyPlaintextWarningAt: Record<LegacyAcceptanceKind, number> = {
	"legacy-plaintext": 0,
	"non-ciphertext": 0,
};
/**
 * What was accepted, counted separately so a warning never mislabels
 * one kind as the other: `legacy-plaintext` is a recognised plaintext
 * API key; `non-ciphertext` is any other non-ciphertext-shaped value
 * (garbage the caller's validation will reject) that the pre-deadline
 * pass-through also returns untouched.
 */
type LegacyAcceptanceKind = "legacy-plaintext" | "non-ciphertext";
const legacyAcceptancesSinceWarning: Record<LegacyAcceptanceKind, number> = {
	"legacy-plaintext": 0,
	"non-ciphertext": 0,
};

/**
 * Throttled warning that a stored non-ciphertext value was accepted.
 * Legacy acceptance is on the hot pool-resolution path (once per key per
 * resolution), so an unthrottled warning would flood the log exactly
 * when a plaintext backlog exists; instead it fires at most once a
 * minute and reports how many acceptances of that kind it covers. The
 * deadline names the date the pass-through is removed (enforced in
 * {@link decryptApiKey}), so the warning is the enforcement pressure
 * until then.
 */
function warnLegacyAccepted(kind: LegacyAcceptanceKind): void {
	legacyAcceptancesSinceWarning[kind] += 1;
	const now = Date.now();
	if (
		now - lastLegacyPlaintextWarningAt[kind] <
		LEGACY_PLAINTEXT_WARNING_INTERVAL_MS
	) {
		return;
	}
	lastLegacyPlaintextWarningAt[kind] = now;
	const acceptances = legacyAcceptancesSinceWarning[kind];
	legacyAcceptancesSinceWarning[kind] = 0;
	if (kind === "legacy-plaintext") {
		logger.warn(
			`Accepted a stored API key as legacy plaintext (${acceptances} acceptance(s) in the last minute). ` +
				`Plaintext pass-through ends at the ${LEGACY_PLAINTEXT_MIGRATION_DEADLINE} migration deadline; ` +
				"re-encrypt remaining plaintext rows (see docs/encryption-keys.md).",
		);
	} else {
		logger.warn(
			`Accepted a stored API key value that is neither ciphertext-shaped nor a recognised plaintext API-key shape (${acceptances} acceptance(s) in the last minute); returning it untouched for caller validation to reject. ` +
				`Non-ciphertext acceptance ends at the ${LEGACY_PLAINTEXT_MIGRATION_DEADLINE} migration deadline; ` +
				"re-enrol or correctly encrypt the affected rows (see docs/encryption-keys.md).",
		);
	}
}

/** Test seam: re-arm the throttled legacy-plaintext warning. */
export function resetLegacyPlaintextWarningForTests(): void {
	lastLegacyPlaintextWarningAt["legacy-plaintext"] = 0;
	lastLegacyPlaintextWarningAt["non-ciphertext"] = 0;
	legacyAcceptancesSinceWarning["legacy-plaintext"] = 0;
	legacyAcceptancesSinceWarning["non-ciphertext"] = 0;
}

export function decryptApiKey(encrypted: string, masterKey: string): string {
	if (!encrypted) {
		return encrypted;
	}
	if (isValidApiKey(encrypted)) {
		// Legacy plaintext row (see LEGACY_PLAINTEXT_MIGRATION_DEADLINE).
		// Past the deadline the pass-through is enforced closed, not
		// merely warned about.
		if (legacyPassThroughEnded()) throw legacyPassThroughEndedError();
		warnLegacyAccepted("legacy-plaintext");
		return encrypted;
	}

	if (!looksLikeCiphertext(encrypted)) {
		// Not ciphertext and not a recognised plaintext key either —
		// garbage the caller's own validation will reject. Returned
		// as-is (and warned about as what it is, not as plaintext)
		// only until LEGACY_PLAINTEXT_MIGRATION_DEADLINE; past it,
		// non-ciphertext fails closed like undecryptable ciphertext.
		if (legacyPassThroughEnded()) throw legacyPassThroughEndedError();
		warnLegacyAccepted("non-ciphertext");
		return encrypted;
	}

	// Fail closed. The previous behaviour returned the ciphertext itself
	// when ENCRYPTION_KEY was empty (and on *any* decrypt failure),
	// silently treating ciphertext as the plaintext key — the failure
	// only surfaced downstream as a baffling Torn auth rejection.
	if (!masterKey) {
		throw new Error(
			"ENCRYPTION_KEY is not set; cannot decrypt a stored API key. Refusing to treat ciphertext as plaintext.",
		);
	}

	try {
		const derivedKey = deriveKeyFromMaster(masterKey);

		const ivHex = encrypted.slice(0, IV_LENGTH * 2);
		const tagHex = encrypted.slice(
			IV_LENGTH * 2,
			IV_LENGTH * 2 + AUTH_TAG_LENGTH * 2,
		);
		const ciphertextHex = encrypted.slice(IV_LENGTH * 2 + AUTH_TAG_LENGTH * 2);

		const iv = Buffer.from(ivHex, "hex");
		const authTag = Buffer.from(tagHex, "hex");
		const ciphertext = Buffer.from(ciphertextHex, "hex");

		const decipher = createDecipheriv(ALGORITHM, derivedKey, iv);
		decipher.setAuthTag(authTag);

		let decrypted = decipher.update(ciphertext, undefined, "utf8");
		decrypted += decipher.final("utf8");

		return decrypted;
	} catch (err) {
		throw new Error(
			"Failed to decrypt a stored API key (wrong ENCRYPTION_KEY or corrupted ciphertext). Refusing to treat ciphertext as plaintext.",
			{ cause: err },
		);
	}
}

/**
 * Non-throwing variant for key-pool resolution: returns the plaintext for
 * legacy plaintext values and decryptable ciphertext, and `null` for
 * ciphertext that cannot be decrypted (empty/wrong master key or corrupt
 * payload). Pool loaders use this to *exclude* undecryptable entries
 * instead of either aborting the whole pool or — the old fail-open
 * behaviour — handing the ciphertext itself out as if it were a key.
 */
let lastLegacyDeadlineWarningAt = 0;

export function tryDecryptApiKey(
	encrypted: string,
	masterKey: string,
): string | null {
	if (!encrypted) return null;
	try {
		return decryptApiKey(encrypted, masterKey);
	} catch (err) {
		// Past the migration deadline, plaintext rows fail closed here
		// and pool loaders silently drop them — make that visible
		// (throttled) instead of an unexplained shrinking pool.
		const message = err instanceof Error ? err.message : String(err);
		if (message.includes("migration deadline")) {
			const now = Date.now();
			if (now - lastLegacyDeadlineWarningAt >= 60_000) {
				lastLegacyDeadlineWarningAt = now;
				logger.warn(
					`Stored API key value rejected: the legacy plaintext pass-through ended at the ${LEGACY_PLAINTEXT_MIGRATION_DEADLINE} migration deadline; excluding it from the pool. Re-enrol/re-encrypt remaining plaintext rows (see docs/encryption-keys.md).`,
				);
			}
		}
		return null;
	}
}

export function hashApiKey(apiKey: string, pepper: string): string {
	return createHash("sha256")
		.update(apiKey + pepper)
		.digest("hex");
}

export function isValidApiKey(key: string): boolean {
	return Boolean(key && /^[a-zA-Z0-9]{16}$/.test(key));
}

export function isValidMasterKey(key: string): boolean {
	return Boolean(key && key.length >= 32);
}

/**
 * The configured master key, or `""` when unset. This is the single
 * spelling of the old `process.env.ENCRYPTION_KEY ?? ""` fallback that was
 * open-coded at ~25 sites: a missing key degrades every pool to empty
 * (fail-closed through {@link tryDecryptApiKey}/{@link encryptApiKey}), but
 * silently — which is why service entrypoints now also run
 * {@link assertCryptoEnvConfigured} at boot so a misconfigured deployment
 * fails loudly at startup instead of serving empty pools.
 */
export function getEncryptionKey(): string {
	return process.env.ENCRYPTION_KEY ?? "";
}

/**
 * {@link getEncryptionKey} for paths that must not proceed without a real
 * master key (encrypting a newly enrolled key, signing session tokens):
 * throws instead of silently operating on an empty/short key. Enforces
 * the same ≥32-character rule as {@link validateCryptoEnv} (previously
 * this accepted any non-empty key, so the runtime guard was weaker than
 * the boot-time one).
 */
export function requireEncryptionKey(): string {
	const key = getEncryptionKey();
	if (!isValidMasterKey(key)) {
		throw new Error(
			key
				? "ENCRYPTION_KEY is shorter than 32 characters; refusing to operate without a proper master key."
				: "ENCRYPTION_KEY is not set; refusing to operate without a master key.",
		);
	}
	return key;
}

/** The configured API-key hash pepper, or `""` when unset. */
export function getApiKeyHashPepper(): string {
	return process.env.API_KEY_HASH_PEPPER ?? "";
}

/**
 * {@link getApiKeyHashPepper} for enrolment paths that store
 * `hashApiKey(key, pepper)` rows: throws when no pepper is configured
 * instead of silently storing `sha256(key)` hashes that key-health
 * lookups (which require the real pepper) can never match again.
 */
export function requireApiKeyHashPepper(): string {
	const pepper = getApiKeyHashPepper();
	if (!pepper) {
		throw new Error(
			"API_KEY_HASH_PEPPER is not set; refusing to hash an API key without a pepper.",
		);
	}
	return pepper;
}

/**
 * Boot-time configuration problems for the two crypto env vars, as
 * human-readable messages (empty when correctly configured). Used by
 * service entrypoints via {@link assertCryptoEnvConfigured} so a missing
 * or too-short `ENCRYPTION_KEY` (or missing `API_KEY_HASH_PEPPER`) is a
 * startup failure, not a runtime of silently empty key pools and hashes
 * no lookup can match. Note this cannot detect a *changed* key: rows
 * encrypted under a previous master key stay undecryptable — see
 * `docs/encryption-keys.md`.
 */
export function validateCryptoEnv(
	env: Record<string, string | undefined> = process.env,
): string[] {
	const problems: string[] = [];
	if (!isValidMasterKey(env.ENCRYPTION_KEY ?? "")) {
		problems.push(
			"ENCRYPTION_KEY is missing or shorter than 32 characters (stored API keys cannot be decrypted without it)",
		);
	}
	if (!(env.API_KEY_HASH_PEPPER ?? "")) {
		problems.push(
			"API_KEY_HASH_PEPPER is missing (API-key enrolment hashes and invalid-key lookups require it)",
		);
	}
	return problems;
}

/** Throws naming every {@link validateCryptoEnv} problem; call at boot. */
export function assertCryptoEnvConfigured(): void {
	const problems = validateCryptoEnv();
	if (problems.length > 0) {
		throw new Error(
			`Crypto environment is not configured: ${problems.join("; ")}.`,
		);
	}
}
