# Migration and Implementation Roadmap (Option A+)

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Status: proposal, pending approval. Effort is engineer-days for one experienced developer and includes testing; ranges reflect unknowns listed in each phase.
> Roles (not individuals): **BE** backend engineer · **FE** frontend engineer · **DevOps** · **QA** · **Sec** security reviewer · **Lead** technical lead · **Legal** counsel · **Ops** assessment operations.
> Approach: **incremental.** Nothing is migrated all at once; each phase is shippable and reversible.

```mermaid
gantt
  title Indicative sequence (weeks from approval, one BE + part-time DevOps/QA)
  dateFormat  X
  axisFormat  W%s
  section Phase 0
  Reliability + critical security + baseline :p0, 0, 3
  section Phase 1
  Region, pooling, envs, CI, monitoring      :p1, 2, 5
  section Phase 2
  Redis, cron jobs, uploads, query work      :p2, 4, 8
  section Phase 3
  Load tests 25→500 and fixes                :p3, 6, 10
  section Phase 4
  Runbooks, alerts, DR test, sign-off        :p4, 9, 11
```

---

## Phase 0 — Audit closure and immediate reliability (≈10–15 days)

| Task | Role | Dependency |
|---|---|---|
| Confirm open infrastructure facts: Vercel plan, function region, Fluid compute; Supabase plan, region, PITR, Data API exposure; production env values (names only) | DevOps, Lead | dashboard access |
| **Security P0:** close Supabase Data API exposure / enable RLS deny-all (H-1) | BE, Sec | confirmation above |
| Pin Vercel function region to the database region (interim, reversible) | DevOps | region facts |
| Run `tests/integration/submission-reliability.test.ts` and the full integration suite against a real PostgreSQL (CI service container or local) | BE, QA | Postgres available |
| Review, commit and deploy the working-tree answer-persistence fix (route handlers, `AnswerSync`, bulk `writeAnswers`, timing logs) | BE, FE, Lead | integration tests pass |
| Make the clock read-only (no row UPDATE per poll); bound the proctor dashboard's finished-attempts query | BE | — |
| Uploads: either cap answer/material uploads at the platform limit or implement signed direct uploads (decision D-6) | BE, FE | decision |
| Read-only evidence review of the last internal test (attempt deadlines vs submitted times, responses updated after submission, auto-submit audits) | BE, Ops | read-only DB access approval |
| Update k6 to the new exam routes; baseline run at 25 learners on staging | QA | staging (Phase 1) or temporary isolated env |

**Deliverables:** deployed P0 fix; RLS/Data API closed; region pinned; integration results; 25-learner baseline report.
**Risks:** region pin increases user→function latency for learners in India (acceptable interim); hidden production config differences.
**Acceptance:** integration suite green on real Postgres; 25-learner run meets the acceptance criteria in [SCALABILITY_AND_LOAD_TEST_PLAN.md](SCALABILITY_AND_LOAD_TEST_PLAN.md) with 100% data integrity; Security Advisor shows no exposed tables.

---

## Phase 1 — Infrastructure foundation (≈12–18 days)

| Task | Role | Dependency |
|---|---|---|
| Upgrade/confirm Vercel Pro and Supabase Pro; enable PITR (decision D-4) | Lead, DevOps | budget approval |
| Create Supabase project in `ap-south-1` Mumbai; migrate DB (`pg_dump`/restore) and storage objects; cutover in a maintenance window; pin Vercel to `bom1` (decision D-2) | DevOps, BE | Phase 0; rehearsal on staging |
| Connection pooling: transaction pooler URL for runtime, direct URL for migrations only, explicit pool size in `src/server/db.ts` | BE | — |
| Staging environment (own DB/storage/secrets); previews never use production data | DevOps | — |
| GitHub Actions CI: lint, typecheck, unit, integration (Postgres service); deploy gated on CI | DevOps | — |
| Sentry; structured logs; log drain with ≥180-day retention (CERT-In); health endpoint; uptime checks; alerts (5xx, latency, DB CPU/connections) | DevOps, BE | — |
| Secrets inventory and rotation procedure (service-role key, DB passwords) | DevOps, Sec | — |
| Error logging hygiene (M-3) | BE | — |

**Deliverables:** Mumbai (or confirmed co-located) stack; staging; CI; monitoring and alerting.
**Risks:** data migration downtime; Upstash/Supabase region availability; cost of PITR.
**Acceptance:** restore-from-backup rehearsal on staging succeeds; CI blocks a failing build; an induced error appears in Sentry and triggers an alert; measured DB round-trip from functions recorded.

