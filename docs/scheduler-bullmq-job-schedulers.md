# Scheduler SPOF: fixed workers on BullMQ job schedulers

> **Status:** Step 1 (this document) + Step 2 (isolated prototype, §5) complete.
> **Prerequisite packages WP1 (gate G1) and WP2 (gate G2) are now landed**
> (see §6): the worker processor throws on `ok: false` for
> scheduler-origin jobs (`QueuedExecutor` maps a _worker-reported_
> rejection back to `JobResultError`; queue/Redis infrastructure
> rejections stay plain errors so the scheduler reports them), and
> per-worker deadline budgets live in one shared map. Note the runner
> correction recorded in §3.6/§6: runner-origin jobs still enqueue with
> `attempts: 1`/`removeOnFail: true`, so BullMQ attempts/backoff and
> lane `failed`/`recentFailed` counts do **not** fire for them — the
> runner owns retry/backoff and `consecutiveFailures` health. BullMQ
> attempts/backoff/bounded retention are WP3 template properties,
> still to be evidenced by a live Phase-D rerun against Redis.
> (`WORKER_TIMEOUT_BUDGETS_MS`, guarded against the registry) from which
> the worker derives a missing envelope deadline at pickup.
> **Verdict remains NO-GO for production migration today** until G3–G9
> pass. The BullMQ mechanics clearly win on the headline problem —
> a dead scheduler process stops enqueuing fixed cron work — but overlap
> serialisation and the remaining gates have no BullMQ equivalent yet.
> Migrating before those gates pass would trade a known SPOF for silent
> behavioural regressions. No worker is migrated by the WP1/WP2 change,
> the runner is not removed, and the 9 adaptive workers (§2.3) are
> explicitly out of scope.
>
> **Near-term SPOF mitigation (until WP3/WP4):** a second scheduler
> replica is the candidate, but "the dedupe job ID makes the pair safe"
> is a hypothesis, not a result — it is gated on the overlap test in
> §7.2 (force-run exactly-once, `worker_schedules` persistence races and
> cycle counts under two live replicas are unmeasured). Each replica's
> `/health` degrades (HTTP 503) when its active runner count drops below
> the registered worker count. Do **not** blindly `upsertJobScheduler` at
> boot in any future boot path: the pattern re-upsert drops an overdue
> pending tick (§3.2, gate G4). The agreed direction — a gated mixture
> of replica + job schedulers, plus external dead-man alerting — is
> recorded in §7 (2026-12-07).
>
> Prototype harness: `services/scheduler/src/scripts/bullmq-scheduler-prototype.ts`
> (standalone script, not imported by `services/scheduler/index.ts`; see §5).

## 1. Current cadence path and the single point of failure

Every registered worker's cycle is produced by an in-process `setTimeout`
chain in the scheduler service:

```
scheduler/index.ts ── startRegisteredWorkers()          (registry.ts)
  └─ ScheduledRunner.start() per worker                 (lib/scheduler.ts)
       ├─ reads/writes worker_schedules row (Postgres)  (packages/database …/system.ts)
       └─ on each tick: QueuedExecutor.execute()        (packages/queue …/executors.ts)
             ├─ queue.add(jobId: "scheduled:<worker>", attempts: 1,
             │            removeOnComplete/Fail: true, envelope.deadlineAt)
             ├─ await job.waitUntilFinished(queueEvents)   ← runner blocks here
             └─ worker service lane processor           (services/worker/index.ts)
                   └─ handler(signal from deadlineAt)   (job-processor.ts)
                         └─ numeric return ⇒ runner treats it as the absolute
                            epoch-ms of the next run (scheduler.ts executeAndReschedule)
```

Consequences worth naming precisely:

- **Scheduler down ⇒ nothing enqueues.** The timers, the persisted-state
  reads, and the `waitUntilFinished` calls all live in that one process. A
  cycle already sitting in Redis finishes in the worker, but no further tick
  is ever produced. Redis and the worker can be perfectly healthy.
- **Scheduler down also stalls operator force-runs.** `force_run_worker`
  events are consumed by a worker _inside_ the scheduler process
  (`src/lib/scheduler-event-worker.ts`); they wait in Redis until it returns.
- The runner is not pure overhead, though: it owns per-cycle timeouts
  (forwarded as an absolute `deadlineAt`), exponential failure backoff,
  per-worker serialisation (`isExecuting` guard + schedule-next-in-`finally`),
  persisted restart state, and `/health` failure reporting. Any replacement
  must be compared against all of those, not just "does a job appear".

BullMQ job schedulers (`Queue.upsertJobScheduler`, bullmq 6.7.12 per
`bun.lock`) invert the producer model: one upsert writes the schedule
definition **and the first delayed job** (`repeat:<schedulerId>:<nextMillis>`)
into Redis. When a BullMQ `Worker` _takes_ that job
(`Worker.nextJobFromJobData`), it immediately creates the following iteration
(Lua `updateJobScheduler`, guarded by `producerId == repeat:<id>:<prevMillis>`
and an `EXISTS` check on the next slot). After the initial upsert, no
producer process needs to be alive for fixed ticks to continue — the worker
itself advances the schedule.

## 2. Classification of all 37 registry workers

### 2.0 Method (the line that decides fixed vs adaptive)

`ScheduledRunner.executeAndReschedule` treats **any numeric handler result as
an absolute epoch-ms next-run timestamp** (`customNextRunMs`), overriding the
registry schedule entirely. So the classification audit was:

1. Top-level handler signature in `services/worker/src/handlers.ts` (`HANDLERS`
   map) — `Promise<number>` (or `Promise<number | undefined>`) vs `Promise<void>`.
2. Every numeric return path in those signatures: `return Date.now() + …`
   (including multi-line `return (Date.now() + …)`), and absolute-epoch returns
   such as `return lastCode32CheckTime + CODE_32_BACKOFF_MS`.
3. Internal helpers returning `Promise<number>` (counts etc.) do **not** count;
   only the `HANDLERS` entry point's return reaches the runner.

Result: **28 fixed-schedule, 9 adaptive.** All 9 adaptive workers are
registry _interval_ workers whose handler computes the next tick; all 18
registry _cron_ workers are fixed. The runner also logs (once per runner) when
a numeric return lands <100 ms out against a ≥15 s cadence — the
FFScouter row-count bug that comment describes is why the audit keys off
return _type_, not the registry description.

`writes/day` below is the runner's `worker_schedules` upsert volume for that
worker alone (§4 for the rule): cron workers persist every cycle; interval
workers persist at most once per 60 s of cycle starts.

### 2.1 Fixed cron (18) — migrate only in waves, §6

| Worker                          | Pattern (`Etc/UTC`)                          | Lane     | Runner extras                                      | Writes/day |
| ------------------------------- | -------------------------------------------- | -------- | -------------------------------------------------- | ---------: |
| `system:maintenance`            | `0 4 * * *`                                  | slow     | timeout 30m                                        |          1 |
| `system:retention`              | `0 */6 * * *`                                | slow     | timeout 30m                                        |          4 |
| `torn:territory_data`           | env `TORN_TERRITORY_CRON`, else `0 3 * * *`  | slow     | —                                                  |          1 |
| `torn:references`               | env `TORN_REFERENCE_CRON`, else `15 0 * * *` | slow     | —                                                  |          1 |
| `bot:verification`              | `0 * * * *`                                  | slow     | timeout 15m                                        |         24 |
| `personal:reference_sync`       | `40 0 * * *`                                 | slow     | —                                                  |          1 |
| `subversive:bounty_finder`      | `1 */5 * * * *` (6-field, sec=1)             | standard | timeout 25s; retry 3 × (5s→30s); cadence hint 300s |        288 |
| `stocks:engine`                 | `* * * * *`                                  | standard | — (default 5m timeout)                             |      1,440 |
| `stocks:history`                | `17 * * * *`                                 | standard | **bootRun**, min-initial 15s, timeout 10m          |         24 |
| `stocks:ml`                     | `23 * * * *`                                 | standard | —                                                  |         24 |
| `stocks:ml:train`               | `17 3 * * *`                                 | slow     | **bootRun**, min-initial 600s, timeout 20m         |          1 |
| `stocks:ml_health`              | `37 * * * *`                                 | standard | —                                                  |         24 |
| `stocks:accounting`             | `*/5 * * * *`                                | standard | —                                                  |        288 |
| `stocks:alerts`                 | `* * * * *`                                  | standard | —                                                  |      1,440 |
| `stocks:daily_digest`           | `0 7 * * *`                                  | standard | **skipBootRun**                                    |          1 |
| `stocks:reconcile`              | `*/5 * * * *`                                | standard | —                                                  |        288 |
| `subversive:stock_alerts`       | `*/5 * * * *`                                | standard | —                                                  |        288 |
| `subversive:shoplifting_alerts` | `* * * * *`                                  | standard | —                                                  |      1,440 |

