# Target Architecture (Recommended: Option A+ — Strengthened Modular Monolith)

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Status: **proposal, pending team approval.** Decisions are recorded in [ARCHITECTURE_DECISION_RECORDS.md](ARCHITECTURE_DECISION_RECORDS.md).

## 1. Principles

1. **Fix reliability before changing platforms.** The known failures (lost answers, delayed submissions, transaction timeouts) are caused by request design, query patterns, in-memory state and probable region placement — not by the choice of Next.js, PostgreSQL or Vercel.
2. **One deployable application (modular monolith)** until a measured need justifies splitting. The service layer (`src/server/services/`) already provides the module boundaries a later split would use.
3. **Co-locate compute and data**, preferably in India (Mumbai).
4. **Shared state outside the process** for anything that must be consistent across instances (presence, live events, rate limits).
5. **Prove capacity by load test**, stage by stage, with database-level verification.

## 2. Target topology

```mermaid
flowchart TB
  subgraph Users
    LB[Learner browser]
    PB[Proctor / Admin / Examiner browser]
  end

  subgraph Edge["Vercel edge (CDN, TLS, Firewall rate limits)"]
    CDN[Static assets + MediaPipe model<br/>immutable cache]
  end

  subgraph App["Vercel Pro — Next.js modular monolith<br/>functions pinned to the database region (bom1 Mumbai target)"]
    UI[Server Components / UI]
    EX[Exam API routes<br/>responses · submit · clock · presence · evidence]
    ADM[Server Actions<br/>admin · examiner · proctor]
    RT[SSE routes<br/>proctor + learner streams]
    CRON[Vercel Cron routes<br/>outbox · retention · auto-close]
    SVC[Service layer]
  end

  subgraph Data["Same region as App"]
    PG[(Supabase PostgreSQL Pro<br/>transaction pooler · daily backups + PITR)]
    RD[(Managed Redis — Upstash<br/>rate limits · presence · pub/sub)]
    OS[(Supabase Storage — private buckets<br/>files · evidence · reports)]
  end

  subgraph Ops
    SEN[Error tracking — Sentry]
    LOG[Log drain / retention ≥180 days]
    UP[Uptime + alerting]
    CI[GitHub Actions CI<br/>lint · typecheck · unit · integration with Postgres]
  end

  LB --> CDN
  PB --> CDN
  CDN --> UI
  LB --> EX
  LB --> RT
  PB --> ADM
  PB --> RT
  UI --> SVC
  EX --> SVC
  ADM --> SVC
  RT --> RD
  CRON --> SVC
  SVC --> PG
  SVC --> RD
  SVC --> OS
  LB -. signed upload URL .-> OS
  PB -. 60 s signed view URL .-> OS
  App --> SEN
  App --> LOG
  UP --> App
  CI --> App
```

## 3. Components

