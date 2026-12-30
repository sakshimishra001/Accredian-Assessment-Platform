# Staging handover (for the dev / DevOps team)

**Purpose:** everything needed to stand up and prove a **staging** environment for the Accredian Assessment Platform. Production is out of scope here (see [P0-PRODUCTION-HANDOVER.md](P0-PRODUCTION-HANDOVER.md) and the go-live checklist).

**Code status (28 Dec 2026):** branch `chore/gate-a-readiness` → pull request into `main`. CI is green: typecheck, lint, 1,495 unit tests, build, MySQL 8.4 integration 720/720 (including 50/80/100/200-learner bursts), outbox lease suite. No known code defect blocks staging.

Reference docs (read in this order):
1. This file: the checklist.
2. [`docs/deployment/DOCKER.md`](../deployment/DOCKER.md): images, every runtime setting, release order, health endpoints.
3. [`docs/operations/MONITORING-AND-ALERTS.md`](../operations/MONITORING-AND-ALERTS.md), [`BACKUP-AND-RESTORE.md`](../operations/BACKUP-AND-RESTORE.md), [`EXAM-DAY-RUNBOOK.md`](../operations/EXAM-DAY-RUNBOOK.md).
4. [`P0-PRODUCTION-HANDOVER.md`](P0-PRODUCTION-HANDOVER.md): what each fix changed and why.

---

## 0. Before you start

| # | Item | Owner | If not ready yet (staging only) |
|---|---|---|---|
| 0.1 | PR reviewed and merged into `main`; tag `v1.0.0-rc1` | Dev lead | Do not deploy an unmerged branch |
| 0.2 | Upstash vendor approval | Leadership / IT | `REDIS_DRIVER=memory` **and** Cloud Run max instances = 1 |
| 0.3 | Google Workspace SMTP relay account (sender address, app password) | IT | `EMAIL_PROVIDER=outbox` + `DEPLOYMENT_STAGE=staging` (no email is sent; deliver admin links by hand) |
| 0.4 | ClamAV (clamd) service reachable on a private address | DevOps | `MALWARE_SCANNER=none` + `DEPLOYMENT_STAGE=staging` (uploads unscanned) |
| 0.5 | Staging domain (or the `run.app` URL) over https | DevOps | `run.app` URL is fine |

Fallbacks only work with `DEPLOYMENT_STAGE=staging`; a production build refuses `outbox` and `none` otherwise. Replace each fallback with the real service before the staging sign-off in section 5.

## 1. Google Cloud resources (separate staging project, region `asia-south1`)

| Resource | Requirement |
|---|---|
| Artifact Registry | Docker repository for the three images |
| Cloud SQL | MySQL **8.4**, single zone is fine; automated backups + point-in-time recovery; flags `default_time_zone=+00:00`, strict `sql_mode`; database collation `utf8mb4_0900_as_ci` ([SCHEMA_MAPPING.md](../implementation/mysql/SCHEMA_MAPPING.md)). Two users: **runtime** (DML) and **migration** (DDL) |
| Cloud SQL Auth Proxy | Sidecar on web, worker, outbox and ops-check (app connects to `127.0.0.1:3306`, `MYSQL_TLS=off`) |
| Cloud Run service `web` | web image; min 1, max 3 instances (max 1 if `REDIS_DRIVER=memory`); readiness/startup probe `GET /api/health/ready`; liveness `/api/health/live` |
| Cloud Run `worker` | worker image, default command (job worker); always on, 1 instance, stop timeout ≥ 10 s |
| Cloud Run `outbox` | worker image, command `dist/scripts/outbox-worker.mjs`; always on, 1 instance (needed when `EMAIL_PROVIDER=smtp`) |
| Cloud Run Job `ops-check` + Cloud Scheduler | every 5 min; command in MONITORING-AND-ALERTS.md |
| Cloud Run Job `migrate` | migrate image with `MYSQL_DIRECT_URL` (migration user) |
| GCS buckets | files bucket (versioning on) and a **separate** evidence bucket (lifecycle: delete after 3 days as a backstop); CORS for direct uploads from the staging origin; service account may sign URLs |
| Upstash Redis | Mumbai region (if approved) |
| ClamAV | clamd on a private address, port 3310, about 2 GB RAM |
| Secret Manager | DB passwords, `SMTP_PASSWORD`, `UPSTASH_REDIS_REST_TOKEN`, `EXAM_OPTION_TOKEN_SECRET`, `UPLOAD_TICKET_SECRET` |
| Monitoring | uptime check on `/api/health/ready`, Error Reporting notifications, log-based alerts (MONITORING-AND-ALERTS.md) |

## 2. Settings (same values on web, worker, outbox and ops-check)

Full reference: DOCKER.md, "Runtime environment". Never put secret values in the repository or in build logs.

