# Deployment handover: MySQL 8.4 container images

Audience: the DevOps engineer deploying the Accredian Assessment Platform. Everything here works through configuration; no application code changes are needed to deploy. [`DOCKER.md`](DOCKER.md) is the detailed operating guide; this document is the handover summary.

Status as of 2026-12-10:
- **Purpose of this document:** ready for engineering review. It is **not** evidence that the platform is ready for production: staging deployment, load testing, the real-database outbox tests and the other items marked pending or unverified in sections 10 and 11 are still outstanding.
- **Database target:** MySQL 8.4 is the only supported database. PostgreSQL support (schema, migrations, driver, `DB_PROVIDER` build switch) was removed on 2026-12-17 (Stage 2).
- **Stage 2 note (2026-12-17):** the images and evidence in sections 1 and 10 were built and recorded before Stage 2, when the images still set `DB_PROVIDER=mysql`. The build commands and runtime settings below describe the current code; **rebuild all three images** before relying on them, and treat the image digests here as historical.
- **Code:** branch `arch/mysql-compatibility` at commit `eedafa7`, plus uncommitted changes. The images below were built from that working tree at different moments, not from a commit:
  - **worker:** built last, but **before** the outbox graceful-shutdown change (`scripts/outbox-worker.ts`, `src/server/email/outbox.ts`, the new `src/server/email/outbox-loop.ts`). The worker image doesn't contain that change; it needs a rebuild (sections 9 and 10). A **verification-only** derived image with the change exists (section 1); it is not a release image.
  - **migrate:** built before later changes that don't touch its inputs (`scripts/db-migrate.mjs`, `scripts/prune-runtime-deps.mjs`, `prisma/mysql` — since Stage 1 `prisma.config.ts`, `prisma/schema.prisma` and `prisma/migrations` — `package.json`).
  - **web:** built before later **script-only** changes (`scripts/*.ts`, `scripts/build-scripts.mjs`, `scripts/prune-runtime-deps.mjs`, `scripts/db-migrate.mjs`), plus the new `src/server/email/outbox-poll.ts`, which only `scripts/outbox-worker.ts` imports. The web image doesn't contain those files.
  - **Web build stages:** the Dockerfile stages it uses (npm-base, deps, build, web) are unchanged since, apart from comments. A web rebuild from the current tree is described below.
- **Prerequisite:** commit the work and rebuild from the commit before a real release. The application team owns that step.
- **Not in this package:** cloud infrastructure, credentials and vendor choices. Every such value is marked **DevOps input**.

## 1. Images

One `Dockerfile`, three targets. All are `linux/amd64` and run as the unprivileged user `node` (uid 1000, gid 1000).

| Image (validated local tag) | Image ID (local) | Size | User | Entry point / default command |
|---|---|---|---|---|
| `accredian-assessment-web:local` | `sha256:771273cfbde2dc3735bf892184ddccfe874028b70da1f276fadc08a4312aac8d` | 494,882,419 B (495 MB) | `node` | `docker-entrypoint.sh` + `node server.js`, port 3000 |
| `accredian-assessment-worker:local` | `sha256:d0c72095586172c208f35ed062350b0f5efe354190d14bbbe82458b2c48f920d` | 1,071,177,715 B (1.07 GB) | `node` | `node --conditions=react-server --enable-source-maps` + `dist/scripts/job-worker.mjs` |
| `accredian-assessment-migrate:local` | `sha256:6faaee2d0b1ad0cddf93915f683882ebb7e14e2a5fdd1e69b190c26442e9d60d` | 697,121,582 B (697 MB) | `node` | `node scripts/db-migrate.mjs` + `deploy` |

- **These are local IDs.** They aren't registry digests; a registry assigns its own digest on push. Deploy by **registry digest**, not by tag.
- **Builds aren't bit-reproducible.** Rebuilding the same source gives a different ID. For example, a web rebuild today produced `sha256:c2a776d3…` (tag `accredian-assessment-web:handover-check`); it built and passed the same live, ready and `/login` checks.
- **Build once, promote by digest.** Run the same image in staging and then production; don't rebuild per environment.
- **Nothing environment-specific is baked in.** There are no `NEXT_PUBLIC_*` variables, no secrets and no `.env` files (`.dockerignore` excludes them).
- **The worker image was rebuilt for the `OUTBOX_POLL_SECONDS` fix.**
  - It replaced `sha256:fb69b246…`, which is still present as `accredian-assessment-worker:pre-poll-fix` (and `:candidate`).
  - The two differ only in `dist/scripts/outbox-worker.mjs`. `job-worker.mjs`, `create-admin.mjs` and `runtime-dependencies.json` are byte-identical (checked with sha256), so the earlier jobs-worker and create-admin container results apply to the new image.
- **Verification-only image: `accredian-assessment-worker:outbox-shutdown`** (`sha256:65fcddb3991c65e9b7b6228f9eff7f7486ccd39141a30983eaee0a0cdefb8ce8`, 1,072,586,528 B). **Not a release image; don't deploy it.**
  - **Purpose:** built on 2026-12-10 only to test the outbox graceful shutdown in a container without a full rebuild.
  - **How it was built:** it is `d0c72095…` with only `dist/scripts/outbox-worker.mjs` and its source map replaced, by a temporary Dockerfile outside the repository.
    - The new bundle came from a stage that reused the cached dependency layers (`apt-get`, `npm install -g`, `npm ci`, all `CACHED`) and ran only `prisma generate` and the scripts bundler, with no `next build`.
    - The build fails if the bundle's `runtime-dependencies.json` differs from the base image's; it was identical.
  - **Result:** the 10 base layers are unchanged, plus one new 1.16 MB layer. `job-worker.mjs`, `create-admin.mjs`, their maps and `runtime-dependencies.json` are byte-identical to `d0c72095…` (sha256). Entry point, command, user `node`, `STOPSIGNAL` and environment match the base.
  - **Mixed versions:** its outbox bundle comes from the 2026-12-10 tree and everything else from 2026-12-09. A release needs the full build from a commit.
  - **Other images:** `:local`, `:poll-fix` (`d0c72095…`), `:pre-poll-fix`, `:candidate`, web and migrate were not changed.
