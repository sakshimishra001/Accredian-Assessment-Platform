# Accredian Assessment Platform — Architecture Review and Proposal

| | |
|---|---|
| **Date** | 2026-11-19 |
| **Scope** | Full repository audit (`main@eedafa7` + uncommitted working tree), architecture options, capacity model, security, cost, roadmap |
| **Status** | **Proposal for technical review — all decisions pending approval** |
| **Enterprise follow-up** | [Enterprise architecture review — multi-tenancy, exam correctness, path to 5,000 learners](ENTERPRISE_ARCHITECTURE_REVIEW.md) |
| **Supporting documents** | [Current architecture](CURRENT_ARCHITECTURE.md) · [Target architecture](TARGET_ARCHITECTURE.md) · [API & service inventory](API_AND_SERVICE_INVENTORY.md) · [Security audit](SECURITY_AUDIT.md) · [Scalability & load-test plan](SCALABILITY_AND_LOAD_TEST_PLAN.md) · [Cost estimate](INFRASTRUCTURE_COST_ESTIMATE.md) · [Roadmap](MIGRATION_ROADMAP.md) · [Decision records](ARCHITECTURE_DECISION_RECORDS.md) |

Evidence labels: **[Verified]** read in the repository · **[Historical]** reported earlier, not re-measured · **[Assumption]** · **[Open question]** needs the infrastructure owner. No secrets were read into these documents. No code, schema, infrastructure or data was changed by this review.

---

## 1. Executive summary

- **The platform is not yet proven for 100 concurrent learners.** No load test has passed at any scale, and the 22–24-learner internal test showed delayed submissions and answers missing after refresh [Historical].
- **The root causes are fixable without re-platforming.** They are in request design and operations, not in the choice of Next.js, PostgreSQL or Vercel:
  1. Exam saves and submits travelled through Next.js Server Actions, which a browser sends **one at a time** with no timeout [Verified]; unsaved answers lived only in page memory.
  2. Every exam request runs several sequential database round trips inside interactive transactions with Prisma's 5-second default [Verified]; the database appears to be in **Tokyo** while Vercel functions default to **US East** unless pinned — no pin exists in the repository [Verified locally; production region is an Open question].
  3. Presence, live events and login throttling are kept **in memory per serverless instance** [Verified], so they are wrong or weak once Vercel runs several instances.
- **A fix for (1) and part of (2) exists in the working tree** (route handlers with timeouts, retry/backoff, local recovery, idempotent single-flight submit, bulk writes, timing logs) but is **uncommitted and untested against a real database**.
- **Two security items need immediate attention:** Supabase Row Level Security is not enabled on any table (critical if the Supabase Data API is on), and login throttling does not survive serverless scaling.
- **Recommendation: Option A+ — keep the Next.js modular monolith, PostgreSQL and Vercel; fix reliability; co-locate compute and database (Mumbai target); add managed Redis, monitoring, CI, staging and scheduled jobs; prove capacity in stages (25→50→100→300→500).** Estimated run cost **≈₹19,600–26,600/month at 100 learners** and **≈₹44,800–61,600/month at 1,000** (≈$210–285 and $480–660), with **≈52–81 engineer-days** of work. A GCP hybrid (Option B) costs roughly 1.5–2× more to run and adds ~10–15 days, without fixing anything Option A+ cannot.

## 2. Current architecture overview

One Next.js 16 application on Vercel contains the UI, 68 Server Actions, 17 API routes (2 server-sent-event streams) and a 33-module service layer. Data is in PostgreSQL (Supabase, via Prisma 7, 29 tables) and files/proctoring images in private Supabase Storage buckets accessed only from the server. There is no cache, message broker, scheduler, CI pipeline, staging environment or error tracking. Full detail: [CURRENT_ARCHITECTURE.md](CURRENT_ARCHITECTURE.md).

```mermaid
flowchart LR
  B[Browsers: learner / proctor / admin / examiner] --> V
  subgraph V["Vercel — single Next.js app (serverless, region not pinned)"]
    UI[Pages] --> S[Service layer]
    SA[Server Actions — queued per browser] --> S
    R[API routes + SSE] --> S
    S --> M[(In-memory per instance:<br/>events · presence · login throttle)]
  end
  S -->|Prisma, interactive tx, default 5 s| DB[(Supabase PostgreSQL<br/>Tokyo per local config)]
  S -->|service-role key| ST[(Supabase Storage)]
```

