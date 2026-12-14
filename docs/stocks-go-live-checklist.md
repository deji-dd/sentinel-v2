# Blasted Stocks — go-live checklist

Status: **live in production**. The paper/simulation book is retired: it is disabled in production and kept only as an internal test fixture. The canary below is historical context for a first live deployment; it needs an explicit go-ahead before being repeated.

## 1. Coverage gate (isolated test DB)

Run with `--parallel=1`: the suites reset the shared paper book, so file-level
parallelism interleaves them.

```bash
bun test --parallel=1 \
  services/api/tests/capital-money-paths.test.ts \
  services/worker/tests/stocks-liquidity-engine.test.ts \
  services/bot/tests/capital-alert-delivery.test.ts \
  packages/utils/tests/capital-signals.test.ts
```

| Check                                      | What it proves                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `capital-money-paths.test.ts` — reinvest   | Due lot → paid obligation → cadence fee to the operator fee lot → units/principal compound → NAV unchanged.                     |
| `capital-money-paths.test.ts` — cash       | Due lot → paid obligation → net cash leaves → units redeem → fee retained → NAV unchanged.                                      |
| `capital-money-paths.test.ts` — withdrawal | Quote → request → approve → pay with performance + exit fees, units redemption and unchanged unit price.                        |
| `capital-money-paths.test.ts` — liquidity  | A request larger than cash queues `liquidity`; paying directly is refused; the planner covers the shortfall.                    |
| `capital-money-paths.test.ts` — restart    | Open order is re-read from the DB, reminders derive from `generated_at`, and a duplicate Torn log id cannot book a second fill. |
| `stocks-liquidity-engine.test.ts`          | The real engine queues and performs a `liquidity` sell when an approved redemption exceeds cash.                                |
| `capital-signals.test.ts`                  | Stop, trailing, +1R scale-out, target, tightened trail, time stop and reversal each return their own `reasonCode`.              |
| `capital-alert-delivery.test.ts`           | A personal DM records success/closed-DM state; an owner desk test alert records its delivery.                                   |

Last run: **147 capital tests, 0 failures** (19 files), plus typecheck.

## 2. Production read-only checks

```bash
ssh root@dejis-cloud
cd /opt/sentinel-v2
docker compose ps
docker compose logs --since 10m sentinel-scheduler sentinel-api sentinel-bot
```

- [ ] Deployed revision matches the reviewed commit.
- [ ] `sentinel-api`, `sentinel-bot`, `sentinel-scheduler` healthy.
- [ ] Engine runs every 60s, the live book completes, no errors.
- [ ] `capital_book_configs.live_enabled = true` for the live book.
- [ ] Paper is off: `engine_enabled = false` and `alerts_enabled = false` on the paper book.
- [ ] NAV = `(cash + marked positions) / units`.
- [ ] Zero open reconciliation issues.
- [ ] No duplicate order/fill pairs (same Torn `source_log_id`).
- [ ] Market data fresh; daily bar under 48h old.
- [ ] `capital_alert_delivery` shows no currently failing recipient.

## 3. Alert path

- [ ] Deploy the owner-alert delivery recording change.
- [ ] Press **Send test alert** on `/portfolio` or call
      `POST /v2/capital/me/test-alert`.
- [ ] Confirm the DM arrives.
- [ ] Confirm `capital_alert_delivery` now has a `last_success_at` for that Discord user.

The test alert never creates an order or changes a book.

## 4. Live canary (explicit approval required)

- [ ] Apply migrations: `bun run db:migrate`.
- [ ] Set `live_enabled = true` from the live desk settings.
- [ ] Seed a small operator deposit (suggest **1–2B**, not full size).
- [ ] Accept one buy recommendation; execute it in Torn.
- [ ] Confirm the Torn stock log matched exactly one `capital_fills` row, the
      position and cash reconcile, and P&L/fees are right.
- [ ] Accept one sell recommendation; execute it; repeat the checks.
- [ ] Confirm the trade alert DM arrived.
- [ ] Compare fill to recommendation; record `slippage_bps` and
      `delay_seconds` on the fill rows.
- [ ] Restart the scheduler with the position open; confirm no duplicate order
      or fill and that reminders resume.

## 5. Scale in January

Only after the canary is clean and the coverage gate stays green.

- [ ] Review realized R distribution, `exit_reason` mix and the share of winners
      that stop out first. The 30–50 closed-trade sample remains the useful review
      target, not a hard prerequisite.
- [ ] Confirm no unfunded payouts or unresolved reconciliation issues.
- [ ] Increase live capital in steps; compare live results against the historical
      backtest rather than a paper control.

## 6. Rollback

- [ ] Set `live_enabled = false` from the live desk.
- [ ] Leave open orders untouched until reconciled; cancel only after checking
      Torn.
- [ ] Reconcile cash and positions before changing any other setting.
- [ ] Record the incident and the exact Torn logs in the desk.