14 of these are plain (no boot flags); the exceptions are the three flagged
rows in §2.1 plus `subversive:bounty_finder` (custom retry + 6-field pattern —
pattern shape itself validated in §5 Phase A).

### 2.2 Fixed interval (10) — fixed, but not first-wave BullMQ candidates

| Worker                          | Interval | Lane     | Runner extras / notes                                                | Writes/day |
| ------------------------------- | -------- | -------- | -------------------------------------------------------------------- | ---------: |
| `bot:monitoring`                | 60s      | standard | —                                                                    |      1,440 |
| `personal:state`                | 300s     | standard | —                                                                    |        288 |
| `elims:member_stats`            | 900s     | standard | min-initial 5s                                                       |         96 |
| `subversive:recruitment`        | 300s     | standard | min-initial 10s; **reads `worker_schedules.forceRun` itself** (§3.3) |        288 |
| `subversive:membership_auditor` | 900s     | standard | —                                                                    |         96 |
| `subversive:target_finder`      | 900s     | standard | —                                                                    |         96 |
| `subversive:snapshot_ingestion` | 86,400s  | slow     | daily-by-interval: anchor is boot time, not a wall-clock tick        |          1 |
| `subversive:retal_tracker`      | 5s       | fast     | handler only ensures a subscription                                  |     ~1,440 |
| `subversive:hit_counter`        | 60s      | fast     | handler only ensures a subscription                                  |      1,440 |
| `subversive:attack_validator`   | 30s      | fast     | handler only ensures a subscription                                  |     ~1,440 |

These are fixed-schedule by the §2.0 rule (all `Promise<void>`), so BullMQ
`every` _could_ express them — but `every` is slot-anchored and creates the
next iteration at pickup (§3.4/§3.5), which changes overlap and drift
behaviour for the sub-minute workers, and `subversive:recruitment` has a
direct DB-flag coupling to the runner. Wave 3, not wave 1.

### 2.3 Adaptive (9) — do NOT migrate; stay on the runner

| Worker                            | Registry               | Handler-computed next run (evidence)                                                                                                                                                                         |
| --------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `torn:territory_activity`         | interval 15s, fast     | `Promise<number>`; `Date.now() + calculateOptimalCadence(keys, 11) * 1000` from the live key pool (`territory-activity.handler.ts` `executeActivityEngine`)                                                  |
| `elims:team_tracker`              | interval 30s, fast     | `Promise<number>`; 60s when workers powered off, absolute `lastCode32 + 5m` backoff paths, else dynamic cadence from key throughput (`team-tracker.handler.ts`)                                              |
| `personal:log_manager`            | interval 60s, standard | `Promise<number \| undefined>`; returns `Date.now() + 10_000` **only** while backfill/resync is active, else `undefined` → registry 60s (`log-manager.handler.ts:706`). Conditional-adaptive: still adaptive |
| `subversive:ffscouter_crawler`    | interval 15s, fast     | `Promise<number>`; active 15s / idle 60s+5s, from the activity signal just evaluated (`ffscouter-crawler.handler.ts:171`)                                                                                    |
| `subversive:ranked_war`           | interval 30s, fast     | `Promise<number>`; 1s if any war active, 15s if scheduled, else 30s (`ranked-war.handler.ts:820`)                                                                                                            |
| `subversive:chain_monitor`        | interval 60s, fast     | `Promise<number>`; 5s active, else idle cadence clamped 10–60s from the shortest warning window (`chain-monitor.handler.ts:477`)                                                                             |
| `subversive:contract`             | interval 1s, fast      | `Promise<number>`; 15s idle/no-contract vs 1s active paths, plus 1s abort paths (`contract.handler.ts`)                                                                                                      |
| `subversive:faction_attack_feed`  | interval 60s, fast     | `Promise<number>`; activity-tier cadence (5s engaged / 60s idle, `attack-feed-cadence.ts`) or 300ms burst while catching up (`faction-attack-feed.handler.ts:832`)                                           |
| `subversive:personal_attack_feed` | interval 60s, fast     | `Promise<number>`; idle 60s vs active 5s on every exit path (`personal-attack-feed.handler.ts`)                                                                                                              |

Each of these needs the _worker's own observation_ to choose the next tick.
A BullMQ scheduler template is frozen at upsert time, so none of them can be
expressed without a redesign (e.g. the worker enqueuing its own delayed
one-off). That redesign is a separate programme; the runner stays for them.

## 3. Semantics compared: `upsertJobScheduler` vs `ScheduledRunner`

### 3.1 Who must be alive for a tick to happen

| Component down    | Runner (today)                                                                                                                                               | BullMQ scheduler (fixed workers)                                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler process | **All cadence stops.** Timers are in-memory; in-flight Redis jobs finish, nothing new enqueues                                                               | **No effect** after upsert. Delayed jobs live in Redis; the worker creates each next iteration at pickup (§5 Phase B: ticks continued with the producer queue closed)                                       |
| Worker service    | Runner blocks in `waitUntilFinished`; timeout race + backoff; job stays deduped. Scheduler still "runs" but produces nothing useful                          | Pending delayed job matures and waits. On worker return it runs **once, late** (§3.2)                                                                                                                       |
| Redis             | Enqueue fails; runner backs off and retries on later ticks (schedule definition survives in code + DB)                                                       | **Schedule definitions are gone** (`repeat` zset/hash + delayed jobs). Nothing runs until a producer re-upserts — scheduler boot must recreate them, and its absence must be alertable (count check, §6 G7) |
| Postgres          | Boot falls back to `scheduleNext(0)` — every worker fires immediately, stagger ignored; per-cycle persistence failures are logged but rescheduling continues | No Postgres involvement at all for ticking (status parity, §3.8, is the only DB question)                                                                                                                   |

### 3.2 Missed ticks: collapse, but with one BullMQ sharp edge

Both systems collapse arbitrarily many missed ticks into **one** run — neither
replays a backlog:

- **Runner:** on restart a past persisted `nextRunAt` means one immediate run
  (subject to `initialDelayMs`/`skipBootRun`/`forceRun`, §3.3). Multiple missed
  daily ticks ⇒ one catch-up run.
- **BullMQ, worker down:** exactly one delayed job exists ahead of the worker.
  Measured (§5 Phase B): 3.2 s of worker downtime at a 1s cadence left
  **1 pending job**; first post-restart tick landed within ~10–30 ms of restart across runs, then
  ticks resumed on future slots — no burst.
- **BullMQ, worker down + producer re-upserts first (sharp edge):** for
  _pattern_ schedulers, `upsertJobScheduler` computes the next **future**
  tick in JS, then the Lua path removes the still-pending (overdue) delayed
  or waiting job for the previous slot and replaces it. Net effect: the
  overdue tick is **dropped**, where the runner would have run it once. For
  _every_ schedulers the Lua preserves `prevMillis`, so the overdue run
  survives. A boot path that blindly upserts on every scheduler restart can
  therefore silently eat a tick that matured while the worker (or its lane)
  was down — e.g. a slow-lane job waiting behind a 30-minute sweep. This is
  gate G4 in §6: reconcile must skip the upsert when an existing scheduler's
  `next <= now` and its job is still delayed/waiting/active, or upsert only
  when absent/changed.
- **BullMQ, producer down:** meaningless — see §3.1. This asymmetry is the
  whole point of the migration.

### 3.3 Restart behaviour: `bootRun` / `skipBootRun` / `initialDelayMs` / `forceRun`

Runner boot logic (`ScheduledRunner.start`), in priority order for an
existing `worker_schedules` row:

1. `skipBootRun` cron workers (only `stocks:daily_digest`) wait for the next
   wall-clock tick, ignoring persisted state — unless `forceRun` is set.
2. Else a future persisted `nextRunAt` wins (initial delay ignored).
3. Else `initialDelayMs > 0` (registry: `max(minInitialDelayMs, index × 500ms`
   stagger) applies — so an overdue tick or a fresh interval worker waits out
   its stagger instead of firing instantly.
