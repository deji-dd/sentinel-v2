# Multi-stage optimized Bun Dockerfile for Sentinel v2 Monorepo
# Bun is pinned rather than `latest`: the runtime version determines GC, Intl and
# crypto behaviour that the scheduler's hot paths are tuned against, so an
# upgrade should be a deliberate change. Bump this together with the
# `bun-version` in .github/workflows/deploy.yml.
#
# Sourced from our own GHCR mirror instead of `oven/bun` directly. Docker Hub
# rate-limits anonymous pulls from GitHub's shared runner IPs (100 per 6h), and
# its auth service has returned 504s mid-build; both failed this pipeline. The
# "Build & Push Container Image" job mirrors a missing tag on its way to the
# build, and .github/workflows/mirror-ci-images.yml does it by hand.
FROM ghcr.io/deji-dd/bun-base:1.4.5 AS base
WORKDIR /app

# Install build dependencies, curl for healthchecks, and fonts for alert charts.
# resvg and @napi-rs/canvas both resolve `DejaVu Sans` through fontconfig; without
# a font installed every chart attachment is drawn with no text at all.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates fontconfig fonts-dejavu-core && rm -rf /var/lib/apt/lists/*

# Copy root workspace configs and all package.json files for caching
FROM base AS dependencies
WORKDIR /app
COPY package.json bun.lock* tsconfig.json bunfig.toml ./
COPY packages/database/package.json ./packages/database/
COPY packages/logger/package.json ./packages/logger/
COPY packages/queue/package.json ./packages/queue/
COPY packages/schemas/package.json ./packages/schemas/
COPY packages/sentry/package.json ./packages/sentry/
COPY packages/torn-api/package.json ./packages/torn-api/
COPY packages/utils/package.json ./packages/utils/
COPY services/api/package.json ./services/api/
COPY services/bot/package.json ./services/bot/
COPY services/scheduler/package.json ./services/scheduler/
COPY services/worker/package.json ./services/worker/
COPY web/dashboard/package.json ./web/dashboard/
COPY web/tt-selector/package.json ./web/tt-selector/
COPY web/stocks/package.json ./web/stocks/

RUN bun install --frozen-lockfile || bun install

# Build stage: compile web frontends and userscripts
FROM dependencies AS builder
WORKDIR /app
COPY . .
RUN bun run web:build
RUN bun run scripts:build

# Production runner image. Built from `base` — Bun plus the curl/fonts apt
# layer — rather than inheriting `builder`, so the full builder install
# (devDependencies), web/script sources and build caches stay behind and
# never ship.
#
# One shared image serves api/bot/scheduler/worker (docker-compose overrides
# the command per service), so the API's runtime assets are copied from the
# builder even though bot/scheduler/worker never read them: the built web
# dists and web/shared-assets that static-spa.ts serves, and the built
# userscripts served from scripts/*.user.js. Everything else the builder
# produced or copied in is pruned.
FROM base AS runner
WORKDIR /app

# Production-only install against the same lockfile as the builder. This
# runs in the runner itself (rather than copying a node_modules tree across
# stages) because Bun's layout is a symlinked store whose relative links
# must be created against the final paths. All workspace manifests are
# copied so the frozen lockfile resolves exactly as in `dependencies`.
COPY package.json bun.lock* ./
COPY packages/database/package.json ./packages/database/
COPY packages/logger/package.json ./packages/logger/
COPY packages/queue/package.json ./packages/queue/
COPY packages/schemas/package.json ./packages/schemas/
COPY packages/sentry/package.json ./packages/sentry/
COPY packages/torn-api/package.json ./packages/torn-api/
COPY packages/utils/package.json ./packages/utils/
COPY services/api/package.json ./services/api/
COPY services/bot/package.json ./services/bot/
COPY services/scheduler/package.json ./services/scheduler/
COPY services/worker/package.json ./services/worker/
COPY web/dashboard/package.json ./web/dashboard/
COPY web/tt-selector/package.json ./web/tt-selector/
COPY web/stocks/package.json ./web/stocks/

RUN bun install --production --frozen-lockfile || bun install --production

# Runtime sources (Bun executes TypeScript directly, so no build output is
# needed for services/packages; packages/database/drizzle ships along for
# db:migrate). Host node_modules and dists are dockerignored, so these
# copies can neither overwrite the production install above nor smuggle
# host build artifacts into the image.
COPY packages ./packages
COPY services ./services
COPY web/shared-assets ./web/shared-assets

# API static assets and userscripts, regenerated in the builder (host
# copies are dockerignored). Failing to find them fails the build.
COPY --from=builder /app/web/dashboard/dist ./web/dashboard/dist
COPY --from=builder /app/web/tt-selector/dist ./web/tt-selector/dist
COPY --from=builder /app/web/stocks/dist ./web/stocks/dist
COPY --from=builder /app/scripts/blasted-script.user.js ./scripts/blasted-script.user.js
COPY --from=builder /app/scripts/subversive-alliance.user.js ./scripts/subversive-alliance.user.js

ENV NODE_ENV=production
ENV PORT=3002

# Expose API port
EXPOSE 3002

# Default entrypoint (overridden in docker-compose per service)
CMD ["bun", "run", "services/api/index.ts"]