| Component | Decision | Why | When |
|---|---|---|---|
| **Next.js app on Vercel Pro** | Keep; pin function region to the DB region | Existing app works; Vercel Hobby forbids commercial use (https://vercel.com/legal/terms §4, checked 2026-11-19); `bom1` Mumbai is available (https://vercel.com/docs/regions) | Phase 0–1 |
| **PostgreSQL (Supabase Pro)** | Keep PostgreSQL; move project to `ap-south-1` Mumbai with the app (or pin app to Tokyo as an interim step) | No migration of schema or SQL; Supabase offers Mumbai (https://supabase.com/docs/guides/platform/regions) | Interim pin Phase 0; region move Phase 1 |
| **Connection pooling** | Transaction-mode pooler for app traffic; explicit small per-instance pool; direct URL only for migrations | Serverless instances multiply pools | Phase 1 |
| **Managed Redis (Upstash)** | Add for rate limiting, presence, cross-instance event fan-out | Fixes in-memory state across instances; serverless-friendly pricing (https://upstash.com/pricing/redis) | Phase 2 (rate limiting can be Phase 1) |
| **Object storage (Supabase Storage)** | Keep; add direct-to-storage signed uploads; lifecycle/retention job | Already integrated behind `StorageProvider`; avoids the 4.5 MB function body limit | Phase 1 |
| **Scheduled jobs (Vercel Cron)** | Outbox delivery, evidence retention, set-based auto-close of expired attempts, session cleanup | Nothing runs on a schedule today | Phase 2 |
| **Error tracking (Sentry)** | Add | No visibility of production errors today | Phase 1 |
| **Logs** | Structured JSON logs (attempt timing already added in working tree) + log drain with ≥180-day retention | CERT-In log retention; incident analysis | Phase 1 |
| **Uptime / alerting** | External uptime check on a new health endpoint + alerts on 5xx rate, DB CPU/connections | No alerting today | Phase 1 |
| **CI** | GitHub Actions: lint, typecheck, unit, integration tests against a Postgres service container; Vercel deploys only after CI passes | Integration tests cannot run on the dev machine today | Phase 1 |
| **Environments** | Separate staging (own Supabase project + Vercel environment); previews never use production data | Load tests and previews must not touch production | Phase 1 |
| **WAF / DDoS** | Vercel Firewall (platform DDoS mitigation + rate-limit rules on login and exam APIs) | Edge protection without new infrastructure | Phase 1 |
| **Malware scanning** | Add a scanner behind `MalwareScanner` (e.g. ClamAV on a small container, or a cloud scanning API) | No scanning today (M-1) | Phase 2 |
| **Email provider** | Connect one (provider choice pending) | Credentials currently handed over manually | Phase 2 |

## 4. Application changes required (summary)

| Area | Change |
|---|---|
| Answer persistence | Ship the working-tree P0 fix after real-DB verification (route handlers, `AnswerSync`, bulk `writeAnswers`) — see §5 |
| Clock | Make the clock read-only (no row UPDATE); close expired attempts with one conditional UPDATE only when due |
| Transactions | Keep exam transactions to a fixed, small number of statements; set explicit `maxWait`/`timeout` only from measurements; avoid per-row loops (e.g. `attempt-extension.ts:170-173`, results N+1) |
| Auto-close | Replace per-attempt loop with a set-based close (single `UPDATE … RETURNING`) run by cron and on demand |
| Proctor dashboard | Bounded queries (paginate finished attempts); apply incremental event updates instead of a full re-render per event |
| Realtime | Replace `src/server/realtime/bus.ts` and `presence.ts` internals with Redis pub/sub and TTL keys behind the same interfaces |
| Rate limiting | Implement `RateLimitStore` on Redis (`src/server/security/rate-limit.ts` already defines the interface) |
| Uploads | Signed direct uploads to storage + server-side finalisation/validation; keep current limits or lower them |
| Content | Cache per-assessment exam content (identical for all learners) for the duration of the exam |
| Remaining exam Server Actions | Move proctoring/focus reports to route handlers so they never queue |
| Security | H-1 RLS/Data API, H-2 shared throttle, M-1..M-3 (see [SECURITY_AUDIT.md](SECURITY_AUDIT.md)) |

## 5. Answer persistence and submission architecture

### What already exists (verified in code)
| Capability | Where | Status |
|---|---|---|
| Per-answer `clientSeq`; server ignores older saves | `src/lib/validation/attempt.ts`, `writeAnswers` in `attempts.ts` | Committed |
| Attempt row lock serialising all writes | `lockInProgress` | Committed |
| Writes refused once attempt is not IN_PROGRESS | `saveResponses`, `withOpenAttempt` | Committed |
| Idempotent submit (`alreadySubmitted`), atomic submit with final answers | `submitAttempt` | Committed |
| Deadline enforced by server; auto-submit with answers saved in time | `autoSubmitIfDue` | Committed |
| Refresh rehydrates saved answers, clientSeq and remaining time from DB | `page.tsx` → `startOrResumeAttempt` → `buildView` | Committed |
| Route-handler transport with timeouts (not queued) | `/api/attempts/[id]/{responses,submit,clock}` | **Working tree only** |
| `AnswerSync`: single in-flight save, exponential backoff with jitter (2→30 s), server-confirmed "Saved", local recovery of unsaved answers, single-flight idempotent submit with retries, status check after failures | `src/lib/learner/answer-sync.ts` | **Working tree only** (30 unit tests) |
| Bulk `writeAnswers` (fixed statements per save) | `attempts.ts` | **Working tree only** |
| Structured timing logs for save/submit (no answer content) | `measured()` in `attempts.ts` | **Working tree only** |
| DB-level concurrency tests (duplicate/simultaneous submit, save-vs-submit race, 24–100 learners) | `tests/integration/submission-reliability.test.ts` | **Written, never run** |

### Submission state machine (existing states, target behaviour)
```mermaid
stateDiagram-v2
  [*] --> IN_PROGRESS: start (one per candidate attempt number)
  IN_PROGRESS --> IN_PROGRESS: autosave (clientSeq newer) / pause / resume / extend
  IN_PROGRESS --> SUBMITTED: learner submit (atomic: final answers + status + audit)
  IN_PROGRESS --> AUTO_SUBMITTED: deadline passed (any request or scheduled close)
  IN_PROGRESS --> TERMINATED: proctor/admin or violation limit
  SUBMITTED --> SUBMITTED: repeat submit → alreadySubmitted
  AUTO_SUBMITTED --> AUTO_SUBMITTED: repeat submit → alreadySubmitted
  note right of IN_PROGRESS
    Locked (lockedAt) is a flag on IN_PROGRESS:
    no writes, no submit, closes at deadline
  end note
```

### Behavioural contract (target)
| Concern | Rule |
|---|---|
| Acknowledgement | "Saved" only after a 2xx from the server for every changed answer |
| Retry | Exponential backoff with jitter; unlimited while answers are unsaved; never more than one save in flight |
| Idempotency | Saves: per-answer `clientSeq`. Submit: status check under row lock; repeats return the stored outcome |
| Conflict | Newer `clientSeq` wins; a second device/tab with older data cannot overwrite |
| Recovery | Unsaved answers kept in browser storage until confirmed; restored only if newer than the server copy; cleared on submit/termination |
| Transient failure on submit | Retry; if still failing, ask the server for status before telling the learner it failed; never show "submitted" without server confirmation |
| Audit | Start, submit, auto-submit, termination, lock, extension, violations already audited; add structured timing logs |
| Reconciliation (post-exam job) | No attempt IN_PROGRESS past deadline; no response `updatedAt` after `submittedAt`; one submit audit per closed attempt; evidence rows match stored objects |

## 6. Scaling strategy

| Stage | Learners | Expected configuration (to be confirmed by load test) |
|---|---:|---|
| 1 | 25–100 | Vercel Pro (functions in DB region), Supabase Pro Small–Medium compute, Redis pay-as-you-go |
| 2 | 300 | Supabase Medium–Large; check SSE function usage and cost on Vercel |
| 3 | 500 | Supabase Large; consider moving SSE/presence to a dedicated realtime service if Vercel limits or cost bite (trigger for ADR-005 revisit) |
| 4 | 1,000+ | Supabase XL or Cloud SQL; read replica for reports; dedicated realtime service; revisit Option B |

Triggers to revisit the architecture (any one): load tests fail acceptance at a stage after the code fixes; Vercel function/SSE cost exceeds an agreed threshold; data-residency or client contractual requirement for a GCP/India-only footprint; need for long-running jobs beyond function limits.
