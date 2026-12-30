# Implementation Roadmap: Scalable, Enterprise-Ready Assessment Platform (revision 3)

| | |
|---|---|
| **Date** | 2026-11-26 |
| **Supersedes** | Revision 2 of this file (2026-11-23), which retained PostgreSQL as the final database with graphile-worker/pg-boss. Revision 1 (62 steps, MySQL route) was replaced by revision 2 |
| **Aligned with** | [ARCHITECTURE_DESIGN.md](ARCHITECTURE_DESIGN.md) **revision 3 (approved)** and [ADR-001 to ADR-010](architecture-review/ARCHITECTURE_DECISION_RECORDS.md) |
| **Base** | Committed `main@eedafa7`, plus the uncommitted working tree where explicitly stated |
| **Nature** | Planning only. No code, schema, migration, environment, infrastructure or data changes. |

> **Approved direction (2026-11-26).**
> - **Final database:** MySQL 8.4 on Cloud SQL.
> - **Interim:** PostgreSQL remains the existing application baseline until MySQL compatibility is demonstrated (Stage 8A gate) and the migration is complete.
> - **New components** avoid unnecessary PostgreSQL-specific dependencies.
> - **No production or cloud change** happens without separate approval.
>
> The earlier conflict between this roadmap and ARCHITECTURE_DESIGN.md is resolved in favour of the approved design.

---

## 1. Evidence labels and baseline facts

| Label | Meaning |
|---|---|
| **[M]** | Measured: observed in logs or test runs |
| **[H]** | Reported by the team, not independently measured |
| **[V]** | Verified by reading committed code (`path:line`) |
| **[A]** | Assumption, to be confirmed |
| **[P]** | Proposal, needs approval |
| **[Est]** | Effort estimate in engineer-days. Not a commitment; it depends on decisions and baseline results. |

### Facts this plan starts from

| # | Fact | Label |
|---|---|---|
| F1 | Batch password reset failed in production with `P2028`: "timeout 5000 ms, 5190 ms passed" (Vercel log provided by the team; fixed in `eedafa7`) | [M] |
| F2 | 50-question import failed with `P2028` after the 60 s transaction limit (fixed in `2f9d1e8`) | [H] |
| F3 | A 22–24-learner test had 3–4 learners waiting 10–15 min to submit, unexpected automatic submits, and answers missing after refresh | [H] |
| F4 | Save, submit and clock go through Server Actions, which Next.js runs one at a time per browser | [V] `exam-screen.tsx:174,247,285,348`; Next docs `server-actions.md:28` |
| F5 | Event bus, presence and login throttle are in memory per process | [V] `realtime/bus.ts:33,77`, `realtime/presence.ts:66,93`, `security/login-throttle.ts:20` |
| F6 | No database pool settings (driver default of 10 per instance) | [V] `src/server/db.ts:7`, `node_modules/pg/lib/defaults.js:42` |
| F7 | Clock poll takes the attempt row lock; per-answer read + upsert inside the transaction | [V] `attempts.ts:583-585,866-884` |
| F8 | Status changes and auto-submit happen lazily on reads; email via `after()` plus a manually run poller | [V] `assessments.ts:63`, `attempts.ts:194-200`, `email/outbox.ts:132-138`, `scripts/outbox-worker.ts` |
| F9 | Uploads are buffered through functions; limits 50 MB answers / 25 MB materials, above the platform body limit | [V] `files/http.ts:92-108`, `lib/files/types.ts:52,64`; Vercel 4.5 MB limit [A, vendor docs] |
| F10 | Exam-correctness defects: randomisation stored but never applied; every "N" rule scored as best-N with no limit enforcement; "End now" doesn't stop FULL_DURATION attempts; pause and batch-extension races; evaluations editable after publication; scores not persisted | [V] `assessment-wizard.tsx:564-565` vs `attempts.ts:307,353`; `lib/scoring/result.ts:96`; `attempts.ts:60-73` + `assessments.ts:881`; `assessment-pause.ts:36`, `assessments.ts:51-54`, `attempt-extension.ts:137-140`; `evaluations.ts:116-178`; `results.ts:99-121` |
| F11 | No tenant concept: `User.email` globally unique, one role per user, admin queries unscoped, ADMIN can read any file | [V] `schema.prisma:32,38`; `files.ts:235-237` |
| F12 | No RLS in any migration; Supabase Data API exposure unknown | [V] `prisma/migrations/**`; exposure [A] |
| F13 | Local `.env` database is the Supabase pooler in ap-northeast-1 (Tokyo); no Vercel region pin in the repo | [V] repo / local config; production values [A] |
| F14 | Uncommitted persistence fix (route handlers, client sync, bulk writes) passed unit tests, typecheck, lint and build on 2026-11-19. `attempts.ts` has **changed on disk since**, and it has **never run on a real database**. | [M] for 2026-11-19 only; current state needs re-review |

## 2. Key architecture positions

### 2.1 Database engine: MySQL 8.4 final, PostgreSQL as the intermediate baseline [Decided — ADR-001]
**MySQL 8.4 on Cloud SQL is the final database** (company standard).

The application today depends on PostgreSQL features [V], and these are the port's known scope (ARCHITECTURE_DESIGN.md §3):
- arrays (`schema.prisma:663,798`);
- 30 native enums;
- 4 PostgreSQL-only raw SQL statements (`email/outbox.ts:62-72`, `assessments.ts:51-53`, `attempt-termination.ts:102-106`, `learner-passwords.ts:60-63`);
- 12 case-insensitive filters;
- a concurrency design built around PostgreSQL row locking under READ COMMITTED.

