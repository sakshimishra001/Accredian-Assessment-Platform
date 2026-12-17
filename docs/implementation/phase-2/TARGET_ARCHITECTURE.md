# Phase 2 — Target Architecture

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** Cloud SQL for PostgreSQL 16 as the database, the pg-boss queue, Redis Streams (`XADD`) event fan-out, and the worker-pool form. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the Vercel/Cloud Run/GCS/Upstash topology, the connector + WIF path, and request-time deadline enforcement as the backstop. The original text below is unchanged and kept as the record of this phase.

> Phase 2 is **design only**. No infrastructure, code, environment or data was changed.
> Branch `arch/production-architecture` (local). Date 2026-11-23.
> **Supabase stays the live system** (database and storage) until a separately approved migration.

**Labels used in all Phase 2 documents**
- **[CODE]** verified in the current code (file:line on the working tree of this branch)
- **[DOC]** verified from official vendor documentation (URL given in the document where the fact is used)
- **[A]** assumption
- **[REC]** recommendation
- **[VAL]** requires engineering validation

Related: [Networking](NETWORKING_AND_CONNECTIVITY.md) · [GCP services](GOOGLE_CLOUD_SERVICE_DESIGN.md) · [Upstash](UPSTASH_REDIS_DESIGN.md) · [Worker & queue](BACKGROUND_WORKER_AND_QUEUE.md) · [Storage](STORAGE_AND_RETENTION_DESIGN.md) · [Cost](COST_ESTIMATE.md) · [Security & IAM](SECURITY_AND_IAM_DESIGN.md) · [Failure & recovery](FAILURE_RECOVERY_DESIGN.md) · [Decisions](ARCHITECTURE_DECISIONS.md) · [Phase 3 plan](PHASE_3_IMPLEMENTATION_PLAN.md)

## 1. Summary
- **Application:** the Next.js application stays on **Vercel**, with functions pinned to `bom1` (Mumbai). No backend rewrite. [REC]
- **Database:** PostgreSQL moves (later, after an approved migration) to **Cloud SQL for PostgreSQL 16, Enterprise edition, regional HA, asia-south1**. Vercel connects through the **Cloud SQL Node.js connector with IAM database authentication**, using short-lived Google credentials from **Workload Identity Federation (WIF) with Vercel's OIDC token**. No authorised networks are opened and no service-account keys exist. [REC][VAL]
- **Files:** learner answers, materials and exports move to private **GCS** buckets using signed URLs. Proctoring snapshots (≤1 MB, [CODE] `src/lib/proctoring/evidence.ts:30`) keep the current server-side upload path, now into GCS. [REC]
- **Background work:** a **pg-boss** queue in the same PostgreSQL database. Jobs are consumed by a **Cloud Run worker pool** built from the same repository. [REC]
- **Shared state:** **Upstash Redis (AWS ap-south-1, Mumbai)** over HTTPS holds only short-lived, rebuildable state: rate limits, presence, the event fan-out stream, and the learner-facing exam-content cache. [REC]
- **Capacity:** the design targets **100 simultaneous candidates**. This is a **target, not a proven capacity**. It is accepted only after the load tests in [PHASE_3_IMPLEMENTATION_PLAN.md](PHASE_3_IMPLEMENTATION_PLAN.md) (and later phases) pass.

## 2. Current architecture (what changes and why) [CODE]

| Area | Today | Problem for production |
|---|---|---|
| Database | Prisma 7 + `@prisma/adapter-pg`, `new PrismaPg({ connectionString })`, no pool settings (`src/server/db.ts:7`). Local `.env` points at the Supabase pooler in Tokyo (Phase 1 audit) | Region and pool fan-out on serverless; transaction timeouts seen in production (`P2028`, batch password reset) |
| Storage | `SupabaseStorage` driver (`src/server/storage/index.ts:118-124`); uploads buffered through functions (`src/server/files/http.ts:92-108`); answer files ≤50 MB, materials ≤25 MB (`src/lib/files/types.ts:52,64`) | Above Vercel's 4.5 MB request body limit [DOC https://vercel.com/docs/functions/limitations] |
| Live events / presence | In-memory per process (`src/server/realtime/bus.ts:33,77`, `src/server/realtime/presence.ts:66,93`) | Wrong across multiple Vercel instances |
| Rate limiting | In-memory (`src/server/security/login-throttle.ts:20`, `rate-limit.ts:29`) | Bypassable across instances |
| Background work | Lazy sweeps inside requests (`src/server/services/assessments.ts:63`, `attempts.ts:194-206`); email via `after()` (`src/server/email/outbox.ts:134`) or a manual script (`scripts/outbox-worker.ts`) | Time-driven behaviour depends on page views; no durable retries |
| Evidence retention | None (`src/server/services/proctoring-evidence.ts:30-33`) | 12-month retention required |

## 3. Target architecture

