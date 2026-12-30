# Enterprise Architecture Review — From Single-Institution Tool to Multi-Tenant Assessment Platform

| | |
|---|---|
| **Date** | 2026-11-19 |
| **Repository state** | `main@eedafa7` + uncommitted working tree (answer-persistence fix, load-test harness) |
| **Scope** | Architecture assessment and future-state blueprint only. No code, schema, migration, configuration, infrastructure or data was changed. |
| **Companion documents** | [Executive proposal (Option A+)](EXECUTIVE_ARCHITECTURE_PROPOSAL.md) · [Current architecture](CURRENT_ARCHITECTURE.md) · [Security audit](SECURITY_AUDIT.md) · [Scalability & load-test plan](SCALABILITY_AND_LOAD_TEST_PLAN.md) · [Cost](INFRASTRUCTURE_COST_ESTIMATE.md) · [ADRs](ARCHITECTURE_DECISION_RECORDS.md) |

**Labels:** **[V]** verified by reading the code (file:line given) · **[H]** historical observation, not re-measured · **[A]** assumption / model · **[R]** recommendation · **[Q]** open question.

> **How this differs from the earlier review.** The earlier documents focused on reliability and capacity for one organisation. This review re-traced the full assessment lifecycle (question bank → scheduling → exam → scoring → evaluation → results → reporting) and tenancy. It **confirms** the earlier findings (re-checked: default pool of 10 connections per instance — `node_modules/pg/lib/defaults.js:42`; unbounded proctor-dashboard query — `proctor-monitoring.ts:109-113`; no RLS; upload limits; in-memory realtime) and **adds a class of problems the earlier review missed: exam-correctness defects** (§2.3). It also refines one earlier recommendation: scheduled work should run on a **durable job queue with a long-running worker**, not only Vercel Cron (§5.6).

---

## 1. Executive assessment

**Verdict.** The codebase is a well-structured, security-conscious **single-institution** assessment application. It is **not** an enterprise assessment platform yet, and it is **not** proven at any concurrency. It does **not** need a rewrite: its service layer is the right seam to evolve, and none of the gaps below require a different language, framework or database. They require (1) correcting exam-integrity defects, (2) adding a tenant model, (3) separating runtime roles (request handling, background work, real-time fan-out) and (4) operational maturity.

| Dimension | Current state | Enterprise readiness |
|---|---|---|
| Exam correctness | Server-authoritative timer, idempotent submit, per-answer sequence numbers **[V]** — but four correctness defects (randomisation ignored, section-rule scoring, "End now" in full-duration mode, pause/extension races) **[V]** | **Not ready** — launch blocker |
| Answer persistence | Strong data model; delivery fix exists only in the working tree, untested on a real database **[V]** | **Not ready** — launch blocker |
| Scalability | ~1.1 DB round trips/s per learner, interactive transactions on every exam write, probable cross-region DB **[V/A]** | Unproven; model says 200 is plausible after fixes, 1,000+ needs runtime separation |
| Multi-tenancy | **None.** Single organisation assumed (`schema.prisma:946`), global `User.email` (`:32`), one role per user (`:38`), admins see and read everything (`files.ts:235-237`) **[V]** | **Not ready** — required before a second institution |
| Results | Recomputed on every read; no persisted result; marks can be finalised after publication **[V]** | **Not ready** for high-stakes use |
| Security | Strong application controls; platform-boundary gaps (RLS, in-memory throttle), no retention, no malware scanning **[V]** | Partially ready |
| Operations | No CI, staging, error tracking, alerting, job runner, backups verified, runbooks **[V]** | **Not ready** |

**What it will take (indicative):** Phase 1 production foundation ≈ 6–9 engineer-weeks; Phase 2 reliability for 200+ ≈ 5–8; Phase 3 enterprise/multi-tenant ≈ 10–16; Phase 4 large scale ≈ 8–14 (depends on load-test results). **[A]**

---

## 2. Current architecture and its limitations

### 2.1 Shape
One Next.js 16 application on Vercel: 52 pages, 68 Server Actions, 17 route handlers (2 SSE), 33 service modules, Prisma 7 → PostgreSQL (Supabase), Supabase Storage (server-only). In-memory event bus, presence and login throttle. No queue, cache, scheduler, CI or observability stack. Detail: [CURRENT_ARCHITECTURE.md](CURRENT_ARCHITECTURE.md), [API_AND_SERVICE_INVENTORY.md](API_AND_SERVICE_INVENTORY.md).

```mermaid
flowchart LR
  B[Browsers] --> APP
  subgraph APP["Vercel: one Next.js app — every concern in the request path"]
    P[Pages] --> S[Services]
    SA[Server Actions — queued per browser] --> S
    R[Routes + SSE] --> S
    S --> MEM[(Per-instance memory:<br/>events · presence · throttle)]
    S -. "after(): email delivery" .-> S
    S -. "lazy on reads: status sync, auto-submit, sweeps" .-> S
  end
  S -->|interactive tx, 5 s default, pool 10/instance| PG[(PostgreSQL — single tenant)]
  S --> ST[(Storage — no tenant prefix)]
```