The order is fixed:
1. **Reliability and correctness work runs on the PostgreSQL baseline first** (Stages 1–7), and a **baseline load test** is recorded (Stage 10).
2. **MySQL compatibility is demonstrated before the application migrates** (Stage 8A gate: adapter and connector, schema mapping, raw SQL, locking, job runner).
3. **The port and data migration** follow, and are judged against the PostgreSQL baseline (Stages 8B–8D).
4. **New code avoids unnecessary PostgreSQL-specific dependencies** throughout: no PostgreSQL-only libraries, no new array columns, and engine-specific SQL isolated in small modules with a MySQL equivalent identified.

### 2.2 Database hosting: Cloud SQL for MySQL 8.4, asia-south1 [Decided — ADR-001, ADR-010]
- **Target:** Cloud SQL for MySQL 8.4, HA, PITR (binary logs), asia-south1.
- **Web connectivity:** Cloud SQL Node.js connector with IAM database authentication via Vercel OIDC → Workload Identity Federation. Fallback: Static IPs + authorised networks + TLS + password, which needs a recorded decision.
- **Worker connectivity:** private IP or the connector.

Still open (not decided here):
- edition, tier and binlog retention;
- collation;
- isolation level and deadlock retry;
- pooling;
- whether the Prisma MySQL adapter works through the connector (D-21).

The **current PostgreSQL hosting stays as is** for the baseline. Measuring its round trip from Vercel (Stage 2.2) remains useful for the baseline, but no longer decides the final hosting.

### 2.3 Worker first, API stays on Vercel [Decided — ADR-007, ADR-008]
A durable worker — the **application-owned jobs table** (ADR-007), executed by a worker on **Cloud Run** (ADR-008), with an engine-portable claim path so it runs on the PostgreSQL baseline and later on MySQL 8.4 — is built **before** and **independently of** any API move. The Next.js API stays on Vercel. Moving the API (in whole or in part, for example only the realtime streams) is considered only on measured evidence (step 11.6):

| Trigger (any one, from load tests or production metrics) | Threshold (D-19) |
|---|---|
| Vercel function limits reached (concurrency, duration, memory) in a passing-criteria test | Any occurrence on exam paths |
| SSE/realtime cost on Vercel exceeds the agreed budget at the target cohort | To be agreed |
| p95 latency on exam paths dominated by platform overhead (cold starts) after DB co-location | Over 30% of p95 |
| Private networking to the database becomes mandatory (for example if the connector path in ADR-010 fails validation) | Decision |
| Requests need longer than Vercel's maximum duration | Any |

### 2.4 Redis role [Decided — ADR-005]
The database (PostgreSQL during the baseline, MySQL 8.4 finally) stays the **only** system of record. **Upstash Redis** holds short-lived, rebuildable state only: rate limits, presence, caches, and **pub/sub for cross-instance SSE fan-out** (approved direction). Every Redis use has a defined fallback, so a Redis outage degrades features but never blocks an exam (Stage 6). How subscriptions are held inside serverless SSE is still a spike (Stage 6.4).

### 2.5 Runtime [Decided — ADR-009]
Node.js 24.x for the web app and the worker, pinned in `engines`, the Vercel project setting, the worker image and CI.

---

## 3. Priority, decisions and the stage map

**Priority:** **LB** launch blocker (any real institution) · **R200** required for 200 concurrent learners · **R1K** required for 500–1,000 · **ENT** enterprise / multi-institution expansion.

### Decisions
Rows marked **Decided** were settled by the approved architecture (ARCHITECTURE_DESIGN.md revision 3, ADRs). Everything else still needs approval.

