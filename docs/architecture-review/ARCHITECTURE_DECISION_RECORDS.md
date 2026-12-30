# Architecture Decision Records

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Originally dated 2026-11-19, when all decisions were pending.
>
> **Revision 3 (2026-11-26): aligned with the approved [ARCHITECTURE_DESIGN.md](../ARCHITECTURE_DESIGN.md) revision 3.** ADR-001, ADR-002, ADR-004 and ADR-005 now record the approved decisions. ADR-007 to ADR-010 are new. ADR-003 and ADR-006 are unchanged and still pending. Where an ADR says a detail is **open**, the approval does not decide it. The original options, context and recommendations are kept for the record.

---

## ADR-001 — PostgreSQL vs MySQL

**Status:** **Decided (2026-11-20; reaffirmed 2026-11-26): MySQL 8.4 on Cloud SQL is the final database**, to comply with the company database standard. This overrides the technical recommendation below, which is kept for the record.

**Transition.** PostgreSQL remains the **intermediate baseline**: the application keeps running on it while reliability work is done and a baseline load test is passed. MySQL compatibility must be **demonstrated before the application migrates** (ARCHITECTURE_DESIGN.md §8, Phase 3a gate). New components avoid unnecessary PostgreSQL-specific dependencies. The port, migration and testing plan is in [ARCHITECTURE_DESIGN.md](../ARCHITECTURE_DESIGN.md) §3, §7 and §8 (Phases 3a and 3b).