**Strengths [Verified]:** consistent role and ownership checks in every service; parameterised SQL; hashed session tokens and `__Host-` cookie; nonce CSP; content-validated uploads; fail-closed production configuration; extensive audit log; idempotent submit and per-answer sequence numbers already in the data model.

## 3. Key problems and risks

| # | Problem | Evidence | Severity |
|---|---|---|---|
| 1 | Answer-save/submit fix not deployed or DB-verified | Working tree only (`src/lib/learner/answer-sync.ts`, `/api/attempts/[id]/{responses,submit,clock}`) | **P0** |
| 2 | Probable compute↔DB region mismatch | Local `DATABASE_URL` in ap-northeast-1; no Vercel region pin; import incident implies ~120 ms per round trip [Historical/Assumption] | **P0** |
| 3 | RLS disabled on all tables (Supabase) | No RLS in `prisma/migrations/**` | **P0** (security) |
| 4 | Uploads larger than the platform body limit fail | Answers ≤50 MB, materials ≤25 MB (`src/lib/files/types.ts`); Vercel limit 4.5 MB | **P0** |
| 5 | In-memory presence, live events, login throttle | `src/server/realtime/*`, `src/server/security/rate-limit.ts` | P1 |
| 6 | Clock poll updates the attempt row every 15 s; per-attempt auto-close loop; unbounded proctor dashboard query | `attempts.ts:171-206,580-606`, `proctor-monitoring.ts:105-118` | P1 |
| 7 | No pool configuration; no staging; no CI; no error tracking/alerts | `src/server/db.ts:7`; repo has no workflows | P1 |
| 8 | No malware scanning; no evidence retention; raw errors logged | `files/scan.ts`, `proctoring-evidence.ts:30-33`, `action-result.ts:16` | P1 |
| 9 | Load-test harness drives old endpoints | `loadtest/k6/main.js` | P0 (blocks measurement) |
| 10 | Legal: CERT-In incident reporting/log retention apply now; DPDP obligations from ~May 2027 | See [SECURITY_AUDIT.md §5](SECURITY_AUDIT.md) | P1 (process) |

Full prioritised list: §12 and [MIGRATION_ROADMAP.md](MIGRATION_ROADMAP.md).

## 4. Target architecture

Option A+ keeps one deployable Next.js application and strengthens it. Detail: [TARGET_ARCHITECTURE.md](TARGET_ARCHITECTURE.md).

```mermaid
flowchart TB
  U[Browsers] --> E[Vercel edge: CDN · TLS · firewall rate limits]
  E --> APP
  subgraph APP["Vercel Pro — Next.js modular monolith, functions in DB region (Mumbai target)"]
    X[Exam API routes: save · submit · clock · presence · evidence]
    A[Server Actions: admin · examiner · proctor]
    RT[SSE streams]
    C[Cron: outbox · retention · auto-close]
    SV[Service layer]
    X --> SV
    A --> SV
    C --> SV
  end
  SV --> PG[(Supabase PostgreSQL Pro<br/>pooler · daily backups + PITR)]
  SV --> RD[(Managed Redis<br/>rate limits · presence · pub/sub)]
  RT --> RD
  SV --> OS[(Supabase Storage, private<br/>signed uploads/views · retention)]
  APP --> OB[Sentry · logs ≥180 d · uptime alerts]
  CI[GitHub Actions CI + staging] --> APP
```

## 5. Technology decisions and justifications

| Decision | Recommendation | Reason (detail in [ADRs](ARCHITECTURE_DECISION_RECORDS.md)) |
|---|---|---|
| ADR-001 Database | **Keep PostgreSQL** (not MySQL) | Code depends on PostgreSQL arrays, enums, `RETURNING`, `SKIP LOCKED`, case-insensitive search; MySQL port ≈15–25 days with risk in the exam engine and no measurable benefit |
| ADR-002 Hosting | **Vercel Pro, functions pinned to the DB region**; Cloud Run as fallback | Fixing region and code is cheaper than re-platforming; Hobby forbids commercial use |
| ADR-003 Backend | **Keep the Next.js backend** | Service layer already modular; exam paths now plain HTTP routes; separate API = 35–60 days rewrite |
| ADR-004 Storage | **Keep Supabase Storage**; add signed direct uploads + retention | Already integrated and private; GCS only makes sense with a full GCP move |
| ADR-005 Realtime/shared state | **Managed Redis (Upstash)** for rate limits, presence, event fan-out | Fixes multi-instance correctness behind existing interfaces; PostgreSQL stays the system of record |
| ADR-006 Structure | **Modular monolith** | No independent scaling/isolation requirement justifies microservices |