| Id | Decision | Owner | Needed by |
|---|---|---|---|
| D-1 | **Decided:** MySQL 8.4 on Cloud SQL is the final database; PostgreSQL is the intermediate baseline (ADR-001) | — | — |
| D-2 | **Decided:** Cloud SQL for MySQL 8.4, asia-south1 (ADR-001, ADR-010). Still open: edition, tier, HA settings, binlog retention | Engineering | Step 8A.1 |
| D-3 | **Decided for the target:** asia-south1 / Vercel `bom1`. Still open: whether the PostgreSQL baseline is co-located with Vercel for Stage 2–10 measurements (config only, reversible) | Engineering + legal | Step 2.3 |
| D-4 | **Replaced.** The queue library choice is decided (application-owned jobs table, ADR-007). Still open: job-runner design — schema, leases, retry/backoff/dead-letter, cron, and the engine-portable claim statement | Engineering | Step 5.1 |
| D-5 | **Decided:** worker on Cloud Run (ADR-008). Still open: service with min 1 vs worker pool; scheduler mechanism | Engineering | Step 5.2 |
| D-6 | **Decided:** Upstash Redis, pub/sub for fan-out (ADR-005). Still open: database layout, eviction and fallback policy per use; spike acceptance criteria for held subscriptions | Engineering | Step 6.1 |
| D-7 | Section rules: meaning of ANY_N / EXACTLY_N / UP_TO_N / BEST_N, and whether limits are enforced at save or submit | Product | Step 4.2 |
| D-8 | "End now" behaviour for FULL_DURATION exams | Product | Step 4.3 |
| D-9 | Randomisation: per-learner question and/or option order; effect on review and analytics | Product | Step 4.1 |
| D-10 | Pause semantics for attempts that expired just before the pause | Product | Step 4.4 |
| D-11 | Result immutability: freeze at publish; who may re-publish; learner notification on change | Product | Step 4.6 |
| D-12 | Retention periods: evidence, answers, audit logs, exports | Legal + product | Step 7.4 |
| D-13 | Upload approach: direct-to-storage, or limits lowered to the platform maximum | Product + engineering | Step 7.1 |
| D-14 | **Decided:** Google Cloud Storage (ADR-004). Still open: bucket layout and the object-migration window | Engineering | Step 7.1 |
| D-15 | Load-test acceptance thresholds (§ Stage 10) | Engineering + product | Step 10.1 |
| D-16 | Tenancy model: shared schema + `org_id`, **application-enforced** isolation (MySQL has no RLS; ARCHITECTURE_DESIGN.md §6); global identity + memberships | Engineering + product | Step 12.1 |
| D-17 | Institution resolution: subdomain, custom domain, or explicit selection | Product | Step 12.1 |
| D-18 | RPO/RTO targets for exams (proposed: RPO ≤ 5 min, RTO ≤ 1 h) | Management | Step 9.1 |
| D-19 | Thresholds that trigger an API/realtime move (§2.3) | Engineering | Step 11.6 |
| D-20 | Whether to cache validated sessions in Redis (cuts DB load; needs revocation design) | Engineering + security | Step 6.5 |
| D-21 | Prisma 7 MySQL driver adapter and its compatibility with the Cloud SQL connector and IAM authentication (unverified) | Engineering | Step 8A.2 |
| D-22 | MySQL collation, transaction isolation level and deadlock-retry policy (ARCHITECTURE_DESIGN.md §9 #1–#2) | Engineering + data owner | Step 8A.3 |
| D-23 | Where the PostgreSQL baseline load test runs (current hosting vs a temporary staging PostgreSQL); any new resource needs separate approval | Engineering + project owner | Step 2.1 |
| D-24 | Submit grace window and late-answer handling at the deadline | Product | Step 3.2 |
| D-25 | Whether pilot go-live (Stage 10) happens on the PostgreSQL baseline before the MySQL cut-over, or only after it | Management + engineering | Stage 10 |
| D-26 | Rollback window after cut-over, and whether a reverse ETL is built (ARCHITECTURE_DESIGN.md §9 #8) | Engineering + management | Step 8C.1 |

### Stage map and parallel work
```mermaid
flowchart LR
  S0[0 Decisions & access] --> S1[1 Safety net]
  S1 --> S2[2 Diagnostic baseline]
  S2 --> S3[3 Answer persistence]
  S2 --> S4[4 Exam correctness]
  S1 --> S5[5 Durable worker · jobs table]
  S2 --> S6[6 Redis shared state · pub/sub]
  S2 --> S7[7 Files & uploads · GCS]
  S1 --> S8A[8A MySQL compatibility gate<br/>local first; no app migration]
  S3 & S4 & S5 & S6 & S7 --> S9[9 Operational readiness]
  S9 --> S10[10 PostgreSQL baseline validation @200]
  S10 & S8A --> S8B[8B MySQL port + CI on MySQL]
  S8B --> S8C[8C ETL rehearsals · MySQL @200 vs baseline]
  S8C --> S8D[8D Cut-over · Supabase exit]
  S8D --> S11[11 Scale 500–1,000]
  S8D --> S12[12 Multi-tenancy]
  S12 --> S13[13 Enterprise security & compliance]
```
- **Parallel work:** Stages 3–7 can run in parallel after Stage 2, given 2–3 engineers, all on the PostgreSQL baseline.
- **Stage 8A** (MySQL compatibility) starts early and runs locally on MySQL 8.4 in Docker. It changes nothing in the application, and its staging part needs separate approval.
- **The engine migration (8B–8D)** starts only after the PostgreSQL baseline has passed (Stage 10) **and** the 8A gate has passed. It is kept apart from correctness work (Stages 3–4).
- **Pilot go-live timing** relative to cut-over is D-25.

---

## Stage 0 — Decisions and access (no code) · ≈3–5 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 0.1 | Approve this roadmap and priorities (D-1 is decided: MySQL 8.4 final) | LB | — | Approval recorded; ARCHITECTURE_DESIGN.md, the ADRs and this roadmap aligned (done in revision 3); superseded documents carry notices | 0.5 |
| 0.2 | Product decisions D-7 to D-11 | LB | — | Written rules with worked examples (e.g. "any 5 of 8 with negative marking") | 1–2 |
| 0.3 | Confirm infrastructure facts: Vercel plan, region and Fluid compute; Supabase plan, region, pooler mode, PITR, Data API state; production env variable names | LB | — | Open questions closed in writing | 1 |
| 0.4 | Close Supabase Data API exposure (dashboard: disable the Data API, or deny `anon`/`authenticated`) | LB | 0.3 | Security Advisor shows no exposed tables; app unaffected | 0.5 |
| 0.5 | (Optional) Read-only analysis of the last test's data by a named operator | R200 | approval | Report: deadlines vs submit times, auto-submits, writes after submit | 1 |

## Stage 1 — Safety net · ≈8–12 days [Est]

| # | Step (one PR each) | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 1.1 | CI: lint, typecheck, unit tests on every PR | LB | — | PRs blocked on failure | 1 |
| 1.2 | CI: integration tests against a PostgreSQL service container (the baseline engine), including `tests/integration/*`. A MySQL 8.4 job is added in Stage 8B | LB | 1.1 | Integration suite runs green on `main` | 1–2 |
| 1.3 | Staging environment: separate DB and storage (same provider as production for now), separate secrets; previews never use production data | LB | 0.3 | Staging deploys from `main`; previews isolated | 2–3 |
| 1.4 | Error tracking and structured logs with request ID, attempt ID and no answer content; health endpoint; alerts on 5xx and latency | LB | 1.3 | Deliberate error alerts within 5 min | 2–3 |
| 1.5 | Exam-path timing logs (start, save, submit, clock) with outcome and DB error codes | LB | 1.4 | Log lines visible on staging | 1 |
| 1.6 | Commit the load-test harness with safety guards (refuses non-staging targets; LOADTEST marker cleanup) | LB | 1.3 | Dry-run against staging only; guard test passes | 1–2 |
| 1.7 | Pin Node.js 24.x (ADR-009): `engines`, Vercel project setting, CI image | LB | 1.1 | CI and local builds on 24.x; Vercel build log shows 24.x | 0.5 |

## Stage 2 — Initial diagnostic baseline (before fixes) · ≈3–4 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 2.1 | Run 25 → 50 learners on **committed `main`** on staging. The harness already drives the current Server Actions. Purpose: **find failures, not pass/fail.** Runs on the PostgreSQL baseline (environment per D-23) | LB | 1.5, 1.6, D-23 | Report covering: P2028/P2024 counts, save/submit p50/p95/p99, Server Action queueing time, lost or late answers (DB verification), DB connections and CPU | 2–3 |
| 2.2 | Measure the function-to-DB round trip and pooler behaviour from Vercel | LB | 1.3 | RTT recorded per region option | 0.5 |
| 2.3 | Interim co-location: pin Vercel functions to the DB region (config only, reversible) | LB | 2.2, D-3 | Re-measured RTT; no regressions | 0.5 |

## Stage 3 — Answer persistence · ≈11–17 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 3.1 | Re-review the uncommitted transport fix (route handlers `/api/attempts/[id]/{responses,submit,clock}` and the client sync) against the current `attempts.ts` | LB | 2.1 | Review notes; diffs reconciled (F14) | 1 |
| 3.2 | PR: exam route handlers with timeouts, same-origin and learner-ownership checks; deadline handling per D-24 | LB | 3.1, D-24 | Integration tests: auth, ownership, CSRF, deadline race | 2–3 |
| 3.3 | PR: client answer sync (single in-flight save, backoff, server-confirmed "Saved", local recovery, single-flight idempotent submit) | LB | 3.2 | Unit scenarios (overlap, out-of-order, refresh, lost response) pass | 2–3 |
| 3.4 | PR: bulk answer writes (fixed statements per save) | LB | 3.2 | Integration test: mixed new/changed/stale; query count fixed | 1–2 |
| 3.5 | PR: read-only clock (no row lock per poll) | R200 | 3.2 | Clock requests perform no writes | 1–2 |
| 3.6 | PR: proctoring and focus events moved from Server Actions to routes | R200 | 3.2 | No exam request goes through queued Server Actions | 2–3 |
| 3.7 | PR: DB-level concurrency tests (double submit, save-vs-submit race, out-of-order saves, N learners) in CI | LB | 1.2, 3.4 | All green on real PostgreSQL; the same tests become the MySQL locking evidence in 8A.5 and 8B | 1–2 |
| 3.8 | PR: reconciliation queries (no writes after `submittedAt`; no IN_PROGRESS past deadline; one submit audit per attempt) | LB | 3.7 | Runnable after any exam; 0 violations on staging | 1 |

## Stage 4 — Exam correctness · ≈16–27 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 4.1 | Per-attempt randomisation (D-9): seeded order stored on the attempt; delivery, review and reports map back consistently | LB | D-9 | Two learners get different orders; review/report shows canonical mapping; resume keeps order | 3–5 |
| 4.2 | Section rules and attempt limits (D-7): enforced at submit (and optionally at save); scoring matches the written rule | LB | D-7 | Test matrix covers every rule × negative marking | 2–4 |
| 4.3 | "End now" per D-8 for both timing modes | LB | D-8 | Saves and submits refused after end-now where required; auto-submit records the correct time | 1–2 |
| 4.4 | Pause/extension consistency: sweep and pause in one transaction; skip expired attempts; batch extension covers attempts started during the operation | LB | D-10 | Race tests pass under concurrency | 2–3 |
| 4.5 | Auto-submit consistency: one set-based close path used by requests and (later) the worker; manual-submit file rules vs auto-submit documented | LB | 4.4 | Deadline tests across modes, pause and extension | 1–2 |
| 4.6 | Immutable published results: persisted versioned results (new table); evaluations frozen after publish; audited re-publication (D-11) | LB | D-11 | Published score never changes without a new version and audit; recomputed values match stored | 5–8 |
| 4.7 | Answer-recovery end-to-end tests in real browsers (refresh, offline 60 s, closed tab) | LB | 3.3 | No acknowledged answer lost; unsaved answers restored | 2–3 |

## Stage 5 — Durable background worker (API stays on Vercel) · ≈13–20 days [Est]

The runner is the **application-owned jobs table** (ADR-007). It is built on the PostgreSQL baseline but must not depend on PostgreSQL-only features beyond a small, isolated claim module whose MySQL 8.4 equivalent is verified in Stage 8A. No PostgreSQL-only queue library (pg-boss, graphile-worker) is introduced.

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 5.1 | PR: job-runner design and `jobs` table (D-4 details): schema and indexes (status, run_at), leases, retry with backoff, dead-letter state, idempotency keys; jobs enqueued **inside** business transactions; engine-specific claim SQL isolated in one module | LB | 1.2, D-4 | Test: a rolled-back transaction leaves no job; a committed one always has its job; two runners never execute the same job; an expired lease is taken over | 4–6 |
| 5.2 | Minimum infrastructure: container image, Artifact Registry, Cloud Run worker (form per D-5), secret or IAM access for the DB, service account. Infrastructure as code for **only these**. **Provisioning needs separate approval.** | LB | D-5, approval | Worker runs on staging against the staging DB | 2–3 |
| 5.3 | Jobs: deadline sweep (set-based auto-submit) and assessment status transitions. **Request-time deadline checks stay as the correctness backstop.** | LB | 4.5, 5.2 | Attempts close within 60 s of deadline with no page views; correct with the worker stopped (requests still enforce) | 3–4 |
| 5.4 | Jobs: outbox delivery and reminder/"starting soon" emails (replacing `after()` and the manual poller) | R200 | 5.2 | Emails sent once (dedupe), retried on failure | 2–3 |
| 5.5 | Remove writes from read paths (`closeExpiredAttempts` / `syncTimeBasedStatuses` calls on reads) | R200 | 5.3 | Page reads perform no writes | 1–2 |
| 5.6 | Worker observability: queue depth and age, failures, worker-down alert | LB | 5.2 | Stopping the worker alerts within 5 min | 1–2 |

## Stage 6 — Redis shared state (fallbacks mandatory) · ≈12–19 days [Est]

**Rules:**
- The database is the source of truth (PostgreSQL during the baseline, MySQL 8.4 finally).
- Provider: Upstash Redis (ADR-005).
- The rate-limit, presence and event-bus interfaces are synchronous today (`security/rate-limit.ts:21-26`, `realtime/bus.ts`, `realtime/presence.ts`), so they must become async before a network store can back them (step 6.1).
- Redis keys are namespaced (`env:{org}:{purpose}:…`; `org` = `default` until Stage 12).
- Durable-purpose data (rate limits, presence) and cache data use **separate Redis databases** so cache eviction never evicts limits. Eviction policy: cache database `allkeys-lru`; limits/presence database `volatile-ttl` [P].
- Every client call has a timeout of 100–200 ms or less [P] and a circuit breaker.

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 6.1 | Make the shared-state interfaces async; Redis client module: timeouts, circuit breaker, metrics, namespacing (D-6) | R200 | D-6 | Unit tests: timeout → fallback path taken; existing in-memory behaviour unchanged | 2–3 |
| 6.2 | **Rate limiting** behind the existing `RateLimitStore` interface (`security/rate-limit.ts:21`), fixed or sliding window, atomic increments. Fallback: login **fails safe** to the per-instance in-memory limiter plus an account lockout counter in the database; exam APIs **fail open** (never block exams). | LB | 6.1 | Limits hold across 3+ instances; Redis down → login still throttled, exams unaffected | 2–3 |
| 6.3 | **Presence**: TTL keys refreshed by the 20 s heartbeat (TTL about 60 s). Fallback: proctor view shows "status unavailable", never "offline". | R200 | 6.1 | Correct across instances; Redis down → no false offline | 2–3 |
| 6.4 | **Event delivery via Redis pub/sub** (approved direction, ADR-005): events persisted in the database first, then `PUBLISH`ed for SSE fan-out (at-most-once; pub/sub keeps no history). Clients reconcile on reconnect by reading the database since the last event ID. Fallback when Redis is down: existing polling. **Spike first** (acceptance criteria agreed before it runs): holding Upstash subscriptions inside serverless SSE — delivery latency, held-subscription cost, behaviour at function lifetime limits. If the spike fails, the documented alternative (Redis stream read loop, or a realtime gateway) needs a recorded decision | R200 | 6.1 | Spike report accepted; p95 delivery < 5 s across instances; no lost events after reconnect; Redis down → polling only | 4–6 |
| 6.5 | (D-20) **Session validation cache**: optional; TTL ≤ 30 s; **revocation** deletes the cache key on logout, disable and password reset, plus a short revocation list; the database stays authoritative | R1K | 6.1, D-20 | Revoked session rejected in ≤ 1 request; Redis down → DB validation | 2–3 |
| 6.6 | **Exam content cache**: caches only the **learner-facing projection** (no `isCorrect`, no guidance or marking keys), keyed by assessment ID and content version. Content is immutable once SCHEDULED, so a version bump is the invalidation. Per-instance single-flight loading prevents a stampede. Fallback: load from the database. | R200 | 6.1, 4.1 | Test asserts cached payloads contain no correctness fields; Redis down → exam starts from DB; cache cleared on draft edits | 2–3 |

## Stage 7 — Files and uploads · ≈10–14 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 7.1 | Direct-to-storage signed uploads + finalise step (D-13), through a new **`gcs` driver** behind `StorageProvider` (ADR-004). The Supabase driver stays readable until the object migration (8C/8D); a GCS bucket needs separate provisioning approval | LB if file-answer questions are used; else R200 | D-13 | 50 MB answer uploads on staging; validation still enforced | 4–6 |
| 7.2 | Short-lived signed downloads for all file types; CSP stays origin-specific | R200 | 7.1 | Links expire; access checks unchanged | 1 |
| 7.3 | Malware scanning as a worker job; NOT_SCANNED files blocked or flagged | R200 | 5.2 | EICAR test file rejected; audit entry written | 3–5 |
| 7.4 | Retention job for evidence and exports (D-12) | R200 | 5.2, D-12 | Expired objects and rows deleted; deletions audited | 2 |

## Stage 8 — PostgreSQL baseline → MySQL 8.4 migration · ≈33–52 days [Est]

The only database-engine migration. Detailed design: ARCHITECTURE_DESIGN.md §3 (code port), §7 (ETL and cut-over) and §8 (Phases 3a, 3b and 4). Four sub-stages, each gated by the previous one. **Every cloud resource and every production step needs separate approval.**

### 8A — MySQL compatibility gate (no application migration) · ≈5–8 days [Est]
Runs **locally first** on MySQL 8.4 in Docker; the staging part runs only after a separately approved Cloud SQL MySQL 8.4 staging instance exists. Nothing in the application's runtime configuration changes.

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 8A.1 | Compatibility plan: checklist from ARCHITECTURE_DESIGN.md §3; decide D-2 open details (edition/tier) for staging | LB | 1.2 | Checklist agreed, with an owner per item | 0.5 |
| 8A.2 | **Driver spike (D-21):** Prisma 7 MySQL driver adapter against local MySQL 8.4; then, on approved staging, through the Cloud SQL Node.js connector with IAM database authentication and WIF credentials, including a multi-hour token-refresh soak | LB | 8A.1; staging approval for the cloud part | Queries and interactive transactions work locally; on staging, IAM login and refresh survive the soak; or an approved fallback (ADR-010) | 1–2 (+ soak) |
| 8A.3 | **Schema mapping spike (D-22):** draft MySQL schema from `schema.prisma` — arrays → JSON, `@db.Text`/`MediumText` sizing, enums, `Decimal`, `DATETIME(3)` in UTC, collation candidates, uniqueness under the chosen collation | LB | 8A.1 | Draft schema migrates cleanly on local MySQL 8.4; collation recommendation with evidence | 1–2 |
| 8A.4 | **Raw SQL spike:** MySQL equivalents of the 4 PostgreSQL-only statements and the 12 case-insensitive filters; the jobs-table claim statement from 5.1 | LB | 8A.3, 5.1 | Each equivalent returns the same results as PostgreSQL on the same fixture data | 1–2 |
| 8A.5 | **Locking spike:** the attempt row lock, candidate lock on start, idempotent submit and save-vs-submit race under READ COMMITTED with deadlock retry (error 1213), using the 3.7 concurrency tests against local MySQL | LB | 8A.3, 3.7 | Same integrity results as PostgreSQL; deadlocks retried, none unhandled | 1–2 |
| 8A.6 | **Go/no-go record** for the port | LB | 8A.2–8A.5 | Written decision; every item passed or has an approved workaround | 0.5 |

### 8B — Application port to MySQL 8.4 · ≈20–30 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 8B.1 | Port on a branch: schema/type changes, readers and writers of former array columns (validation, saving, scoring, results, reports, analytics), raw SQL rewrites, isolation setting and deadlock retry on exam transactions, case-insensitive search via collation | LB | 8A.6, Stage 10 | Typecheck, lint, unit suite green | 15–22 |
| 8B.2 | New MySQL baseline migration; PostgreSQL migration history archived (not deleted) | LB | 8B.1 | Fresh MySQL database migrates from zero | 1–2 |
| 8B.3 | CI: full integration suite on a MySQL 8.4 service container, alongside PostgreSQL until cut-over | LB | 8B.2, 1.2 | Both engines green on the port branch | 1–2 |
| 8B.4 | Job runner on MySQL (claim module from 8A.4) | LB | 8B.2, 5.1 | Stage 5 tests green on MySQL | 1–2 |

### 8C — Data migration rehearsal and MySQL validation · ≈5–8 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 8C.1 | ETL script (PostgreSQL → MySQL, foreign-key order, batches): arrays → JSON, timestamps → UTC `DATETIME(3)`, text-length checks; storage copy to GCS with keys preserved and `storageDriver` rewrite (`schema.prisma:850,1073`; reads fail on mismatch, `storage/index.ts:193-205`). Rollback design per D-26 | LB | 8B.3 | Script reviewed; verification queries defined | 2–3 |
| 8C.2 | Rehearse twice on staging (approved staging copy only): ETL, per-table row counts and key-column checksums, re-scoring sample compared across engines, object checksums | LB | 8C.1, staging approval | Two clean rehearsals with matching counts and checksums | 2–3 |
| 8C.3 | 200-learner load test on MySQL staging, compared with the Stage 10 PostgreSQL baseline | LB | 8C.2, Stage 10 | Same integrity results; p95 within +20% of the baseline; 0 unhandled deadlocks | 1–2 |

### 8D — Cut-over and Supabase exit · ≈3–6 days [Est] (production: separate approval)

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 8D.1 | Cut-over in a window with no ACTIVE/PAUSED assessment and no IN_PROGRESS attempt: read-only maintenance, final ETL and delta object copy, driver rewrite, verification, env switch, deploy MySQL build, smoke test, reopen | LB | 8C.3, 9.1, 9.2, production approval | Post-cut-over smoke and reconciliation pass; counts and checksums match | 1–2 |
| 8D.2 | Rollback window (D-26): Supabase untouched; PostgreSQL build kept deployable | LB | 8D.1 | Rollback procedure rehearsed on staging before 8D.1 | 1–2 |
| 8D.3 | After the rollback window: remove `@prisma/adapter-pg`, `pg`, the PostgreSQL migrations folder (archived), `@supabase/storage-js`, the `supabase` driver, `SUPABASE_*` settings and the CSP rule; then retire the Supabase project | R200 | 8D.2 | No dead driver, dependency or env | 1–2 |

## Stage 9 — Operational readiness · ≈10–13 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 9.1 | PITR enabled; backup retention per D-18 | LB | 0.3 | Configuration verified | 0.5 |
| 9.2 | Restore drill on staging (database + storage) | LB | 9.1 | Meets RPO/RTO (D-18); timed report | 2 |
| 9.3 | Exam-day runbook: pre-flight checks, live dashboard, decision tree (extend, pause, re-open, terminate), communication templates | LB | 1.4 | Dry run with ops staff | 2–3 |
| 9.4 | Exam-day recovery tooling: bulk extension and re-open procedures, tested; reconciliation report after each exam | LB | 3.8, 4.4 | Tested on staging during a simulated outage | 2–4 |
| 9.5 | Incident management: severity levels, on-call during exam windows, CERT-In 6-hour reporting path, post-incident review template | LB | 1.4 | On-call rota published; drill completed | 2 |
| 9.6 | Exam-day dashboards: save/submit latency, error rate, DB connections and CPU, queue age, Redis health | R200 | 1.4, 5.6, 6.1 | Dashboard reviewed in the dry run | 1–2 |

## Stage 10 — PostgreSQL baseline validation at 200 (pilot gate per D-25) · ≈7–12 days [Est]

This is the **PostgreSQL baseline** that ARCHITECTURE_DESIGN.md §8 Phase 1 requires and that Stage 8C.3 compares MySQL against. Results are archived with the exact build, data volume and environment.

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 10.1 | Update the harness to the new routes and flows; agree thresholds (D-15) | LB | Stages 3–7 | Harness contract test passes | 2 |
| 10.2 | Run 50 → 100 → 200 learners on the production-like staging stack, with DB verification | LB | 10.1 | **0** lost acknowledged answers, duplicate submits or writes after submit; autosave p95 < 800 ms; submit p95 < 2 s; 0 P2028/P2024; DB connections and CPU < 70% | 2–4 |
| 10.3 | Failure tests: instance kill, worker stopped, Redis down, network drop 60 s, browser refresh, DB restart | LB | 10.2 | Same integrity results; degraded features as designed | 2–3 |
| 10.4 | Fix findings and re-run until the 200 stage passes **twice** | LB | 10.3 | Two consecutive passing runs archived as the **PostgreSQL baseline**; pilot go-live decided per D-25 | 1–3+ |

## Stage 11 — Scale to 500–1,000 · ≈15–30 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 11.1 | Pool sizing and Cloud SQL MySQL tier from measurements; pooling approach verified (ARCHITECTURE_DESIGN.md §9 #3) | R1K | 8D.1 | Connections < 70% at 500 | 1–2 |
| 11.2 | Remove N+1 queries; bound and paginate proctor dashboard queries; add indexes from the MySQL slow-query log and `performance_schema` statement digests | R1K | 8D.1 | Fixed query count per page | 3–5 |
| 11.3 | Reports and exports as worker jobs; read replica if reporting load is measured | R1K | 5.2 | Reports don't affect exam p95 | 3–5 |
| 11.4 | Time-partition the high-volume event and audit tables; archive old evidence | R1K | 7.4 | Plans verified; retention honoured | 3–5 |
| 11.5 | Load at 500, then 1,000, plus failure tests | R1K | 11.1–11.4 | Each passes twice | 3–6 |
| 11.6 | API/realtime placement review against the §2.3 triggers; move only what the evidence requires (e.g. SSE gateway to Cloud Run) | R1K | 11.5, D-19 | Decision record; if moved, re-run 11.5 | 2–7 |

## Stage 12 — Multi-tenancy · ≈38–60 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 12.1 | Tenancy design record (D-16, D-17): data model, identity, resolution, application-enforced isolation approach (MySQL has no RLS), migration of existing data into a default organisation | ENT | 8D.1 | Approved design | 2–3 |
| 12.2 | Organisation model, settings and domains; existing data moved to a default org | ENT | 12.1 | Backfill verified; app unchanged for the default org | 3–5 |
| 12.3 | **Institution resolution**: host → org; session carries the active org; mismatch → 404 | ENT | 12.2 | Tests for subdomain, custom domain and wrong host | 2–3 |
| 12.4 | **Memberships and permissions**: global user + `membership(org, roles)`; permission-based checks; platform admin separate from org admin | ENT | 12.2 | Permission matrix tests | 5–8 |
| 12.5 | **Query scoping**: Prisma client extension injecting `org_id` on every model; per-tenant unique constraints (course code, batch code, template name) | ENT | 12.2 | Static check: no unscoped model access | 5–8 |
| 12.6 | **Raw SQL**: explicit `org_id` predicates in the 4 statements | ENT | 12.5 | Covered by cross-tenant tests | 1 |
| 12.7 | **Second layer without RLS** (MySQL has none; ARCHITECTURE_DESIGN.md §6): the Prisma extension refuses any tenant-model query without tenant context; a static check blocks unscoped model access and raw SQL without `org_id`; separate database users for web, worker and migrations; platform role audited | ENT | 12.5 | Tests: a query without tenant context is refused; with the wrong context, nothing is returned | 4–6 |
| 12.8 | **Background jobs**: every job payload carries `org_id`; the worker sets tenant context per job; platform-wide jobs explicitly flagged | ENT | 5.1, 12.7 | A job cannot touch another org's rows | 2–3 |
| 12.9 | **File access**: `canRead` scoped by org (today ADMIN reads all, `files.ts:235-237`); storage keys prefixed by org | ENT | 12.5 | Cross-tenant file access returns 404 | 2–3 |
| 12.10 | **Reports and exports** scoped and stored under the org prefix | ENT | 12.5, 11.3 | Export contains only own-org rows | 1–2 |
| 12.11 | **Audit log** with `org_id`, scoped views, append-only enforcement | ENT | 12.5 | UPDATE/DELETE on audit rows refused | 2–3 |
| 12.12 | **Redis, realtime and cache** keys/topics namespaced by org | ENT | 6.x | Subscriber cannot receive another org's events | 1–2 |
| 12.13 | **Cross-tenant test suite** in CI: every list, read, write, file, report, job and stream checked with a second-org actor | ENT | 12.3–12.12 | 100% pass; required on every PR | 3–5 |
| 12.14 | Per-org branding, sender, timezone/locale and assessment defaults (replacing hardcoded `Asia/Kolkata`, `src/lib/datetime.ts:5-6`) | ENT | 12.2 | Two orgs with different settings work side by side | 3–5 |
| 12.15 | Three-institution concurrent load test | ENT | 12.13, 11.5 | Passes; zero cross-tenant leaks | 2–3 |

## Stage 13 — Enterprise security and compliance · ≈11–21 days [Est]

| # | Step | Priority | Depends | Acceptance criteria | Est |
|---|---|---|---|---|---|
| 13.1 | SSO (SAML/OIDC) per org; staff MFA | ENT | 12.4 | Working for a pilot institution | 4–6 |
| 13.2 | Retire legacy exam codes; fix the remaining low-severity security findings | ENT | — | Findings closed | 2–3 |
| 13.3 | Data-subject export and erasure as worker jobs; anonymisation path for `Restrict` relations | ENT | 5.1, 12.8 | Tested on staging | 3–5 |
| 13.4 | External penetration test; legal review of proctoring notice, consent, minors and retention (DPDP obligations from about May 2027 [A, counsel to confirm]) | ENT | 12.13 | Reports received; findings addressed | 1–6 (+ vendor time) |
| 13.5 | Readiness sign-off per level: pilot (≤200), multi-institution (≤500), scale (≥1,000), each on archived load-test evidence | ENT | as applicable | Signed records | 1 |

---

## 4. Effort summary [Est]

| Path | Stages | Engineer-days [Est] |
|---|---|---|
| PostgreSQL baseline (one institution, 200 learners) | 0–7, 9–10 | ≈ 99–147 (≈ 6–10 weeks of elapsed time with 2–3 engineers working in parallel) |
| MySQL 8.4 compatibility gate | 8A | ≈ 5–8 (can run in parallel with Stages 3–7) |
| MySQL port, rehearsals and cut-over | 8B–8D | ≈ 28–44 |
| Scale to 500–1,000 | 11 | ≈ 15–30 |
| Multi-institution | 12 | ≈ 38–60 |
| Enterprise security and compliance | 13 | ≈ 11–21 |

Estimates assume decisions are made on time and that the Stage 2 baseline finds no unknown structural problem. Re-estimate after Stage 2, and again after the Stage 8A go/no-go.

## 5. What is deliberately **not** in this plan
- **Migrating the application to MySQL before the Stage 8A compatibility gate passes** and the Stage 10 PostgreSQL baseline exists.
- **PostgreSQL-only libraries for new components** (pg-boss, graphile-worker) or new PostgreSQL-only schema features (array columns, RLS).
- **Cloud provisioning or production changes without separate approval**, including the staging Cloud SQL MySQL instance.
- **Moving the API off Vercel.** Only on the §2.3 triggers.
- **Creating GCP services ahead of need.** Each stage provisions only what it uses.
- **Microservices, Kubernetes, Kafka.** No requirement identified.
- **Redis as a store of record** for answers, attempts, results or sessions.

## 6. Revision 3 change log
- **Final database:** MySQL 8.4 on Cloud SQL (was: PostgreSQL retained). PostgreSQL is the intermediate baseline.
- **§2.1–2.5:** rewritten to the approved architecture. §2.5 added for Node.js 24.x.
- **Decisions:** D-1, D-2, D-5, D-6, D-14 marked decided, with their remaining open details. D-3 is decided for the target. D-4 is replaced by job-runner design details. D-16 changed to application-enforced tenancy. D-21 to D-26 added.
- **Stage map:** reordered around the PostgreSQL baseline → MySQL gate → port → cut-over.
- **Steps changed:** 1.7 added (Node 24.x pin). 3.2 references D-24. 5.1 uses the application-owned jobs table (was graphile-worker). 6.1 makes the interfaces async. 6.4 uses Redis pub/sub with a spike first.
- **Stage 7:** 7.1 uses the GCS driver.
- **Stage 8:** rewritten as 8A–8D (was conditional data placement).
- **Later stages:** Stage 10 is defined as the PostgreSQL baseline. 11.1, 11.2 and 12.1 are adjusted to MySQL. 12.7 is replaced, because MySQL has no RLS.
- **§4 effort summary and §5 exclusions:** updated.