**Open (not decided by this ADR):** collation, transaction isolation level and deadlock-retry policy, connection pooling, Cloud SQL edition and tier, and the Prisma MySQL adapter / connector compatibility (ARCHITECTURE_DESIGN.md §9 #1–#4, #11).

**Context.** A move to MySQL was proposed. The schema and code use PostgreSQL features [Verified]: 2 `String[]` columns (`AttemptResponse.selectedOptionIds` — core to answers and scoring — and `PaperQuestion.allowedFileTypes`), 30 native enums, 4 `Json` columns, 7 `Decimal(7,2)`, 12 case-insensitive filters (`mode: "insensitive"`, unsupported by Prisma on MySQL), and 4 raw SQL statements using `RETURNING`, `FOR UPDATE SKIP LOCKED` inside an `UPDATE … WHERE id IN (SELECT …)`, `make_interval`, and `UPDATE … FROM (VALUES …)`. Prisma maps `String` to `VARCHAR(191)` on MySQL, so long text fields (question text, answers up to 20,000 characters) need explicit sizing. Concurrency control (attempt row lock, idempotent submit) was designed and tested around PostgreSQL's default READ COMMITTED isolation; MySQL InnoDB defaults to REPEATABLE READ with gap locking.

| Option | Pros | Cons |
|---|---|---|
| Keep PostgreSQL (Supabase or Cloud SQL) | Zero schema/SQL change; proven locking behaviour; rich managed offerings in Mumbai | — |
| MySQL (e.g. Cloud SQL for MySQL) | Familiar to some teams | ~15–25 engineer-days port (schema, arrays→JSON, raw SQL, collation, concurrency re-validation, data migration); risk concentrated in the exam engine that just failed under load; no identified performance or cost advantage at this scale |

**Recommendation at the time (2026-11-19) — not adopted.** Keep PostgreSQL. **Consequence:** no database-engine migration; if hosting moves to GCP later, use Cloud SQL for PostgreSQL (≈3–5 days instead of 15–25). *This alternative was rejected by the 2026-11-20 decision above; the risks it lists are handled by the Phase 3a compatibility gate and the Phase 3b exit criteria.*

---

## ADR-002 — Vercel vs Google Cloud hosting

**Status:** **Decided (2026-11-26): Vercel Pro for the web application, functions pinned to `bom1`** (co-located with Cloud SQL in asia-south1). The re-evaluation at the 500-learner stage stays. Background work runs on Cloud Run (ADR-008), not on Vercel.

**Context.** The app runs on Vercel today with no `vercel.json` and no region pin [Verified]; the Vercel default function region is `iad1` (https://vercel.com/docs/regions, checked 2026-11-19) while the database appears to be in Tokyo [Verified locally, production unverified]. Vercel Hobby forbids commercial use (https://vercel.com/legal/terms §4). Vercel limits [checked 2026-11-19, https://vercel.com/docs/functions/limitations]: request/response body 4.5 MB; Pro max duration 800 s; memory up to 4 GB / 2 vCPU. Cloud Run: timeout up to 3,600 s, concurrency up to 1,000 per instance (https://docs.cloud.google.com/run/docs/configuring/request-timeout, …/about-concurrency).

| Option | Pros | Cons |
|---|---|---|
| Vercel Pro (pinned region) | No re-platforming; CDN, TLS, previews, firewall included; low ops | Long-lived SSE costs a function per stream; 4.5 MB body limit (solved by direct uploads); less control over pools |
| Cloud Run (Docker, Next.js standalone) | Long requests, high per-instance concurrency (good for SSE), min instances, VPC to Cloud SQL, everything in one GCP project | New Dockerfile, CI/CD, LB, Cloud Armor, secrets, logging to set up and operate; ~5–8 engineer-days + ongoing ops |
| Split: Vercel frontend + Cloud Run backend | Independent scaling | Rewrite of 68 Server Actions + 35 server-rendered pages into an HTTP API, cross-domain auth/CSRF (~35–60 days) |

**Recommendation.** Stay on Vercel Pro, pin the function region, fix the code. **Consequence:** the platform question is revisited with data; Cloud Run remains the preferred fallback for the realtime component or the whole app.

---

## ADR-003 — Next.js backend vs separate Node.js backend

**Status:** Pending — recommended: **keep the Next.js backend (modular monolith).**

**Context.** Business logic already lives in a framework-independent service layer (`src/server/services/`, 33 modules) called from pages, Server Actions and route handlers [Verified]. The exam-critical paths are moving to plain route handlers (working tree), which are equivalent to a REST API.

| Option | Pros | Cons |
|---|---|---|
| Keep Next.js backend | No rewrite; one deployment; shared types | Server Actions queue per client (mitigated by route handlers for exam paths) |
| Separate Node.js API service | Independent deploy/scale; reusable by future mobile/partner clients | 35–60 engineer-days; cross-origin auth, CORS, CSRF rework; two deployments to operate |

**Recommendation.** Keep the monolith; extract only the realtime component if load tests require it. **Consequence:** a separate API is deferred until there is a non-web client or a measured scaling need.

---

## ADR-004 — Supabase Storage vs Google Cloud Storage

**Status:** **Decided (2026-11-26): Google Cloud Storage**, private bucket(s) in asia-south1, behind the existing `StorageProvider` interface (new `gcs` driver), with signed direct uploads and retention. This replaces the original recommendation below. Supabase Storage stays in use only until the object migration (ARCHITECTURE_DESIGN.md §7 step 4).

**Open (not decided by this ADR):** bucket layout (one vs separate evidence bucket), retention periods (legal input), malware-scanning engine, and the upload size policy.

**Context.** Storage is behind a `StorageProvider` interface with a Supabase driver; buckets are private; evidence is viewed through 60 s signed URLs [Verified]. Prices [checked 2026-11-19]: Supabase Pro includes 100 GB, then $0.0213/GB (https://supabase.com/pricing); GCS Standard ≈ $0.020/GB-month in us-central1 (https://cloud.google.com/storage/pricing; Mumbai rate not captured). Modelled evidence volume: ~3.3 MB per learner-exam-hour (see [SCALABILITY_AND_LOAD_TEST_PLAN.md](SCALABILITY_AND_LOAD_TEST_PLAN.md)).

| Option | Pros | Cons |
|---|---|---|
| Supabase Storage | Already integrated; no migration; same vendor as DB | Fewer lifecycle-policy features (retention via our own job) |
| Google Cloud Storage | Native lifecycle rules, IAM, uniform bucket access, signed URLs v4 | New driver (~4–7 days incl. object migration); only valuable if the platform moves to GCP |

**Recommendation at the time (2026-11-19) — superseded.** Keep Supabase Storage. **Consequence:** GCS adoption is tied to any future decision to move compute/DB to GCP. *That condition is now met: the approved architecture moves the database to Cloud SQL and the worker to Cloud Run.*

---

## ADR-005 — Redis vs alternative real-time infrastructure

**Status:** **Decided (2026-11-26): Upstash Redis** (Mumbai) for rate limiting, presence and short-lived caches, with **Redis pub/sub as the approved direction for cross-instance SSE fan-out.** Redis is never a system of record.

**Open (not decided by this ADR):**
- How subscriptions are held inside serverless SSE: Upstash REST streaming subscriptions, whose held-subscription billing is undocumented. Needs a spike with agreed acceptance criteria.
- The fallback if the spike fails: a Redis stream read on a short loop, or a dedicated realtime gateway. Adopting a fallback needs a recorded decision.
- Database layout and eviction policy per use.
- Mumbai region availability.

**Context.** Event bus, presence and login throttle are in-process [Verified: `src/server/realtime/bus.ts`, `presence.ts`, `security/rate-limit.ts`], so they are wrong or weak across serverless instances. The code already isolates them behind small interfaces.

| Option | Pros | Cons |
|---|---|---|
| Managed Redis (Upstash) | TTL keys for presence, atomic counters for rate limits, pub/sub/streams for fan-out; pay-per-command ($0.20/100K, https://upstash.com/pricing/redis); fits the existing interfaces | New dependency; long-lived subscriptions inside serverless SSE need a spike; region availability in Mumbai unconfirmed |
| Supabase Realtime (Broadcast) | Same vendor; managed WebSockets | Browser would need a Supabase client and auth integration (today the frontend never talks to Supabase); larger change |
| PostgreSQL-only (tables + polling / LISTEN-NOTIFY) | No new service | Polling adds DB load at 300+ learners; LISTEN needs a dedicated connection (not via transaction pooler) |
| Memorystore (GCP) | Native in GCP | Only sensible with GCP compute (VPC); pricing page unavailable when checked |

**What goes in Redis:** rate-limit counters, presence (TTL keys), live-event fan-out, short-lived caches of immutable exam content. **What does not:** answers, attempts, submissions, sessions as source of truth, anything that must survive a Redis outage — the database remains the system of record (PostgreSQL during the baseline, MySQL 8.4 finally), and the app must degrade to polling if Redis is unavailable. Pub/sub keeps no history, so clients reconnecting after a missed message re-read state from the database.

---

## ADR-006 — Modular monolith vs microservices

**Status:** Pending — recommended: **modular monolith.**

**Context.** One team, one product, strongly related data (attempts, responses, proctoring, results), and the reliability problems are inside individual request paths, not caused by coupling between modules.

| Option | Pros | Cons |
|---|---|---|
| Modular monolith | Simple deploys, transactions across modules, shared types, low ops | Must keep module boundaries disciplined |
| Microservices | Independent scaling/deploy | Distributed transactions for submit/evaluation, more infrastructure, more failure modes; no current requirement justifies it |

**Recommendation.** Monolith; the only candidate for extraction is the realtime/streaming component, and only if measured. **Consequence:** no service mesh, message bus, Kubernetes or per-service databases in this roadmap.

---

## ADR-007 — Durable background jobs: application-owned jobs table

**Status:** **Decided (2026-11-26): an application-owned `jobs` table** in the system-of-record database, generalising the existing email-outbox pattern (`src/server/email/outbox.ts`: lease, retry with backoff, `FOR UPDATE SKIP LOCKED`). See [ARCHITECTURE_DESIGN.md](../ARCHITECTURE_DESIGN.md) §4.

**Context.** Follow-up work (deadline sweeps, status transitions, email delivery, exports, retention, upload finalisation) must exist if and only if the business transaction that caused it commits. Today it runs lazily inside user requests or through `after()` and a manually started poller.

| Option | Pros | Cons |
|---|---|---|
| Application-owned jobs table | Enqueued in the same transaction ("commit ⇒ job exists"); works on PostgreSQL now and MySQL 8.4 later; pattern already proven in the outbox | About 3–5 days of runner code that must be well tested; leases, retries and cron are ours to maintain |
| pg-boss / graphile-worker | Mature, feature-rich | **PostgreSQL-only**: incompatible with the final MySQL 8.4 database, so they would have to be replaced at the engine move |
| BullMQ (Redis) | Mature | Cannot enqueue inside the database transaction; makes Redis hold durable work, which this architecture rules out |

**Consequences.** No PostgreSQL-only queue library is introduced, including during the PostgreSQL baseline. Phase 3A's pg-boss results are historical evidence only (see `docs/implementation/phase-3a/`).

**Open (not decided by this ADR):** table schema and indexes; lease, retry, backoff and dead-letter policy; the cron mechanism; and how the claim and update statements run on both engines. `FOR UPDATE SKIP LOCKED` exists on both; `UPDATE … RETURNING` does not exist on MySQL (ARCHITECTURE_DESIGN.md §9 #13).

---

## ADR-008 — Worker runtime: Cloud Run

**Status:** **Decided (2026-11-26): the worker runs on Cloud Run (asia-south1)**, built from the same repository and image as the web application, executing jobs from the ADR-007 jobs table.

**Context.** Vercel functions are request-scoped and unsuitable for continuous polling, scheduled sweeps or long jobs. Cloud Run runs containers close to Cloud SQL, with an attached service account and no stored keys.

**Consequences.**
- A container build of the application with a worker entry point.
- A dedicated least-privilege service account.
- The worker reaches Cloud SQL through private IP or the connector.
- Request-time deadline enforcement stays in the web role as the correctness backstop.

**Open (not decided by this ADR):**
- Cloud Run form: a service with min 1 instance (ARCHITECTURE_DESIGN.md §4) vs a worker pool (proposed in the Phase 2 design).
- How scheduled jobs are triggered: in-process schedule vs Cloud Scheduler.
- Instance count and worker concurrency.
- Provisioning needs separate approval.

---

## ADR-009 — Runtime: Node.js 24.x

**Status:** **Decided (2026-11-26): Node.js 24.x** for the web application (Vercel project setting) and the worker image.

**Context.** `package.json` declares `"node": ">=20.9"`, which Phase 3A found already too low for the installed dependency set. On Vercel, an open range floats to the newest major. Node 20 is deprecated on Vercel (Phase 3A, `NODE_AND_DEPENDENCY_COMPATIBILITY.md`). Local development already uses Node 24.

**Consequences.** Pin one major everywhere: `engines`, the Vercel project setting, the worker base image and CI. Upgrades to a later major are deliberate decisions.

**Open (not decided by this ADR):** when the `engines` change lands (an implementation task, separate from this documentation change), and the patch-level policy.

---

## ADR-010 — Vercel → Cloud SQL connectivity

**Status:** **Decided (2026-11-26) as the approved direction:**
- The web role connects to Cloud SQL through the **Cloud SQL Node.js connector** with **IAM database authentication**.
- It obtains Google credentials from **Vercel OIDC → Workload Identity Federation** (impersonated service account).
- No service-account keys and no authorised IP ranges.

The fallback, if this path fails validation, is Vercel Static IPs on authorised networks with TLS and password authentication. Adopting the fallback needs a recorded decision.

**Context.** See ARCHITECTURE_DESIGN.md §6. Phase 3A analysed this path on PostgreSQL only, covering the token supplier and refresh-error mitigations. Phase 3B.1 prepared a staging spike but did not run it.

**Open (not decided by this ADR) — must be demonstrated in the Phase 0 / 3a spikes before the application migrates:**
- Which Prisma 7 MySQL driver adapter is used. Whether it accepts the connector's connection (the connector documents MySQL use through `mysql2`; Prisma's MySQL path uses a MariaDB-driver adapter) [unverified].
- The MySQL IAM authentication flag and the IAM user naming for service accounts [unverified].
- Token refresh behaviour from Vercel over a multi-hour soak on MySQL [unverified].
- Pool sizing against the instance's `max_connections`.
- Whether any managed pooling is usable through the connector [unverified for MySQL].