## 6. Infrastructure requirements (Option A+)

| Component | Needed | When | Ops complexity | Monthly cost (100 → 1,000 learners) |
|---|---|---|---|---|
| Vercel Pro (pinned region) | Commercial use, longer functions, firewall | Now | Low | $40 + $0–200 usage |
| Supabase Pro + compute | Production DB, backups | Now | Low | $30–75 → $225 |
| PITR (7 days) | Recover answers to the minute | Before go-live | Low | $100 |
| Managed Redis | Multi-instance correctness | Phase 2 (throttle earlier) | Low | $0–10 → $20–40 |
| Sentry + uptime + log retention | Detect and diagnose incidents; CERT-In logs | Phase 1 | Low | $29 (+ log drain TBD) |
| Staging environment | Safe load tests and previews | Phase 1 | Low | ~$10 |
| CI (GitHub Actions) | Integration tests on every change | Phase 1 | Low | within free/included minutes [Assumption] |
| Malware scanner, email provider | Security and operations | Phase 2 | Medium | not priced (vendor TBD) |

## 7. Scalability and capacity assumptions

Modelled from the code's timers and query counts (see [SCALABILITY_AND_LOAD_TEST_PLAN.md](SCALABILITY_AND_LOAD_TEST_PLAN.md)); **not measured**:

| Learners | HTTP req/s | DB round trips/s | Busy DB connections (120 ms vs 3 ms per trip) | Snapshot storage per 60-min exam |
|---:|---:|---:|---|---:|
| 25 | ~5 | ~28 | ~3–4 vs <1 | ~85 MB |
| 100 | ~20 | ~110 | ~13 vs <1 | ~330 MB |
| 300 | ~60 | ~330 | ~40 vs ~1 | ~1 GB |
| 500 | ~100 | ~550 | ~66 vs ~2 | ~1.7 GB |
| 1,000 | ~200 | ~1,100 | ~132 vs ~3–4 | ~3.3 GB |

Bursts dominate: a fixed-window exam end can produce ~1,000 submits in 10–15 s at 1,000 learners (~1,000–1,500 DB round trips/s); login peaks are CPU-bound (bcrypt). **Co-locating compute and database is the largest single lever** (~40× fewer busy connections in the model). Capacity claims will be made only from passed load-test stages.

## 8. Security architecture

Existing controls are strong at the application layer ([SECURITY_AUDIT.md](SECURITY_AUDIT.md) §2). Required additions: RLS deny-all / Data API closed (H-1); shared rate limiting plus edge rate limits (H-2); malware scanning (M-1); evidence retention and deletion (M-2); error-log hygiene (M-3); tamper-resistant audit log (M-4); retire legacy exam codes (M-5); secrets inventory and rotation; staging isolation; log retention ≥180 days; incident runbook.

**Legal context (research, not legal advice — counsel must confirm):** CERT-In Directions (6-hour incident reporting, 180-day logs) apply **now**; IT Act s.43A/SPDI Rules apply until superseded; DPDP Rules 2025 were notified 13/14 Nov 2025 and most Data Fiduciary obligations (itemised notice/consent, security safeguards incl. 1-year log retention, 72-hour detailed breach report to the Board, erasure, 90-day grievance response, parental consent for under-18s) commence **~May 2027**. Proctoring images of minors and the "educational institution" exemption need counsel's view. **This proposal does not claim legal compliance.**

## 9. Architecture options compared