| Setting | Staging value |
|---|---|
| `NODE_ENV` | `production` (set by the images) |
| `DEPLOYMENT_STAGE` | `staging` |
| `DATABASE_URL` (secret) | `mysql://<runtime user>:<password>@127.0.0.1:3306/<db name>` (name must not contain "test") |
| `MYSQL_TLS` | `off` (Auth Proxy encrypts); see known issue K1 |
| `APP_URL` | `https://<staging host>` |
| `TRUST_PROXY` / `TRUST_PROXY_HOPS` | `true` / `1` (confirm with check 5.3) |
| `STORAGE_DRIVER`, `GCS_BUCKET`, `GCS_EVIDENCE_BUCKET`, `GCS_PROJECT_ID`, `GCS_AUTH_MODE` | `gcs`, files bucket, evidence bucket, project id, `adc` |
| `UPLOAD_MODE`, `UPLOAD_TICKET_SECRET` | `direct`, 32+ random bytes (needed for 50 MB uploads) |
| `REDIS_DRIVER`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `REDIS_KEY_PREFIX` | `upstash`, URL, token, `aap:staging` (**`REDIS_DRIVER` is required on every service**) |
| `EMAIL_PROVIDER`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | `smtp`, `smtp-relay.gmail.com`, `587`, user, app password, sender address |
| `MALWARE_SCANNER`, `CLAMD_HOST`, `CLAMD_PORT` | `clamav`, private host, `3310` |
| `EXAM_OPTION_TOKEN_SECRET` | 32+ random bytes, identical on all services |
| `EVIDENCE_RETENTION_HOURS` | `1` during check 5.7, then `24` |
| `MYSQL_DIRECT_URL` (migrate job only, secret) | migration user URL |

A missing or unsafe setting makes the container exit 1 with a one-line reason: read the first log line.

## 3. Build

From the tagged commit, with Cloud Build (`cloudbuild.yaml` builds `web`, `worker` and `migrate` with one tag):

```sh
gcloud builds submit --config cloudbuild.yaml --project <staging-project> \
  --substitutions _AR_LOCATION=asia-south1,_AR_REPOSITORY=<repo>,_IMAGE_TAG=v1.0.0-rc1
```

Always deploy web and worker from the **same tag** (the worker contains SMTP delivery, snapshot deletion and ops-check).

## 4. First deploy (outside any exam window)

1. On-demand Cloud SQL backup.
2. Run the `migrate` job; it must end with all migrations applied (includes `20261228120000_proctoring_consents`).
3. Deploy `worker`, then `outbox`; check their first log lines (`worker.started`, `polling every 30s`).
4. Deploy `web`; `/api/health/ready` must return `200 {"status":"ready"}`.
5. Create the first administrator (DOCKER.md, "First administrator") from an operator terminal; the one-time link is printed, so don't run it as a logged job.
6. Create the `ops-check` job + scheduler and the alert policies.

## 5. Staging verification (sign-off checklist)

Record the result, date and who ran it for each line. Staging is accepted when all pass.

| # | Check | How | Pass |
|---|---|---|---|
| 5.1 | Smoke | Admin creates course, batch, paper, assessment; learner signs in, takes and submits; results shown | No errors |
| 5.2 | Load | [`loadtest/README.md`](../../loadtest/README.md): seed, then k6 (`loadtest/k6/main.js`) with `USERS=200`, `PROFILE=full`; then `npm run loadtest:verify`. The seed creates 200 learners. Run it with an admin terminal against staging only | 0 failures, p95 < 3 s, verify clean |
| 5.3 | Client IP | Wrong passwords from one machine; read `audit_logs` IP | Your real IP, not a forged `X-Forwarded-For` |
| 5.4 | Shared state | 2+ web instances; account lockout and proctor live view across instances | Shared |
| 5.5 | Email | Credentials and password-reset emails to Gmail and Outlook | Inbox; SPF/DKIM/DMARC pass |
| 5.6 | Virus scan | Upload the EICAR test file; then stop clamd and upload | Refused and audited; then "try again" (503) |
| 5.7 | Privacy | Proctored exam: without consent refused, with consent recorded; `EVIDENCE_RETENTION_HOURS=1` | Snapshots deleted within about 75 min |
| 5.8 | Large upload | 50 MB answer file | Succeeds |
| 5.9 | **Database restart** | Restart Cloud SQL during light use, no manual login first | Web and worker recover by themselves (K1) |
| 5.10 | Worker down | Stop `worker` 10 min | ops-check exits 1, alert fires; restart recovers |
| 5.11 | Restore drill | BACKUP-AND-RESTORE.md, section 5 (PITR clone) | Usable within 1 h |
| 5.12 | Exam-day rehearsal | Network loss, refresh, deadline auto-submit; Chrome, Edge, Firefox, Safari | No lost answers |

## 6. Known issues and watch items

| # | Item | Action |
|---|---|---|
| K1 | MySQL 8.4 refuses a user's first **unencrypted** login after a server start until that user has logged in once over TLS (found by CI). Through the Auth Proxy this should not apply, but it is unproven. | Check 5.9. If the app can't reconnect after a restart: connect over private IP with `MYSQL_TLS=verify`, and tell the dev team. Don't change driver options without that test. |
| K2 | `TRUST_PROXY_HOPS=1` assumed for Cloud Run. | Check 5.3; if the logged IP is Google's, try `2`. |
| K3 | Privacy notice is marked **draft** (`PROCTORING_NOTICE_IS_DRAFT` in `src/lib/proctoring/privacy-notice.ts`). | Fine for staging. Legal approval needed before real learners. |
| K4 | Proctored attempts already running during a deploy have no consent record. | Deploy outside exam windows. |
| K5 | `npm audit` reports 4 accepted findings (Prisma CLI tool chain, not the running app). CI fails on anything new. | Re-check at each release; Prisma 8 evaluation after the pilot. |
| K6 | Test-only workaround for a Vitest 5 bug in `tests/integration/global-setup.ts`. | Remove when Vitest fixes it. |

## 7. Escalation

| Role | Name |
|---|---|
| Dev lead (code, migrations) | _to fill_ |
| DevOps (GCP, deploys) | _to fill_ |
| On-call during staging tests | _to fill_ |