### 2.2 Structural limitations [V]
| Area | Limitation | Evidence |
|---|---|---|
| Background work | No scheduler or worker. Status changes and auto-submission happen only when someone loads a page; reminders and "starting soon" emails are configurable but **never sent**; email retries need a manually run script | `syncTimeBasedStatuses` `assessments.ts:63-96`; `closeExpiredAttempts` `attempts.ts:194-206`; REMINDER/STARTING_SOON have no dispatcher (`communication.ts:186-202`); `scripts/outbox-worker.ts` |
| Reads that write | Page reads close expired attempts — globally in `listResultSummaries` (`results.ts:533`), per assessment on dashboards; one transaction per attempt, sequential | `attempts.ts:194-206` |
| Results | No persisted result. Every learner/admin/CSV/PDF/analytics/email view recomputes the score from responses + snapshots + **live** section rules | `results.ts:99-121`, `src/lib/scoring/result.ts:75-125`, section rule read live `results.ts:71,109` |
| Reporting | Analytics and CSV load every attempt with every response into memory per request; results list and examiner queue are N+1 sequential | `analytics.ts:43-170`, `reports.ts:247-330`, `results.ts:383-387`, `evaluations.ts:67-83` |
| Real-time | Per-instance bus/presence; proctor dashboard re-renders the whole page per event with an unbounded finished-attempts query | `src/server/realtime/*`, `proctor-monitoring.ts:105-118` |
| Exam transport | Server Actions are dispatched one at a time per browser (fixed for save/submit/clock in working tree only; proctoring events still queued) | Next.js docs `server-actions.md:28`; `exam-screen.tsx` |
| Data access | Default pg pool of 10 per instance, no pool config; ~90 interactive transactions with Prisma defaults | `src/server/db.ts:7`; `node_modules/pg/lib/defaults.js:42` |
| Tenancy | No tenant entity; global unique email/course code/batch code/template name; single role per user; admin queries unscoped | `schema.prisma:32,38,124,142,949`; `listAssessments`, `listLearners`, `listStaff` etc. |
| Configuration | Branding, sender, timezone (Asia/Kolkata, fixed +05:30) hardcoded; settings page is read-only | `src/lib/datetime.ts:5-6`, `login-form.tsx:10`, `template-editor.tsx:39-40`, `admin/settings/page.tsx` |
| Operations | No CI, staging, error tracking, health endpoint, alerting, retention jobs | repository |

### 2.3 Exam-correctness defects (new in this review) [V]
These are **launch blockers for high-stakes exams**, independent of scale.

| # | Defect | Evidence | Consequence |
|---|---|---|---|
| C-1 | **"Randomize questions/options" settings are never applied.** The wizard promises "Shuffle question order … for every learner"; exam content is always delivered in paper order | Settings stored/shown only: `assessment-wizard.tsx:564-565`, `assessments.ts:296-297,477-478`; delivery orders by position: `attempts.ts:307,353` | Administrators believe papers are shuffled; neighbouring learners see identical order — integrity risk and a misleading product |
| C-2 | **Every "N" section rule scores as "best N", and attempt limits are not enforced.** ANY_N, EXACTLY_N, UP_TO_N and BEST_N all keep the N highest-scoring items; save/submit never check counts | `src/lib/scoring/result.ts:96` (`scores.slice(0, s.count)` for any non-ALL rule); `validateAnswers` `attempts.ts:840-863` | Learners can answer every item; with negative marking, wrong answers fall outside the top N and cost nothing. "Exactly N" is unenforceable. Whether "best N" was intended for every rule is **[Q]** |
| C-3 | **"End now" does not stop FULL_DURATION attempts.** Ending sets `endAt = now`; full-duration attempts use the stored `deadlineAt`; save/submit don't check assessment status | `assessments.ts:881`; `effectiveDeadline` `attempts.ts:60-73` (FULL_DURATION branch uses `attempt.deadlineAt`) | Learners keep answering after an administrator ended the exam (UI says they can't — `lifecycle.ts:45`) |
| C-4 | **Timing races:** pause can extend an attempt that just expired (sweep runs before the pause transaction; `creditPause` doesn't filter on `deadlineAt > pausedAt`); a BATCH extension reads running attempts before its transaction, so an attempt started in between gets no extension | `assessment-pause.ts:36`, `assessments.ts:51-54`; `attempt-extension.ts:137-140` | Unequal time between learners in edge cases |
| C-5 | **Results can change after publication.** Evaluation save/finalise never checks assessment status; examiner reassignment is allowed when PUBLISHED; the RESULT_READY check reads counts outside its transaction; no catch-up result email | `evaluations.ts:116-178`, `candidates.ts:191-215`, `assessments.ts:868`, `actions/results.ts:40` | A learner's published result can silently change; no record of what was published (scores aren't stored) |
| C-6 | **Historical scores depend on live data.** Section attempt rules/counts are read from `PaperSection` at scoring time; paper immutability is an application check (`canEditPaper`, count without lock) | `results.ts:71,109`; `question-papers.ts:35-40` | A race or a future code path that skips the check would rewrite past results |
| C-7 | Smaller: `isRequired` on sections has no effect; evidence quota/gap check not transactional; import is CSV-only though labelled as a template workflow; auto-submit skips required-file checks (by design) | `attempts.ts:340`; `proctoring-evidence.ts:53-58`; `question-import.ts:24-30` | Product inconsistencies |

---

## 3. Enterprise architecture gaps

| Requirement | Current | Gap | Severity |
|---|---|---|---|
| **A. Scalability** 200 / 500 / 1,000 / 5,000 learners | Unmeasured; model ≈0.2 req/s and ≈1.1 DB trips/s per learner ([plan](SCALABILITY_AND_LOAD_TEST_PLAN.md)) | Region co-location, fewer round trips, read-only clock, shared state, worker for bursts, realtime gateway at 1,000+ | High |
| Multiple simultaneous assessments | Works logically; each dashboard/analytics view does per-assessment recompute and sweeps | Bounded, incremental views; jobs instead of read-time sweeps | Medium |
| Start/submit bursts | Fixed-window end ⇒ all timers hit zero together; start = ~20 round trips | Shorter transactions, cached exam content, admission pacing, worker-side post-processing | High |
| Growth in evidence/questions | Evidence kept forever; no partitioning/archival | Retention per tenant; time-partitioned event/audit tables at scale | Medium |
| **B. Reliability** no lost answers / idempotent submit / refresh recovery | Data model correct; transport fix uncommitted | Ship + verify fix; reconciliation jobs | **Blocker** |
| Exam continuity during failures | No degraded modes; Redis/realtime absent | Client keeps working offline with local queue (exists in working tree); server state in Postgres only | High |
| Reliable timers | Server-authoritative, but C-3/C-4 | Fix defects; single deadline authority | **Blocker** |
| No duplicate evaluation/results | Evaluation serialized (`lockForMarking`) **[V]**; results not persisted; post-publication changes possible | Persist result versions; freeze after publication | **Blocker** for high stakes |
| Partial-failure handling | Emails `notify()` after the action, errors swallowed (`communication.ts:347-356`) | Transactional outbox + durable jobs | High |
| **C. Multi-tenancy** | None | Tenant model, scoping, per-tenant admins, branding/config/timezone, tenant-aware storage/audit | **Blocker** for 2nd institution |
| **D. Security** RBAC/permissions | 4 roles, single role per user, ADMIN = everything | Permission-based RBAC per tenant; platform vs tenant admin | High |
| Question confidentiality | Learners get no correctness data **[V]**; admins/reviewers see all papers globally | Tenant scoping; access audit on paper views; no question export without permission | High |
| Evidence storage / retention | Private, signed 60 s URLs **[V]**; kept forever | Retention policies, deletion jobs, DSAR export | High |
| Abuse protection | In-memory throttle | Shared rate limiting + edge WAF | High |
| **E. Operations** | None of: CI, staging, error tracking, alerting, job monitoring, DR drill, runbooks | Full operational baseline | **Blocker** |

