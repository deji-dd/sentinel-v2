# Encryption keys & API-key hashing — runbook

Two env vars protect every stored Torn API key. Both are **required** and
validated at boot by the api, worker and bot services
(`assertCryptoEnvConfigured` in `@sentinel/torn-api`); a deployment missing
either now refuses to start instead of silently degrading to empty key
pools. The scheduler makes no Torn calls and does not decrypt keys, so it
does not check them.

| Variable              | Purpose                                                                                                                                                                                | Requirement     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `ENCRYPTION_KEY`      | Master key for AES-256-GCM encryption of stored API keys (`encryptApiKey`/`decryptApiKey`, key derived via SHA-256). Also the HMAC secret for Subversive Target Finder session tokens. | ≥ 32 characters |
| `API_KEY_HASH_PEPPER` | Pepper appended before SHA-256 when enrolling `apiKeyHash` duplicate-detection hashes; the same pepper recomputes the hash when an invalid key must be disabled in the DB.             | Non-empty       |

## Rotating `ENCRYPTION_KEY`

There is no dual-key decryption and no re-encryption path: the plaintext of
a stored key is only ever available to a correctly configured process
holding the _current_ master key. Changing `ENCRYPTION_KEY` therefore
makes **every key encrypted under the old master undecryptable** — pool
loaders exclude those rows (watch for "undecryptable"/"Skipping
undecryptable stored API key" warnings) and affected users must re-enrol
their keys. If rotation is ever required, plan a re-enrolment window; do
not rotate casually.

## Keys encrypted under a misconfigured deployment are dead entries

Deployments that ran with `ENCRYPTION_KEY` unset (before boot validation
existed) or with the wrong value may hold rows that no current process can
decrypt — including any written by paths that once fell back to an empty
master key. Those rows are dead entries: `tryDecryptApiKey` excludes them
from every pool, so they are skipped rather than handed out as ciphertext,
but they remain in the tables.

Cleanup: find rows by attempting decryption (or from the pool-loader
warnings, which name the table/suffix), then mark them invalid or delete
them and ask the owners to re-enrol. Tables carrying `api_key_encrypted`:

- `api_keys` (system pool)
- `guild_api_keys` (also referenced by `merc_master_keys.key_id`)
- `alliance_api_keys`
- `elims_api_keys`
- `subversive_api_keys`
- `subversive_target_finder_users`

## Rotating `API_KEY_HASH_PEPPER`

Enrolment stores `sha256(key + pepper)` in `api_key_hash`. Changing the
pepper orphans those hashes: duplicate enrolment checks stop matching, and
`KeyHealthManager.disableKey` can no longer find the row of a dead key to
invalidate (it logs an error only when the pepper is _empty_; with a wrong
pepper the UPDATE simply matches zero rows and the dead key stays
`isValid`). Treat the pepper like `ENCRYPTION_KEY`: changing it requires
recomputing every `api_key_hash` — possible only for rows decryptable
under the current master key — or accepting that existing rows need
re-enrolment. Never reuse the encryption master key as the pepper, and
never hardcode one (a previous hardcoded pepper made every invalid-key
lookup miss).

## Legacy plaintext acceptance — deadline 2027-03-01

`decryptApiKey` still returns non-ciphertext-shaped stored values as-is
(legacy plaintext written before encryption existed). This acceptance ends
on **2027-03-01** (`LEGACY_PLAINTEXT_MIGRATION_DEADLINE` in
`packages/torn-api/src/crypto.ts`): after that date non-ciphertext values
fail closed like undecryptable ciphertext. All write paths encrypt today,
so any remaining plaintext rows are migration backlog.

Sweep before the deadline — ciphertext written by `encryptApiKey` is hex
of at least 88 characters (12-byte IV + 16-byte auth tag + ≥16-byte key,
hex-encoded); anything shorter, odd-length, or non-hex in
`api_key_encrypted` is legacy plaintext (or garbage). The regex below
requires whole hex pairs (`{2}` repeated ≥44 times), matching
`looksLikeCiphertext`'s even-length check — a `{88,}` quantifier would
also pass odd-length hex of 89+ characters and miss those rows:

```sql
select 'api_keys' as tbl, count(*) from api_keys
  where api_key_encrypted !~ '^([0-9a-fA-F]{2}){44,}$'
union all
select 'guild_api_keys', count(*) from guild_api_keys
  where api_key_encrypted !~ '^([0-9a-fA-F]{2}){44,}$'
union all
select 'alliance_api_keys', count(*) from alliance_api_keys
  where api_key_encrypted !~ '^([0-9a-fA-F]{2}){44,}$'
union all
select 'elims_api_keys', count(*) from elims_api_keys
  where api_key_encrypted !~ '^([0-9a-fA-F]{2}){44,}$'
union all
select 'subversive_api_keys', count(*) from subversive_api_keys
  where api_key_encrypted !~ '^([0-9a-fA-F]{2}){44,}$'
union all
select 'subversive_target_finder_users', count(*) from subversive_target_finder_users
  where api_key_encrypted !~ '^([0-9a-fA-F]{2}){44,}$';
```

Re-encrypt live legacy rows while a correctly configured process can read
them (read via `decryptApiKey`, write back via `encryptApiKey`), or retire
and re-enrol them.
