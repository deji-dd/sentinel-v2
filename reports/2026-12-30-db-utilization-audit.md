# Database utilization audit — 2026-12-30

Checked live `sentinel_db` catalog/data and `pg_stat_statements` (stats reset
2026-12-14). All schema changes below are in the Drizzle migration
`packages/database/drizzle/0124_breezy_blizzard.sql`; no direct prod DDL was
used.

## Result

| Finding                                                        | Verdict                                                                                   | Action                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 missing capital-ledger FKs                                  | Confirmed; 0 orphans in every checked link                                                | Added 6 `capital_transactions` links, `capital_fills.order_id` (plus `decision_issue_id`), payment-intent investor/investment, access.investor, reconciliation.investor                                                                                                           |
| P0 all 20 `capital_*.book` references                          | Confirmed: 20 columns, 0 orphans                                                          | Added all 20 FKs to `capital_books(book)`, `ON DELETE RESTRICT`                                                                                                                                                                                                                   |
| P1 `capital_orders.run_id`                                     | Confirmed: 104/104 orders matched `details->>'runId'`, 0 matched `capital_engine_runs.id` | Added generated `capital_engine_runs.run_id = details->>'runId'`, unique `(run_id, book)`, composite FK `(run_id, book)`. Engine now creates its run row before inserting orders                                                                                                  |
| P1 elims team players/snapshots, chat cursors, recruitment war | Confirmed; 0 orphans                                                                      | Added 5 FKs. Chat cursor columns are now nullable with `ON DELETE SET NULL` (history pruning previously made a real FK impossible)                                                                                                                                                |
| P1 only 2 actual enum checks                                   | Confirmed (the other 7 checks were JSON-object checks)                                    | Added 28 CHECK constraints covering status/type/kind/side/role/granularity/interval/horizon values defined by the application contracts                                                                                                                                           |
| P1 25/28 cascades                                              | Confirmed                                                                                 | Changed 7 financial-parent cascades to RESTRICT; all new financial FKs use RESTRICT. Non-ledger dependent rows (chat, sessions, notifications, order outcomes, contacts, elims) keep CASCADE                                                                                      |
| P2 candles/positions lack PKs                                  | Confirmed; 0 duplicates/nulls                                                             | Added 2 composite primary keys using the existing unique indexes (no index rebuild)                                                                                                                                                                                               |
| P2 3 stale backup tables                                       | Confirmed, unreferenced                                                                   | Dropped `merc_contract_hits_backup_rescan`, `merc_contracts_recovery_backup`, `system_states_recovery_backup`                                                                                                                                                                     |
| P2 candle queries are 61% of tracked DB time                   | Confirmed: top query alone was 7.43M / 12.21M ms (60.8%); all candle statements 82.9%     | Left unchanged. The top query is the deliberately uncached 5-minute candle map (`loadCandleMap(5, 7)`); caching it trades entry freshness for DB time. Existing `(interval_minutes, bucket_start)` index already serves it; a covering index would be very large and write-heavy  |
| P2 45 zero-scan non-PK indexes                                 | Confirmed exactly: 36 non-unique + 9 unique                                               | Dropped 1 provably covered index (`capital_alert_subscriptions_investor_idx`, already served by its PK). Kept unique/constraint indexes and the other zero-scan indexes: 16-day stats are not enough evidence to drop rare/admin-path indexes, and several tables are empty today |
| P3 JSONB has no GIN indexes                                    | Factually true                                                                            | No GIN added: the tracked workload has no capital JSONB predicate scans, so indexes would add write cost with no measured benefit                                                                                                                                                 |
| P3 large lifetime temp-file counter                            | Partly misleading                                                                         | Current query stats show the BIG temp consumers are one-off diagnostic queries, not app queries; database lifetime stats are not a useful tuning target                                                                                                                           |
| S-12 10/28 FKs without child index                             | Confirmed exactly                                                                         | Added supporting indexes for all 10 and for every new FK. After migration: 66/66 FKs have a leading supporting index                                                                                                                                                              |

## Schema delta

- FKs: 28 → 66 (40 RESTRICT, 21 CASCADE, 5 SET NULL)
- CHECK constraints: 9 → 37 (28 new)
- Indexes: 276 → 302 (27 created, 1 redundant dropped; 2 unique indexes became PK indexes)
- Tables: 133 → 130
- Supporting-index coverage: all 66 FKs covered

## Code changes required by the constraints

- `capitalEngineRuns` run row is inserted with `status: "running"` before
  `runBook`; it is updated by its returned id at the end. This makes the new
  order→run FK valid without a transaction-wide lock. It works both before and
  after the migration (two-phase deploy safe).
- Paper-book wipe now deletes ledger rows first and access before investors to
  respect RESTRICT.
- Chat cursor reads use `NULL`/`0` coalescing after making the cursor columns
  nullable.
- Tests that deliberately created invalid financial links / relied on cascade
  cleanup were updated; one invariant test now asserts the DB FK rejects an
  orphan link.

## Deliberately not constrained

`capital_investors.status`, `capital_transactions.status`,
`capital_books.status`, `capital_ml_models.kind` and free-text audit/exit
reason fields still have no CHECK. There is no authoritative enum for them in
the codebase (the admin API accepts arbitrary status strings), so inventing an
allow-list would create a production write failure without a product decision.