```mermaid
flowchart TB
  subgraph Users
    LB[Learner browser]
    SB[Staff browser: admin · proctor · examiner]
  end

  subgraph Vercel["Vercel Pro · functions pinned to bom1 (Mumbai)"]
    WEB[Next.js app: pages, Server Actions, API routes, SSE]
  end

  subgraph AWSM["Upstash · AWS ap-south-1 (Mumbai)"]
    RT[(Redis 'rt': rate limits · presence · event streams<br/>eviction OFF)]
    CA[(Redis 'cache': exam-content projection<br/>eviction ON)]
  end

  subgraph GCP["Google Cloud · asia-south1 (Mumbai)"]
    SQL[(Cloud SQL PostgreSQL 16<br/>Enterprise · regional HA · PITR<br/>connector-only · IAM DB auth)]
    WP[Cloud Run worker pool<br/>same repo image · pg-boss consumer]
    FILES[(GCS bucket: answers · materials · exports)]
    EVID[(GCS bucket: camera + screen evidence)]
    SM[Secret Manager]
    LOG[Cloud Logging / Monitoring]
    WIF[Workload Identity Federation<br/>pool: Vercel OIDC]
  end

  LB -->|HTTPS| WEB
  SB -->|HTTPS| WEB
  WEB -->|"Cloud SQL Node.js connector (mTLS) + IAM auth"| SQL
  WEB -->|HTTPS REST| RT
  WEB -->|HTTPS REST| CA
  WEB -->|"OIDC token → STS → impersonate SA"| WIF
  WEB -->|"server-side object writes (evidence) + signBlob"| EVID
  WEB -->|signBlob for signed URLs| FILES
  LB -. "signed PUT (answers ≤50 MB)" .-> FILES
  SB -. "signed GET (60 s)" .-> FILES
  SB -. "signed GET (60 s)" .-> EVID
  WP -->|"connector (IAM, private/public)"| SQL
  WP --> FILES
  WP --> EVID
  WP -->|HTTPS REST| RT
  WP --> SM
  WP --> LOG
  WEB -. "logs / drains" .-> LOG
```

## 4. Components

| Component | Runs on | Responsibility | Scales how | Label |
|---|---|---|---|---|
| Web application | Vercel Pro (Fluid compute), `bom1` | All pages, Server Actions, exam API, SSE streams, signed-URL issuance, evidence uploads | Vercel autoscaling; small per-instance DB pool | [REC] |
| Database | Cloud SQL PostgreSQL 16, Enterprise, regional HA | System of record: answers, attempts, results, audit, the pg-boss queue | Vertical tier changes; read replica for reporting later | [REC][VAL sizing] |
| Worker | Cloud Run **worker pool** (GA since 2026-04-14 [DOC https://cloud.google.com/run/docs/release-notes]) | pg-boss consumers and cron: deadline sweep, status transitions, email outbox, retention, upload finalisation and scan, exports | Instance count; per-queue concurrency | [REC] |
| Queue | pg-boss schema in Cloud SQL | Durable jobs, enqueued inside business transactions via `fromPrisma(tx)` [DOC https://github.com/timgit/pg-boss docs/api/adapters.md] | Grows with the database | [REC][VAL] |
| Shared state | Upstash Redis, two databases (`rt`, `cache`), AWS ap-south-1 | Rate limits, presence, event fan-out, exam-content cache | Pay-as-you-go commands; fixed plan if cheaper | [REC] |
| Object storage | GCS (two private buckets) | Answers, materials, exports; camera and screen evidence | Managed | [REC] |
| Identity | WIF pool for Vercel; attached service accounts on Cloud Run | No stored keys | — | [REC] |
| Observability | Vercel logs + Cloud Logging/Monitoring (log bucket ≥180 days) | Errors, timings, queue health, DB health | — | [REC] |

## 5. What stays together and what scales separately
- **Stays together:** all domain logic in one Next.js codebase. The worker runs the **same code** (shared `src/server/services`) with a different entrypoint, so business rules are never duplicated. [REC]
- **Scales independently:** web (Vercel), worker (Cloud Run instances), database (tier), Redis (plan).
- **Not introduced:** microservices, Kubernetes, MySQL, Memorystore (in the initial phase), Vercel Secure Compute.

## 6. Key flows (summary; detail in the linked documents)

| Flow | Design |
|---|---|
| Exam start | Session check → one short transaction (candidate lock, attempt create, audit) → learner-facing content from the Redis cache, or from PostgreSQL on a miss or outage ([UPSTASH_REDIS_DESIGN.md](UPSTASH_REDIS_DESIGN.md)) |
| Autosave | Route handler → one short transaction under the attempt row lock (existing `clientSeq` rules) → 200 only after commit. Redis is not involved in persistence. |
| Submit | One transaction (answers + status + audit + `boss.send(..., { db: fromPrisma(tx) })` for follow-up jobs). Idempotent on retry. |
| Proctoring events | Persist to PostgreSQL → `XADD` the event ID to the Upstash stream → SSE routes on every instance deliver it → on reconnect, the client replays from PostgreSQL by last event ID |
| Evidence | Browser → Vercel route (≤1 MB JPEG, existing validation) → GCS evidence bucket (server write) → DB row |
| Answer / material files | Vercel authorises and issues a signed PUT for a server-generated key → browser uploads to GCS → finalise call → worker validates (type, size, macros, malware) → attachment becomes visible |
| Time-driven work | pg-boss cron in the worker. Request-time deadline checks (`autoSubmitIfDue`, [CODE] `src/server/services/attempts.ts:177-188`) **remain** the correctness backstop. |

## 7. Migration principle
Every new integration sits behind configuration (`DB_CONNECTOR`, `STORAGE_DRIVER=gcs`, `REDIS_*`, `WORKER_ENABLED`), so the current Supabase setup keeps working and rollback is a configuration change until cut-over. Supabase integrations are removed only after their replacements pass testing and the rollback window closes. [REC]
