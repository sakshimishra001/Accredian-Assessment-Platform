# Phase 2 — Background Worker and Durable Queue

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** the queue-library choice (pg-boss, compared with Graphile Worker). Both are PostgreSQL-only; the approved direction is an application-owned jobs table (ADR-007). The Node ≥ 22 prerequisite is replaced by Node.js 24.x (ADR-009). Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the Cloud Run runtime analysis (service vs worker pool), which feeds the open questions in ADR-008, and the job inventory. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL].

## 1. Why a worker [CODE]

| Work today | Where | Problem |
|---|---|---|
| Assessment status changes (SCHEDULED → ACTIVE → ENDED) | `syncTimeBasedStatuses` (`src/server/services/assessments.ts:63`), called lazily on many reads | Happens only when someone loads a page |
| Auto-submit of expired attempts (sweep) | `closeExpiredAttempts` (`src/server/services/attempts.ts:194-206`), one transaction per attempt, called from reads | Large catch-up inside a user request |
| Email delivery | `after()` (`src/server/email/outbox.ts:134`) + manual `npm run outbox:work` (`scripts/outbox-worker.ts`) | Retries need a process that nobody runs |
| Reminders / "starting soon" | Configurable, no dispatcher | Never sent |
| Evidence retention | None (`src/server/services/proctoring-evidence.ts:30-33`) | 12-month requirement unmet |

**Not duplicated:** request-time correctness stays where it is. Every exam write still locks the attempt and calls `autoSubmitIfDue` ([CODE] `attempts.ts:177-188`). The worker only replaces **sweeps, delivery and scheduled work**, and the existing outbox claim logic (`SKIP LOCKED`, `src/server/email/outbox.ts:62-72`) is reused, not rewritten. [REC]

## 2. Queue library: pg-boss vs Graphile Worker