---

## 4. Recommended target architecture

### 4.1 Principles
1. **One codebase, modular monolith; three runtime roles.** Keep one repository and one domain model, but run it as (a) the **web/API** role (request/response), (b) a **worker** role (durable background jobs) and (c) a **realtime gateway** role (long-lived connections) — added when measurements require it. Roles share code and the database; they scale independently.
2. **PostgreSQL is the system of record** for everything that matters (answers, attempts, results, audit). Redis only holds rebuildable, short-lived state.
3. **Every write to an exam is short and bounded** (fixed number of statements, no per-row loops inside transactions).
4. **Nothing important happens "on read".** Time-driven transitions, auto-submission, result generation and notifications are jobs.
5. **Tenant context is mandatory** on every query, storage key, cache key, event topic and log line.

### 4.2 High-level architecture

```mermaid
flowchart TB
  subgraph Clients
    L[Learner exam client<br/>AnswerSync: local queue, retry, recovery]
    S[Staff apps: admin · faculty/examiner · proctor]
  end

  subgraph Edge["CDN + WAF (Vercel edge or Cloud Armor)"]
    TR[Tenant resolution<br/>subdomain / custom domain]
  end

  subgraph Web["Web/API role — Next.js (stateless, autoscaled)"]
    UI[Server-rendered pages]
    EXAPI[Exam API: start · save · submit · clock]
    ADMAPI[Admin / faculty / proctor actions]
    MODS[Domain modules<br/>identity · tenancy · question-bank · assessment · exam-engine ·<br/>proctoring · evaluation · results · communication · reporting · files · audit]
  end

  subgraph RTG["Realtime gateway role (from ~500–1,000 learners)"]
    SSE[SSE / WebSocket fan-out<br/>per-tenant, per-assessment topics]
  end

  subgraph WK["Worker role — long-running container"]
    Q[Job runner<br/>Postgres-backed queue]
    J1[Auto-close & status transitions]
    J2[Result materialisation]
    J3[Notifications / outbox]
    J4[Reports & exports]
    J5[Retention & DSAR]
    J6[Evidence post-processing / malware scan]
  end

  subgraph Data
    PG[(PostgreSQL primary<br/>tenant_id + RLS · pooler · PITR)]
    RR[(Read replica — reporting, from ~1,000)]
    RD[(Redis — rate limits · presence · pub/sub · hot caches)]
    OS[(Object storage — private, tenant-prefixed<br/>signed direct upload/download, lifecycle rules)]
  end

  subgraph Obs["Observability"]
    OT[OpenTelemetry traces + structured logs]
    ER[Error tracking]
    MT[Metrics, dashboards, alerts, on-call]
  end

  L --> Edge --> Web
  S --> Edge
  L -. events .-> SSE
  S -. events .-> SSE
  Web --> MODS
  MODS --> PG
  MODS --> RD
  MODS --> OS
  MODS -- enqueue in same tx --> PG
  Q --> PG
  Q --> J1 & J2 & J3 & J4 & J5 & J6
  WK --> OS
  MODS -- publish --> RD
  RD -- subscribe --> SSE
  J4 --> RR
  Web & WK & RTG --> Obs
  L -. signed upload .-> OS
```

### 4.3 Module boundaries (inside the monolith) and runtime placement

| Module | Owns (tables) | Exposed to | Runtime role |
|---|---|---|---|
| Identity & access | users, memberships*, roles/permissions*, sessions, password tokens | all | web |
| Tenancy | organisations*, tenant settings*, domains* | all | web |
| Question bank | questions, options, papers, sections, paper questions, materials | assessment | web (+ worker for imports) |
| Assessment | assessments, candidates, proctors, communication settings | exam engine, results | web |
| Exam engine | attempts, responses, attachments, extensions | proctoring, evaluation | web (hot path) + worker (auto-close) |
| Proctoring | events, evidence, notifications | proctor UI | web + realtime + worker (evidence) |
| Evaluation | evaluation state, awarded marks | results | web |
| Results | **result versions*** | learners, reporting, communication | worker (materialise) + web (read) |
| Communication | templates, outbox | — | worker |
| Reporting & analytics | read models* | staff | worker + replica |
| Files | stored files | all | web + worker |
| Audit | audit log | security/ops | all |

\* new tables (not implemented — listed in §5).

**Stay together:** all domain modules (shared transactions are essential, e.g. submit = attempt + responses + evaluation status + audit + outbox). **Independently scalable:** web/API instances, worker instances, realtime gateway instances, database (vertical + replica), storage.

### 4.4 Assessment execution and answer persistence flow

```mermaid
sequenceDiagram
  participant C as Learner client (AnswerSync)
  participant API as Exam API (web role)
  participant DB as PostgreSQL
  participant RD as Redis
  C->>C: edit → local queue (localStorage) + clientSeq++
  C->>API: POST /responses {answers, clientSeq} (timeout 20 s)
  API->>DB: BEGIN; lock attempt row; check status/deadline/lock/pause;<br/>validate against snapshot; bulk upsert where clientSeq newer; COMMIT
  API-->>C: 200 {savedAt, remainingSeconds}
  C->>C: mark confirmed, clear local copy for confirmed answers
  Note over C,API: failure/timeout → exponential backoff with jitter; never "Saved" without 200
  API--)RD: publish activity (optional, for proctor view)
```
Existing **[V]**: clientSeq, row lock, status/deadline checks, snapshot validation. Working tree **[V, uncommitted]**: route transport, AnswerSync, bulk writes. **[R]** additions: read-only clock (§5.9), per-tenant rate limits, server-side request-id for idempotent retries of whole batches.

