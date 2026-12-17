# syntax=docker/dockerfile:1.7
#
# Accredian Assessment Platform — production images (MySQL 8.4 by default).
# Guide: docs/deployment/DOCKER.md.
#
# One build, three targets:
#   web      Next.js standalone server (port 3000). Never migrates or seeds.
#   worker   compiled background jobs worker (dist/scripts/job-worker.mjs); production deps only.
#            Also carries the compiled first-admin bootstrap and outbox scripts.
#   migrate  one-off job: `prisma migrate deploy` (or `status`) for the MySQL schema; Prisma CLI only.
#
#   docker build --target web     -t accredian-assessment-web:<tag> .
#   docker build --target worker  -t accredian-assessment-worker:<tag> .
#   docker build --target migrate -t accredian-assessment-migrate:<tag> .
#
# No secret is needed or accepted at build time: `next build` creates no database client
# (src/server/db.ts) and the runtime configuration is validated when a container starts.
# The only build argument is DB_PROVIDER (which database the build is for; not a secret).

# Node 24 LTS on Debian bookworm (glibc), pinned by digest for reproducible builds.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# ---------------------------------------------------------------------------------------------
# deps: every dependency, exactly as locked (dev tools are needed to build, not to run).
# ---------------------------------------------------------------------------------------------
# npm version that wrote package-lock.json. Newer npm (11.21+) rejects this lockfile ("Missing:
# @emnapi/runtime@1.11.3"): optional wasm peers lack top-level entries. Pinned so `npm ci` installs
# exactly the locked tree; re-lock and drop the pin once the lockfile is regenerated with newer npm.
ARG NPM_VERSION=11.6.2

FROM ${NODE_IMAGE} AS npm-base
ARG NPM_VERSION
# OpenSSL: the Prisma CLI (client generation in the build, schema engine in `migrate`) needs it.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
RUN --mount=type=cache,target=/root/.npm npm install -g "npm@${NPM_VERSION}" --no-audit --no-fund  && test "$(npm --version)" = "${NPM_VERSION}"

FROM npm-base AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
# Lifecycle scripts run later in the build stage (postinstall needs the sources).
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund

# ---------------------------------------------------------------------------------------------
# build: generate the Prisma client for the target database, build Next.js, compile the scripts.
# ---------------------------------------------------------------------------------------------
FROM deps AS build
ARG DB_PROVIDER=mysql
ENV DB_PROVIDER=${DB_PROVIDER} \
    BUILD_STANDALONE=true \
    NODE_ENV=production
COPY . .
RUN npm rebuild --no-audit --no-fund \
 && node scripts/copy-mediapipe-assets.mjs \
 && if [ "$DB_PROVIDER" = "mysql" ]; then npx prisma generate --config prisma/mysql/prisma.config.ts; else npx prisma generate; fi \
 && npx next build \
 && node scripts/build-scripts.mjs \
 && cp -r public .next/standalone/public \
 && mkdir -p .next/standalone/.next && cp -r .next/static .next/standalone/.next/static

# ---------------------------------------------------------------------------------------------
# prod-deps: the worker's runtime packages only. build:scripts lists the packages the compiled scripts
# load (dist/scripts/runtime-dependencies.json; for a MySQL build never the PostgreSQL driver).
# scripts/prune-runtime-deps.mjs reduces the locked tree from `deps` to exactly those and what they
# need (package-lock.json; offline, same versions): no Prisma CLI, TypeScript, test tools or web-only
# packages. The build fails if a required package is missing or a forbidden one remains.
# (@types/node may stay: the mariadb driver declares it as a regular dependency.)
# ---------------------------------------------------------------------------------------------
FROM deps AS prod-deps
ARG DB_PROVIDER=mysql
COPY --from=build /app/dist/scripts/runtime-dependencies.json /tmp/runtime-dependencies.json
COPY scripts/prune-runtime-deps.mjs /tmp/prune-runtime-deps.mjs
RUN node /tmp/prune-runtime-deps.mjs /tmp/runtime-dependencies.json /app \
 && for p in prisma typescript tsx esbuild vitest eslint dotenv @prisma/dev @prisma/studio-core postgres mysql2; do \
      if [ -e "node_modules/$p" ]; then echo "worker image must not contain $p" >&2; exit 1; fi; done \
 && if [ "$DB_PROVIDER" = "mysql" ]; then for p in pg @prisma/adapter-pg; do \
      if [ -e "node_modules/$p" ]; then echo "MySQL worker image must not contain $p" >&2; exit 1; fi; done; fi