---

## Phase 2 — Scalability (≈15–25 days)

| Task | Role | Dependency |
|---|---|---|
| Redis: `RateLimitStore` (H-2), presence with TTL keys, cross-instance event fan-out behind existing `bus.ts`/`presence.ts` interfaces (spike first) | BE | ADR-005 approval |
| Vercel Cron routes: outbox delivery, set-based auto-close of expired attempts, evidence retention (M-2), session cleanup | BE | retention decision (Legal) |
| Replace `closeExpiredAttempts` loop with a set-based update | BE | — |
| Proctor dashboard incremental updates instead of full refresh per event | FE, BE | Redis fan-out |
| Move remaining exam Server Actions (proctoring/focus events) to route handlers | FE, BE | — |
| Cache per-assessment exam content during an exam | BE | — |
| Fix N+1 in results/evaluation lists; add missing indexes (e.g. `assessment_candidates.examinerId`) | BE | — |
| Signed direct uploads for answer files and materials (if chosen in Phase 0) | BE, FE | — |
| Malware scanning integration (M-1); email provider (I-2) | BE, DevOps | vendor decisions |

**Deliverables:** multi-instance-correct presence/events/throttling; scheduled jobs; optimised queries.
**Risks:** SSE + Redis subscription behaviour on serverless (spike may push realtime to a small dedicated service — ADR-002/005 trigger).
**Acceptance:** with ≥3 instances, proctor sees presence and violations within 5 s p95; throttle holds across instances; retention job deletes test evidence older than the threshold on staging.

---

## Phase 3 — Load testing and hardening (≈10–15 days)

| Task | Role |
|---|---|
| Run S1–S9 at 25 → 50 → 100 (twice) → 300 → 500 on staging; record p50/p95/p99, error rates, DB connections/CPU, transaction durations | QA, BE |
| Failure tests: drop network, kill instances, Redis unavailable (must degrade to polling), DB failover (if HA) | QA, DevOps |
| Fix bottlenecks found; re-run the failing stage | BE |
| Post-run reconciliation queries (no lost answers, no duplicate submissions, no writes after submission) | QA |

**Acceptance:** each stage passes all criteria with 100% data integrity; a stage is declared "supported" only after passing; results archived with environment details.
**Risk:** failure at 300–500 caused by platform limits → triggers architecture revisit (Option B for the realtime component).

---

## Phase 4 — Production readiness (≈5–8 days)

| Task | Role |
|---|---|
| Runbooks: exam-day checklist, incident response (CERT-In 6-hour report; DPDP Board/learner notices from ~May 2027), DB restore, rollback | Lead, DevOps, Legal |
| Alert routing and on-call during exams | DevOps, Ops |
| Backup restoration drill (timed, documented RPO/RTO) | DevOps |
| Security review of all P0/P1 fixes; dependency audit | Sec |
| Learner notice / consent text for proctoring; retention schedule; data inventory | Legal, Lead |
| Technical sign-off meeting | Lead + stakeholders |

**Acceptance:** drill meets agreed RPO/RTO; runbooks reviewed; sign-off recorded with the supported concurrency level stated from Phase 3 evidence.

---

## Prioritised issue list

### P0 — before the next large internal test
1. Deploy the answer-persistence/submission fix **after** real-database verification (currently working tree only).
2. Confirm and fix compute↔database region placement.
3. Close Supabase Data API / RLS exposure (H-1).
4. Resolve upload size vs platform limit (answers ≤50 MB, materials ≤25 MB vs 4.5 MB body limit).
5. Update the load-test harness to the new routes; run a 25-learner baseline with DB verification.

### P1 — before 100+ learners in production
6. Shared rate limiting (H-2), presence and event fan-out (Redis).
7. Read-only clock; set-based auto-close; bounded proctor dashboard queries.
8. Connection-pool configuration; staging environment; CI with integration tests.
9. Error tracking, structured logs with ≥180-day retention, alerting, health checks.
10. Backups/PITR decision and restore drill.
11. Evidence retention job (M-2) and raw-error logging fix (M-3); malware scanning (M-1).

### P2 — before 300–500 learners / ongoing
12. Incremental proctor dashboard updates; move remaining exam Server Actions to routes.
13. Exam-content caching; N+1 fixes; missing indexes.
14. Audit-log tamper resistance (M-4); retire legacy exam codes (M-5); L-1…L-4.
15. Email provider; scheduled outbox worker.
16. Evaluate bcrypt CPU at login peaks; staggered entry.