### 4.5 Submission and evaluation flow

```mermaid
sequenceDiagram
  participant C as Client
  participant API as Exam API
  participant DB as PostgreSQL
  participant W as Worker
  C->>API: POST /submit {final answers} (single-flight, retries)
  API->>DB: BEGIN; lock; if closed → return existing outcome;<br/>write answers; status=SUBMITTED; evaluation status;<br/>audit; enqueue job "materialise_result(attempt)"; COMMIT
  API-->>C: 200 {status, alreadySubmitted}
  W->>DB: materialise result version v1 (objective score, per-section, rules applied, inputs hash)
  Note over W,DB: subjective → PENDING until examiner finalises → new result version
  W->>DB: on publish: freeze versions (published_at); enqueue notifications (outbox, dedupe key)
  Note over DB: post-publication change requires an explicit, audited<br/>re-publication producing a new version
```

### 4.6 Proctoring and real-time event flow

```mermaid
flowchart LR
  LC[Learner client] -- event / heartbeat --> API[Web role]
  LC -- signed upload --> OS[(Object storage)]
  LC -- upload complete --> API
  API -- write --> PG[(PostgreSQL)]
  API -- presence SET with TTL --> RD[(Redis)]
  API -- publish tenant:assessment topic --> RD
  RD -- subscribe --> GW[Realtime gateway]
  GW -- SSE/WebSocket --> PD[Proctor dashboard]
  PD -- incremental patch, no full reload --> PD
  W[Worker] -- scan / retention --> OS
```

### 4.7 Background job processing
**[R]** Use a **PostgreSQL-backed job queue** (e.g. graphile-worker or pg-boss — choice pending) run by a long-running worker container. Jobs are enqueued **in the same transaction** as the business change (transactional outbox), so a committed submit can never lose its follow-up work. Jobs: deadline sweeper (set-based auto-close, every ~15–30 s), status transitions, result materialisation, notifications (incl. the missing reminders), report/CSV generation to storage, evidence retention, DSAR export/erasure, malware scanning, imports of large question files. Redis or Kafka are **not** needed for queues at this scale.

### 4.8 Multi-tenant isolation (summary — detail in §7)

```mermaid
flowchart TB
  REQ[Request: acme.assess.example.com] --> RES[Resolve organisation from host]
  RES --> SESS[Session: user + active organisation + permissions]
  SESS --> CTX[Tenant context set on DB connection<br/>SET LOCAL app.org_id]
  CTX --> APPQ[Prisma client extension adds org filter]
  APPQ --> RLS[PostgreSQL RLS policies enforce org_id]
  CTX --> KEYS[Storage keys, cache keys, topics, logs prefixed with org]
```

### 4.9 Monitoring and infrastructure
Structured JSON logs with request-id, tenant-id, attempt-id (never answers); OpenTelemetry traces across web/worker; error tracking; metrics (p50/p95/p99 per endpoint, DB connections, lock waits, queue depth/age, job failures, SSE connections); dashboards per exam day; alerts routed to on-call; log retention ≥180 days (CERT-In). Uptime checks on a health endpoint. Per-tenant usage metrics for capacity and billing.

---

## 5. Architecture changes required

Format per item: **Today · Limitation · Change [R] · Why · If not · Needed at · Launch blocker? · Complexity.**