- **The worker image is large** (1.07 GB).
  - `/app/node_modules` holds **114 packages**: 101 top-level plus 13 nested, counted in the current image `d0c72095…` from 10 runtime roots.
  - It ships the dependencies its three scripts need and nothing from the dev tool chain. The build fails if the Prisma CLI, TypeScript, test tools or a PostgreSQL driver is present.

## 2. Build commands

From the repository root, on a clean checkout of the release commit:

```sh
docker build --platform linux/amd64 --target web     -t accredian-assessment-web:<version> .
docker build --platform linux/amd64 --target worker  -t accredian-assessment-worker:<version> .
docker build --platform linux/amd64 --target migrate -t accredian-assessment-migrate:<version> .
```

**Build-time inputs.** These are the only ones; none of them is a secret:

| Argument | Default | Notes |
|---|---|---|
| `NODE_IMAGE` | `node:24-bookworm-slim@sha256:f3690d9d…` | Pinned by digest. Change it only together with the application team. |
| `NPM_VERSION` | `11.6.2` | Must match the npm that wrote `package-lock.json`. npm 11.21 rejects the current lockfile. |

- **Build needs:** network access to the npm registry and Debian mirrors.
- **No database at build time:** the build doesn't connect to one.
- **Duration:** no cold-build time was recorded, so plan for it in CI rather than relying on an estimate. Recorded rebuilds with a warm cache took 16–69 s.

## 3. Runtime environment

Web and worker validate their environment at startup. On any problem they exit with code 1 and one line naming the variable, never its value. Give **web, worker, outbox and create-admin the same environment**. Source of truth: `src/server/env.ts` and `.env.example`, except `OUTBOX_POLL_SECONDS`, which only the outbox worker reads (`src/server/email/outbox-poll.ts`).

### Preset by the image (don't override)

- **All three images:** `NODE_ENV=production`, so production rules apply.
- **Web only:** `PORT=3000`, `HOSTNAME=0.0.0.0`. You may change `PORT`.

### Required at runtime (web, worker, outbox, create-admin)

| Variable | Value | Source |
|---|---|---|
| `DATABASE_URL` | `mysql://USER:PASSWORD@HOST:3306/DATABASE`. No query parameters. The database name must not contain `test`. | **DevOps input** (secret) |
| `APP_URL` | Public `https://` origin, not localhost | **DevOps input** |
| `TRUST_PROXY` | `true` behind a load balancer that overwrites `X-Forwarded-For` (see section 4); otherwise `false` | **DevOps input** |
| `EXAM_OPTION_TOKEN_SECRET` | ≥ 32 random bytes, hex or base64. The same value on every instance. | **DevOps input** (secret) |
| `STORAGE_DRIVER` | `gcs` (recommended), `supabase` (see below) or `local` (single instance with a persistent volume at `STORAGE_LOCAL_DIR`, writable by uid 1000; see section 7) | **DevOps decision** |
| `EMAIL_PROVIDER` | `smtp` for real learners (P0 WP3, Google Workspace relay; see `docs/handover/P0-PRODUCTION-HANDOVER.md`); `outbox` records without sending | **DevOps input** |
| `MALWARE_SCANNER` | `clamav` for real learners (P0 WP4); `none` records uploads as not scanned | **DevOps input** |

### Required when using GCS (`STORAGE_DRIVER=gcs`)