4. Else immediate.

Fresh-row behaviour is where `bootRun` lives: a brand-new cron row gets
`nextRunAt = now` if `bootRun` else the next cron tick; a brand-new interval
row gets `now`. (`bootRun` is consulted **only** at row creation — later boots
go through the priority list above, so `stocks:ml:train`'s overdue tick waits
its 600 s `minInitialDelayMs` on every restart where it is overdue.)

BullMQ equivalents:

| Runner knob                                     | BullMQ equivalent                                                                                                                                                                                                                    | Gap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh cron, no `bootRun`                        | Pattern upsert: first job is the next future tick                                                                                                                                                                                    | None — this is the default (§5 Phase A)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `skipBootRun`                                   | Same default; plus the §3.2 re-upsert-drop of an overdue tick                                                                                                                                                                        | Behaviour matches intent (never replay), but the drop also happens for non-`skipBootRun` workers — see G4                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `bootRun`                                       | **None.** `immediately: true` fires on _every_ upsert, so every scheduler restart/reconcile would inject a boot run forever                                                                                                          | Needs the conditional bootstrap measured in §5 Phase E: if no scheduler exists, upsert the pattern **and** add one delayed one-off under the existing `scheduled:<worker>` dedupe id with delay = `minInitialDelayMs`; if a scheduler exists, pattern only. Gate choice matters: keying off _Redis_ absence re-fires the bootstrap after a Redis flush even though the DB row is old (for `stocks:history`/`stocks:ml:train` the handlers self-guard — readiness/model-age checks — so impact is a wasted wake-up; keying off the DB row avoids that at the cost of one boot-time read) |
| `initialDelayMs` stagger                        | Irrelevant for pattern workers after boot (ticks are wall-clock aligned in both systems); for `every` workers the first slot _is_ immediate at first upsert (Lua: no prev, no offset ⇒ `nextMillis = now`)                           | Boot-time thundering herd is a non-issue for cron (all patterns are already aligned to the same boundaries the runner uses); the one-off bootstrap delay above covers `bootRun` workers                                                                                                                                                                                                                                                                                                                                                                                                 |
| `forceRun` (persisted flag + live `triggerNow`) | **None.** A scheduler job cannot be "run now" without either promoting its pending delayed job (loses the tick's identity if it is waiting/active) or enqueueing a separate one-off (can duplicate a tick that matures concurrently) | Hard gate G5. Note the runner flag's own quirks a replacement must not blindly copy: the flag is cleared only when a cycle _persists_ (throttled for ≤60 s interval workers, so a force can leak into the next cycle/restart), and `subversive:recruitment`'s handler reads the flag directly to bypass its paused-auto-scan gate — with no runner clearing it, one force-run would permanently un-pause scanning. Recruitment stays unmigrated until the flag becomes a one-off payload consumed-and-cleared by the handler                                                            |

### 3.4 Dedupe and overlap serialisation

|                     | Runner + `QueuedExecutor`                                                                                      | BullMQ scheduler                                                                                                                                                                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Job identity        | `scheduled:<worker>` — one in-flight cycle per worker; re-adding while waiting/active returns the existing job | `repeat:<schedulerId>:<nextMillis>` — unique **per slot**; stale producers can't double-advance (producer-id + `EXISTS` guards in Lua)                                                                                                                                                                                   |
| Re-upsert / restart | Two scheduler processes would both run timers but collapse onto the deduped job while it is in flight          | Re-upserting the same id **replaces** the pending delayed job (measured: same job id, still 1 delayed job per scheduler, §5 Phase A). Caveat: a retained job at the target slot collides on the pattern path (Lua returns a collision error) — scheduler templates must use `removeOnComplete: true`                     |
| Overlap             | **Serialised per worker:** next timer is set in `finally` after the cycle (and its timeout race) resolves      | **Not serialised:** the next iteration is created when the current job is _picked up_, before it finishes. Measured (§5 Phase C): a 2.6 s handler on a 1.2 s `every` reached max-concurrency 2. On the slow lane (concurrency 1) the extra tick waits instead of running concurrently — still created, still independent |

Overlap is the deepest semantic difference. For daily/hourly cron it is
almost certainly harmless (period ≫ duration); for 1-minute crons it is a
duration-evidence question per worker (gate G3), and for sub-minute interval
workers it is a reason they are wave 3.

### 3.5 Drift

- **Cron:** both systems are wall-clock aligned (croner vs cron-parser; all
  registry patterns are simple fields and both parsers agree on them,
  including `subversive:bounty_finder`'s 6-field `1 */5 * * * *` — §5 Phase A).
  `tz: "Etc/UTC"` maps directly.
- **Interval:** the runner is **completion-relative** (next = completion +
  interval, plus failure backoff), so effective period = interval + duration
  - enqueue latency. BullMQ `every` is **slot-anchored** (`prevMillis +
every`, realigned after gaps), so period is the configured interval
    regardless of duration — and cycles can overlap or bunch after a long run
    instead of drifting. Migrating an interval worker is a behaviour change
    even when nothing "breaks".

### 3.6 Failure, retry, and visibility

Runner: failures increment `consecutiveFailures`, apply exponential backoff
(cron default 5 retries × 60s→1h, interval 3 × 10s→5m, always capped by the
next scheduled tick for cron; a timed-out interval cycle holds its retry for
the full timeout budget), surface on scheduler `/health` as HTTP 503, and
report to Sentry except for the worker's own `JobResultError`/timeout paths
(the worker already reported the handler error).

BullMQ: `attempts`/`backoff` in the template apply **per job** — but only if
the processor **throws**. The production worker processor does not: it
returns `{ ok: false, … }` as a _value_ (`runQueuedJobHandler`), which BullMQ
records as a **completed** job. Measured (§5 Phase D) with
`attempts: 3` + exponential backoff:

- return-`{ok:false}` variant: handler called **1** time, queue `failed: 0` — retries never fired;
- throw variant: handler called **3** times, `attemptsMade: 3`, failed job retained — and the next tick was still scheduled regardless.

So today a migrated worker would lose intra-tick retries _and_ BullMQ-level
failure visibility (queue `failed` counts feed the worker/scheduler health
checks), while Sentry reporting from the worker would continue. Fixing this
is prerequisite work (gate G1): make scheduler-origin jobs throw on
`ok: false` (identifiable via `job.repeatJobKey`/envelope), and teach
`QueuedExecutor` to map the resulting rejection back to `JobResultError` so
runner-path behaviour (Sentry dedupe) is unchanged. **Update (WP1 landed,
with a correction):** exactly that shipped — scheduler-origin jobs throw,
one-offs still return `ok: false` values, and the executor maps
_worker-reported_ failed-job rejections back to `JobResultError` while
leaving wait-TTL expiries and queue/Redis infrastructure rejections as
plain errors. The correction: WP1's processor throw alone does **not**
make BullMQ attempts/backoff or lane `failed` counts fire for
_runner-origin_ jobs, because `QueuedExecutor` still enqueues them with
`attempts: 1` / `removeOnFail: true` (the runner owns retry/backoff, and
retaining the failed job would break the `scheduled:<worker>` dedupe id
for the next tick). For runner-origin cycles, visibility is the runner's
`consecutiveFailures` → scheduler `/health` 503 plus the worker's own
Sentry report. Attempts/backoff/bounded `removeOnFail` retention must be
carried by the WP3 job-scheduler templates (per-iteration `repeat:` job
ids have no dedupe conflict) and evidenced by rerunning Phase D against
real Redis on a template-shaped job before any canary claims G1. Note the runner's
backoff-then-next-tick shape also differs from BullMQ's retry-then-next-tick:
with BullMQ the next tick is already created at pickup, so a failing daily
job's retries and its next daily tick are independent — arguably better, but
it must be a chosen behaviour with a test, not an accident.

### 3.7 Timeout / deadline

The runner owns a per-worker budget (explicit `timeoutMs` where set —
30m maintenance/retention, 20m `stocks:ml:train`, 15m `bot:verification`,
10m `stocks:history`, 25s `subversive:bounty_finder`/`subversive:contract` —
else 5m for cron, 85%-of-cadence ≤60s interval workers) and forwards it as an
absolute `deadlineAt` in the envelope; the worker arms its `AbortSignal` from
it and refuses to start a cycle whose deadline already passed.

A BullMQ scheduler template is **frozen at upsert time**: its `data` (and
therefore any `deadlineAt`/`correlationId` inside it) is identical for every
iteration, and `JobSchedulerTemplateOptions` excludes `jobId`/`delay`/
`deduplication`. There is no per-job timeout option in BullMQ 6.7.12 either
(locks/stalled-detection are worker-global, and a cooperative handler that
never returns keeps renewing its lock). Consequences:

- Per-tick `correlationId` uniqueness and `deadlineAt` cannot ride the template.
- The worker processor would need to derive the deadline itself on pickup
  (`processedOn + timeoutFor(worker)`) from a timeout map it currently does
  not have — the registry lives in the scheduler service. That's gate G2
  (shared source of truth + a test that a cooperative handler's signal fires
  at the budget). **Update (WP2 landed):** the shared map now exists
  (`WORKER_TIMEOUT_BUDGETS_MS`, registry-guarded) and the processor derives
  missing envelope deadlines from it; until all budgets were in the map,
  long-timeout workers
  (maintenance/retention/verification/ml:train/history) should not migrate:
  a hung one-off on the concurrency-1 slow lane would block that lane with no
  deadline signal at all. (Today the runner's deadline at least retires the
  _scheduling_ side; the worker-side orphan can still run — documented in
  `services/worker/index.ts` — but no new cycle piles onto it.)

### 3.8 Status, health, and operator surfaces

- **Scheduler `/health`** lists in-memory runners (`getAllRunnerStatuses`)
  with next/last run, failures, errors. Migrated workers vanish from that
  list unless the endpoint synthesises status from Redis
  (`getJobScheduler` gives pattern/next; last-run/failure state needs retained
  jobs or a worker-side record). Gate G6: synthesise, or get explicit sign-off
  that absence is acceptable — silently losing `consecutiveFailures > 0 ⇒ 503`
  alerting for a worker is not acceptable by default.
- **Trigger CLI** (`src/scripts/trigger.ts`) lists `worker_schedules` rows —
  migrated rows would go stale. It must merge Redis `next` times (or the rows
  must be retired deliberately).
- **`DISABLED_WORKERS` / `enabled: false`** currently filter at scheduler
  boot. A BullMQ boot path must honour the same set _and_ actively
  `removeJobScheduler` for workers disabled since the definition was written
  (gate G9) — merely not upserting leaves the old definition ticking forever.
- **Env-configured patterns** (`torn:territory_data`, `torn:references`)
  apply immediately on BullMQ re-upsert; under the runner a changed pattern
  waits until the persisted old `nextRunAt` passes. Improvement, but a
  behaviour change to note in the wave that migrates them.
- **Clock trust:** the runner computes ticks from the scheduler's clock only;
  BullMQ computes each next tick in whichever process upserts/picks up
  (usually the worker). NTP discipline on both hosts becomes load-bearing.

## 4. DB writes: measured prototype vs runner arithmetic

Runner persistence rule (`executeAndReschedule`): persist after a cycle if
the worker is cron **or** the cycle failed **or** nothing was persisted yet
**or** ≥60 s elapsed since the last persist (by cycle _start_). Plus one
insert on fresh-row creation and one flush per runner on graceful shutdown.
Handlers' own DB writes are excluded everywhere below.

| Scope                                                                                                          | Runner `worker_schedules` writes |                                     BullMQ scheduler |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------: | ---------------------------------------------------: |
| Prototype exemplars: `stocks:accounting` (288/day) + `stocks:daily_digest` (1/day) + `stocks:history` (24/day) |                      **313/day** | **0/day** (measured: prototype imports no DB client) |
| All 18 fixed cron                                                                                              |                        5,578/day |                                                    0 |
| All 10 fixed interval                                                                                          |                        6,625/day |                                                    0 |
| **All 28 fixed**                                                                                               |      **12,203/day ≈ 4.45M/year** |                                                **0** |

(Adaptive workers would add ≤1,440/day each under the same throttle; they
stay on the runner regardless.)

Honest interpretation: eliminating schedule-state writes is real but small —
12.2k upserts/day is ~0.14 writes/s average for Postgres. **DB-write savings
alone do not justify migration.** Redis writes also do not disappear: each
BullMQ iteration costs a Lua update at pickup (repeat-zset `ZADD`, iteration
counter, event stream entry, delayed-job creation) plus the usual job
lifecycle, roughly replacing the runner path's `queue.add` per cycle. The
deciding benefit is §3.1 availability decoupling, not write volume.

## 5. Step 2 prototype — results

Harness: `services/scheduler/src/scripts/bullmq-scheduler-prototype.ts`
(disposable `sentinel-proto-<runId>-*` queues on the local Redis socket,
fake handlers, patterns read from `REGISTERED_WORKERS`; production lanes and
Postgres untouched; queues obliterated on exit). Run three times; all counts identical across
runs (restart latency varied 10–26ms).

| Phase                                            | What was measured                                                                                                                                                                                                           | Result                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A — production patterns                          | Upsert `stocks:accounting` (`*/5 * * * *`), `stocks:daily_digest` (`0 7 * * *`), `stocks:history` (`17 * * * *`), `subversive:bounty_finder` (6-field) with `tz: Etc/UTC`; then re-upsert all (simulated scheduler restart) | Next-tick job ids `repeat:proto:<worker>:<nextMillis>` with delays to the correct future tick in all 4 cases, incl. the 6-field pattern (to the next :01 slot, ≤5 min away). After re-upsert: **same job id per worker**, exactly 4 delayed jobs, scheduler `next` matches job slot |
| B — producer independence + missed-tick collapse | Every-second cron clone; close the producer `Queue`; then close the worker 3.2s and restart it                                                                                                                              | 3 ticks before producer close, **2 more ticks with the producer closed**. While the worker was down: **1 pending job**. First tick after restart: **~10–30ms** across runs; 3 ticks in the first 2.5s (1 late + scheduled), i.e. collapse, no catch-up burst                        |
| C — overlap                                      | `every: 1200ms`, handler sleeps 2.6s, worker concurrency 2                                                                                                                                                                  | **Max concurrent executions = 2** (next iteration created at pickup, before the current finishes) — confirms §3.4                                                                                                                                                                   |
| D — failure semantics                            | `every: 60s`, `attempts: 3`, exponential backoff; one handler returns `{ok:false}`, one throws                                                                                                                              | Return-variant: **1 handler call**, `failed: 0` (completed, removed). Throw-variant: **3 calls**, `attemptsMade: 3`, failed job retained. Next tick scheduled in both cases (§3.6)                                                                                                  |
| E — `bootRun` bootstrap                          | Pattern-only upsert for the `stocks:history` shape, plus "scheduler absent ⇒ pattern + one delayed one-off (`scheduled:<id>`, 1.5s)" helper; then run the helper again (restart)                                            | First boot: bootstrap ran **once**, pattern next remains a future tick. Second boot: **no second bootstrap**, total bootstrap runs still 1                                                                                                                                          |

Limitations: fake handlers (no handler semantics, DB, or Torn API); local
single-node Redis over a unix socket; the runner side of comparisons is
analytic from §3/§4 plus the existing scheduler tests, not a live
`ScheduledRunner`-vs-BullMQ race (running the real runner in the harness
would touch the service database). Phase A used the real registry patterns,
so pattern/tz compatibility is tested, not assumed.

## 6. Go / no-go criteria and recommended sequence

**Decision today: WP3 implemented (§8); plain-cron waves 1–5 flagged
ahead of WP4 by operator decision. Remaining: G8 observation +
rollback drill, the fixed-interval wave analysis, and the adaptive
programme (§7.4).**
"Clearly wins" is currently true only for plain fixed cron on the
availability axis (§3.1, §5B); failure/deadline semantics are now covered
by WP1/WP2 (G1/G2 below), but overlap serialisation (§3.4) still has no
BullMQ equivalent.

### Hard gates (all must pass before the first production canary)

| Gate                       | Criterion (evidence required)                                                                                                                                                                                                                                                                                 | Status today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1 Failure contract        | Scheduler-origin jobs that return `ok:false` are retried by BullMQ (`attempts`/backoff fire), land in `failed`, and flip health to degraded; runner-origin jobs keep today's `JobResultError`/Sentry behaviour. Re-run of §5 Phase D against the real worker processor shows the return-variant being retried | **Pass for the BullMQ-template path (WP3)** — processor throws for scheduler-origin jobs and the executor maps _worker-reported_ rejections to `JobResultError` (wait-TTL and Redis/queue infra rejections stay plain errors so the scheduler reports them); unit-tested incl. TTL/infra distinction. But runner-origin jobs still run `attempts: 1`/`removeOnFail: true`, so BullMQ attempts/backoff and lane `failed` counts do **not** fire for them (runner-owned retry; scheduler `/health` `consecutiveFailures` is the signal). Attempts/backoff/bounded retention are carried by the WP3 templates and evidenced by the Phase-D rerun integration test (real processor throw path: attempts fire, failed job retained, next tick still scheduled) |
| G2 Deadline                | Worker derives the per-worker deadline on pickup when the envelope has none (shared timeout source of truth); cooperative-handler signal fires at budget for a canary-shaped job; long-timeout workers excluded until their budgets are in the map                                                            | **Pass (WP2 landed)** — shared `WORKER_TIMEOUT_BUDGETS_MS` map (all 37 workers, budgets guarded against the registry); worker derives `processedOn + budget` when the envelope has none; signal-timing/stale-pickup tested                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| G3 Overlap                 | For each candidate: p95 handler duration ≪ cadence (from job durations / `worker_state`), or a written idempotency argument for concurrent cycles. Daily/hourly pass trivially; 1-minute crons need the data                                                                                                  | **Unknown** — not yet measured per worker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| G4 Overdue re-upsert guard | Boot reconcile does not drop an overdue pending tick: if `getJobScheduler().next <= now` and its job is delayed/waiting/active, skip that upsert. Test: worker down → producer restart → worker return ⇒ exactly 1 late run (extends §5B with a producer restart in the gap)                                  | **Pass (WP3)** — guarded reconcile (§8.2) skips matching-but-overdue schedulers whose pending job still exists; integration-tested (worker down → producer restart reconcile → exactly one late run, no burst)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| G5 Force-run path          | API + trigger CLI force-run a migrated canary exactly once, including at a tick boundary; no double side-effect run. `subversive:recruitment` excluded until its DB-flag coupling is redesigned                                                                                                               | **Pass (WP4)** — the scheduler-event consumer promotes the next scheduled tick (waiting out any active cycle first, bounded by the worker timeout budget; deduped one-off fallback when the definition is missing); unit + real-Redis integration tested. The trigger-CLI row display remains the G6 half under WP4                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| G6 Status parity           | Scheduler `/health` and trigger CLI show migrated workers' schedule/next/last/failure state (synthesised from Redis) or an explicit signed-off exception with replacement alerting on failed jobs                                                                                                             | **Pass (WP4)** — scheduler `/health` synthesizes live next/previous-slot + retained-failure state from Redis (`bullmqWorkers`), and the trigger CLI merges live Redis times over the stale DB rows; failure recency still comes from the lane queues' recent-failed counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| G7 Redis durability        | Production Redis persistence/replication confirmed (definitions survive a Redis restart), **or** accepted risk recorded: scheduler boot recreates definitions from the registry and `getJobSchedulersCount` vs expected is alerted                                                                            | **Pass (config-verified 2026-12-07)** — prod Redis runs `--appendonly yes` on the persistent `redis_data` volume (`aof_enabled:1`), so definitions survive a Redis restart; no restart drill performed against prod                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| G8 Canary + rollback       | One low-risk worker migrated (suggested first: `stocks:ml_health` — hourly, plain pattern, short/idempotent scoring, no boot flags) for ≥7 days with tick-time/count/failure comparison vs expected pattern; rollback = `removeJobScheduler` + re-enable the runner registry entry (runner code retained)     | **In progress** — wave-1 hourly workers flagged ahead of WP4 by operator decision (2026-12-07); ≥7-day observation and rollback drill still to complete                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| G9 Disable parity          | `DISABLED_WORKERS`/`enabled:false` at boot ⇒ no upsert **and** existing definition removed; tested                                                                                                                                                                                                            | **Pass (WP3)** — boot reconcile removes definitions for disabled/unflagged registered workers; unit + integration tested (§8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### Waves after the gates

1. **Plain cron, hourly first** (`stocks:ml_health` canary, then `stocks:ml`),
   then 5-minute (`stocks:accounting`, `stocks:reconcile`,
   `subversive:stock_alerts`), then 1-minute (`stocks:engine`,
   `stocks:alerts`, `subversive:shoplifting_alerts` — G3 evidence required),
   then daily/slow (`system:maintenance`, `system:retention`,
   `torn:territory_data`, `torn:references`, `personal:reference_sync`,
   `bot:verification` — G2 long-timeout evidence required).
2. **Flagged cron:** `stocks:daily_digest` (skipBootRun is native; its
   handler also has a persisted 24h cooldown, so a stray extra tick is
   harmless), `stocks:history` + `stocks:ml:train` (conditional bootstrap,
   §5E; both handlers self-guard), `subversive:bounty_finder` (6-field
   pattern proven; needs attempts/backoff mapping 3×5s→30s and the 25s
   deadline under G2).
3. **Fixed interval (10):** only with per-worker overlap/drift analysis
   (§3.4/§3.5); decide `subversive:snapshot_ingestion`'s anchor (interval
   vs explicit cron) deliberately; `subversive:recruitment` last, after G5's
   payload redesign.

### Explicit non-goals

- No adaptive worker (§2.3) migrates under this programme.
- The runner is not removed: the 9 adaptive workers, the scheduler-event
  consumer, and rollback capacity all still need it. Removing it requires a
  separate design for adaptive self-rescheduling.
- No change in this step touches production lanes, the registry, or
  `worker_schedules` semantics.

### Suggested work packages (in order)

1. **WP1 (G1) — landed, with the correction in §3.6:** worker processor
   throws on `ok:false` for scheduler-origin jobs
   (`isSchedulerOriginJob`: `scheduled:<worker>` id or `repeatJobKey`);
   `QueuedExecutor` maps _worker-reported_ failed-job rejections back to
   `JobResultError` (wait TTL expiries and Redis/queue infrastructure
   rejections stay plain errors); tests in `packages/queue/tests` +
   worker processor tests. Runner-origin jobs keep `attempts: 1` /
   `removeOnFail: true`, so BullMQ attempts/backoff and lane `failed`
   counts do not fire on that path (runner-owned retry) — do not claim
   otherwise. Remaining evidence: WP3 templates carrying
   attempts/backoff/bounded retention, plus a live Phase-D rerun against
   real Redis on a template-shaped job before the canary.
2. **WP2 (G2) — landed:** shared per-worker timeout map
   (`WORKER_TIMEOUT_BUDGETS_MS` in `@sentinel/queue`, guarded against the
   registry by `services/scheduler/tests/registry.test.ts`) consumed by
   the worker processor (`deadlineAt = processedOn + budget` when the
   envelope lacks one); signal-timing + stale-pickup tests pass. All 37
   workers including the long-timeout slow lane are in the map, so no
   worker is excluded on G2 grounds anymore.
3. **WP3 (G4, G9):** a `bullmq-schedulers` boot module in the scheduler
   service implementing guarded reconcile (absence/pattern-change/overdue
   checks), `removeJobScheduler` for disabled workers, and template options
   (`removeOnComplete: true`, bounded `removeOnFail`, attempts/backoff per
   worker) — behind a registry flag, default off. **Scoped in §8.**
4. **WP4 (G5, G6):** G5 landed — force-run promotes the next scheduled
   tick from the scheduler-event consumer (waiting out any active
   cycle; deduped one-off fallback when the definition is missing).
   Remaining: G6 `/health` synthesis from `getJobSchedulers` and the
   trigger-CLI merge (CLI rows for migrated workers still read the
   stale DB schedule rows).

## 7. Decision (2026-12-07): gated mixture of replica (option 2) + BullMQ job schedulers (option 3)

Direction agreed after the `main` deploy incidents (the
`scheduled:stocks:ml:train` custom-ID failure kept `stocks:ml:train`
from ever running and the scheduler unhealthy; a `waitUntilFinished`
`Missing key … isFinished` race spuriously failed fast boot-time
cycles). Beszel provides no per-container alerting (verified by the
operator), and in any case it runs on the same host — it cannot report
the host's own death. Alerting therefore cannot be the mitigation; it
is a separate, external concern (§7.2 step 1).

### 7.1 Failure domains — what each option actually covers

| Failure                                          | Single scheduler (today)                                          | + Replica (§7.2 step 2)                                                | + Job schedulers, fixed workers (§7.2 step 3)                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Scheduler process hang / crash-loop / bad deploy | All cadence lost until restart                                    | Surviving replica keeps ticking (subject to §7.2 overlap-test results) | Fixed workers unaffected (worker advances the schedule, §1); adaptive 9 (§2.3) still lost                          |
| Host loss                                        | Everything on the host stops; discovered late                     | No change — replica is on the same host                                | No change for fixed ticks (Redis/worker also on the host); all options only gain _detection_ via the dead-man ping |
| Redis loss                                       | Enqueues fail, runners back off; definitions survive in code + DB | Same                                                                   | Schedule definitions are gone with Redis (§3.1) — G7 must be verified before any migration                         |
| Postgres loss                                    | Runners keep cycling in-memory; boot/state reads fail             | Same, per replica                                                      | WP3 reconcile at boot needs the DB; ticking itself does not                                                        |

The honest summary: the mixture removes the scheduler _process_ as a
SPOF for fixed workers (option 3) and for adaptive workers (option 2,
same-host), and bounds host-loss _detection_ at a few minutes
(step 1). It does not remove the host, Redis, or Postgres as SPOFs —
at this project's scale that trade is accepted; multi-host replicas
are an explicit non-goal (§6).

### 7.2 Sequence

1. **Dead-man alerting (no-regret, do first).** An external ping the
   scheduler sends only while its internal health is `ok` (e.g. a
   healthchecks.io-style URL from env, or a Sentry cron monitor).
   Absence beyond ~2 missed intervals alerts a human for host loss,
   scheduler death, and wedged-runner cases alike — independent of
   Beszel and of the host's own survival. Small, self-contained change;
   no BullMQ semantics involved. **Implemented on this branch:**
   `HEALTHCHECKS_PING_URL` (scheduler env, unset = disabled) drives a
   60s success-only ping gated by the same degraded predicate as
   `/health` (`services/scheduler/src/lib/healthchecks-heartbeat.ts`);
   activation is setting the env var in prod — the shared
   `.env.production` file already reaches the scheduler service.
2. **Dual-replica overlap test (gates option 2).** Two scheduler
   instances against one Redis + DB (local/staging compose), ≥24h:
   per-worker executed-cycle counts vs expected cadence (dedupe must
   collapse overlap, not double-run), force-run exactly-once at a tick
   boundary (the in-memory `triggerNow` exists on only one replica;
   the other's pending timer firing just after the forced cycle
   completes is the double-run risk), `worker_schedules` row churn
   from two writers, `scheduler-events` competing-consumer behaviour,
   and kill-one-replica failover time. Cost if it passes: +~80 MiB RAM
   (measured scheduler RSS) and a handful of Redis clients (prod total
   measured at 46) — cheap. Until this passes, do not run a prod pair.
3. **WP3/WP4 per §6** for the 28 fixed workers (18 cron §2.1, 10
   interval §2.2), canary `stocks:ml_health` (G8), gates G3/G4/G6/G7/G9
   still to pass. This is what makes the scheduler process itself
   dispensable for fixed cadence.
4. **Adaptive self-reschedule (WP5 spike, only if needed).** The 9
   adaptive workers (§2.3) return their next-run epoch to the runner
   today; moving that loop into the worker processor (successor
   enqueued by the worker, with its own serialisation) would retire
   the runner for them too. Bigger design than WP3/WP4 — deferred
   unless an adaptive-loop outage actually costs something.

### 7.3 Residual risks accepted under this decision

- Same-host replica protects against process/deploy failure, not host
  loss; host loss is detected (step 1), not prevented.
- Redis remains a single point for both ticking and (post-WP3)
  schedule definitions — G7 verification is the mitigation, plus
  scheduler boot recreating definitions.
- Until step 3 lands, the scheduler remains the producer for fixed
  workers; step 2 only covers its death, not its misbehaviour (e.g.
  the custom-ID bug class — which is why executor-level regression
  tests against real BullMQ validation matter).

### 7.4 Adaptive workers after the fixed migration: tiered switches, not one pattern

The 9 adaptive workers (§2.3) each return a handler-computed next-run
epoch today. BullMQ templates are frozen at upsert time, so they cannot
express that return directly — but most of the nine only ever choose
between a small set of cadences. The proposed shape (post-WP3/WP4, when
guarded reconcile + `removeJobScheduler` + health synthesis already
exist) is **one active tier scheduler per worker**, toggled by the
handler itself at the end of each cycle:

- Tiers are ordinary BullMQ job schedulers (`<worker>:tier:<name>`,
  e.g. `subversive:contract:idle` every 15s / `:active` every 1s).
  Exactly one tier exists at a time; the handler computes its desired
  tier from the state it just evaluated (the same signal it uses for
  today's return value) and, on a change, upserts the new tier and
  removes the old. The worker service already talks to Redis via
  `@sentinel/queue`, so a shared `ensureTier` helper there is the
  natural home; boot seeding (default idle tier if none exists) and
  `DISABLED_WORKERS` parity (remove _all_ tiers) reuse WP3 reconcile.
- Continuous cadences quantise **upward** to the next tier, never
  faster than the formula allows: `torn:territory_activity` (key-pool
  formula → 5/10/15/30/60s tiers) and `subversive:chain_monitor`
  (warning-window clamp → 5/10/15/30/60s). Pool/window thresholds
  change rarely, so switch churn is negligible.
- The idle tier is the detector: it keeps running at the slow cadence,
  notices the regime change, and switches up. API pressure profile is
  unchanged (unlike a single fastest-tier scheduler with handler-side
  early return, which would poll the attack feeds at 5s forever).

Per-worker fit:

| Worker                            | Shape today                                          | Tier plan                                                                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `subversive:personal_attack_feed` | 60s idle / 5s active                                 | Clean 2-tier switch; first candidate                                                                                                                                                             |
| `subversive:ffscouter_crawler`    | 60s idle / 15s active                                | Clean 2-tier switch                                                                                                                                                                              |
| `personal:log_manager`            | 60s / 10s while backfilling                          | Clean 2-tier switch                                                                                                                                                                              |
| `torn:territory_activity`         | Formula from key pool (≥5s floor)                    | Quantised tiers, switch on pool-size boundary                                                                                                                                                    |
| `subversive:chain_monitor`        | 5s active / 10–60s from window                       | Quantised tiers, switch on window boundary                                                                                                                                                       |
| `subversive:faction_attack_feed`  | 60s / 5s, plus 300ms burst while catching up         | 2-tier switch; burst becomes in-cycle paging (bounded pages per cycle) instead of a 300ms tier                                                                                                   |
| `subversive:ranked_war`           | 30s idle / 15s scheduled / 1s active                 | 3 tiers, but the 1s tier loses runner serialisation (next iteration is created at pickup; fast lane concurrency is 4) — needs G3 duration evidence (`p95 ≪ 1s`) or stays runner/self-rescheduled |
| `subversive:contract`             | 15s idle / 1s active                                 | Same 1s-tier caveat as ranked_war                                                                                                                                                                |
| `elims:team_tracker`              | 60s off / throughput cadence / Code32 backoff epochs | Last; currently disabled in prod. Backoff paths are handler-internal gates, not tiers                                                                                                            |

Switch-boundary races to prototype (WP3-style, against real Redis):
removing a scheduler whose next job is already pending, a pending
old-tier job firing concurrently with the new tier's first job
(handlers are pollers and mostly idempotent — the attack feed dedupes
by attack id — but alert-sending handlers need a duplicate check), and
toggle failure leaving zero tiers (mitigated by the boot/periodic
reconcile seeding the default tier).

The alternative universal shape — worker processor enqueues its own
delayed successor from the handler's returned epoch, plus a watchdog
seeder — preserves today's exact timing and serialisation for the 1s
tiers, at the cost of a self-perpetuating chain that dies silently if
a successor enqueue fails. Keep it as the fallback for
`ranked_war`/`contract` if their G3 evidence fails, rather than
building it for all nine.

## 8. WP3 scope — guarded reconcile + templates (G4, G9, G1-live evidence)

> **Status (2026-12-07): implemented** on `feat/scheduler-spof-mitigation`.
> Wave-1 hourly workers (`stocks:ml`, `stocks:ml_health`) are flagged
> `scheduleSource: "bullmq"` by operator decision, ahead of WP4 — the
> §8.5 sequencing note below is superseded for wave 1 by that decision.
> G4/G9/G1-template are evidenced by automated tests (unit + real-Redis
> integration, incl. the Phase D rerun); G7 is config-verified on prod
> (AOF + persistent volume; no restart drill performed). Remaining
> before further waves: WP4/G6 (status synthesis + trigger-CLI merge),
> G3 duration evidence for sub-hourly workers, G8 observation/rollback
> drill. **Update (WP4/G5):** force-run for flagged workers is
> implemented — the next scheduled tick is promoted to run immediately
> (waiting for any active cycle to finish first, deduped one-off
> fallback when no scheduler definition exists).
> **Update (WP4/G6 + wave 2):** status synthesis and the trigger-CLI
> merge landed; the three plain 5-minute cron workers
> (`stocks:accounting`, `stocks:reconcile`, `subversive:stock_alerts`)
> are flagged `bullmq` on prod duration evidence (~0.1–2.2s average
> vs 300s cadence). The 1-minute wave (`stocks:engine`,
> `stocks:alerts`, `subversive:shoplifting_alerts`) is likewise
> flagged on 38-cycle prod averages (2.7s / 0.08s / 0.11s vs 60s
> cadence — ≥22× margin).
> **Update (waves 4–5):** plain daily/hourly cron (maintenance,
> retention, territory_data, references, bot:verification,
> personal:reference_sync), daily_digest (skipBootRun is native to
> pattern upserts), bounty_finder (6-field pattern, prod ~11.5s vs
> 300s), and the bootRun pair history/ml:train (WP3.1 bootstrap) are
> flagged — 18 of 35 active workers tick from Redis. Remaining
> runners: the fixed-interval ten (incl. recruitment's forceRun-flag
> coupling) and the 9 adaptive workers (§7.4).
> **Update (fixed-interval wave):** the nine active fixed-interval
> workers are flagged (monitoring/state/auditors/target-finder on
> prod duration evidence; retal/hit_counter/attack_validator are
> subscription-ensure no-ops at ~4–6ms; snapshot_ingestion moved to
> the fixed 05:00 UTC cron slot). Recruitment migrated with its
> redesign: handler consume-and-clears the forceRun flag and skips
> overlapping scans. 27 of 35 active workers tick from Redis; the
> only remaining runners are the 8 active adaptive workers (§7.4)
> plus the two env-disabled elims workers.
> **Update (adaptive wave):** the 7 remaining adaptive workers are
> tiered BullMQ workers on the shared ladder (60s idle for all;
> territory/chain quantise their computed cadence up to
> 60/30/15/10/5, ranked_war 60/15/1, contract 60/1, feeds 60/5
> with faction-feed catch-up quantising to the 1s tier). The
> worker processor switches tiers from handler-returned epochs
> and guards overlapping cycles of tiered workers; boot reconcile
> seeds the idle tier and never resets an existing active tier.
> personal:log_manager migrated as a plain 60s every-slot
> (backfill removed). All 35 active workers now tick from Redis;
> the only runner definitions left are the two env-disabled elims
> workers (dormant until the Sept 2027 event).
> **Update (housekeeping + container retirement):** periodic
> reconcile (15m) landed, the in-process runner was deleted, the
> `worker_schedules` table was dropped (migration 0105; force-run
> flag now lives in Redis, trigger CLI lists from registry +
> synthesis), and the `sentinel-scheduler` container itself was
> deleted — boot/periodic reconcile, the force-run event consumer,
> /health BullMQ synthesis and the Healthchecks heartbeat now run
> in the worker process (`services/worker/index.ts`,
> `services/worker/src/workers/registry.ts`,
> `services/worker/src/lib/bullmq-schedulers.ts`). The scheduler
> service directory is gone; elims definitions were removed with
> it (handlers retained; re-add definitions + env for Sept 2027).
> **Operator decisions (2026-12-07):** snapshot_ingestion migrates to
> an explicit daily cron at 05:00 UTC (after the 04:00 maintenance
> window); recruitment's forceRun-flag coupling gets redesigned
> (force instruction carried by the job, consumed-and-cleared by the
> handler) when its wave comes; territory_activity/chain_monitor
> tier quantisation (always rounding up) is acceptable; elims
> workers stay disabled until the event returns (Sept 2027) and
> migrate last with the adaptive group; housekeeping approved —
> periodic reconcile after the interval wave, and boot-delay/stagger
> cleanup once the runner set is empty.

WP3 is the boot-time BullMQ job-scheduler path. WP3 exit = reconcile +
templates + partition + disable parity implemented and tested, Phase D
rerun against real Redis on a template-shaped job, G7 verified on the
prod Redis config, and G3 measurement started for the wave-1 1-minute
crons.

### 8.1 Design decisions

**Flag.** `scheduleSource: "runner" | "bullmq"` (default `"runner"`)
on `WorkerDefinition` (`services/scheduler/src/workers/registry.ts`).
`filterWorkersForBoot` (disabled/`enabled:false`) runs first, exactly
as today; the surviving set partitions into runners vs BullMQ-desired.
Rollback is flipping the flag back — reconcile then _removes_ the
scheduler (see below) and the runner resumes, so no separate teardown
path exists.

**Module.** New `services/scheduler/src/lib/bullmq-schedulers.ts`:
`buildTemplate(def)`, `matchesExisting(existing, template)`,
`reconcileBullmqSchedulers(desiredDefs, { now, queueForLane })` →
summary `{created, updated, preservedOverdue, unchanged, removed,
errors}`. It also holds the desired-ID set (`setBullmqDesiredWorkers` /
`isBullmqScheduledWorker`) so `scheduler-event-worker.ts` can answer
for migrated workers without an import cycle (registry imports this
module; the event worker reads it). No `@sentinel/queue` changes are
required: `SentinelQueue` already exposes `upsertJobScheduler`,
`getJobScheduler(s)`, `getJobSchedulersCount`, `removeJobScheduler`,
and the scheduler already imports the shared lane queues
(`getFastQueue` etc. from `services/scheduler/index.ts`).

**Template** (`buildTemplate`, per worker definition):

| Field        | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler id | Worker id verbatim (`stocks:ml_health`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Repeat opts  | Cron def → `{pattern, tz: timezone ?? "Etc/UTC"}`; interval def → `{every: seconds * 1000}` (supported by the builder, unused until wave 3)                                                                                                                                                                                                                                                                                                                                                                                            |
| Job name     | Worker id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Job data     | Minimal envelope `{name, correlationId: "", payload: {}, enqueuedAt: 0}`. The empty correlation is deliberate: templates are frozen, so a real UUID would stamp one identical correlation on every tick. WP3 includes the tiny worker-side fix (`job.data.correlationId \|\| String(job.id)` in `services/worker/index.ts` + the log-context wrapper in `factories.ts`) so ticks log under their unique `repeat:<worker>:<millis>` id. No `deadlineAt` — WP2 derivation from `WORKER_TIMEOUT_BUDGETS_MS` at pickup covers it (G2 pass) |
| `attempts`   | `(retryPolicy.maxRetries ?? (cron ? 5 : 3)) + 1` — BullMQ attempts count total tries, runner `maxRetries` counts retries after the first                                                                                                                                                                                                                                                                                                                                                                                               |
| `backoff`    | `{type: "exponential", delay: retryPolicy.initialBackoffMs ?? (cron ? 60_000 : 10_000)}`. BullMQ exponential has no cap parameter, but at the configured attempt counts the sequence never reaches the runner's `maxBackoffMs` (cron: 60→480s < 1h; interval: 10→40s < 5m; `bounty_finder`: 5→20s < 30s) — asserted per registered policy in a unit test, so the equivalence is checked, not assumed                                                                                                                                   |
| Retention    | `removeOnComplete: true` (required: a retained job at the next slot collides on the pattern path, §3.4) and `removeOnFail: {count: 100}` (bounded, inspectable in Bull Board; retained failures also feed the existing recent-failed health scans, which is the interim visibility until WP4/G6)                                                                                                                                                                                                                                       |

**Boot wiring** (`services/scheduler/index.ts`): partition inside
`startRegisteredWorkers` (return shape becomes
`{startedRunners, bullmqDesired}` — update its callers/tests), then in
`main()` await `reconcileBullmqSchedulers(...)` before the health
server starts, bounded by an overall timeout race so a Redis outage
cannot hang boot. Per-worker failures are captured into the summary
(and Sentry), never thrown: non-migrated runners must still start.
Reconcile runs at boot only in WP3 v1; periodic re-reconcile is a
fast-follow (a Redis flush while the scheduler stays up leaves
definitions gone until restart — now a recorded, accepted v1 risk).

**Health accounting (minimal, WP3):** `workerCount` becomes
runners-started + BullMQ-desired; the `degraded` callback also checks
the last reconcile summary (`present < desired` degrades), and the
payload gains `bullmqSchedulers: {desired, present, missing}`. Full
Redis-synthesised status is WP4/G6. Also expose `avgDurationMs` +
`cycleCount` in the existing runner payload mapping (fields already
on `RunnerStatus`) — the G3 measurement below feeds off it.

**Force-run during WP3:** for a BullMQ-flagged worker,
`scheduler-event-worker.ts` returns a clean `ok:false`
("force-run unsupported until WP4") instead of silently setting the
DB flag and reporting success while no runner exists to trigger. The
`forceRun` row write is skipped for migrated workers (it would
otherwise sit armed and fire on a later rollback — WP4/G5 redesigns
the whole path).

**`worker_schedules`:** migrated workers stop writing rows; existing
rows go stale deliberately and are _not_ deleted (rollback boot reads
them). Trigger-CLI staleness is accepted until WP4/G6.

### 8.2 Reconcile algorithm (gate G4)

Per lane queue, with `now` injected for tests:

```
desired  = enabled defs with scheduleSource == "bullmq"   (per lane)
existing = queue.getJobSchedulers(0, count)               (paged if needed)
byId     = existing keyed by scheduler id (JobSchedulerJson.id)

for def in desired:
  ex = byId.get(def.id)
  if !ex:
      upsert(template)                                   -> created
  else if !matchesExisting(ex, template):
      # pattern/every/tz, template name, attempts/backoff/retention.
      # Data compared on name+payload only (correlation/enqueuedAt are
      # frozen-template artefacts). Match = skip everything: a blind
      # re-upsert resets the next slot and, for pattern schedulers,
      # drops an overdue pending tick (§3.2).
      upsert(template)                                   -> updated (warn-log ex.next)
  else if ex.next != null && ex.next <= now:
      pending = queue.getJob(`repeat:${def.id}:${ex.next}`)
      state   = pending?.getState()
      if state in {delayed, waiting, prioritized, waiting-children, active}:
          skip                                           -> preservedOverdue
      else:
          upsert(template)                               -> recreated (warn-log: tick already lost)
  else:
      skip                                               -> unchanged

for id in byId:
  if id in REGISTERED_WORKER_IDS and id not in desiredIds:
      queue.removeJobScheduler(id)                       -> removed   (G9 + rollback)
  # foreign scheduler ids (prototypes, other tools) are never touched
```

Concurrency: two schedulers reconciling simultaneously converge —
match-skip dominates, and racing upserts of the same id land on the
same next job id (§5 Phase A). Removal racing an upsert from a stale
replica is the known dual-replica hazard §7.2 already gates.

### 8.3 `bootRun` workers — explicitly deferred in WP3 v1

No `bootRun` def (`stocks:history`, `stocks:ml:train`) gets flagged
under WP3. The conditional bootstrap from §3.3/§5 Phase E (scheduler
absent ⇒ pattern + one delayed one-off under the deduped job id with
delay = `minInitialDelayMs`) is WP3.1, required before wave 2 flags
those workers. `skipBootRun` (`stocks:daily_digest`) needs nothing:
pattern upsert already means "next future tick".

### 8.4 Tests

**Unit** (fake queue implementing `getJobSchedulers`/`upsert`/
`removeJobScheduler`/`getJob`, following the existing fake patterns in
`packages/queue/tests`): the full §8.2 decision table — absent→create,
match+future→skip, match+overdue-pending→preserve,
match+overdue-missing→recreate, pattern-changed→upsert,
opts-changed→upsert, disabled→remove, flag-flipped→remove,
foreign-id→untouched; template mapping (cron/interval, attempts
defaults + `bounty_finder` custom policy, backoff sequences asserted
≤ `maxBackoffMs` per registered policy, retention opts); boot
partition (flagged def starts no runner, others unaffected); health
degraded when reconcile reports missing.

**Integration** (real Redis, socket-gated like
`redis-integration.test.ts`, disposable queue names; a new
`job-schedulers` integration test or an extension of the prototype
scenarios into assertions):

1. **Phase D rerun (G1-live):** template-shaped job through the real
   `runQueuedJobHandler` throw path → handler called `attempts`
   times, job lands `failed` and is retained, next iteration still
   scheduled, lane `failed` count moves.
2. **Producer independence:** upsert, close the producer queue,
   ticks continue (§5B automated).
3. **G4 scenario:** worker stopped → tick matures overdue → reconcile
   runs (producer restart) → worker returns ⇒ **exactly one** late
   run, then future slots; no drop, no burst.
4. **Disable parity (G9):** reconcile with the worker flipped to
   runner/disabled ⇒ `removeJobScheduler` ⇒ no further ticks.
5. **Correlation fallback:** ticks from a template log under distinct
   `repeat:…` correlation ids (the §8.1 worker-side fix).

**G3 evidence (pre-wave, ops task):** snapshot scheduler `/health`
(including the new `avgDurationMs`) every 5 min for ≥48h before
flagging any sub-hourly worker; acceptance per worker: mean duration
< 10% of cadence and sampled `lastDurationMs` max < 50% of cadence,
or a written idempotency argument. Hourly/daily canary candidates are
exempt by period ≫ duration.

**G7 verification (ops task, before any canary flip):** prod Redis
`INFO persistence` (AOF/persistence enabled, volumes survive container
restart per `docker-compose.yml`), plus a staging drill: flush →
scheduler restart → reconcile recreates definitions → ticks resume.

### 8.5 Exit criteria and sequencing

WP3 merges default-off. Exit: unit + integration suites green,
Phase D rerun evidenced, G7 verified, G3 snapshots started. The
canary flip (`stocks:ml_health`, §6/G8) remains gated on WP4 (force-run
G5 + status synthesis G6) unless the operator records a signed
exception accepting those two gaps for the canary worker — decision
for the WP4 kickoff, not WP3. Rollback at any later stage is the flag
flip in §8.1 (one commit + scheduler restart; acceptance: scheduler
gone from `getJobSchedulers`, exactly one runner tick, no duplicate
BullMQ tick after removal — note a pending delayed job can still fire
once if removal races its slot, harmless for the canary's idempotent
scoring and logged during the canary).

Task order: (1) worker correlation fallback + health payload fields
(small, independent), (2) registry flag + partition, (3)
`bullmq-schedulers.ts` reconcile + template builder, (4) boot wiring

- health accounting + force-run guard, (5) unit tests, (6)
  integration tests incl. Phase D rerun, (7) G7 prod verification,
  (8) G3 snapshot collection (runs in background). Tasks 1–6 are the
  code deliverable; 7–8 are evidence gates for the eventual flip.

## Appendix A — audit trail

- Handler signatures/returns: `services/worker/src/handlers.ts` (`HANDLERS`);
  `rg "return (\\(? *Date\\.now\\(\\)|lastCode32CheckTime)" services/worker/src/handlers`
  plus a `Promise<number>` sweep over the `HANDLERS` entry points (§2.0).
- Runner semantics: `services/scheduler/src/lib/scheduler.ts`
  (`start`, `executeAndReschedule`, `triggerNow`, `flushPersistence`) and its
  tests in `services/scheduler/tests/scheduler.test.ts`.
- BullMQ 6.7.12 semantics: `JobScheduler.upsertJobScheduler` /
  `Worker.nextJobFromJobData` and the `addJobScheduler` /
  `updateJobScheduler` / `getJobSchedulerEveryNextMillis` Lua scripts in the
  installed package (`node_modules/.bun/bullmq@6.7.12…`), cross-checked by
  the live prototype in §5 rather than trusted from docs alone.
- Prototype: `REDIS_SOCKET_PATH=/tmp/redis.sock bun run services/scheduler/src/scripts/bullmq-scheduler-prototype.ts`
  (local socket only; refuses to run without `REDIS_SOCKET_PATH`; disposable
  queue names; prints `PROTOTYPE_RESULT <json>`).
