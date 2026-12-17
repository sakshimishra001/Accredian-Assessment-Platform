# Accredian Assessment Platform — Architecture Design & Plan

Status: **approved — revision 3 (2026-11-26)**. Approved by the development team as the target architecture; this document is the authoritative architecture reference. Approval covers the target stack and the phased migration strategy. Items still marked **[A]** or listed in §9 are **not** decided by this approval and stay open until validated.

| Revision | Date | Change |
|---|---|---|
| 1 | — | Initial proposal |
| 2 | 2026-11-20 | Database switched to **MySQL** to follow the company database standard |
| 3 | 2026-11-26 | Marked approved. Adds Node.js 24.x. Records MySQL 8.4 as the final database and PostgreSQL as the intermediate baseline. Records the application-owned jobs table and Redis pub/sub as approved directions. Adds the MySQL compatibility gate (§8). Extends the open questions (§9). Documents that conflict with this design are marked superseded (§10) |

Based on committed `main` (`eedafa7`). Evidence = `path:line` in that commit. **[A]** = assumption not verified in code or docs.

## 1. Summary

One Next.js 16 codebase keeps serving all pages and APIs from Vercel Pro (functions pinned to `bom1`). The same codebase also runs as a **background worker on Cloud Run (asia-south1)**, executing durable jobs from an **application-owned job table in MySQL**. All persistent data moves from Supabase to **Cloud SQL for MySQL 8.4 with PITR** and a **private GCS bucket**, both in asia-south1; Prisma 7 stays. **Upstash Redis (Mumbai)** carries only short-lived shared state. Targets: **200 concurrent learners** first, then 500 and 1,000, with multi-institution support later. Each step counts as reached only when a load test passes. The database engine changes **after** the platform has a passing PostgreSQL baseline, so engine effects can be measured on their own (§7).

**Approved target stack (revision 3):**