| Variable | Notes |
|---|---|
| `GCS_BUCKET` | Private files bucket. **DevOps input** |
| `GCS_EVIDENCE_BUCKET` | Private proctoring-evidence bucket. Must differ from `GCS_BUCKET`. **DevOps input** |
| `GCS_PROJECT_ID` | Google Cloud project ID. **DevOps input** |
| `GCS_AUTH_MODE` | `adc` for containers (the platform's service identity through the metadata server). `vercel-oidc` applies only on Vercel. |
| `UPLOAD_MODE` (optional) | `proxy` (default) or `direct` (signed upload URLs; needs `UPLOAD_TICKET_SECRET` and bucket CORS) |
| `UPLOAD_TICKET_SECRET` | With `UPLOAD_MODE=direct` only: ≥ 32 random bytes. **DevOps input** (secret) |

### Required when using Supabase Storage (`STORAGE_DRIVER=supabase`)

| Variable | Notes |
|---|---|
| `SUPABASE_URL` | Project URL; must be `https://` in production. **DevOps input** |
| `SUPABASE_SERVICE_ROLE_KEY` | Long-lived static secret that bypasses Storage policies; server-side only. **DevOps input** (secret) |
| `SUPABASE_STORAGE_BUCKET` (optional) | Private files bucket; default `assessment-files`. |
| `SUPABASE_EVIDENCE_BUCKET` (optional) | Private evidence bucket; when unset, evidence shares the files bucket. |

Limitations:
- `UPLOAD_MODE=direct` needs `gcs`; with Supabase, uploads go through the app.
- Unlike GCS, it relies on a stored key rather than the platform identity.
- Verified only with fake-HTTP unit tests from earlier work, not re-run this cycle. No real Supabase project was used, and the driver isn't covered by the container validation.

### Required for more than one web instance

| Variable | Notes |
|---|---|
| `REDIS_DRIVER` | **Required in production** (P0 WP5). `upstash`; `memory` only with a single web instance. |
| `UPSTASH_REDIS_REST_URL` | `https://…` REST URL. **DevOps input** |
| `UPSTASH_REDIS_REST_TOKEN` | **DevOps input** (secret) |
| `REDIS_KEY_PREFIX` (optional) | For example `aap:prod`. Must differ between environments sharing one Redis. Allowed: letters, digits, `:` `_` `-`; must not end with `:`. |

### Optional

- **`DB_POOL_MAX`** (default 5, at most 50): connections per container.
- **`OUTBOX_POLL_SECONDS`** (outbox worker only): a plain number of seconds from 5 to 86400, default 30 when unset.
  - Any other value (empty, non-numeric, `1e3`, `Infinity`, below 5, above 86400) stops the outbox worker with exit 1 before it loads the database client. That holds in `--once` mode too.
  - It's never replaced by the default.
- **Session and result-access tunables:**
  - `STAFF_SESSION_IDLE_MINUTES` (default 30);
  - `STAFF_SESSION_MAX_HOURS` (12);
  - `LEARNER_SESSION_IDLE_MINUTES` (120);
  - `LEARNER_SESSION_MAX_HOURS` (12);
  - `RESULTS_ACCESS_DAYS` (30).
- **`STORAGE_READ_DRIVERS`:** only when migrating between storage drivers.

### Refused in production (the container exits 1 if set)

- `GCS_API_ENDPOINT`, `STORAGE_EMULATOR_HOST`, `GOOGLE_APPLICATION_CREDENTIALS` (no key files).
- `CLOUD_SQL_INSTANCE_CONNECTION_NAME`: the Cloud SQL connector isn't implemented.
- `STORAGE_DRIVER=memory`, `EMAIL_PROVIDER=test`, `MALWARE_SCANNER=test`.

### Migrate image

- **Reads only `MYSQL_DIRECT_URL`:** `mysql://USER:PASSWORD@HOST:3306/DATABASE`, for an account allowed to change the schema. **DevOps input** (secret).
- **Ignores `DATABASE_URL`.**
- **Refuses** a URL that isn't `mysql://`.
- **Prints** only the database name and host.

Supply secrets through the platform's secret store, never as build arguments or baked files.

## 4. MySQL 8.4

**Server configuration** (DevOps). Matches `docker/compose.mysql.yml`:
- MySQL 8.4;
- `character_set_server=utf8mb4`, `collation_server=utf8mb4_0900_as_ci`. The migrations also pin the collation on every table.
- `default_time_zone=+00:00`;
- strict `sql_mode` (the 8.4 default, including `STRICT_TRANS_TABLES`);
- `max_connections` ≥ (web instances + worker instances + outbox instances) × `DB_POOL_MAX` + headroom for migrate and admin tools.

**What the application enforces itself:**
- Every connection sets `transaction_isolation=READ-COMMITTED` and `time_zone=+00:00`.
- Web, worker, outbox and create-admin verify both at startup and exit 1 if they're wrong.

**Connection requirements:**
- **No TLS on the application connection.**
  - `DATABASE_URL` query parameters are refused, and the driver sets no TLS.
  - Use a private network path: private IP in the VPC, or a Cloud SQL Auth Proxy sidecar on `127.0.0.1`.
  - An instance that *requires* client TLS will refuse the application. Supporting that is an application change.
- **TCP only.** `DATABASE_URL` must name a host; unix sockets such as `/cloudsql/…` aren't supported.
- **Two accounts** (DevOps decision, recommended):
  - a runtime account with data access to the one database, in `DATABASE_URL`;
  - a migration account with DDL, in `MYSQL_DIRECT_URL`.
  - The minimal runtime grant wasn't tested: local verification used one account with all privileges on the database. Test the reduced grant in staging.
- **`X-Forwarded-For`** (relevant to `TRUST_PROXY`):
  - Since WP2 (December 2026) the app takes the entry `TRUST_PROXY_HOPS` positions from the **right** (default 1) as the client IP, for login throttling and audit records. Client-supplied entries to its left are ignored, so proxies that append (as Google's front ends do) are safe.
  - **DevOps:** set `TRUST_PROXY_HOPS` to the number of proxies that append (1 for Cloud Run alone, 2 behind an external Application Load Balancer) and confirm on staging with a forged header. See `docs/handover/P0-PRODUCTION-HANDOVER.md` (WP2).

**Migrations and ordering**
1. Take an on-demand database backup. Required before any `deploy` with pending migrations.
2. Check what's pending; `status` exits 1 while migrations are pending:
   ```sh
   docker run --rm -e MYSQL_DIRECT_URL accredian-assessment-migrate@<digest> status
   ```
3. Apply, and wait for exit 0:
   ```sh
   docker run --rm -e MYSQL_DIRECT_URL accredian-assessment-migrate@<digest>
   ```
4. Only then roll out web and worker from the same release.

Notes:
- `-e MYSQL_DIRECT_URL` with no value passes the variable from the calling shell, so the secret stays off the command line. Or use `--env-file`.
- **Migrations today:** `20261130112815_baseline` and `20261207090000_jobs`.
- **Nothing migrates automatically:** web and worker never run migrations or seed data, and the seed is for development only.
- **Recovery:**
  - Migrations are forward-only, and MySQL DDL can't be rolled back.
  - A failed migration blocks later `deploy` runs. `prisma migrate resolve` is deliberately not exposed by this image.
  - Recover by restoring the step-1 backup, or with the application team.

## 5. Web and worker deployment

**Order:** migrations, then web, then worker. Web and worker are separate services from the same release; neither depends on the other being up.

**Web** (stateless with `gcs` + `upstash`, so replicas are fine):
```sh
docker run -d --name assessment-web -p 3000:3000 --env-file /secure/path/app.env accredian-assessment-web@<digest>
```
- **Protocol:** HTTP on `PORT`. TLS ends at the load balancer (**DevOps**).
- **Readiness and startup probe:** `GET /api/health/ready`. **Liveness:** `GET /api/health/live`.
- **Docker `HEALTHCHECK`:** the image's built-in one uses liveness. Platforms such as Cloud Run ignore it; configure their probes instead.
- **Stop:** on SIGTERM it stops accepting connections, waits for open requests, then exits **143** (normal).
  - Open event streams (proctor dashboards, learner notifications) hold the process until the platform's stop timeout. This wasn't measured.
  - Drain at the load balancer first.

**Jobs worker** (required: it closes assessments and auto-submits expired attempts every 30 s):
```sh
docker run -d --name assessment-worker --restart unless-stopped --env-file /secure/path/app.env accredian-assessment-worker@<digest>
```
- **No HTTP port.** It listens on nothing and has no health endpoint. Run it on a platform that keeps a background process alive without an HTTP listener (**DevOps decision**). A platform that requires the container to serve HTTP won't run it as is.
- **Replicas:** one is enough; more are safe, because jobs are claimed with a lease.
- **Stop:** the first SIGTERM stops claiming and lets a running sweep finish (up to 8 s), then exits 0. Set a stop timeout of at least 10 s (Compose uses 15 s).
- **Database outage:** it keeps running and backs off up to 30 s between passes.
- **One-off pass:** `… accredian-assessment-worker@<digest> dist/scripts/job-worker.mjs --until-idle` (exit 0).

**Outbox worker:** optional. See section 9.
```sh
docker run --rm --env-file /secure/path/app.env accredian-assessment-worker@<digest> dist/scripts/outbox-worker.mjs --once
```
- **Interval:** continuous mode (no `--once`) polls every `OUTBOX_POLL_SECONDS` (5–86400, default 30). An invalid value exits 1 at once, in both modes, before the database client is loaded.
- **Stop:** the current image (`d0c72095…`) ignores SIGTERM, so `docker stop` kills it after the stop timeout (exit 137). The source now stops gracefully (8 s grace; set a stop timeout of at least 10 s; Compose uses 15 s), but that needs a worker rebuild. On the verification-only image `outbox-shutdown`, `docker stop` exited 0 in under 1 s with an empty outbox; see sections 9 and 10.

## 6. First administrator

Once per new environment: after migrations, with the web environment, from an operator terminal.
```sh
# flags
docker run --rm -it --env-file /secure/path/app.env accredian-assessment-worker@<digest> \
  dist/scripts/create-admin.mjs --email <admin-email> --name "<Full Name>"
# interactive: prompts for "Administrator email:" and "Full name:"
docker run --rm -it --env-file /secure/path/app.env accredian-assessment-worker@<digest> dist/scripts/create-admin.mjs
```
- **Result:** it creates an ADMIN with no password and prints a one-time set-password link, valid 72 hours and built on `APP_URL`. Deliver it yourself, because no email is sent.
- **The printed link is a credential.** Don't run this as a job whose stdout reaches central logs, or treat those logs as secret.
- **Errors:**
  - A duplicate email is refused (exit 1).
  - Configuration and database problems exit 1 before any write.
  - Without `-it`, always pass both flags; prompting without a terminal wasn't tested.
- **Not tested end to end.** Only startup, the failure paths, and unit tests with account creation stubbed were run. Creating a real administrator and signing in through the link must be checked in staging.

## 7. Redis (Upstash) and storage (GCS, Supabase, local)

### Redis

**What it's used for:**
- The application supports **Upstash Redis over its REST API only**. A plain Redis or Memorystore endpoint needs application work.
- It holds rate-limit and login-throttle counters, live presence, an exam-content cache, and cross-instance realtime events.
- None of it needs a backup: sessions and all business data are in MySQL.

**When Redis fails:**
- Rate limiting falls back to per-instance memory.
- Presence shows learners as unknown.
- The cache is skipped.
- Each failure is logged as `{"evt":"redis.fallback",…}`, with no keys or tokens.
- Sign-in is never blocked by Redis.

**Configuration:**
- **DevOps inputs:** the Upstash database (region near the app), REST URL, token and per-environment `REDIS_KEY_PREFIX`.
- **The worker** needs the same settings, so auto-submit events reach dashboards live.

**Status:**
- **Rerun this cycle:** unit tests against an in-process fake Upstash REST API (`redis-foundation`, `redis-backed-stores`, `redis-realtime`, `presence`) passed under both build configurations.
- **No real Upstash validation:** no real Upstash database, network path or latency was used (see `docs/implementation/redis/REDIS_STORES.md`, "Still to verify").
- **The containers ran with `REDIS_DRIVER=memory` only.**

### GCS

**Buckets** (DevOps):
- Two private buckets in the approved region: files and evidence.
- Uniform bucket-level access, with public access prevention enforced.
- Retention, versioning and lifecycle policy are DevOps decisions. The app needs a lifecycle rule on the `pending/` prefix of the files bucket to expire abandoned uploads; see `docs/implementation/storage/GCS_STORAGE.md`.

**IAM** for the runtime service account used by web and worker with `GCS_AUTH_MODE=adc`:
- object read, write and delete on both buckets (a custom role, or `roles/storage.objectUser`);
- `iam.serviceAccounts.signBlob` on itself (`roles/iam.serviceAccountTokenCreator`), for V4 signed URLs;
- no key files.

**CORS:** only for `UPLOAD_MODE=direct`, on the files bucket, for the `APP_URL` origin.

**Status:**
- **Rerun this cycle:** unit tests passed under both build configurations: `storage-gcs`, `gcp-auth` and `storage-registry`. They drive the real `@google-cloud/storage` SDK against an in-process fake GCS server, with fakes of STS, IAM Credentials and the metadata server.
- **No real bucket, project, IAM or Workload Identity validation** (see `GCS_STORAGE.md`).
- **The containers ran with `STORAGE_DRIVER=local` only.**

**Worker and storage:**
- The worker validates the storage settings at startup, and its bundle includes the storage drivers because shared services import them.
- Whether the jobs or outbox workers read or write files at runtime **was not verified**. Give the worker the same storage settings and the same storage access as web.

### Supabase Storage, local storage and the container filesystem

- **`supabase`:** an available production option (section 3). Limitations:
  - a long-lived service-role key;
  - no `UPLOAD_MODE=direct`;
  - files served through the app, except proctoring evidence, which uses short-lived signed URLs after authorization.
  - **Status:** fake-HTTP unit tests (`storage-supabase`) rerun this cycle; no real Supabase project and no container run.
- **`local`:** `/app/storage` must be on a persistent volume **writable by uid 1000 / gid 1000** (the `node` user).
  - A new Docker named volume takes the image's ownership, as in the Compose file.
  - For bind mounts and platform volumes, set the ownership (for example `chown -R 1000:1000 <dir>`) or the platform's fsGroup.
  - Single web instance only.
- **Read-only root filesystem: not tested and not supported yet.** No image was run with `--read-only`. If policy requires it, test in staging. `/app/storage` (with `local`), `/tmp`, and possibly paths under `/app/.next` (unverified) would need to be writable.

## 8. Health, logs, monitoring, backups, recovery

**Health endpoints (web):**

| Endpoint | Healthy | Unhealthy |
|---|---|---|
| `/api/health/live` | `200 {"status":"ok"}` | no answer |
| `/api/health/ready` | `200 {"status":"ready"}` | `503 {"status":"not_ready","checks":{"database":"unavailable"\|"timeout"}}` (3 s database check) |

Responses carry no versions, hosts or errors, and are never cached.

**Logs:** every container writes to stdout and stderr. **DevOps:** collect them.
- **Worker:** one JSON line per event: `worker.config`, `worker.started`, `job_scheduled`, `job.claimed`, `assessment.time_sweep`, `job.succeeded`, `job.retry`, `job.dead`, `worker.signal`, `worker.stopping`, `worker.stopped`.
- **Web:** Next.js output plus JSON lines such as `redis.fallback`.
- **Startup failures** (all processes): one plain line, then exit 1.
- **No secrets** are logged, with one exception: the create-admin invite link (section 6).

**Suggested alerts** (DevOps sets thresholds):
- readiness failing;
- web 5xx rate;
- container restart loops (a configuration error exits 1 immediately);
- no `job.succeeded` with `type=assessment.time_sweep` for 5 minutes;
- any `job.dead`;
- bursts of `redis.fallback`;
- MySQL connections near `max_connections`.

**Backups** (DevOps decisions):
- **MySQL** holds all business data:
  - automated backups plus point-in-time recovery (binary logs);
  - an on-demand backup before each migration;
  - retention and a restore drill.
- **GCS:** versioning, soft delete and retention per policy. Evidence retention may carry compliance requirements; the application team can say what it stores.
- **Redis:** no backup needed.

**Recovery:**
- **Application rollback:** redeploy the previous web and worker digests, if no migration ran since. Migrations are forward-only, so after a migration the old images are supported only if the application team confirms the schema change was additive.
- **Failed migration:** restore the pre-migration backup.
- **Worker crash:** its job is recovered by any worker after the 60 s lease.
- **Outbox crash:** claimed messages are retaken after the 5-minute lease.

## 9. Email and malware scanning: not implemented

- **Email:**
  - `EMAIL_PROVIDER=outbox` records every message in `communication_logs` as NOT_DELIVERED. **No email is sent.** No provider is integrated.
  - Invites, password links and learner notifications must be delivered by other means until the application team integrates a provider, which is a vendor decision first.
- **Outbox worker:**
  - Optional today; it processes the queue but cannot send.
  - **Graceful shutdown is implemented in the source but not in the current worker image.**
    - **Current image (`d0c72095…`):** no SIGTERM handler, and it runs as PID 1, so SIGTERM is ignored. `docker stop` kills it when the stop timeout expires: exit **137**, observed with `docker stop -t 2`, possibly mid-pass. Claimed rows wait for their 5-minute lease before another run retakes them.
    - **Source (after a rebuild):** SIGTERM and SIGINT, in continuous and `--once` mode, go through the jobs worker's shared shutdown handler. The stoppable polling loop is in `src/server/email/outbox-loop.ts`.
      - **First signal:** the worker claims nothing more and wakes from its poll sleep. An email already being sent may finish within an **8 s grace**; no new one starts. Claimed rows not yet started go back to PENDING with their attempt count restored, but only rows still held under this worker's lease.
      - **Exit:** the database is disconnected, then the worker exits 0 after a normal stop, or 1 if the grace ran out. Compose sets `stop_grace_period: 15s` on the `outbox` service.
      - **Second signal:** exits 1 immediately, without hand-back or disconnect.
      - **Ownership fencing:** each read and status write after a claim must match the row, SENDING, and that claim's lease (`lockedUntil`), so a worker that lost its lease writes nothing.
      - **Lease budget:** a pass starts no email after 2.5 minutes (half the 5-minute lease) and hands the rest of its batch (up to 100) back.
      - **Verification** (section 10):
        - **Unit tests (mocked database):** signals, grace, hand-back, fencing, disconnect and `--once`.
        - **Container (verification-only image, empty outbox):** SIGTERM through `docker stop` gives exit 0 in under 1 s.
        - **Real MySQL integration test:** written (`tests/integration-mysql-outbox/`), **not yet run**.
        - **Not verified in a container or on a real database:** hand-back, fencing and the 8 s grace timeout.
  - **Delivery is at-least-once, not exactly-once.**
    - **Status update fails:** if a provider accepts a message but its status update fails, or the worker is killed first (second signal, grace exceeded, crash), the message is sent again after the lease.
    - **Slow send:** a send that outlasts the rest of its lease can be reclaimed and sent by another worker. Fencing prevents the stale status write, not the duplicate send.
    - **Clock drift:** drift between hosts also weakens lease safety, because each process judges lease expiry by its own clock.
    - **Providers:** the current providers make no network calls, so a real provider's timeouts and idempotency are unverified.
  - Before an email provider goes live: rebuild the worker, and complete the outstanding validation in section 10.
- **Malware scanning:**
  - `MALWARE_SCANNER=none` records uploads as not scanned. **No scanner is integrated.**
  - Uploaded files (answer files, question materials) are stored and served unscanned. That's a vendor decision, then application work.

## 10. Verification matrix

All container checks ran locally on Docker Desktop (`linux/amd64`). The database was a disposable Compose MySQL 8.4 (`aap-docker-verify`, database `assessment_docker`), with `STORAGE_DRIVER=local` and `REDIS_DRIVER=memory`. No cloud service and no production or staging system was used.

**Evidence key:**
- **R:** rerun in this correction cycle (2026-12-09, after the handover audit).
- **E:** run earlier in this Docker validation work, on the same image. For the worker, also on the previous worker image where the relevant bundle is byte-identical (section 1).
- **D:** described in other project documentation and not rerun here, so not counted as verification.
- **U:** unit tests with a mocked database, run for the outbox graceful-shutdown change (2026-12-10). No real database or container.
- **C:** container check on 2026-12-10 of the verification-only image `accredian-assessment-worker:outbox-shutdown` (section 1), against the Compose MySQL with an empty outbox.

| Area | Status | Evidence |
|---|---|---|
| Build of all three targets | **Verified** | E: web, worker, migrate. R: worker rebuilt (`d0c72095…`). The worker build fails on forbidden packages by design. Images come from different working-tree moments (section 1). |
| Image contents (non-root `node`, no dev tools, no `.env` or credentials, PostgreSQL driver absent from the MySQL worker) | **Verified** | E: all three images. R: worker `d0c72095…` (uid 1000, forbidden packages absent, no env files, 114 packages). |
| Web: start, `/api/health/live` 200, `/api/health/ready` 200, `/login` 200, no migrations or seed at startup | **Verified** | E: Compose and a standalone container, including the current-tree rebuild `handover-check` |
| Web: invalid configuration exits 1, one line, no stack (invalid provider, provider mismatch, missing settings) | **Verified** | E: disposable containers |
| Web: SIGTERM stop, exit 143 | **Verified** | E: ~1.3 s with no open requests |
| Web: stop with open event streams; several replicas; load balancer and `TRUST_PROXY` | **Unverified** | |
| Web or worker with a read-only root filesystem | **Unverified** | Never run with `--read-only` |
| `local` storage on a volume not writable by uid 1000 | **Unverified** | Only a Docker named volume (correct ownership) was used |
| Migrate: invalid configuration (7 cases) exits 1 | **Verified** | E |
| Migrate: `deploy` on an empty database, `status`, repeat `deploy` | **Verified** | E: 2 migrations applied; repeat is a no-op |
| Migrate: upgrade of a database with data; failed-migration recovery; TLS URL options | **Unverified** | |
| Jobs worker: `--until-idle`, continuous sweeps, SIGTERM exit 0 | **Verified** | E, on `fb69b246…`, whose `job-worker.mjs` is byte-identical to the current image's. Test job rows removed afterwards. |
| Jobs worker: invalid configuration exits 1 | **Verified** | E. R: `DB_PROVIDER=oracle` on `d0c72095…` |
| Jobs worker: real assessments closed or auto-submitted in containers | **Partially verified** | E: sweeps ran on an empty database (`attemptsClosed: 0`). The sweep logic has integration tests under `tests/integration`, **not run** in this validation. |
| MySQL session check (READ COMMITTED, UTC): passing path | **Verified** | E: web and jobs worker containers started against MySQL 8.4 only after the check passed. R: the outbox continuous run on `d0c72095…` passed it before polling. |
| MySQL session check: refusal when the server session is wrong | **Partially verified** | R: unit tests (`db-config`, `instrumentation`, `script-entrypoints`) with the database stubbed. Not exercised against a real server in a container. D: `tests/integration-mysql` (earlier task), not rerun. |
| Outbox: invalid `OUTBOX_POLL_SECONDS` exits 1 before the database client is loaded, `--once` and continuous | **Verified** | R: 14 cases on `d0c72095…` against Compose MySQL, each ~1.3 s with one line. 4 cases with no network exit in ~1.4 s, where a database attempt takes ~21 s (pool timeout). Unit tests also confirm no client is created. |
| Outbox: valid interval polls at that interval, not rapidly | **Verified** | R: `OUTBOX_POLL_SECONDS=5`, continuous, 20 s on an empty outbox: 31 statements above the idle baseline, consistent with startup plus ~4 passes. Row counts of all 31 tables unchanged. |
| Outbox: other invalid configuration and unreachable database exit 1; `--once` on an empty outbox exits 0 and changes no rows | **Verified** | E, on `fb69b246…` (outbox bundle since changed only by the interval check) |
| Outbox: processing queued messages | **Partially verified** | R: unit tests of stored fields and the SQL dialect only. Integration tests exist (`tests/integration/files-communication`, `result-published-email`, `security-phase2`) but were **not run**. No queued data in any container test. |
| Outbox graceful shutdown, current image `d0c72095…` | **Not implemented in the image** | R: SIGTERM ignored; `docker stop -t 2` → exit 137 |
| Outbox graceful shutdown, source (signals, 8 s grace, hand-back, fencing, disconnect, `--once`) | **Partially verified** (unit tests, mocked database) | U: see below. **Not verified:** a signal during a slow database check at startup. |
| Outbox leases on real MySQL (claim ownership, hand-back, stale-worker fencing, `DATETIME(3)` precision, attempts, crash recovery) | **Written, not run** | `tests/integration-mysql-outbox/` (see below). Type check and ESLint pass; never executed, because the throwaway `outbox_it` server hasn't been created. No PostgreSQL equivalent has been written. |
| Outbox graceful shutdown in a container: SIGTERM through `docker stop`, continuous mode, idle (empty outbox) | **Verified** (verification-only image) | C: 2 runs, both exit **0**. `docker stop` took 681 ms and 735 ms; signal to exit 14 ms and 19 ms. Logs: `worker.signal` → `worker.stopping` (`active:0`) → `worker.stopped` (`settled:0, abandoned:0`). Database disconnect: indirect evidence only (see below). |
| Outbox shutdown with an email mid-send: 8 s grace, exit 1 on timeout, hand-back, fencing; `--once`; second signal | **Unverified in a container** | Unit tests only (U). Needs queued test rows (not approved) and a real provider for an active send. |
| Create-admin: invalid configuration and unreachable database exit 1, no writes | **Verified** | E, on `fb69b246…` (identical `create-admin.mjs`). R: `DB_PROVIDER=oracle` on `d0c72095…` |
| Create-admin: real account creation, invite link, first sign-in | **Unverified** (by instruction) | R: unit tests with creation stubbed only |
| Create-admin: interactive prompts | **Unverified** | Needs `-it` and a database |
| Upstash Redis | **Partially verified** | R: unit tests against an in-process fake Upstash REST API. No real Upstash; containers used `memory`. |
| GCS storage, IAM, signed URLs, Workload Identity | **Partially verified** | R: unit tests with the real SDK against in-process fakes of GCS, STS, IAM Credentials and the metadata server. No real Google Cloud; containers used `local`. |
| Supabase Storage | **Partially verified** | R: unit tests with a fake HTTP layer. No real Supabase project; no container run. |
| Worker reads or writes files at runtime | **Unverified** | Storage drivers are bundled; actual use not traced |
| Managed MySQL (Cloud SQL), private networking, minimal grants, `max_connections` sizing | **Unverified** | |
| Backups and restore, monitoring and alerting | **Unverified** | Not provisioned by this package |
| Staging deployment and end-to-end checks in staging | **Not done** | No staging or production system was used |
| Load testing | **Not run** | Not part of this Docker validation |
| Email delivery | **Not implemented** | |
| Malware scanning | **Not implemented** | |
| Build reproducibility | **Partially verified** | E: the same source builds and passes the checks, but with a different image ID |

**Outbox graceful shutdown at a glance** (2026-12-10):

| Stage | Status |
|---|---|
| Implemented in source | **Yes**: signals, 8 s grace, hand-back, fencing, pass budget, disconnect, `--once` |
| Unit-tested (mocked database) | **Yes**: PostgreSQL configuration 59 passed (4 files); MySQL configuration 105 passed (6 files); both type checks and ESLint pass |
| Container-verified | **Idle stop only**, on the verification-only image `outbox-shutdown`: 2 × exit 0 (681 ms, 735 ms) with an empty outbox |
| Integration-tested on a real database | **No**: the MySQL test is written but not run; no PostgreSQL test |
| In a release image | **No**: the release worker image must be rebuilt from a commit |
| Pending | active-send shutdown and the 8 s grace timeout in a container; real-database hand-back and fencing; `--once` and a second signal in a container; a real email provider (none integrated; no email has been sent) |

**Unit tests rerun this cycle** (R), 18 files, all passing on both build configurations:
- **Files:** `outbox-poll`, `script-entrypoints`, `job-worker`, `database-target`, `instrumentation`, `prune-runtime-deps`, `health`, `db-config`, `email-stored-fields`, `sql-dialect`, `redis-foundation`, `redis-backed-stores`, `redis-realtime`, `presence`, `storage-gcs`, `gcp-auth`, `storage-supabase`, `storage-registry`.
- **MySQL** (`vitest.mysql.config.mts`): 433 passed, 1 skipped.
- **PostgreSQL** (`vitest.config.mts`): 432 passed, 2 skipped, with files run one at a time. A first parallel run on this low-memory machine had 4 tests time out at 5 s, plus one failure that followed from them. All 3 affected files then passed alone (54/54), and the sequential full run passed.
- **Not run:** no integration tests (`tests/integration`, `tests/integration-mysql`, `tests/integration-mysql-outbox`) were run in this validation.

TypeScript checks pass for both configurations (`tsconfig.json`, `tsconfig.mysql.build.json`): R.

**Outbox graceful-shutdown checks** (U, 2026-12-10). These are unit and mock-based only: the database, the email provider and process signals are simulated in-process. No real database and no container was used.
- **Focused unit tests:**
  - **PostgreSQL** (`vitest.config.mts`): 4 files, 59 passed: `script-entrypoints`, `outbox-lease`, `email-stored-fields`, `outbox-loop`.
  - **MySQL** (`vitest.mysql.config.mts`): 6 files, 105 passed, 0 skipped. The same 4 files, plus `outbox-poll` and `sql-dialect`.
- **TypeScript:** both configurations pass.
- **ESLint:** passes on the 9 changed or related TypeScript files.
- **Old-version regression check:** the earlier versions of the worker script and of `outbox.ts` were run against the new tests. 13 of 38 tests in `script-entrypoints` and `outbox-lease` failed, as expected, showing that the signal, hand-back and fencing tests detect the missing behaviour. This ran against the tests as they were at the time. Two tests were added later for the grace timeout in `--once` and continuous mode; they were not run against the old versions.

**Outbox Docker shutdown checks** (C, 2026-12-10). This is real container verification of the idle stop path only.
- **Setup:**
  - **Image:** `accredian-assessment-worker:outbox-shutdown`, `sha256:65fcddb3…`, verification-only (section 1).
  - **Service:** only the Compose `outbox` service, started with `up -d --no-deps outbox` and a temporary override file outside the repository that sets only its image. Container `aap-docker-verify-outbox-1` (`8d4e6a82620e…`), stop timeout 15 s.
  - **Left alone:** web, MySQL and the regular worker were not started or recreated, and no migrations ran.
  - **Data:** a read-only query showed **0 rows** in `communication_logs` before the tests and still 0 after them. No test rows were inserted.
- **Startup:** normal: `polling every 30s (provider: outbox)`, no restarts.
- **Stop:** `docker stop` during the 30 s poll sleep, twice:

  | Run | Exit code | `docker stop` duration | SIGTERM to exit |
  |---|---|---|---|
  | 1 | 0 | 681 ms | 14 ms |
  | 2 | 0 | 735 ms | 19 ms |

  Both runs logged `worker.signal` (SIGTERM), then `worker.stopping`, then `worker.stopped`, so the poll sleep was interrupted. Before the change, the image ignored SIGTERM and `docker stop` ended in exit 137.
- **Database disconnect (indirect):** the worker doesn't log it. During run 2, MySQL `Threads_connected` went 2 → 4 → 2, and `Aborted_clients` stayed at 16. That is consistent with the connections closing with a proper quit rather than a dropped socket, but it isn't direct proof that `$disconnect` ran.
- **Not covered:**
  - an email being sent at shutdown, the 8 s grace and exit 1 on timeout;
  - hand-back, fencing, `--once` and a second signal;
  - real MySQL or PostgreSQL integration tests;
  - a real provider.

**Outbox MySQL integration test** (2026-12-10). Written and statically checked; **not executed against any database**.
- **Files** (`tests/integration-mysql-outbox/`):
  - `outbox-lease.test.ts`, with six areas: claim ownership; hand-back on shutdown; stale-worker fencing; `DATETIME(3)` precision; attempt counting; crash recovery.
  - `env-setup.ts`: a dedicated setup file.
  - `vitest.config.mts`: collects only that test and uses only that setup.
- **What is real and what is simulated:** the test uses the application's own database client, claim SQL and fenced writes. Only the email provider is a fake, so no email is sent.
- **Target guard (fails closed):**
  - The setup accepts only `mysql://…@127.0.0.1:3309/outbox_it` and requires `MYSQL_TEST_SERVER_UUID`.
  - Before loading the database client, the test re-checks the target. Before any test runs, it checks that `DATABASE()` is `outbox_it`, that `@@server_uuid` matches, and that `communication_logs` is empty.
  - Cleanup deletes only rows carrying this run's unique prefix.
- **Isolation from the `jobs_validation` suite:**
  - `tests/integration-mysql/env-setup.ts` is unchanged, limited to `jobs_validation` on port 3307.
  - Its config collects only `job-store.test.ts` and `job-worker.test.ts`. This was confirmed with `vitest list`, which lists files without running them.
- **Static checks:** both TypeScript configurations and ESLint pass on these files.
- **To run it (pending):**
  - a throwaway MySQL 8.4 server on `127.0.0.1:3309` with an empty `outbox_it` database;
  - migrations applied with the `migrate` image;
  - then `npx vitest run --config tests/integration-mysql-outbox/vitest.config.mts`.

  None of these steps has been carried out.

## 11. Responsibilities

| Area | Application team | DevOps |
|---|---|---|
| Release source | Commit the working tree; tag releases; confirm migration compatibility for rollbacks | Build from the tagged commit; push; deploy by digest |
| Images | `Dockerfile`, dependency pinning, image contents | Registry, image scanning, promotion between environments |
| Configuration | Validation rules, documentation of every variable | Values, secret storage and rotation |
| MySQL | Schema, migrations, session settings, query behaviour | Instance, flags, network path, accounts and grants, `max_connections`, backups, PITR, restore drills |
| Migrations | Writing them, failure recovery support (`migrate resolve`) | Pre-migration backup, running the migrate job before rollout |
| Web and worker | Code, health endpoints, signal handling | Hosting platform, replicas, probes, stop timeouts, restart policy, load balancer, TLS, DNS |
| First admin | The `create-admin` script | Running it once per environment and delivering the link securely |
| Redis | Upstash client, fallback behaviour | Upstash database, token, key prefix per environment |
| Storage (GCS, Supabase, local) | Storage drivers, signed URLs | GCS project, buckets, IAM, lifecycle, CORS, retention; or the Supabase project, buckets and service-role key; or a persistent volume owned by uid 1000 |
| Observability | Log events, health semantics | Log collection, dashboards, alerts |
| Email | Provider integration (open); outbox graceful shutdown (in source; unit-tested; idle `docker stop` verified on a verification-only image; needs a release rebuild, real-database integration tests and an active-send container test) | Provider account, sending domain (SPF/DKIM/DMARC), after the vendor decision; outbox stop timeout ≥ 10 s |
| Malware scanning | Scanner integration (open) | Scanner service, after the vendor decision |
| Open application items | MySQL TLS option, `X-Forwarded-For` handling, outbox shutdown validation (run the written MySQL integration test, a PostgreSQL equivalent if required, active-send container test, release rebuild), job-row purge, non-Upstash Redis | Say which of these production policy requires |
| Staging and load testing | Support the staging rollout; run the checks marked unverified in section 10; load testing | Provision staging; deploy the release there; monitoring during the tests |

## Decisions required from DevOps

1. **Hosting platform** for web, and for a worker that serves no HTTP. Stop timeouts: worker ≥ 10 s; web long enough to drain.
2. **MySQL:**
   - provider and instance;
   - a network path compatible with **no application TLS** (private IP, or the Cloud SQL Auth Proxy);
   - or require TLS, which needs application work first.
3. **Database accounts and grants** (runtime and migration), and `DB_POOL_MAX` against `max_connections`.
4. **Load balancer:** does it overwrite `X-Forwarded-For`? This decides `TRUST_PROXY` safety.
5. **Storage:** one of:
   - `gcs`: buckets, region, IAM, lifecycle, retention; `UPLOAD_MODE`;
   - `supabase`: project, buckets, service-role key handling; no direct uploads;
   - single-instance `local`: a persistent volume writable by uid 1000.

   Also decide whether a read-only root filesystem is required. It's untested, so it would need staging validation.
6. **Redis:** an Upstash database per environment, or a shared one with prefixes. Required for more than one web instance.
7. **Secrets:** the secret store, rotation, and who generates `EXAM_OPTION_TOKEN_SECRET` and `UPLOAD_TICKET_SECRET`.
8. **Backups:** schedule, retention, PITR, restore drills; GCS evidence retention.
9. **Logs and alerts:** collection, and the alerts in section 8.
10. **Outbox:** whether to run it at all before an email provider exists. Recommended: not as a continuous service.
11. **First admin:** who runs `create-admin`, from where, and how the link is delivered.
12. **Vendors** (with the product owner): the email provider and the malware scanner.