### 5.1 Modular monolith vs microservices
- **Today:** one Next.js app; services in `src/server/services` [V].
- **Limitation:** all workloads share one runtime (request handling, long-lived streams, sweeps, report generation).
- **Change:** keep the monolith; split **runtime roles** (web, worker, realtime gateway) from the same codebase; enforce module boundaries (lint rules on imports, each module's public API).
- **Why:** submit needs one transaction across attempts, responses, evaluation, audit and outbox — microservices would turn that into distributed sagas.
- **If not:** either everything stays in serverless request handlers (bursts and sweeps hurt exams) or premature microservices add failure modes.
- **Needed at:** worker role at Phase 1–2; realtime gateway at ~500–1,000 learners.
- **Blocker:** worker role — yes for enterprise (reminders, auto-close, results). **Complexity:** M.

### 5.2 Frontend/backend separation
- **Today:** pages, Server Actions and routes in one app [V].
- **Limitation:** Server Actions queue per browser; not a reusable API.
- **Change:** keep Next.js for UI; standardise **all exam-critical and integration-facing operations as versioned HTTP routes** (`/api/v1/...`), keep Server Actions for admin forms. Physically separating the frontend is **not** recommended.
- **Why:** routes give timeouts, retries, idempotency keys, rate limits and a contract for future mobile/LMS integrations.
- **If not:** exam events keep queuing; no integration API for enterprise customers.
- **Needed at:** exam routes now; public API at Phase 3 (LMS/SSO integrations).
- **Blocker:** exam routes yes. **Complexity:** S–M.

### 5.3 API architecture and service boundaries
- **Today:** 17 routes, 68 actions, no versioning, no idempotency keys except exam semantics [V].
- **Change:** REST/JSON routes per module; idempotency-key header for state-changing integration calls; consistent error model (already in `errorResponse`); OpenAPI spec for the public API; per-tenant API keys/OAuth clients for integrations (Phase 3).
- **If not:** brittle integrations, duplicated logic. **Needed at:** Phase 3. **Blocker:** no. **Complexity:** M.

### 5.4 PostgreSQL architecture, indexing, pooling, queries
- **Today:** default pool 10/instance (`db.ts:7`, pg default), ~90 interactive tx with 5 s defaults, N+1 in results/evaluations, unbounded dashboard queries, missing index on `assessment_candidates.examinerId`, write per clock poll [V].
- **Change:** transaction-mode pooler for runtime and explicit small pool per instance; co-locate compute with DB; short bounded transactions; set-based updates (auto-close, extensions); bounded/paginated queries; `pg_stat_statements` + slow-query alerts; add indexes found by measurement (candidates `examinerId`; `audit_logs (entityType, entityId, createdAt)`; `proctoring_evidence (attemptId, type, capturedAt)`); time-partition `proctoring_events` and `audit_logs` at ~1,000+ learners/day; read replica for reporting at ~1,000.
- **If not:** P2028/P2024 timeouts and connection exhaustion under bursts. **Needed at:** pooling/co-location now; partitioning/replica at 1,000+. **Blocker:** pooling/co-location yes. **Complexity:** M.

### 5.5 Redis / shared infrastructure
- **Today:** in-memory throttle, presence, event bus (`src/server/security/rate-limit.ts`, `src/server/realtime/*`) [V].
- **Change:** managed Redis for: rate limiting (per IP, per account, per tenant), presence (TTL keys), pub/sub fan-out to the realtime gateway, caching immutable exam content per assessment. **Not** for answers, attempts, results or sessions-of-record.
- **Why:** correctness across instances (H-2 security finding; wrong presence).
- **If not:** throttle bypass, proctors see wrong online status, missed live events.
- **Needed at:** as soon as more than one instance serves traffic (i.e. now on Vercel). **Blocker:** throttle yes; presence/events before proctored launches. **Complexity:** M.

### 5.6 Background jobs and queues
- **Today:** none; lazy sweeps on reads; `after()` email; manual outbox worker; reminders never sent [V].
- **Change:** Postgres-backed durable queue + worker container (§4.7); transactional enqueue; job dashboard and alerts on queue age/failures.
- **Why:** time-driven exam behaviour must not depend on someone opening a page; publish → notify must not lose work.
- **If not:** stale statuses, minutes-long requests after large exams, missing reminders/results emails.
- **Needed at:** Phase 1. **Blocker:** yes. **Complexity:** M.

### 5.7 Real-time communication
- **Today:** SSE per learner and per proctor on serverless functions (270 s lifetime, `maxDuration=300`), in-memory bus, polling fallback 20–60 s [V].
- **Change:** Redis pub/sub now (fixes correctness); proctor dashboard applies incremental events instead of full re-render; dedicated realtime gateway (container with many connections per instance) when concurrent streams exceed what is economical on serverless (measure; expected ~500–1,000 learners).
- **If not:** cost and connection limits at scale; proctors see stale data.
- **Blocker:** correctness part yes for proctored exams; gateway no. **Complexity:** M (Redis), M–L (gateway).

### 5.8 Object storage and direct uploads
- **Today:** uploads buffered through functions; answers ≤50 MB, materials ≤25 MB vs 4.5 MB platform body limit; keys not tenant-prefixed; evidence kept forever [V].
- **Change:** signed **direct-to-storage uploads** with server-side finalisation (validation, scan job, then attach); tenant-prefixed keys; lifecycle/retention per tenant; signed short-lived downloads (keep 60 s for evidence).
- **If not:** large answer files fail on Vercel; unbounded evidence growth.
- **Blocker:** upload fix yes (or lower limits). **Complexity:** M.

### 5.9 Assessment engine
- **Today:** server-authoritative deadlines, row lock per attempt, idempotent submit [V]; defects C-1…C-6 [V]; clock poll writes the row every 15 s [V].
- **Change:** fix C-1 (deterministic per-attempt shuffle seed stored on the attempt, applied at delivery and mapping back for review), C-2 (enforce attempt counts at submit or define rule semantics explicitly), C-3 (status-aware deadline or "End now" also caps FULL_DURATION deadlines — product decision), C-4 (do sweeps and pause/extension inside the same transaction; filter expired attempts); read-only clock; cache delivered exam content per assessment; admission pacing for very large starts.
- **If not:** integrity disputes in high-stakes exams.
- **Blocker:** **yes** (C-1…C-4). **Complexity:** M.

### 5.10 Autosave and answer persistence
- **Today:** fix in working tree (AnswerSync, routes, bulk writes) — unit-tested, not DB-verified, not deployed [V].
- **Change:** verify on real PostgreSQL, deploy, add reconciliation job (no writes after submission; no IN_PROGRESS past deadline), per-tenant metrics on save latency/failures.
- **Blocker:** **yes**. **Complexity:** S (remaining).

### 5.11 Submission and evaluation processing
- **Today:** submit atomic and idempotent [V]; results recomputed on every read; evaluation can change after publication (C-5); notifications after the action, errors swallowed [V].
- **Change:** **persisted, versioned results** (`attempt_results` with inputs hash, rule set, scores, status, version, published flag); worker materialises on submit/finalise; publication freezes; post-publication change only via audited re-publication; transactional outbox for notifications.
- **Why:** high-stakes results must be reproducible and auditable; also removes O(attempts × questions) recomputation from reports.
- **Blocker:** **yes** for high-stakes. **Complexity:** M–L.

### 5.12 Multi-tenant data architecture
- **Today:** none [V]. **Change:** see §7. **Needed at:** before a second institution. **Blocker:** for multi-institution launch. **Complexity:** L.

### 5.13 Authentication, authorisation, permissions
- **Today:** 4 roles, one per user, role checks only; ADMIN reads any file (`files.ts:235-237`) [V]; strong session handling [V].
- **Change:** `memberships(user, organisation, roles)`; permission-based RBAC (role → permissions; e.g. `assessment.publish`, `results.publish`, `evidence.view`); platform super-admin separate from organisation admin; SSO (SAML/OIDC) per tenant for enterprise customers; MFA for staff; shared rate limiting.
- **Blocker:** memberships/scoping for multi-tenant launch; SSO later. **Complexity:** L.

### 5.14 Caching
- **Today:** none (React `cache` for per-request user only) [V].
- **Change:** cache immutable per-assessment exam content (Redis, keyed by tenant+assessment+version) during live exams; cache static assets at the CDN; **no** caching of answers, deadlines or results-in-progress.
- **Needed at:** ~200–500 learners (start bursts). **Blocker:** no. **Complexity:** S.

### 5.15 Monitoring, logging, observability
- **Today:** `console.*`; one structured timing log (working tree) [V].
- **Change:** §4.9. **If not:** incidents like the 24-learner test cannot be diagnosed (it wasn't). **Blocker:** **yes**. **Complexity:** M.

### 5.16 Disaster recovery and backups
- **Today:** provider-managed; plan/PITR unknown [Q]; no restore drill; evidence/storage backup unknown.
- **Change:** PITR on the database; defined RPO ≤ 5 min / RTO ≤ 1 h for exams (proposal — approve); quarterly restore drills; object-storage versioning or replication for evidence; documented exam-day fallback (extend/re-open procedures).
- **Blocker:** **yes** (PITR + one drill). **Complexity:** S–M.

### 5.17 Deployment architecture and scaling
- **Today:** Vercel, no region pin, no CI, no staging [V].
- **Change:** staging + production (plus ephemeral previews without production data); CI gates (lint, typecheck, unit, integration on Postgres, migration check); region co-location (Mumbai target); worker and (later) realtime gateway as containers (e.g. Cloud Run) built from the same repo; infrastructure as code for non-Vercel resources; migrations run by CI, not by hand.
- **Blocker:** CI + staging + region yes. **Complexity:** M.

---

## 6. Scalability and reliability strategy

### 6.1 Capacity model (per [plan](SCALABILITY_AND_LOAD_TEST_PLAN.md); estimates only)

| Learners | HTTP req/s | DB round trips/s | Writes/s | Open realtime streams | Snapshot data per exam-hour |
|---:|---:|---:|---:|---:|---:|
| 200 | ~40 | ~220 | ~40 | ~210 | ~0.66 GB |
| 500 | ~100 | ~550 | ~100 | ~520 | ~1.7 GB |
| 1,000 | ~200 | ~1,100 | ~200 | ~1,040 | ~3.3 GB |
| 5,000 | ~1,000 | ~5,500 (**must be reduced**) | ~1,000 | ~5,200 | ~16.5 GB |

At 5,000 the current per-learner cost is not acceptable: the read-only clock (removes ~0.4 trips/s/learner), presence in Redis only, cached content and fewer session lookups (cache validated sessions for seconds) must bring it to **≈0.4–0.6 DB trips/s per learner** [A]. Fixed-window exam ends at 5,000 imply ~5,000 submits in seconds — staggered end times or admission/submit pacing and very short submit transactions are required.

### 6.2 Validation programme
| Step | What | Tooling | Persistence check |
|---|---|---|---|
| Baseline | Current p50/p95/p99 per endpoint at 25 learners; DB round-trip time from functions | k6 (updated to new routes), DB metrics | — |
| DB bottleneck analysis | `pg_stat_statements`, lock waits, connection usage, transaction durations under load | Supabase/Postgres stats | — |
| API tests | Per-endpoint load incl. error paths | k6 | — |
| Login & start bursts | N logins in 2–5 min; N starts in 2 min | k6 | one attempt per candidate; sessions = N |
| Autosave & submit | Random edits every 5–30 s; fixed-window end with 10% duplicate submits | k6 | final answer = last acknowledged clientSeq; exactly one submission per attempt |
| Simultaneous assessments | 3–5 assessments in different tenants/windows overlapping | k6 | isolation + per-assessment correctness |
| Proctoring | Snapshots, violations, proctor dashboards (1 per 25 learners) | k6 + SSE soak | evidence rows = objects; violations counted once |
| Network & refresh | Offline 30–60 s, refresh mid-save, kill tab | Playwright (real browsers) | no acknowledged answer lost; local recovery works |
| Failure & recovery | Kill instances, Redis outage, DB failover/restart, worker stopped then resumed | chaos scripts | jobs catch up; no duplicate results |
| Reconciliation | After every run | SQL in `scripts/loadtest/verify.ts` (extend) | 0 violations |

### 6.3 Success criteria (proposed; team to approve)

| Metric | 200 | 500 | 1,000 |
|---|---|---|---|
| Data integrity (lost acknowledged answers, duplicate submissions, writes after submission) | 0 | 0 | 0 |
| Autosave p95 / p99 | < 500 ms / < 1.5 s | < 700 ms / < 2 s | < 800 ms / < 2 s |
| Submit p95; all submits complete | < 1.5 s; < 60 s after deadline | < 2 s; < 60 s | < 2 s; < 90 s |
| Start/resume p95 | < 2 s | < 3 s | < 3 s |
| Login p95 | < 1.5 s | < 2 s | < 2.5 s |
| 5xx rate (submit) | < 0.1% (0) | < 0.1% (0) | < 0.1% (0) |
| Transaction timeouts (P2028/P2024) | 0 | 0 | 0 |
| DB CPU / connections at peak | < 60% / < 60% | < 70% / < 70% | < 70% / < 70% |
| Proctor sees violation (p95) | < 5 s | < 5 s | < 5 s |
| Job lag (auto-close after deadline) | < 60 s | < 60 s | < 60 s |
| Repeatability | pass twice | pass twice | pass twice incl. failure tests |

**A stage is "ready" only when** it passes twice on a staging environment that matches production (region, plan, configuration), including failure tests, with results archived.

---

## 7. Security and multi-tenancy strategy

### 7.1 Tenancy model — decision
| Option | Isolation | Ops cost | Fit |
|---|---|---|---|
| **Shared database, shared schema, `org_id` on tenant-owned tables + PostgreSQL RLS + application scoping** [R] | Strong (two layers) | Low | Hundreds of tenants, one deployment |
| Schema per tenant | Stronger | Migrations × tenants | Poor for many small tenants |
| Database per tenant | Strongest | High | Only for premium/regulated customers later (design should allow it) |

### 7.2 Data model changes (identified, **not implemented**)
- New: `organisations`, `organisation_domains`, `organisation_settings` (branding, timezone, locale, sender, retention, defaults), `memberships (user_id, org_id, status)`, `roles`/`role_permissions` or a fixed permission set per role, `attempt_results` (versioned), job tables (from the queue library).
- `org_id` on tenant-owned roots: Course, Question, CommunicationTemplate, AuditLog, StoredFile, CommunicationLog; denormalised `org_id` on hot children used by RLS and indexes (Assessment, AssessmentAttempt, AttemptResponse, ProctoringEvent/Evidence).
- Uniques become per-tenant: course code, batch code, template name. **User email stays global** (one identity across institutions) with per-tenant membership — a learner in two institutions has one login, two memberships, separately administered.
- Single `User.role` replaced by roles on memberships; platform super-admin flag separate.
- Timezone moves from hardcoded `Asia/Kolkata`/`+05:30` (`src/lib/datetime.ts:5-6` and ~6 other places) to per-tenant settings.

### 7.3 Enforcement
1. Tenant resolved from host (subdomain/custom domain) and session membership; mismatch ⇒ 404.
2. Prisma client extension injects `org_id` into every query; raw SQL (4 statements) gets explicit predicates.
3. PostgreSQL RLS policies on tenant-owned tables using a per-transaction setting (`SET LOCAL app.org_id`) as defence-in-depth (also closes the Supabase Data API exposure, H-1).
4. Storage keys `org/{org_id}/…`; cache keys, pub/sub topics and log fields carry `org_id`.
5. Automated cross-tenant tests: for every list/read/write service, a second tenant's actor gets 404.

### 7.4 Security controls (beyond the [security audit](SECURITY_AUDIT.md))
| Control | Today | Target |
|---|---|---|
| Permissions | Role-only | Permission-based per tenant; least privilege for proctors/examiners (already assignment-scoped [V]) |
| Staff authentication | Password + throttle | + MFA; SSO (SAML/OIDC) per tenant |
| Question confidentiality | Learners never receive correctness [V]; staff see all papers | Tenant scoping; audit paper views/exports; optional exam-content watermarking per learner |
| Evidence | Private, 60 s URLs [V] | Per-tenant retention, deletion jobs, access audit (exists), restricted export |
| Abuse | In-memory throttle | Redis rate limits per IP/account/tenant + WAF rules |
| Retention & deletion | None | Per-tenant policies; DSAR export/erasure jobs; Restrict chains reworked for anonymisation |
| Audit | Global, mutable | Tenant-scoped, append-only (trigger or INSERT-only role), exported to log storage |
| Secrets | Env vars | Managed secret store, rotation runbook |
| Compliance | — | CERT-In incident process now; DPDP programme before ~May 2027 (see [security audit §5](SECURITY_AUDIT.md)); legal review of proctoring minors and retention |

---

## 8. Infrastructure and technology recommendations

| Component | Recommendation | Justified by | When | Not chosen (and why) |
|---|---|---|---|---|
| Web/API runtime | Next.js on Vercel Pro, pinned to DB region | Existing app; low ops | Now | Rewrite to separate SPA + API (no requirement) |
| Worker runtime | Container (e.g. Cloud Run service with min 1 instance) from same repo | Durable jobs, long tasks | Phase 1 | Vercel Cron alone (no durable retries, time limits) |
| Job queue | PostgreSQL-backed (graphile-worker or pg-boss) | Transactional enqueue with business writes | Phase 1 | Redis queues (extra durability concerns), Kafka (no event volume need), SQS/PubSub (extra vendor, no tx enqueue) |
| Database | PostgreSQL (Supabase Pro now; larger compute, PITR; read replica at ~1,000) | Existing; locking semantics proven in design | Now | MySQL (port cost, no benefit — ADR-001) |
| Cache / shared state | Managed Redis | Multi-instance correctness | Phase 1–2 | Memcached (no pub/sub), DB-only (load at scale) |
| Realtime | Redis pub/sub + SSE; dedicated gateway at ~500–1,000 | Live proctoring | Phase 2 / 4 | Supabase Realtime (frontend would need Supabase auth integration), Kafka |
| Object storage | Keep Supabase Storage; direct signed uploads; tenant prefixes | Existing driver interface | Phase 1 | GCS migration (only with a full GCP move) |
| CDN / WAF | Vercel edge + firewall rules | Included | Now | Separate CDN (unneeded) |
| Observability | OpenTelemetry, Sentry, log drain ≥180 days, metrics/alerts | Diagnosability, CERT-In | Phase 1 | Self-hosted ELK (ops cost) |
| CI/CD & IaC | GitHub Actions; Terraform for worker/realtime/Redis | Repeatability | Phase 1 | Kubernetes (no need at this scale) |
| Kubernetes, service mesh, microservices, event sourcing | **Not recommended** | — | Revisit only with multiple teams and measured hotspots | — |

Costs for the base stack are in [INFRASTRUCTURE_COST_ESTIMATE.md](INFRASTRUCTURE_COST_ESTIMATE.md); adding a worker container (~$20–60/month at min 1 instance, Cloud Run Tier 1 rates) and per-tenant growth is incremental, not a step change. [A]

---

## 9. Phased implementation roadmap

Legend: **LB** = launch blocker for the stated phase. Complexity S/M/L. Roles as in [MIGRATION_ROADMAP.md](MIGRATION_ROADMAP.md).

### Phase 1 — Production foundation (single institution, pilot ≤100–200 learners)
| Change | Priority | Complexity | Depends on |
|---|---|---|---|
| Verify (real Postgres) and deploy answer-persistence fix | LB | S | CI or local Postgres |
| Fix exam-correctness defects C-1 … C-5 (randomisation, section rules, End-now, timing races, post-publication edits) | LB | M | product decisions on rule semantics |
| Close Supabase Data API/RLS exposure; shared login throttling | LB | S–M | dashboard access; Redis |
| Region co-location; pooler + pool sizing | LB | S–M | infra access |
| Upload path within platform limits (direct signed upload or lower caps) | LB | M | — |
| Worker + Postgres job queue: auto-close sweeper, status transitions, outbox delivery, reminders | LB | M | container runtime |
| Persisted result versions; freeze on publish | LB (high-stakes) | M–L | worker |
| CI (incl. integration tests), staging, error tracking, structured logs, alerts, health check | LB | M | — |
| PITR + restore drill; exam-day runbook | LB | S–M | plan upgrade |
| **Outcome:** one institution can run real exams safely. **Validation:** integration suite green; 25→100→200 load stages pass twice with 0 integrity violations; restore drill met RPO/RTO. |

### Phase 2 — Reliability and 200+ concurrent learners
| Change | Priority | Complexity |
|---|---|---|
| Read-only clock; set-based auto-close/extension; bounded proctor dashboard; incremental realtime updates | High | M |
| Redis presence + pub/sub; remaining exam actions to routes | High | M |
| Exam-content cache; N+1 removal; missing indexes; report generation as jobs (files in storage) | High | M |
| Malware scanning job; evidence retention job | High | M |
| Reconciliation job and dashboards (per assessment) | High | S |
| **Outcome:** predictable behaviour at 200–500. **Validation:** 300 and 500 stages pass twice incl. failure tests (instance kill, Redis outage, worker restart). |

### Phase 3 — Enterprise readiness (multiple institutions)
| Change | Priority | Complexity |
|---|---|---|
| Tenant model, memberships, permission-based RBAC, platform vs organisation admin | LB (multi-tenant) | L |
| Tenant scoping (Prisma extension + RLS), per-tenant uniques, storage prefixes, audit scoping, cross-tenant test suite | LB | L |
| Per-tenant settings: branding, domain, sender, timezone/locale, assessment defaults, retention | High | M |
| SSO (SAML/OIDC), staff MFA | High (enterprise sales) | M |
| DSAR export/erasure; append-only audit; legal-reviewed notices and retention | High | M |
| Versioned public API for integrations (LMS/HRMS) | Medium | M |
| **Outcome:** many institutions on one deployment. **Validation:** automated cross-tenant isolation tests 100% pass; external penetration test; simultaneous multi-tenant load test (3–5 tenants) passes. |

### Phase 4 — Large-scale growth (1,000–5,000+)
| Change | Priority | Complexity |
|---|---|---|
| Dedicated realtime gateway (containers) | High at ~1,000 | M–L |
| Per-learner DB cost reduction to ≈0.4–0.6 trips/s (session cache, Redis presence, read-only clock already) | High | M |
| Read replica for reporting/analytics; partition events/audit by time | High at ~1,000/day | M |
| Admission and submit pacing / staggered windows for very large cohorts | High at 2,000+ | M |
| Larger DB compute or managed Postgres with HA/failover; multi-AZ | High | S–M |
| Data archival tiers for evidence (cold storage) | Medium | S |
| **Outcome:** credible path to 5,000. **Validation:** 1,000 stage passes twice; 2,000 and 5,000 synthetic stages with explicit cost and latency reports before any commitment to customers. |

---

## 10. Risks, trade-offs and unresolved decisions

| Item | Trade-off / risk | Proposed handling |
|---|---|---|
| Section-rule semantics (C-2) | Is "best N" intended for ANY_N/UP_TO_N/EXACTLY_N? Changing it changes scores | **[Q] product decision**; apply only to new assessments; keep old results via persisted versions |
| Randomisation (C-1) | Shuffling changes review/report displays and question-level analytics | Store per-attempt order; map back for review |
| FULL_DURATION + "End now" (C-3) | Hard stop vs fairness to late starters | **[Q] product decision** |
| Tenancy model | Shared schema is cheapest but needs disciplined scoping | RLS + extension + tests; DB-per-tenant only for premium later |
| Global learner identity across tenants | Simple login vs institutions wanting separate identities | Global identity with memberships; per-tenant SSO can override |
| Worker on GCP while web on Vercel | Two vendors | Accept; both in same region as DB; revisit full move only if justified |
| Realtime gateway timing | Too early = cost; too late = incidents | Trigger by measured stream count/cost |
| Persisted results migration | Backfilling historical results | Materialise once; compare with recomputed values; flag differences |
| Legal | Proctoring minors, retention minimums, consent | Counsel review before multi-institution launch |
| Estimates | Effort and capacity are modelled | Stage gates; no capacity claims without passed tests |

Unresolved infrastructure facts carried over: Vercel plan/region, Supabase plan/region/PITR/Data API, production env values, preview data policy, learner age range, customer data-residency requirements.

---

## 11. Definition of production readiness

A level is reached only when **every** item is evidenced (test report, dashboard screenshot, drill record, or signed review).

| Gate | Pilot (one institution, ≤200) | Multi-institution (≤500) | Scale (≥1,000) |
|---|---|---|---|
| Exam correctness | C-1…C-5 fixed and covered by tests | + persisted, frozen results | same |
| Data integrity | 0 violations in load + failure tests, reconciliation job live | same, across tenants | same |
| Capacity | 200 stage passed twice on production-like staging | 500 stage passed twice, multi-tenant | 1,000 passed twice; 2,000 synthetic report |
| Security | RLS/Data API closed; shared throttle; malware scanning; retention job | + tenant isolation tests 100%; pen test; MFA/SSO; append-only audit | + periodic pen tests |
| Operations | CI gates; staging; error tracking; alerts with on-call for exam windows; runbooks | + per-tenant dashboards; job monitoring | + capacity dashboards and forecasts |
| Recovery | PITR on; restore drill met RPO ≤5 min / RTO ≤1 h (proposed) | quarterly drills | + documented failover |
| Compliance | CERT-In incident process; learner notice for proctoring | DPDP programme in progress (Board/learner breach notices, grievance, DSAR) | DPDP obligations met by commencement (~May 2027) |
| Sign-off | Technical lead + operations | + security review | + management review of costs |

**Bottom line:** the platform can evolve into an enterprise multi-tenant product without a rewrite, but it is currently a single-tenant application with exam-integrity defects, unverified reliability fixes and no operational baseline. The first milestone is a **safe single-institution pilot (Phase 1)**; multi-institution sales should wait for Phase 3, and concurrency commitments must follow passed load-test stages only.