| Criterion | **A+ Improve existing (recommended)** | B Hybrid (Next.js frontend + Cloud Run backend, Cloud SQL, Redis, GCS) | C Full redesign (separate FE/BE, Docker services, full GCP stack) |
|---|---|---|---|
| Scalability | Good to the tested stage; realtime may need extraction at 500+ | Very good (long requests, high concurrency per instance) | Very good |
| Reliability | High once P0/P1 fixed | High; more moving parts | High; most moving parts |
| Security | Good (managed platforms, fewer surfaces) | Good; more to configure (VPC, IAM, Armor) | Good; largest surface |
| Performance | Good if co-located | Good | Good |
| Migration effort | Low (no re-platform) | Medium (Docker, Cloud SQL migration, LB) | High (API rewrite) |
| Engineering effort | ≈52–81 days | ≈61–95 days | ≈108–167 days |
| Operational complexity | Low | Medium–High | High |
| Vendor dependency | Vercel + Supabase + Upstash | GCP (+ Vercel) | GCP |
| Monthly cost, 100 learners | ≈$210–285 (₹19.6k–26.6k) | ≈$390–425 (₹36.4k–39.7k)* | ≈$600–850 (₹56k–79k)* |
| Monthly cost, 1,000 learners | ≈$480–660 (₹44.8k–61.6k) | ≈$1,120–1,280 (₹1.05–1.19 lakh)* | ≈$1,700–2,550 (₹1.6–2.4 lakh)* |
| Long-term maintainability | Good (one codebase, one deploy) | Good | Mixed (more services to maintain) |

\* GCP figures use us-central1 prices (Mumbai not captured) — lower bounds. Detail: [INFRASTRUCTURE_COST_ESTIMATE.md](INFRASTRUCTURE_COST_ESTIMATE.md).

## 10. Cost estimates

Option A+ monthly (USD / INR at ₹93.35): **100 learners $210–285 (₹19.6k–26.6k); 300 $270–375 (₹25.2k–35.0k); 500 $335–430 (₹31.3k–40.1k); 1,000 $480–660 (₹44.8k–61.6k)** — including PITR ($100) and a staging DB. Fixed ≈$204/month; the rest is usage. Assumptions: 8 one-hour exams per month, camera + screen proctoring, 12-month evidence retention. Not yet priced: email provider, malware scanner, log drain. All sources and dates in [INFRASTRUCTURE_COST_ESTIMATE.md §6](INFRASTRUCTURE_COST_ESTIMATE.md).

## 11. Migration roadmap

| Phase | Focus | Effort | Exit criterion |
|---|---|---|---|
| 0 | Deploy verified answer-persistence fix; close RLS/Data API; pin region; resolve upload limit; 25-learner baseline | 10–15 days | Integration tests green on real Postgres; 25-learner run with 100% data integrity |
| 1 | Pro plans + PITR; Mumbai co-location; pooling; staging; CI; Sentry/logs/alerts | 12–18 days | Restore drill passes; alerts fire; CI gates deploys |
| 2 | Redis (throttle, presence, fan-out); cron jobs; set-based auto-close; read-only clock; dashboard efficiency; uploads; scanner | 15–25 days | Correct presence/events across ≥3 instances |
| 3 | Load tests 25→50→100→300→500 with DB verification; fix bottlenecks | 10–15 days | Each stage meets acceptance criteria |
| 4 | Runbooks, alerting, DR drill, security review, learner notice, sign-off | 5–8 days | Signed-off supported concurrency, based on Phase 3 evidence |

Detail, roles and dependencies: [MIGRATION_ROADMAP.md](MIGRATION_ROADMAP.md).

## 12. Prioritised issues

**P0 — before the next large internal test**
1. Verify against real PostgreSQL, then deploy, the answer-persistence/submission fix.
2. Confirm and fix compute↔database region placement.
3. Close Supabase Data API / RLS exposure.
4. Resolve upload sizes above the 4.5 MB platform limit.
5. Update the load-test harness to the new routes; run a 25-learner baseline with DB verification.

**P1 — before 100+ learners in production**
6. Shared rate limiting, presence and event fan-out (Redis).
7. Read-only clock; set-based auto-close; bounded proctor dashboard queries.
8. Connection pooling; staging; CI with integration tests.
9. Error tracking, structured logs ≥180 days, alerting, health check.
10. PITR decision and restore drill.
11. Evidence retention, error-log hygiene, malware scanning.

**P2 — before 300–500 learners / ongoing**
12. Incremental dashboard updates; remaining exam Server Actions to routes.
13. Exam-content caching; N+1 fixes; missing indexes.
14. Audit-log tamper resistance; retire legacy exam codes; low-severity security items.
15. Email provider and scheduled outbox; login CPU at peaks.

