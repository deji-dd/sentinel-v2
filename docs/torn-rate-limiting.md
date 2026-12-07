# Torn rate limiting — instrumentation phase

## Current state

- The limiter is `UserRateLimiter` (`packages/torn-api/src/user-rate-limiter.ts`):
  a sliding-window, in-process limiter (50 requests/min per Torn user).
  Every process that imports `@sentinel/torn-api` gets its own instance and
  its own window — N processes sharing a key can jointly admit up to
  N × 50/min against that key.
- Usage is effectively worker-only: almost all `tornApi` call sites live in
  the worker service; the scheduler makes **zero** Torn calls (it only
  enqueues jobs), while the api and bot services touch the API occasionally.
  A few call sites also construct a bare `TornApiClient` with no tracker at
  all, bypassing any limiter.

## Why instrumentation first

Centralising the limiter (rate-limiter-flexible over the existing Redis)
is only warranted if cross-process overshoot actually happens. So the
limiter now records, per process:

- **Waits** — calls delayed by a rate-limit pause (created or queued behind
  an active pause), with durations (`waits`, `totalWaitMs`, `maxWaitMs`,
  `lastWaitMs`/`lastWaitAt`), per user and in aggregate.
- **Breaches** — upstream Torn code 5 ("Too many requests") responses,
  recorded with this process's in-window count for the key at rejection
  time (`breaches`, `lastBreachAt`, `lastBreachLocalCount`). A breach with
  a low local count cannot have been caused by this process alone.

Snapshots come from `tornApi.getRateLimitStats()` / `limiter.getStats()`
and are surfaced on each service's `/health` as `tornRateLimit`
(worker/api/bot; the scheduler has no Torn surface). Both waits and
breaches also log `WARN` lines tagged `[torn-limiter ... pid=... host=...]`.

The four hand-rolled state machines behind this (per-user sliding window,
FFScouter's global window, per-user cooldowns, key-health temp-disables)
are now one shared helper — `SlidingWindowLimiter` / `CooldownMap` in
`@sentinel/utils` (`packages/utils/src/throttle.ts`) — with each wrapper
keeping only its logging/stats/policy. That consolidation does not change
the decision rule below: the windows remain per-process.

## Decision rule for the Redis-backed limiter

Introduce `rate-limiter-flexible` backed by the existing Redis (socket via
`getRedisConnectionOptions()` in `@sentinel/queue`) **only if** breaches
appear in production — in particular breaches where `lastBreachLocalCount`
is well below the local limit, or where the sum of per-user requests
across the services' snapshots exceeds what one window should allow. If
waits stay rare and breaches stay at zero, the per-process windows are
doing their job and the Redis limiter stays out.
