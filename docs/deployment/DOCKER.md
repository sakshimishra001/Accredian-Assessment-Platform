# Docker deployment guide (MySQL 8.4)

This package builds the Accredian Assessment Platform into container images. Running them needs configuration only, not code changes.

**Database target:** MySQL 8.4 is the only supported database; these images are built for it. PostgreSQL support was removed on 2026-12-17 (Stage 2), together with the former `DB_PROVIDER` build switch.

**Status:** this guide is for engineering review. It is not evidence that the platform is ready for production; staging deployment, load testing and the items in [Open decisions](#what-still-needs-devops-or-vendor-decisions) are still pending.

For the handover summary (validated digests, what was and wasn't verified, the DevOps inputs and decisions, and the split of responsibilities), see [`HANDOVER.md`](HANDOVER.md). This guide is the operating reference.

> **What this package does not provision.** It contains no infrastructure. DevOps must provide and configure:
> - the MySQL database (e.g. Cloud SQL for MySQL 8.4);
> - Redis (Upstash);
> - object storage (GCS buckets) and IAM / service identities;
> - DNS and TLS / the load balancer;
> - email delivery and malware scanning;
> - secrets management, backups, monitoring and alerting.
>
> Email delivery and malware scanning have **no integration in the application yet** (see [Open decisions](#what-still-needs-devops-or-vendor-decisions)).

## Images

One `Dockerfile`, three build targets. Every image runs as the unprivileged `node` user (uid 1000).

| Target | Purpose | Runs | Long-running |
|---|---|---|---|
| `web` | Next.js production server (standalone output) | `node server.js` on port 3000 | yes |
| `worker` | Background jobs worker (closes expired exams automatically). Also carries the first-admin and outbox scripts. | `node dist/scripts/job-worker.mjs` | yes |
| `migrate` | Applies database schema migrations (Prisma CLI) | `node scripts/db-migrate.mjs deploy` (or `status`) | no: run once per release |

What the images contain:
- **`web` and `worker`:** only runtime files, plus the MySQL driver for a MySQL build. No dev dependencies, tests, sources, `.env` files or credentials.
- **`worker`:** only the packages the compiled scripts load (listed by `build:scripts` in `dist/scripts/runtime-dependencies.json`), cut down from the locked tree by `scripts/prune-runtime-deps.mjs`. The build fails if the Prisma CLI, TypeScript, test tools or a PostgreSQL driver is present.
- **`migrate`:** the Prisma CLI and its own dependencies only, plus the MySQL schema and migrations. Its entry point `scripts/db-migrate.mjs` allows only `deploy` (default) and `status`, never `migrate dev`, `reset`, `db push` or seeding. Run it as a one-off job, never as a service.

None of the images runs migrations or seeds data when it starts.

## Build

Build from the repository root. No secret is needed or accepted at build time: the build creates no database connection.

```sh
docker build --target web     -t accredian-assessment-web:<version> .
docker build --target worker  -t accredian-assessment-worker:<version> .
docker build --target migrate -t accredian-assessment-migrate:<version> .
```

- **Database client:** every image uses the Prisma client generated from `prisma/schema.prisma` (MySQL) with the MariaDB driver adapter. There is no build argument for the database.
- **Reproducible inputs:**
  - The Node base image is pinned by digest (Node 24 LTS, Debian bookworm).
  - Dependencies are installed with `npm ci` from `package-lock.json`.
  - npm is pinned to 11.6.2, the version that wrote the lockfile. Newer npm (11.21) rejects this lockfile. Re-lock with a newer npm and update `NPM_VERSION` in the `Dockerfile` together.
- **Platform:** build for the platform you run on (e.g. `--platform linux/amd64` for Cloud Run).
- **Cloud Build:** `cloudbuild.yaml` builds all three targets for `linux/amd64` and pushes them to Artifact Registry as `<location>-docker.pkg.dev/<project>/<repository>/accredian-assessment-{web,worker,migrate}:<tag>`. The project is the build's own; the location, repository and tag must be given (the build refuses to start without them):

  ```sh
  gcloud builds submit --config cloudbuild.yaml \
    --substitutions=_AR_LOCATION=<region>,_AR_REPOSITORY=<repository>,_IMAGE_TAG=<tag> .
  ```

  `.gcloudignore` keeps environment files, credentials and local build output out of the upload. Deploy the images by the digests the build reports.

## Runtime environment

Give the `web` and `worker` containers the **same** environment. Both validate it at startup and exit with a clear message, never a value, if anything is missing or wrong. The full rules are in `src/server/env.ts` and `.env.example`.

| Variable | Required | Value / notes |
|---|---|---|
| `NODE_ENV` | set by the image | `production`. Production rules apply. |
| `DATABASE_URL` | **yes** | `mysql://USER:PASSWORD@HOST:3306/DATABASE`. Percent-encode special characters in the password. The database name must not contain `test`. **No query parameters**: the app refuses them, so TLS options can't be set in the URL (see [MySQL server and connection](#mysql-server-and-connection)). |
| `MYSQL_TLS`, `MYSQL_TLS_CA` | no (`off`) | `off` behind the Cloud SQL Auth Proxy (recommended); `verify` (+ `MYSQL_TLS_CA` for a private CA) for a direct TLS connection. See [Encryption in transit](#mysql-server-and-connection). |
| `DB_POOL_MAX` | no (5) | Connections per container. Size it so (web instances + worker instances) × `DB_POOL_MAX` stays below the server's `max_connections`. |
| `DB_TX_MAX_WAIT_MS` | no (10000) | How long a transaction waits for a free pooled connection before the request is answered "busy" (1000–10000). Prisma's own default of 2 s made exam start and submit fail when 80+ learners acted in the same second. |
| `DB_TX_TIMEOUT_MS` | no (10000) | Longest an interactive transaction may run, unless the code sets its own (1000–120000). |
| `EVIDENCE_RETENTION_HOURS` | no (24) | Proctoring snapshots (camera/screen images) are deleted this many hours after their attempt ended, by the job worker every 15 minutes (1–8760). Set on the **worker**. |
| `APP_URL` | **yes** | Public `https://` address, e.g. `https://assessments.example.org`. Used in links and for request-origin checks. |
| `TRUST_PROXY` | **yes** | `true` only behind a proxy or load balancer that adds `X-Forwarded-For`. The client IP (used for login throttling and audit records) is then the entry `TRUST_PROXY_HOPS` positions from the **right** of that header: the address our own outermost proxy saw. Client-supplied entries to its left are ignored, so a forged header can't change the recorded IP. |
| `TRUST_PROXY_HOPS` | no (1) | Number of proxies that append to `X-Forwarded-For`, 1–10. `1`: Cloud Run's own front end (default `*.run.app` URL or Cloud Run domain mapping). `2`: an external Application Load Balancer in front of Cloud Run, which appends the client address and its own. **Confirm on staging** (send a request with a fake `X-Forwarded-For: 1.2.3.4` and check that the audit log records your real address). |
| `EXAM_OPTION_TOKEN_SECRET` | **yes** | At least 32 random bytes, hex or base64. Same value on every web instance. |
| `STORAGE_DRIVER` | **yes** | `gcs` (recommended for production), `supabase` (private Supabase Storage buckets; see [Persistent storage](#persistent-storage-and-gcs)) or `local` (only with a persistent volume and a single web instance). |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`, `SUPABASE_EVIDENCE_BUCKET` | with `supabase` | URL (`https://` in production) and service-role key are required. The key is a long-lived secret that bypasses Storage policies. Bucket defaults to `assessment-files`. The evidence bucket is optional: evidence goes to the files bucket when it's unset. |
| `GCS_BUCKET`, `GCS_EVIDENCE_BUCKET`, `GCS_PROJECT_ID`, `GCS_AUTH_MODE` | with `gcs` | Two different buckets. `GCS_AUTH_MODE=adc` on Cloud Run / GKE (the service's own identity). Never mount a key file: `GOOGLE_APPLICATION_CREDENTIALS` is refused in production. |
| `UPLOAD_MODE`, `UPLOAD_TICKET_SECRET` | optional | `direct` uploads go straight to GCS via signed URLs and need the secret. The default is `proxy`. |
| `STORAGE_LOCAL_DIR` | with `local` | `/app/storage`. Mount a persistent volume there, writable by uid 1000 (see [Persistent storage](#persistent-storage-and-gcs)). |
| `REDIS_DRIVER` | **yes** | `upstash` (see [Redis](#redis)). `memory` only for a single web instance (e.g. Cloud Run `--max-instances=1`). Production refuses to start without an explicit value. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `REDIS_KEY_PREFIX` | with `upstash` | `REDIS_KEY_PREFIX` must differ between environments sharing one Redis. |
| `EMAIL_PROVIDER` | **yes** | `smtp` (required for real learners): sent through the SMTP relay below. `outbox`: emails are **recorded, not sent**; refused unless `DEPLOYMENT_STAGE=staging`. |
| `DEPLOYMENT_STAGE` | no | `production` (default when unset) or `staging`. Only `staging` may use `EMAIL_PROVIDER=outbox` or `MALWARE_SCANNER=none`. Set `staging` on every staging service. |
| `SMTP_HOST`, `SMTP_FROM` | with `smtp` | Relay host (`smtp-relay.gmail.com` for Google Workspace) and the From address (e.g. `noreply@your-domain`, allowed by the relay). |
| `SMTP_PORT`, `SMTP_TLS` | no (587, `starttls`) | `starttls` requires the STARTTLS upgrade (no plaintext fallback); `implicit` for port 465; `none` is refused in production. |
| `SMTP_USER`, `SMTP_PASSWORD` | if the relay requires SMTP authentication | Set together. The password is a **secret** (Secret Manager). Needed by the **web and worker** services (both deliver). |
| `SMTP_TIMEOUT_MS` | no (20000) | Per-send connection and inactivity limit. |
| `MALWARE_SCANNER` | **yes** | `clamav` (required for real learners): every upload is scanned by clamd; infected files are refused and audited; if clamd can't answer, the upload is refused (503, "try again"). `none`: uploads are recorded as not scanned; refused unless `DEPLOYMENT_STAGE=staging`. |
| `CLAMD_HOST`, `CLAMD_PORT` | with `clamav` | clamd's TCP address (port default 3310). Must be reachable from the web service (uploads are scanned there; the worker never scans). |
| `CLAMD_CONNECT_TIMEOUT_MS`, `CLAMD_SCAN_TIMEOUT_MS` | no (3000, 60000) | Connection and whole-scan time limits. |
| `PORT`, `HOSTNAME` | web, preset | `3000`, `0.0.0.0`. Override `PORT` if your platform requires it. |
| `OUTBOX_POLL_SECONDS` | no (30) | Outbox worker only: seconds between passes, a plain number from 5 to 86400 (decimals allowed). Unset means 30. Any other value, including an empty string, `1e3` or `Infinity`, stops the outbox worker with exit 1 before it loads the database client, in both `--once` and continuous mode. It's never replaced by the default. |
| `STAFF_SESSION_IDLE_MINUTES`, `STAFF_SESSION_MAX_HOURS`, `LEARNER_SESSION_IDLE_MINUTES`, `LEARNER_SESSION_MAX_HOURS`, `RESULTS_ACCESS_DAYS` | no | Session and result-access tunables (defaults 30 min, 12 h, 120 min, 12 h, 30 days). |
| `STORAGE_READ_DRIVERS` | no | Only after switching storage drivers: older drivers files may still be read from. |

Refused in production (the container exits 1 if set): `GCS_API_ENDPOINT`, `STORAGE_EMULATOR_HOST`, `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUD_SQL_INSTANCE_CONNECTION_NAME` (the Cloud SQL connector isn't implemented), `STORAGE_DRIVER=memory`, `EMAIL_PROVIDER=test` and `MALWARE_SCANNER=test`; also `EMAIL_PROVIDER=outbox` and `MALWARE_SCANNER=none` unless `DEPLOYMENT_STAGE=staging`.

Pass secrets through your platform's secret store (Secret Manager, `--env-file` kept outside the repository, Kubernetes secrets). Never use build arguments or the image.

The `migrate` image reads only `MYSQL_DIRECT_URL`: the same form as `DATABASE_URL`, for a user allowed to change the schema. It ignores `DATABASE_URL` and exits 1 with a one-line reason if the URL is missing or not `mysql://`. `status` also exits 1 while migrations are pending (Prisma's behaviour).

## Release order

For each release:
1. Build and push the three images with the same version tag.
2. **Run migrations** (below) and wait for success.
3. Deploy the `web` containers and the `worker` container, from the same version.

The application never applies migrations itself. If a release has no new migration, step 2 is a no-op that reports `No pending migrations to apply.`

### Database migrations

Run once per release, before new web or worker containers start, and before first use on an empty database:

```sh
docker run --rm -e MYSQL_DIRECT_URL='mysql://…' accredian-assessment-migrate:<version>
# check only (no changes):
docker run --rm -e MYSQL_DIRECT_URL='mysql://…' accredian-assessment-migrate:<version> status
```

Migrations are forward-only, and the image allows only `deploy` and `status`. If a migration fails part-way, MySQL can't roll back DDL. Prisma then records it as failed, and later `deploy` runs refuse to continue. Recovery needs either a restore of the backup taken just before the migration, or the application team (`prisma migrate resolve` is deliberately not exposed by this image). Take an on-demand backup before every `deploy` that has pending migrations.

### MySQL server and connection

- **Version:** MySQL 8.4. Validated against the Oracle `mysql/community-server:8.4` image only (see `HANDOVER.md`).
- **Server settings** (as in `docker/compose.mysql.yml`):
  - `character_set_server=utf8mb4`;
  - `collation_server=utf8mb4_0900_as_ci` (the migrations also set the collation on every table);
  - `default_time_zone=+00:00`;
  - the 8.4 default strict `sql_mode` (keep `STRICT_TRANS_TABLES`).
- **Session settings:** the application sets READ COMMITTED and UTC on every connection itself. Web and worker check them at startup and exit 1 if they're wrong.
- **Connections:** each web or worker container opens up to `DB_POOL_MAX` (default 5). Keep (all containers × `DB_POOL_MAX`) plus the migrate job and admin tools below `max_connections`.
- **Encryption in transit:**
  - `MYSQL_TLS` sets the application's MySQL encryption (`DATABASE_URL` query parameters are refused, so TLS can't be set in the URL):
    - `off` (default): no TLS from the app. Use it with a Cloud SQL Auth Proxy sidecar on `127.0.0.1`, which encrypts to the instance (**recommended on Cloud Run**), or a private network path.
    - `verify`: TLS with the server certificate checked against the system's trusted CAs, or against `MYSQL_TLS_CA` (PEM) for a private CA such as Cloud SQL's server CA. Use it when connecting to the database directly, e.g. a server that requires TLS from clients.
  - The `migrate` image passes `MYSQL_DIRECT_URL` to the Prisma CLI unchanged, so Prisma's own URL options apply there. That path wasn't tested.
- **Unix sockets:** `DATABASE_URL` must name a host. The Cloud SQL unix-socket path (`/cloudsql/…`) isn't supported.
- **Users:** use separate accounts.
  - The runtime account (`DATABASE_URL`) needs data access on the one database.
  - The migration account (`MYSQL_DIRECT_URL`) also needs DDL.
  - The exact minimal runtime grant hasn't been tested; local verification used one account with all privileges on the database.

## Start the web container

```sh
docker run -d --name assessment-web -p 3000:3000 --env-file /secure/path/app.env \
  accredian-assessment-web:<version>
```

- **Port:** it serves HTTP on `PORT` (3000). TLS ends at your load balancer.
- **Statelessness:** with `STORAGE_DRIVER=gcs` and `REDIS_DRIVER=upstash` the web container is stateless, so you can run several replicas.
- **Graceful stop:** on SIGTERM, Next.js stops accepting connections, waits for open requests to finish, then exits with code **143**. That's the normal stop code, not a crash.
  - Locally, with no open requests, it stopped in about 1.3 s.
  - Long-lived event streams (proctor dashboards, learner notifications) keep the server waiting until your platform's stop timeout kills it. Clients then reconnect to another instance. This wasn't measured.
  - Drain the instance at the load balancer before stopping it.

## Start the assessment jobs worker

```sh
docker run -d --name assessment-worker --env-file /secure/path/app.env \
  accredian-assessment-worker:<version>
```

- **Separate service:** a separate container from the web server. It does not serve HTTP. It sweeps assessment times every 30 seconds: opening and ending assessments, and auto-submitting attempts whose deadline has passed. Without it, that work happens only when someone opens a page.
- **Snapshot retention (WP7):** every 15 minutes it also deletes proctoring snapshots of attempts that ended more than `EVIDENCE_RETENTION_HOURS` (24) ago: image first, then row. **Without the worker, snapshots are never deleted.** The worker needs the same evidence storage settings as the web app (`STORAGE_DRIVER`, `STORAGE_READ_DRIVERS` and the bucket/credentials) to delete them. Log lines: `proctoring.evidence_purge` (counts) and `proctoring.evidence_purge_failed` (one snapshot that couldn't be deleted; it is retried next run). Alert if `failed` stays above 0 for an hour.
- **Replicas:** one replica is enough. More are safe, because each job is claimed by one worker.
- **Health:** the worker has no health endpoint. Judge it by:
  - **Startup failure:** the process exits with code 1 and prints the reason (bad configuration, database unreachable, wrong session settings). Use a restart policy such as `--restart unless-stopped` and alert on restart loops.
  - **Logs:** one JSON line per event, e.g. `worker.config`, `worker.started`, `job_scheduled`, `job.claimed`, `assessment.time_sweep`, `job.succeeded`, then `job.retry` / `job.dead` on failures. Alert if no `job.succeeded` line with `type=assessment.time_sweep` has appeared for 5 minutes.
  - **Shutdown:** the first SIGTERM stops claiming new work and lets a running sweep finish (up to 8 s), then exits 0. Give it a stop timeout of at least 10 s.
  - **Crashes:** a crashed worker's job is recovered by any worker after its 60 s lease expires.
- **One-off run:** append `dist/scripts/job-worker.mjs --until-idle` to `docker run … accredian-assessment-worker:<version>` to run the due jobs once and exit (code 0 on success).

Details: `docs/implementation/jobs/JOB_WORKER.md`.

### Email outbox worker (required with EMAIL_PROVIDER=smtp)

`dist/scripts/outbox-worker.mjs` (in the worker image) processes queued emails. With `EMAIL_PROVIDER=smtp` it delivers queued emails and retries failures (web requests also start delivery right after responding), so it is a **required service** for real learners. With `EMAIL_PROVIDER=outbox`, **no email is sent**: messages are only recorded. **Rebuild the worker image**: images built before this change lack the SMTP provider and the outbox graceful shutdown.

```sh
# one pass, then exit (0 on success)
docker run --rm --env-file /secure/path/app.env accredian-assessment-worker:<version> dist/scripts/outbox-worker.mjs --once
# continuous: a pass every OUTBOX_POLL_SECONDS (default 30)
docker run -d --name assessment-outbox --env-file /secure/path/app.env accredian-assessment-worker:<version> dist/scripts/outbox-worker.mjs
```

- **Startup:** it first checks `OUTBOX_POLL_SECONDS`, then the same as the jobs worker (configuration, provider match, MySQL session). Any failure exits 1 with one line.
- **Logs:** continuous mode logs `polling every Ns` once at start. After that, a line appears only when a pass claims messages, so an empty outbox produces no further output; `--once` on an empty outbox prints nothing.
- **Graceful shutdown (in the source; not in the current worker image).**
  - **Status:** implemented in `scripts/outbox-worker.ts` and `src/server/email/outbox-loop.ts` after the worker image `d0c72095…` was built. That image still ignores SIGTERM: `docker stop` kills it at the stop timeout with exit **137** (observed with `docker stop -t 2`). The behaviour below needs a worker rebuild. Verification so far (details in `HANDOVER.md`, sections 1 and 10):
    - **Unit tests (mocked database):** signals, the 8 s grace, hand-back, fencing, disconnect and `--once`.
    - **Container:** on the **verification-only** image `accredian-assessment-worker:outbox-shutdown` (`sha256:65fcddb3…`), SIGTERM through `docker stop` on an idle continuous worker with an empty outbox:
      - two runs, both exit **0**, in 681 ms and 735 ms (signal to exit: 14 ms and 19 ms);
      - logs showed `worker.signal`, then `worker.stopping`, then `worker.stopped`.

      That image is `d0c72095…` with only the outbox bundle replaced. It is **not a release image**.
    - **Database disconnect:** indirect evidence only. MySQL connection counts returned to their baseline and `Aborted_clients` did not rise.
    - **MySQL integration test: written, not yet run.**
      - **Where:** `tests/integration-mysql-outbox/`, with its own setup file and Vitest config. It covers claim ownership, hand-back, stale-worker fencing, `DATETIME(3)` precision, attempt counting and crash recovery against real MySQL.
      - **Target:** it accepts only a throwaway server (`127.0.0.1:3309`, database `outbox_it`, pinned by server UUID) holding an empty `communication_logs` table.
      - **Isolation:** the shared `jobs_validation` suite (`tests/integration-mysql/`) keeps its original setup and collects only its two original test files.
      - **Status:** no such server has been created, so the test has **not** been run against a real database.
    - **Not verified in a container or on a real database:** an email mid-send at shutdown, the 8 s grace timeout, hand-back and fencing.
  - **Signals:** SIGTERM and SIGINT are handled in both continuous and `--once` mode, by the same shutdown handler the jobs worker uses.
  - **First signal:**
    - The worker claims nothing more and wakes at once from the poll interval.
    - An email already being sent is allowed to finish (8 s grace); no further email is started.
    - Emails the pass had claimed but not started go back to pending with their attempt count restored.
    - The database connection is closed, then the worker exits **0**. If the grace runs out mid-send it exits **1**.
  - **Second signal:** exits **1** at once, with no hand-back and no disconnect.
  - **Stop timeout:** give it at least 10 s. Compose sets `stop_grace_period: 15s` on the `outbox` service.
  - **Ownership:** every status write after a claim is checked against that claim's lease, so a worker whose lease was taken over changes nothing.
  - **Lease:** a pass starts no new email after 2.5 minutes (half the **5-minute lease**) and hands the rest back.
  - **Delivery is at-least-once, not exactly-once.** A message can be sent twice:
    - if the provider accepts it but recording the result fails, or the worker is killed first (second signal, grace exceeded, crash);
    - or if one send outlasts the rest of its lease and another worker reclaims the row. Fencing stops the stale write, not the second send.
  - **Clocks:** each process compares leases with its own clock, so clock drift between hosts weakens the lease guarantee.
  - **Not yet tested for real:** the current providers make no network calls, so a real provider's timeouts and duplicate handling are untested. A signal that arrives while startup is still checking a slow database is not acted on until that check ends; nothing is claimed by then.

## First administrator

Do this once, on a new database after migrations. The seed is for development only and must not be run in production.

```sh
docker run --rm -it --env-file /secure/path/app.env accredian-assessment-worker:<version> \
  dist/scripts/create-admin.mjs --email ops@example.org --name "Operations Admin"
```

To be prompted for the email and name instead, leave both flags out. That needs `-it`. In any non-interactive run (CI, a scheduled job), always pass both flags; prompting without a terminal wasn't tested.

```sh
docker run --rm -it --env-file /secure/path/app.env accredian-assessment-worker:<version> dist/scripts/create-admin.mjs
```

It creates an ADMIN account with no password and prints a one-time link, valid for 72 hours, built on `APP_URL`. The administrator uses it to set their own password. Since no email is sent, deliver the link yourself. Further staff accounts are created in the app (Users & Roles).

- **The link is a credential and is printed to stdout.** Run the command from an operator terminal, not as a job whose output goes to central logging. If it was logged, issue a new link from the app once the administrator has signed in, or treat that log as secret.
- **Order:** run it after migrations, and with the same environment as the web containers, so the link points at the real `APP_URL`.
- **Exit codes:** an existing email is refused ("An account with this email already exists.", exit 1), as is invalid input. Configuration and database errors exit 1 before anything is written.
- **Not tested end to end.** Startup and every failure path were tested in the image. Real account creation and signing in through the link were not run against a container database.

## Health and readiness

| Endpoint | Meaning | Healthy | Unhealthy |
|---|---|---|---|
| `GET /api/health/live` | Liveness: the web process answers. No dependency is checked, so a database outage doesn't restart healthy containers. | `200 {"status":"ok"}` | no answer |
| `GET /api/health/ready` | Readiness: the database answers a query within 3 s. | `200 {"status":"ready"}` | `503 {"status":"not_ready","checks":{"database":"unavailable"\|"timeout"}}` |

- **What responses contain:** never connection details, error text or versions, and they are never cached.
- **Where the details go:** the reason for a failure is logged server-side as the error class name only.
- **Built-in check:** the web image's `HEALTHCHECK` uses liveness. Point your load balancer's readiness or startup probe at `/api/health/ready`.
- **Scope:** these endpoints say nothing about the worker. See its log and exit-code signals above.

```sh
curl -fsS http://HOST:3000/api/health/live
curl -fsS http://HOST:3000/api/health/ready
```

## Local Compose verification

`docker/compose.mysql.yml` runs the production images against a disposable MySQL 8.4 on your machine. It is a **verification environment, not a production specification**:
- local storage;
- in-memory Redis (one web container);
- placeholder `APP_URL`;
- no TLS.

It uses its own project name (`aap-docker-verify`), MySQL container, and named volumes. It touches no other database or container.

```sh
cp docker/compose.env.example docker/.env.compose.local   # ignored by git; replace every value
C="docker compose -f docker/compose.mysql.yml --env-file docker/.env.compose.local"
$C build web worker migrate
$C up -d --wait mysql
$C run --rm migrate                                      # schema; only when you run it
$C up -d --wait web worker
curl -fsS http://127.0.0.1:3100/api/health/ready
$C logs -f worker                                        # a sweep every 30 s
$C run --rm worker dist/scripts/create-admin.mjs --email you@example.org --name "Local Admin"
$C down        # stop (keeps data);   $C down -v   deletes the disposable database
```

`APP_URL` must be `https://` and not localhost, as production validation requires. Locally it's only a placeholder, so links it builds (such as the admin invite) point at it. Replace the host with `http://127.0.0.1:3100` when you open them locally. Secure cookies need https, so signing in over plain http may not work.

## Persistent storage and GCS

Uploaded answer files, question materials and proctoring evidence are stored through `STORAGE_DRIVER`.

- **`gcs` (production):**
  - Two buckets: `GCS_BUCKET` and a separate `GCS_EVIDENCE_BUCKET`.
  - The runtime service account needs object read and write on both, plus `iam.serviceAccounts.signBlob` on itself for signed URLs.
  - Use `GCS_AUTH_MODE=adc` with the platform identity (Cloud Run / GKE Workload Identity).
  - Set bucket CORS for `APP_URL` if you use `UPLOAD_MODE=direct`.
  - Retention, lifecycle and backup policies are DevOps decisions.
- **`supabase`:** private Supabase Storage buckets, reached server-side with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.
  - **Key:** the service-role key is a long-lived static secret that bypasses Storage policies. Keep it in the secret store, and never give it to anything browser-facing.
  - **Buckets:** files go to `SUPABASE_STORAGE_BUCKET` (default `assessment-files`), and evidence to `SUPABASE_EVIDENCE_BUCKET` if set, otherwise the same bucket.
  - **Serving:** files are served through the app, except proctoring evidence, which is shown through short-lived signed URLs created after authorization.
  - **Uploads:** `UPLOAD_MODE=direct` is **not** available with Supabase; it needs `gcs`.
  - **Multi-instance:** works, since the buckets are shared.
  - **Verification:** fake-HTTP unit tests only. No real Supabase project was used for this package, and the driver isn't covered by the container validation.
- **`local`:** files live in `/app/storage` inside the container. Mount a persistent volume there, or files are lost when the container is replaced. This works only with a single web instance, because files aren't shared between containers. Not recommended for production.
  - **Permissions:** the containers run as uid 1000 / gid 1000 (`node`), so the mounted directory must be writable by uid 1000.
  - **Docker named volumes:** a new, empty named volume takes the image's ownership of `/app/storage` (already `node`), as in the Compose file.
  - **Bind mounts and platform volumes:** set the ownership yourself, for example `chown -R 1000:1000 <dir>`, or use the platform's fsGroup / uid setting.
  - **Untested:** a non-writable mount was not tested; expect uploads to fail.
- **Read-only root filesystem: not tested.** No image was run with `--read-only`, so this isn't a supported configuration yet. If your platform requires it, test it in staging first. At least these paths may need to be writable:
  - `/app/storage` with the `local` driver;
  - `/tmp`;
  - anything Next.js writes under `/app/.next` at runtime (unverified).
- **Worker:** it validates the same storage settings at startup, so give it the same values and the same storage access as web. Its bundle includes the storage drivers, because shared services import them. Whether the jobs or outbox workers read or write files at runtime **was not verified**, so don't rely on the worker needing no storage access.

## Redis

- **Several web instances:** `REDIS_DRIVER=upstash` is required. It carries:
  - rate limiting and login throttling;
  - live presence;
  - realtime events (proctor dashboards, learner notifications) across instances.

  With `memory` each instance keeps its own counters and events, so limits become per-instance and live updates are lost between instances.
- **A single web instance:** `memory` works but loses state on restart.
- **The worker:** set the same Upstash settings, so its "attempt auto-submitted" events reach proctor dashboards live. Without them, dashboards show the change at their next refresh or poll.
- **Provider:** the application supports **Upstash Redis (REST API) only**. A plain Redis or Memorystore endpoint needs application work.

## What still needs DevOps or vendor decisions

| Item | Owner | Status |
|---|---|---|
| MySQL 8.4 server (Cloud SQL), users, network, backups, `max_connections` | DevOps | Not provisioned by this package |
| Upstash Redis instance and token | DevOps | Required for more than one web instance |
| GCS buckets, IAM, signing permission, CORS, lifecycle | DevOps | Not provisioned |
| DNS, TLS certificate, load balancer, `TRUST_PROXY` | DevOps | Not provisioned |
| Secret storage and rotation (`DATABASE_URL`, `EXAM_OPTION_TOKEN_SECRET`, Upstash token, …) | DevOps | Not provisioned |
| Log collection and alerting (web 5xx, readiness, worker sweep heartbeat, restarts) | DevOps | Not provisioned |
| Email delivery: choose a provider, then integrate it | Vendor decision, then **application development** | Not integrated: emails are recorded, not sent |
| Malware scanning of uploads: choose a scanner, then integrate it | Vendor decision, then **application development** | Not integrated: uploads are marked not scanned |
| Non-Upstash Redis (e.g. Memorystore) | **Application development** | Not supported |
| Cleanup of finished job rows (about 2,880 per day) | **Application development** | No purge job yet |
| TLS on the application's MySQL connection | **Application development**, if DevOps requires it | Not configurable: use a private network path or the Cloud SQL Auth Proxy |
| Client IP from `X-Forwarded-For` (first entry trusted) | DevOps proxy configuration, or **application development** | The proxy must overwrite the header |
| Graceful SIGTERM handling in the outbox worker | **Application development**, then a worker rebuild | Implemented in source and unit-tested with a mocked database; not in the current worker image. Idle `docker stop` (exit 0) verified on a verification-only derived image. MySQL integration test written (`tests/integration-mysql-outbox/`) but not run. Not verified against a real database or with an email mid-send |
| Staging deployment and end-to-end checks in staging | DevOps, with the **application team** | Not done. No staging or production system was used for this package |
| Load testing | **Application team** with DevOps | Not run as part of this Docker validation |
| Recovery from a failed migration (`migrate resolve`) | **Application development** with DevOps | Not exposed by the migrate image; restore the pre-migration backup |