## 13. Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Next internal test repeats lost/delayed submissions | Medium (until P0 deployed) | High | Do not run 80+ learner tests before Phase 0 exit |
| Region move causes downtime or data loss | Low | High | Rehearse on staging; maintenance window; verify row counts and object counts; keep Tokyo project read-only for rollback |
| SSE on serverless too costly/limited at 500+ | Medium | Medium | Measure in Phase 3; extract realtime to Cloud Run if triggered |
| Redis unavailable | Low | Medium | PostgreSQL is the source of truth; clients fall back to polling |
| Data API exposure already exploited | Unknown | High | Close immediately; review Supabase logs; incident process if evidence found (CERT-In 6 h) |
| Cost overrun from usage billing | Low–Medium | Low–Medium | Spend limits/alerts on Vercel and Supabase |
| Legal interpretation (minors, retention, consent) | Medium | High | Counsel review before ~May 2027 and before proctoring minors |
| Estimates wrong | Medium | Medium | Stage-gated load tests; no capacity claims without evidence |

## 14. Decisions requiring team approval

| Id | Decision | Recommendation |
|---|---|---|
| D-1 | Adopt Option A+ (modular monolith on Vercel + Supabase PostgreSQL) | Approve |
| D-2 | Region: interim pin to the DB region now; move to Mumbai (`ap-south-1` / `bom1`) in Phase 1 | Approve |
| D-3 | Keep PostgreSQL; do not migrate to MySQL (ADR-001) | Approve |
| D-4 | Upgrade to Vercel Pro + Supabase Pro; enable PITR (≈$100/month) | Approve |
| D-5 | Add managed Redis (Upstash) for throttle/presence/events (ADR-005) | Approve after spike |
| D-6 | Upload strategy: signed direct uploads vs lowering limits to the platform cap | Decide in Phase 0 |
| D-7 | Evidence/answer/audit retention periods (with Legal) | Decide before Phase 2 |
| D-8 | Load-test acceptance criteria and supported-concurrency sign-off process | Approve |
| D-9 | Staging environment and "no production data in previews" policy | Approve |
| D-10 | Vendors for error tracking, email, malware scanning | Decide in Phase 1–2 |
| D-11 | Read-only access to production data to analyse the previous test | Approve (read-only, named operator) |

## What we should NOT migrate or build yet

| Not now | Why | Revisit when |
|---|---|---|
| PostgreSQL → MySQL | No technical or business advantage found; high risk to the exam engine | Never, unless a hard business requirement appears |
| Separate Node.js API / frontend–backend split | 35–60 days rewrite; no non-web client | A mobile app or partner API is planned |
| Microservices, Kubernetes, service mesh | No independent scaling/isolation need; heavy ops | Multiple teams and measured hotspots |
| Full move to Google Cloud | Costs ~1.5–2× more to run; doesn't fix the root causes | Load tests fail on Vercel limits, or client contracts require GCP/India-only hosting |
| Supabase Storage → GCS | Works today behind an interface | Only together with a GCP move |
| Kafka / message queues / event sourcing | Event volume is small; Redis fan-out is enough | Event volume or integrations demand it |
| Multi-region / active-active | Not needed for 100–1,000 learners | Contractual availability targets require it |
| Read replicas | Not needed before reports become heavy | Reporting load measured at 500+ |
| Custom WebSocket infrastructure | SSE + Redis is sufficient to test first | Phase 3 shows SSE limits |

## 15. Final recommendation

Approve **Option A+**. Execute **Phase 0 immediately** and **do not run another 80+ learner test until Phase 0 exits** (fix deployed and verified on a real database, region confirmed and pinned, RLS exposure closed, upload limit resolved, 25-learner baseline passing with 100% data integrity). Then build the foundation (Phase 1), fix multi-instance state (Phase 2) and **declare supported concurrency only from passed load-test stages** (Phase 3). Re-evaluate Option B for the realtime component only if measured limits require it.

### Open questions (owner confirmation required)
Vercel plan, function region and Fluid-compute setting · production env values (names in [CURRENT_ARCHITECTURE.md](CURRENT_ARCHITECTURE.md)) · Supabase plan, region, PITR, Data API exposure, bucket policies, DB role used by the app · whether previews share production data · how and when `db:deploy` runs · Vercel log retention · learner age range (minors?) · client contracts on data residency · GCP Mumbai pricing and Memorystore pricing (for Option B comparison).