# ---------------------------------------------------------------------------------------------
# web: Next.js standalone server.
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS web
WORKDIR /app
ARG DB_PROVIDER=mysql
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    DB_PROVIDER=${DB_PROVIDER} \
    HOSTNAME=0.0.0.0 \
    PORT=3000
COPY --from=build --chown=node:node /app/.next/standalone ./
# Local file storage (STORAGE_DRIVER=local) needs a writable directory: mount a volume here.
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
EXPOSE 3000
# Liveness only: the process answers. Readiness (database) is /api/health/ready, for the orchestrator.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]

# ---------------------------------------------------------------------------------------------
# worker: background jobs (assessment.time_sweep). A separate container from the web server.
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS worker
WORKDIR /app
ARG DB_PROVIDER=mysql
ENV NODE_ENV=production \
    DB_PROVIDER=${DB_PROVIDER}
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/dist/scripts ./dist/scripts
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
# No HTTP endpoint: the worker reports through its exit code and JSON log lines (docs/deployment/DOCKER.md).
# First SIGTERM: stop scheduling/claiming, finish within 8 s, exit 0.
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "--conditions=react-server", "--enable-source-maps"]
CMD ["dist/scripts/job-worker.mjs"]

# ---------------------------------------------------------------------------------------------
# migrate-deps: only the Prisma CLI (+ dotenv, which the Prisma config loads), at the locked versions.
# Starts from the build stage's node_modules (install scripts ran there: the schema engine is in
# place) and removes everything the CLI does not need (scripts/prune-runtime-deps.mjs): no app,
# test or other dev packages. (react stays: the CLI's own @prisma/studio-core requires it as a peer.)
# ---------------------------------------------------------------------------------------------
FROM build AS migrate-deps
RUN node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync('package.json','utf8')).devDependencies;fs.writeFileSync('/tmp/migrate-dependencies.json',JSON.stringify({dependencies:{prisma:d.prisma,dotenv:d.dotenv}}))" \
 && node scripts/prune-runtime-deps.mjs /tmp/migrate-dependencies.json /app \
 && test -f node_modules/prisma/build/index.js \
 && ls node_modules/@prisma/engines | grep -q '^schema-engine-' \
 && for p in typescript tsx esbuild vitest eslint next @prisma/client @prisma/adapter-mariadb @prisma/adapter-pg pg; do \
      if [ -e "node_modules/$p" ]; then echo "migrate image must not contain $p" >&2; exit 1; fi; done

# ---------------------------------------------------------------------------------------------
# migrate: apply the MySQL schema migrations (a separate, explicit deployment step; one-off job).
#   docker run --rm -e MYSQL_DIRECT_URL=... <image>            apply pending migrations
#   docker run --rm -e MYSQL_DIRECT_URL=... <image> status     report only
# Reads MYSQL_DIRECT_URL only (prisma/mysql/prisma.config.ts). Never started by web or worker.
# ---------------------------------------------------------------------------------------------
# npm-base: the same pinned Node image plus OpenSSL, which the Prisma schema engine needs.
FROM npm-base AS migrate
WORKDIR /app
ENV NODE_ENV=production \
    CHECKPOINT_DISABLE=1 \
    PRISMA_HIDE_UPDATE_MESSAGE=1
COPY --from=migrate-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=migrate-deps --chown=node:node /app/package.json ./package.json
COPY --chown=node:node prisma/mysql ./prisma/mysql
COPY --chown=node:node scripts/db-migrate.mjs ./scripts/db-migrate.mjs
USER node
ENTRYPOINT ["node", "scripts/db-migrate.mjs"]
CMD ["deploy"]