| Layer | Approved choice |
|---|---|
| Database (final) | **MySQL 8.4 on Cloud SQL** (asia-south1, HA, PITR) |
| Database (interim) | **PostgreSQL** — the existing application baseline, kept only until MySQL compatibility is demonstrated and the migration is complete (§7, §8) |
| ORM and connectivity | Prisma 7 + a MySQL driver adapter + Cloud SQL Node.js connector + IAM database authentication via Vercel OIDC → Workload Identity Federation (adapter and connector compatibility: §9 #11) |
| Durable jobs | Application-owned `jobs` table (approved direction, §4) |
| Worker | Cloud Run, same codebase and image (form: §9 #12) |
| Shared state | Upstash Redis; **pub/sub** for cross-instance SSE fan-out (approved direction, §5) |
| Object storage | Google Cloud Storage, private bucket(s) |
| Web | Vercel Pro, functions pinned to `bom1` |
| Runtime | **Node.js 24.x** for the web app and the worker (Vercel project setting, `engines`, worker image) |

**Migration principles:**
1. **PostgreSQL is an intermediate baseline, not the destination.** Reliability work (§8 Phases 1–2) runs on it first, so its results can be compared with MySQL later.
2. **New components avoid unnecessary PostgreSQL-specific dependencies.** Examples: no PostgreSQL-only queue libraries (graphile-worker, pg-boss), no new array columns, no new PostgreSQL-only SQL in new code. Where engine-specific SQL is unavoidable, it is isolated behind a small module with a MySQL equivalent identified.
3. **MySQL compatibility is demonstrated before the application migrates** (§8 Phase 3a gate).
4. **No production or cloud changes without separate approval.** This document approves the design, not the provisioning or the cut-over.

## 2. Current architecture: what limits scale

| Limit | Evidence (committed `main`) | Effect with many instances / learners |
|---|---|---|
| Live event bus is in memory per process | `src/server/realtime/bus.ts:9-11,33,77-78` | Events published on one instance never reach SSE clients on another |
| Presence is in memory with a per-process sweeper | `src/server/realtime/presence.ts:14,66-67,93` | Proctors see wrong online/offline status |
| Login throttle and audit de-duplication are in memory | `src/server/security/login-throttle.ts:20`, `rate-limit.ts:29`, `recent.ts:10` | Lockouts reset and split across instances |
| No pool settings; driver default pool per instance | `src/server/db.ts:7` | Each serverless instance opens its own pool, so connection counts multiply |
| Several sequential queries inside one transaction, under a row lock | `attempts.ts:171` (`lockInProgress`); per-answer `findUnique` + `upsert` (`attempts.ts:866-884`); the clock poll takes the row lock every 15 s (`attempts.ts:583-585`, `exam-screen.tsx:47`) | Round-trip latency adds up while locks are held; transactions run long |
| Exam writes go through queued Server Actions | `exam-screen.tsx:174,247,285,348` | One slow call delays save and submit for that learner |
| Jobs run lazily, inside user requests | `syncTimeBasedStatuses` (`assessments.ts:63`) runs on learner and proctor reads (`attempts.ts:481,749`, `proctor-monitoring.ts:49`); `closeExpiredAttempts` loops one transaction per attempt (`attempts.ts:194-200`); email delivers via `after()` (`email/outbox.ts:132-138`) or a manually run poller (`scripts/outbox-worker.ts:6-14`) | Status changes and auto-submits wait for page views; large catch-ups block requests |
| Uploads are buffered in the function | `src/server/files/http.ts:92-108`; limits 50 MB answers / 25 MB materials (`src/lib/files/types.ts:52,64`) | Exceeds Vercel's 4.5 MB request-body limit [A: platform limit, per Vercel docs] |
| Long-lived SSE runs on functions | `maxDuration = 300` (`api/proctor/assessments/[id]/stream/route.ts:21`); 270 s lifetime (`src/server/realtime/sse.ts:28`) | Each open stream occupies a function invocation |
| Region | No region pin in the repo (`next.config.ts`, no `vercel.json`); production DB region not visible in code [A] | Possible cross-region round trip on every query |
| Tied to Supabase and PostgreSQL | Storage: `storage/index.ts:6,118-124`, `env.ts:32-48`, `proxy.ts:30`. Database: `@prisma/adapter-pg` (`db.ts:2,7`), `provider = "postgresql"` (`schema.prisma:13`) | Must be replaced to reach the target stack |

## 3. MySQL port: what changes in the code

| Item | Today (PostgreSQL) | Port to MySQL 8.4 |
|---|---|---|
| Driver | `@prisma/adapter-pg` + `pg` (`db.ts:2,7`) | Prisma MariaDB/MySQL driver adapter + Cloud SQL Node.js connector [A: Prisma 7 adapter supports MySQL 8.4 and the connector's stream; spike] |
| List columns | `allowedFileTypes String[]` (`schema.prisma:663`), `selectedOptionIds String[]` (`:798`) | `Json`. Update every reader and writer: answer validation, saving, scoring, results, reports, analytics |
| Text sizes | Unbounded `text` | Prisma maps `String` to `VARCHAR(191)` on MySQL. Every long field (question text, passages, guidance, answers up to 20,000 characters, snapshots, reasons, metadata) needs `@db.Text`/`@db.MediumText`; short keys stay `VARCHAR` |
| Case-insensitive search | `mode: "insensitive"`, 12 uses | Remove. Rely on the column collation (decision §9) |
| Raw SQL (4 statements) | Outbox claim `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED) RETURNING` (`email/outbox.ts:62-72`); pause credit with `make_interval` (`assessments.ts:51-53`); bulk terminate with `RETURNING` (`attempt-termination.ts:102-106`); learner passwords `UPDATE … FROM (VALUES …)` (`learner-passwords.ts:60-63`) | Outbox: `SELECT … FOR UPDATE SKIP LOCKED` then `UPDATE … WHERE id IN (…)` in one transaction. Pause: `DATE_ADD(…, INTERVAL ? SECOND)`. Terminate: select ids `FOR UPDATE`, then update. Passwords: `UPDATE users JOIN (VALUES ROW(…)…)` or a `CASE` update, in chunks |
| Enums, `Json`, `Decimal(7,2)` | Native types | Supported by Prisma on MySQL; check enum alteration cost in migrations |
| Migrations | 26 PostgreSQL migrations | New MySQL baseline migration; old history archived |
| Timestamps | `TIMESTAMP(3)` (UTC from Prisma) | `DATETIME(3)`; instance and session `time_zone = '+00:00'` |
| Concurrency | Designed and tested on PostgreSQL READ COMMITTED: attempt row lock (`attempts.ts:171`), candidate lock on start, idempotent submit | InnoDB defaults to REPEATABLE READ with gap/next-key locks. Pin the isolation level per transaction (READ COMMITTED recommended [A]). Add deadlock retry (MySQL error 1213) around exam transactions. Re-test every exam write path under load |
| Row-level security | Available (not yet used) | **Not available.** Tenant isolation is app-enforced only (§6) |

## 4. Target architecture

```mermaid
flowchart LR
  B[Browsers] --> V
  subgraph V["Vercel Pro · bom1 — Next.js (web role)"]
    P[Pages / Server Actions]
    X[Exam API routes]
    S[SSE routes]
  end
  subgraph G["GCP · asia-south1"]
    W["Cloud Run — worker role<br/>(same image, job runner)"]
    DB[("Cloud SQL MySQL 8.4<br/>HA · PITR (binary logs)")]
    GCS[("GCS private bucket")]
  end
  R[("Upstash Redis · Mumbai")]
  V -- "Cloud SQL Node connector, IAM DB auth<br/>(token via Vercel OIDC → WIF)" --> DB
  V -- "signed URL issuance (WIF)" --> GCS
  B -. "signed PUT / GET" .-> GCS
  V <--> R
  W -- "private IP / connector" --> DB
  W --> GCS
  W --> R
  V -- "INSERT into jobs table in same transaction" --> DB
```

| Component | Runs on | Responsibility | Scales how |
|---|---|---|---|
| Runtime | Node.js 24.x (web and worker) | One supported Node major for every role | Upgraded deliberately, never floating |
| Web role (Next.js) | Vercel Pro, `bom1` | Pages, Server Actions, exam API, SSE, signed-URL issuance | Vercel autoscaling; small per-instance pool |
| Worker role | Cloud Run, same repo and image (service with min 1 instance, or worker pool: open, §9 #12) | Jobs and cron: deadline sweeps, status transitions, email outbox, reminders, report exports, retention, upload finalisation and malware scan | Raise the instance count and the worker concurrency setting |
| Job queue | Application-owned `jobs` table — **approved direction**; not yet implemented. Final home: Cloud SQL MySQL. While PostgreSQL is the baseline, the runner is built to be engine-portable (§9 #13) | Durable jobs with retries, backoff, leases and cron schedules; enqueued in the business transaction; claimed with `FOR UPDATE SKIP LOCKED` | Add worker instances; index on (status, run_at) |
| Database | Cloud SQL MySQL 8.4, HA, PITR | System of record | Bigger tier vertically; read replica for reporting at about 1,000 learners [A] |
| Object storage | GCS private bucket, new `gcs` driver | Files, materials, evidence, exported reports | Managed |
| Shared state | Upstash Redis | Rate limits, presence (TTL keys), pub/sub for SSE fan-out, exam-content cache | Managed; plan sized by measured command count |

**Why a MySQL job table rather than graphile-worker, pg-boss or BullMQ.** graphile-worker and pg-boss are PostgreSQL-only. BullMQ (Redis) cannot enqueue inside the database transaction, so a submit could commit while its follow-up job is lost. It would also make Redis hold durable work, which this design rules out. The codebase already runs this pattern for email (`email/outbox.ts:13,62-72`: lease, retry, backoff, SKIP LOCKED). Generalising it into a small job runner keeps "commit ⇒ job exists" without adding a component. Cost: about 3–5 days of runner code, which must be well tested.

**Status: approved direction (ADR-007).** Implementation details — table schema, lease and retry policy, cron mechanism, and how the claim statement is written so it runs on both PostgreSQL (baseline) and MySQL 8.4 (final) — are open (§9 #13) and are decided in the job-runner design, not here.

## 5. Key flows

| Flow | Target behaviour |
|---|---|
| **Exam start** | Vercel → one short transaction (candidate lock, attempt create, audit) → exam content served from Redis, keyed by `assessment:version`. On a cache miss it is loaded from the DB once. This replaces the per-request content load in `attempts.ts:479`. |
| **Autosave** | Moves from a Server Action to a plain `POST` route with a client timeout, retries and the existing per-answer `clientSeq` (`attempts.ts:866-884`). Answers are written in bulk: one read of stored `clientSeq` values, one insert for new answers, one update per changed answer. The clock becomes read-only: no row lock per poll. Transactions run READ COMMITTED with deadlock retry. |
| **Submit** | One transaction: lock the row, write final answers, set the status, write audit, `INSERT` the follow-up jobs (result materialisation, notification). Idempotent on retry, as today. |
| **Proctoring events** | Event written to MySQL → `PUBLISH tenant:assessment` on Redis → SSE routes on any instance forward it to proctors. Presence = Redis key with a TTL refreshed by the heartbeat. **Redis pub/sub is the approved direction (ADR-005).** Pub/sub keeps no history, so a reconnecting client always re-reads missed state from the database by last event ID; Redis is never the record. **[A]** Holding Upstash subscriptions inside serverless SSE (REST streaming subscription per channel; held-subscription billing undocumented) still needs a spike with agreed acceptance criteria (§9 #6). If the spike fails, the documented fallback is SSE routes reading a Redis stream on a short loop; adopting it would need a recorded decision. |
| **Evidence and uploads** | The browser asks Vercel for a signed upload URL (V4, about 5 min). It sends a `PUT` straight to GCS, then calls "finalise". The worker validates content (type check, size, malware scan) and attaches the file. Downloads use signed `GET` URLs valid for about 60 s, matching `proctoring-evidence.ts:36`. |
| **Moves to the worker** | Deadline sweep and auto-submit (replacing lazy `closeExpiredAttempts`); `syncTimeBasedStatuses`; outbox delivery (replacing `after()` and `scripts/outbox-worker.ts`); reminder emails; CSV/PDF exports to GCS; evidence retention; upload finalisation and scanning. |

## 6. Security boundaries

| Boundary | Design |
|---|---|
| Secrets | No GCP service-account keys anywhere. Vercel stores only non-secret IDs (WIF pool and provider, service-account email, instance name) plus the Upstash token. Cloud Run uses its attached service account. Secrets stay in Vercel env and GCP Secret Manager. |
| Vercel → GCP auth | Vercel OIDC token → Workload Identity Federation → impersonated service account(s), one for DB access and one for signing GCS URLs. Least-privilege IAM: `cloudsql.client` + `cloudsql.instanceUser`, and object-level access on one bucket. |
| Network paths | Vercel → Cloud SQL public IP via the **Cloud SQL Node.js connector** (TLS + IAM database authentication for MySQL [A: verify in the spike]), with no authorised IP ranges opened. Fallback: Vercel Static IPs added to authorised networks. Cloud Run → Cloud SQL via private IP. Browser → GCS only through signed URLs. |
| Database | Separate DB users for the web role, the worker and migrations (DDL only through CI). Bounded pools: Vercel instances × pool size + worker ≤ the tier's `max_connections` minus headroom [A: sized from load test]. |
| Storage | Uniform bucket-level access, public access prevention, no public objects. Keys stay server-generated (`storage/index.ts:38-44`). CSP image origin changes from Supabase to `storage.googleapis.com` (`src/proxy.ts:30`). |
| Rate limiting | Redis-backed implementation of the existing `RateLimitStore` interface (`security/rate-limit.ts:21`) for login, exam APIs and the signed-URL endpoint, plus Vercel Firewall rules at the edge. |
| Tenant isolation (later) | Shared schema with `org_id` on tenant-owned tables. MySQL has **no RLS**, so isolation is **application-enforced**: a Prisma client extension injects `org_id` into every query, `org_id` is passed explicitly in the 4 raw SQL statements, and an automated cross-tenant test suite runs in CI (every list/read/write returns 404 for another org). `org_id` is the leading column of tenant indexes. Storage keys, Redis keys, pub/sub topics and logs are prefixed with `org_id`. A database per tenant remains an option for premium customers. |

## 7. Migration: Supabase PostgreSQL → Cloud SQL MySQL, Supabase Storage → GCS

This is a **cross-engine** move, so `pg_dump`/restore cannot be used. A dedicated ETL carries the data.

1. **Build the target:** Terraform for Cloud SQL MySQL 8.4 (HA, PITR, UTC, chosen collation), GCS, WIF and the Cloud Run worker. Add a `gcs` driver behind `StorageProvider` (`storage/index.ts:18`) and the `"gcs"` value plus `GCS_*` settings to `env.ts:32`.
2. **Demonstrate compatibility first** (§8 Phase 3a), then **port the code** (§3) on a branch. Run the full unit and integration suites against MySQL in CI. The application does not migrate until the Phase 3a gate has passed.
3. **ETL script:**
   - Read from PostgreSQL with Prisma and write to MySQL in batches, in foreign-key order.
   - Convert arrays → JSON and timestamps → UTC `DATETIME(3)`; check text lengths fit.
   - Verify per table: row counts plus a checksum of the key columns, e.g. `attempt_responses` (attemptId, assessmentQuestionId, clientSeq, selectedOptionIds) and attempts (status, submittedAt, deadlineAt).
   - Re-score a sample of attempts on both engines and compare results (scores are computed, not stored).
4. **Storage:**
   - Copy objects to GCS with keys preserved, verifying checksums.
   - Set `storageDriver = 'gcs'` in `stored_files` and `proctoring_evidence` (`schema.prisma:850,1073`). Reads fail on a driver mismatch (`storage/index.ts:193-205`).
5. **Rehearse twice on staging:** ETL, verification, the 200-learner load test on MySQL, and a comparison with the PostgreSQL baseline (Phase 3b exit).
6. **Cut-over**, in a window with no assessment ACTIVE or PAUSED and no IN_PROGRESS attempts:
   - read-only maintenance;
   - final ETL and delta object copy;
   - driver rewrite and verification;
   - switch Vercel env, deploy the MySQL build, smoke-test, reopen.
7. **Rollback:** Supabase stays untouched, and the PostgreSQL build stays deployable, for 14 days [A: period to decide]. Rolling back means redeploying the PostgreSQL build with the old env vars. Writes made after cut-over need a reverse ETL, so rollback without data loss is only possible before the first exam on MySQL.
8. **Remove:**
   - `@supabase/storage-js`, `SupabaseStorage` and the `"supabase"` driver value;
   - `SUPABASE_*` variables (`env.ts:36-50`) and the CSP rule;
   - `@prisma/adapter-pg`, `pg` and the PostgreSQL migrations folder (archived);
   - then delete the Supabase project after the rollback window.

## 8. Phased plan

| Phase | Scope | Effort (engineer-days, [A]) | Exit criterion (load test on staging) |
|---|---|---|---|
| 0 Spikes | WIF from Vercel; Cloud SQL connector + Prisma MySQL adapter + IAM auth; MySQL job runner prototype; Upstash pub/sub in SSE | 6–9 | Each spike shows a working path, or the fallback is chosen |
| 1 Reliability on current DB | Exam routes, bulk writes, read-only clock, worker on Cloud Run (against the PostgreSQL baseline first, with an engine-portable job runner — §9 #13), `gcs` driver + signed uploads, observability. Node.js 24.x pinned | 15–22 | **Baseline:** 200 learners on PostgreSQL — 0 lost acknowledged answers, autosave p95 < 800 ms, submit p95 < 2 s, 0 transaction timeouts, DB connections < 70% |
| 2 Shared state | Redis rate limits, presence, SSE fan-out, exam-content cache; incremental proctor dashboard | 10–15 | 200 learners across ≥3 web instances: events in < 5 s p95; throttle holds across instances |
| 3a MySQL compatibility gate | **No application migration.** On local MySQL 8.4 (Docker), then a staging Cloud SQL MySQL 8.4 instance once separately approved: Prisma 7 MySQL adapter + Cloud SQL connector + IAM auth; a draft MySQL schema (JSON lists, text sizing, collation); the 4 raw SQL rewrites; the job-runner claim statement; the exam locking pattern under READ COMMITTED with deadlock retry; representative integration tests | 5–8 [A] | Every compatibility check passes or has an approved workaround; written go/no-go for Phase 3b |
| 3b MySQL port | Schema/type changes, 4 raw SQL rewrites, collation and isolation settings, deadlock retry, job runner on MySQL, CI on MySQL, ETL + verification | 20–30 | Same 200-learner test on MySQL **matches the PostgreSQL baseline** (same integrity, p95 within +20%), 0 unhandled deadlocks, ETL rehearsals verified twice |
| 4 Cut-over & Supabase exit | Production ETL, storage copy, rollback window, dependency removal | 5–8 | Post-cut-over 200 run matches staging; counts and checksums match |
| 5 Scale | Tune pools and tiers; read replica for reports; partition high-volume event and audit tables; dedicated realtime option | 8–15 | 500, then 1,000 learners pass twice, including instance kill and worker restart |
| 6 Multi-institution | Org model, memberships, app-enforced scoping + cross-tenant tests, per-org settings and storage prefixes | 18–28 | Cross-tenant isolation tests 100%; a 3-tenant concurrent load test passes |

## 9. Open questions and decisions

Revision 3 approval does **not** close these. Each stays open until decided in writing, with evidence where it is technical.

| # | Question / decision |
|---|---|
| 1 | Collation: `utf8mb4_0900_ai_ci` (case- and accent-insensitive search and uniqueness) vs `_as_ci` vs binary collation for codes and keys. This affects uniqueness of email, course and batch codes. |
| 2 | Isolation level for exam transactions: READ COMMITTED (recommended [A]) vs default REPEATABLE READ. Decide from Phase 3 load results. |
| 3 | Connection pooling for serverless clients: Cloud SQL managed connection pooling (check that MySQL and the chosen edition support it [A]) vs ProxySQL on Cloud Run vs small per-instance pools only. |
| 4 | Cloud SQL MySQL edition, tier, HA and binary-log retention for PITR. Estimate cost with the GCP calculator for asia-south1. |
| 5 | **Decided (revision 3):** application-owned jobs table built on the existing outbox pattern (ADR-007). Implementation details remain open under #13. |
| 6 | Whether a long-lived Upstash subscription inside Vercel SSE is acceptable, or SSE moves to Cloud Run at 500+ learners. Pub/sub itself is the approved direction; this question is about **how** it is held. Needs spike acceptance criteria: delivery latency, held-subscription cost, behaviour at function lifetime limits. |
| 7 | Evidence and export retention periods (needs legal input) and GCS lifecycle rules. |
| 8 | Rollback window length, cut-over date, and whether a reverse ETL is built for post-cut-over rollback. |
| 9 | Costs to estimate: Vercel Pro usage (functions and SSE), Cloud SQL MySQL tier and HA, Cloud Run min instances, GCS storage and egress, Upstash plan. None are priced here. |
| 10 | Ownership of Terraform, WIF, the MySQL standard (versions, collation, backups) and the on-call rota for exam windows. |
| 11 | **Prisma MySQL driver adapter and the Cloud SQL connector.** Prisma 7's MySQL path uses a MariaDB-driver adapter, while the connector documents MySQL use through `mysql2`. Whether the chosen adapter accepts the connector's connection, with IAM authentication, is unverified [A]. First item of the Phase 0 / 3a spikes. |
| 12 | Cloud Run form for the worker: a service with min 1 instance vs a worker pool; and how scheduled jobs fire (in-process schedule vs Cloud Scheduler). |
| 13 | Job runner on two engines: how the claim and update statements run on PostgreSQL (baseline) and MySQL 8.4 (final) — one portable implementation vs a small engine-specific module. `FOR UPDATE SKIP LOCKED` exists on both; `UPDATE … RETURNING` does not exist on MySQL. |
| 14 | Cloud SQL IAM database authentication on MySQL: instance flag, IAM user naming for service accounts, and token refresh from Vercel through WIF (Phase 3A token findings were on PostgreSQL only) [A]. |
| 15 | Which environment hosts the PostgreSQL baseline load test (current hosting vs a temporary staging PostgreSQL). Any new cloud resource needs separate approval. |
| 16 | Submit grace window and late-answer handling at the deadline (product decision; affects both engines). |

## 10. Related and superseded documents

| Document | Status against this design |
|---|---|
| `docs/architecture-review/ARCHITECTURE_DECISION_RECORDS.md` | Aligned in revision 3 (ADR-001, -002, -004, -005 corrected; ADR-007 to ADR-010 added) |
| `docs/IMPLEMENTATION_STEPS.md` | Revision 3: roadmap for the PostgreSQL baseline → MySQL 8.4 migration |
| `docs/implementation/PHASE_1_AUDIT_AND_PLAN.md` | **Superseded** where it targets PostgreSQL 16 and graphile-worker (notice added) |
| `docs/implementation/phase-2/*` (forward-looking design set) | **Superseded** where it targets PostgreSQL 16, pg-boss, Redis Streams or Node ≥ 22 (notices added); engine-neutral content (WIF, GCS, retention, IAM principles) remains useful input |
| `docs/implementation/phase-3a/*` | **Historical feasibility evidence.** PostgreSQL-specific results do not establish MySQL compatibility (notices added) |
| `docs/implementation/phase-3b-1/*` | Staging plan written for PostgreSQL 16; **must not be used to provision** until revised for MySQL 8.4 under a separate approval |
| `docs/architecture-review/` other documents (Option A+ proposal set) | Earlier proposal (2026-11-19); superseded by this design for target-state decisions |