Sources (2026-11-23): github.com/timgit/pg-boss (README, docs/api/*.md, docs/introduction.md), worker.graphile.org/docs, github.com/graphile/worker, registry.npmjs.org.

| Criterion | pg-boss | Graphile Worker |
|---|---|---|
| Latest | 12.39.0 (2026-11-21), very active | 0.18.0 (2026-09-08), pre-1.0, breaking changes in 0.18 (ESM-only) |
| Licence | MIT | MIT |
| Minimum Node / PostgreSQL | **Node ≥ 22.12**, PG ≥ 13 | **Node ≥ 22.18**, PG ≥ 12 |
| **Enqueue inside a Prisma interactive transaction** | **Documented**: `boss.send(name, data, { db: fromPrisma(tx) })`, "Requires Prisma v7+ with @prisma/adapter-pg"; rolls back with the transaction [DOC docs/api/adapters.md] | Possible via `SELECT graphile_worker.add_job(...)` with `tx.$executeRaw` [A], **not documented for Prisma**; `add_job` requires database-owner privileges or a SECURITY DEFINER wrapper [DOC docs/sql-add-job] |
| Pickup | Polling (default 2 s, min 0.5 s); LISTEN/NOTIFY optional with automatic fallback | LISTEN/NOTIFY always on (cannot be disabled); polling for scheduled jobs |
| Behind a transaction-mode pooler | Works (polling) | LISTEN can silently fail; worker must connect directly |
| Retries | `retryLimit` (default 2), `retryBackoff` (off by default) — **must be configured** | Exponential backoff on by default (25 attempts) |
| Dedup / singleton | `singletonKey`, queue policies (`singleton`, `stately`, …) | `job_key` modes |
| Cron | `schedule()` (cron/RRULE, time zones, duplicate-safe across instances) | crontab (duplicate-safe, backfill) |
| Dead letter / retention | Dead-letter queues + redrive; completed jobs removed after 7 days by default | Permanently failed jobs kept until cleanup |
| Shutdown | Call `stop({ timeout })` yourself | Handles SIGTERM itself |
| Observability | Events, OpenTelemetry, dashboard package | Worker events |
| Semantics | At-least-once (documented) | At-least-once |

**Recommendation: pg-boss 12.x** [REC]. It provides documented transactional enqueue for our exact Prisma 7 + `@prisma/adapter-pg` stack, works with or without a pooler, and has stronger operations features. Trade-offs:
- Retry and backoff defaults must be set explicitly per queue.
- SIGTERM handling must be wired manually.
- About 2 s pickup latency unless LISTEN is enabled on a direct connection.
- No published throughput figures, so it must be load-tested.

**Prerequisite:** both libraries need **Node ≥ 22**. The project declares `"node": ">=20.9"` ([CODE] `package.json:36-38`). Runtime: Vercel project Node version plus the worker image use Node 22 or 24 [VAL]. (The local machine runs Node 24.13 [M Phase 1].)

## 3. Runtime: Cloud Run worker pool

| Option | Fit | Cost basis (asia-south1, Tier 1) [DOC https://cloud.google.com/run/pricing] |
|---|---|---|
| **Worker pool** (GA 2026-04-14; no HTTP endpoint; for pull workloads) [DOC https://cloud.google.com/run/docs/release-notes, …/deploy-worker-pools] | **Best fit** for a queue consumer [REC] | CPU $0.000011244/vCPU-s, memory $0.000001235/GiB-s; free 384,204 vCPU-s and 728,744 GiB-s per month |
| Service with min instances + instance-based billing | Works; needs an HTTP port | CPU $0.000018/vCPU-s, memory $0.000002/GiB-s |
| Vercel Cron → HTTP job route | Simple, but jobs bounded by function duration, no durable consumer | Vercel usage |

Configuration [REC][VAL]:
- 1 instance (100 learners), 1 vCPU, 1 GiB, Node 22/24, region asia-south1.
- Attached service account `sa-worker`.
- Cloud SQL via the Node connector (IAM) or private IP with Direct VPC egress [DOC https://docs.cloud.google.com/sql/docs/postgres/connect-run].
- SIGTERM → `boss.stop({ timeout: 8000 })` (the grace period is **10 s** [DOC https://cloud.google.com/run/docs/container-contract]).
- Scale to 2 instances when queue age p95 exceeds 60 s.

## 4. Queues and jobs (initial)

| Queue | Trigger | Replaces | Idempotency | Retry policy [REC] |
|---|---|---|---|---|
| `attempts.close-expired` | cron every 30 s | lazy `closeExpiredAttempts` sweep on reads | Conditional update `status = IN_PROGRESS AND deadline passed` (set-based); re-run is a no-op | singleton; retry 3, backoff |
| `assessments.sync-status` | cron every 30 s | lazy `syncTimeBasedStatuses` on reads | Conditional `updateMany where status = old` ([CODE] `applyTransition`) | singleton |
| `email.deliver` | after enqueue + cron 1 min | `after()` + manual script | Existing claim with lease + `dedupeKey` ([CODE] `email/outbox.ts`) | retry 5, backoff |
| `email.reminders` | cron 5 min | missing feature | Dedupe key per (assessment, event, learner) | singleton |
| `evidence.retention` | cron daily | missing | Delete DB row → delete object (object delete is idempotent) | retry 5 |
| `files.finalize-upload` | enqueued by finalise route (in transaction) | in-request validation for large files | Status check before processing | retry 3 |
| `files.scan` | after finalise | missing scanner | Status machine `PENDING → CLEAN/FLAGGED` | retry 3 |
| `reports.export` | admin request (later phase) | in-request CSV/PDF | Output keyed by request ID | retry 2 |

Removing the read-time calls is a **separate later step**, done only after the worker has run reliably on staging (rollback = re-enable). [REC]

## 5. Transactional enqueue pattern [REC][VAL]
```ts
// inside an existing service transaction (illustrative, not implemented)
await db.$transaction(async (tx) => {
  // ... business writes (e.g. submit) ...
  await boss.send("results.materialise", { attemptId }, { db: fromPrisma(tx), singletonKey: attemptId });
});
```
- Web functions create **no** pg-boss workers. They only `send` through `fromPrisma(tx)`, using a pg-boss instance with `supervise: false`, `migrate: false`, `schedule: false` [DOC docs/api/constructor.md] [VAL].
- The worker owns schedules, maintenance and consumption, using its own pool.
- Schema `pgboss` is installed by a controlled migration step (CLI) with `migrate: false` in production [REC].

## 6. Failure handling
| Case | Behaviour |
|---|---|
| Worker restarts mid-job | Job lease expires (`expireInSeconds`) and is retried. Tasks are idempotent (section 4). |
| Duplicate job | Singleton keys + idempotent tasks. Auto-submit is a conditional update, so it can't double-submit. |
| Worker down | Request-time deadline enforcement continues. Emails queue. Alert on queue age above 2 min. |
| Poison job | After retries → dead-letter queue, alert, manual redrive |

## 7. Monitoring
Queue depth and oldest-job age per queue; failures; dead-letter count; worker liveness (heartbeat job every minute). Log lines are structured JSON with `jobId`, `queue`, `attemptId` and never answer content.
