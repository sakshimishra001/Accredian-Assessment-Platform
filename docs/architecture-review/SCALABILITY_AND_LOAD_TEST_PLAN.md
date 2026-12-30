# Scalability Assessment and Load-Test Plan

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Audit date: 2026-11-19.
> **Everything in §2–§4 is a model built from the code's timers and query counts. None of it is measured capacity.** The platform must not be described as supporting any concurrency level until the tests in §6 pass.

## 1. Workload sources (from the code)

| Learner activity | Rate per learner | Evidence |
|---|---|---|
| Clock poll | 1 / 15 s (1 / 5 s while paused) | `exam-screen.tsx` `CLOCK_POLL_MS` |
| Presence heartbeat | 1 / 20 s | `src/lib/proctoring/presence.ts:7` |
| Notification poll | 1 / 30 s with live stream, 1 / 15 s without | `src/lib/proctoring/notifications.ts:59` |
| Notification SSE | 1 open stream, reconnect every 270 s | `src/server/realtime/sse.ts:27` |
| Autosave | 2 s after the last edit (debounced) | `src/lib/learner/answer-sync.ts:80` (working tree) |
| Camera + screen snapshots | 1 per stream every 3–5 min; camera ~30–80 KB, screen ~80–250 KB | `src/lib/proctoring/evidence.ts:17-26` |
| Proctoring events | event-driven (face/focus/fullscreen/clipboard) | `exam-screen.tsx`, `face-monitor.ts:33-55` |
| Every authenticated request | +1 session query (+1 touch per minute) | `src/server/auth/session.ts:54,111` |

Database round trips per request (estimates from reading the code — see the database audit in [CURRENT_ARCHITECTURE.md](CURRENT_ARCHITECTURE.md) §5):

| Request | Round trips incl. BEGIN/COMMIT and session | Holds attempt row lock |
|---|---|---|
| Clock poll | ~6 (includes a row UPDATE) | yes |
| Autosave | ~10 + 1 per changed existing answer | yes |
| Submit | ~13–17 + changed answers | yes |
| Start / resume | ~18–23 (two transactions, heavy content load) | candidate row |
| Proctoring event | ~9 (violation ~11–12) | yes |
| Presence | ~2 (state kept in memory) | no |
| Notification poll | ~3 | no |
| Evidence upload | ~5 + storage write | no |

## 2. Steady-state model per scenario

**Assumptions:** exam in progress; autosave averages 1 save / 30 s per learner; ~20 proctoring events per learner-hour; notification SSE connected; 1 proctor per 25 learners; camera and screen both enabled; 60-minute exam. Database time per round trip modelled two ways — **120 ms** (functions far from the database; inferred from the historical import incident) and **3 ms** (functions and database in the same region; typical intra-region figure, [Assumption]).

| Scenario | Learners | HTTP req/s | DB round trips/s | DB writes/s | Open SSE streams | Busy DB connections @120 ms | @3 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline | 25 | ~5 | ~28 | ~5 | ~26 | ~3–4 | <1 |
| Initial target | 100 | ~20 | ~110 | ~20 | ~104 | ~13 | <1 |
| Growth | 300 | ~60 | ~330 | ~60 | ~312 | ~40 | ~1 |
| Medium-term | 500 | ~100 | ~550 | ~100 | ~520 | ~66 | ~2 |
| Long-term | 1,000 | ~200 | ~1,100 | ~200 | ~1,040 | ~132 | ~3–4 |

Per learner: ~0.20 HTTP req/s, ~1.1 DB round trips/s, ~0.2 writes/s. "Busy connections" uses Little's law (rate × time held) and **ignores bursts**; interactive transactions hold a connection for their whole duration, including application time between statements.

**Key conclusion:** with ~120 ms per round trip, connection demand grows to ~130 at 1,000 learners in steady state and several times that in bursts — beyond what per-instance pools of ~10 and small Supabase pooler tiers provide (Supabase Micro: 200 pooler clients; Large: 800 — https://supabase.com/docs/guides/platform/compute-and-disk, checked 2026-11-19). **Co-locating compute with the database is the single largest capacity lever**; it reduces connection demand by ~40× in this model.

## 3. Burst model

| Burst | Model | 100 learners | 1,000 learners | Bottleneck |
|---|---|---|---|---|
| Login | All learners within ~5 min, peak 3× average. Learner login runs 2 bcrypt checks (timing padding, `exam-login.ts:23,38-54`); bcryptjs cost 12 ≈ 0.2–0.3 s CPU each [Assumption — measure] | peak ~1 login/s → ~0.5 vCPU | peak ~10 logins/s → ~5 vCPU | CPU (pure-JS bcrypt) |
| Assessment start | All within ~2 min; ~20 round trips + content load per start | ~1 start/s | ~8–10 starts/s → ~200 DB round trips/s on top of steady state | DB, content query (uncached) |
| Fixed-window end | If an exam ends at one clock time, every timer reaches zero within seconds; each submit ~15 round trips + row lock | ~100 submits in ~10–15 s | ~1,000 submits in ~10–15 s → ~1,000–1,500 DB round trips/s | DB connections, transaction timeout |
| Auto-close catch-up | After the window ends, the first proctor/admin view runs `closeExpiredAttempts`: one transaction per still-open attempt, sequential (`attempts.ts:194-206`) | ~100 × 7 trips | ~1,000 × 7 = ~7,000 sequential trips (≈14 min at 120 ms) | Single request, sequential |
| Proctor dashboard refresh | Every relevant event → debounced `router.refresh()` → full `getProctorMonitoring` incl. unbounded finished-attempt query (`proctor-monitoring.ts:105-118`) | 4 proctors × events | 40 proctors × events | DB, render CPU |

## 4. Storage, bandwidth and compute model

| Learners (per 60-min exam) | Snapshot storage* | Snapshot upload volume | Exam-page download** | DB growth (rows) |
|---:|---:|---:|---:|---:|
| 25 | ~85 MB | ~85 MB | ~0.1–0.25 GB | ~3k |
| 100 | ~330 MB | ~330 MB | ~0.5–1 GB | ~11k |
| 300 | ~1 GB | ~1 GB | ~1.5–3 GB | ~33k |
| 500 | ~1.7 GB | ~1.7 GB | ~2.5–5 GB | ~55k |
| 1,000 | ~3.3 GB | ~3.3 GB | ~5–10 GB | ~110k |

\* ~15 snapshots per stream per hour × (55 KB camera + 165 KB screen) ≈ 3.3 MB per learner-hour. Answer-file uploads are additional and depend on assessment design.
\*\* [Assumption] 5–10 MB per learner (app bundle + MediaPipe WASM/model, cached after first load). Measure in the load test.

Compute [Assumption]: 10–30 ms CPU per request → ~0.2–0.6 vCPU at 100 learners and ~2–6 vCPU at 1,000 in steady state, plus login bursts (§3). Memory is dominated by open SSE streams (one function invocation per stream on Vercel).

## 5. Bottlenecks and limits identified

| # | Issue | Evidence | Impact | Fix (roadmap phase) |
|---|---|---|---|---|
| 1 | Possible cross-region compute ↔ database | Local `.env` DB in Tokyo; Vercel default region `iad1`; actual region unverified | Every round trip slow; transactions run past 5 s; connection exhaustion | Verify; pin Vercel function region to the DB region, or move both to Mumbai (P0) |
| 2 | Interactive transactions with 5 s default on all exam paths | ~90 call sites, no options | P2028 under load | Shorter transactions, fewer round trips, set explicit `maxWait`/`timeout` only after measuring (P1) |
| 3 | Clock poll writes the attempt row every 15 s | `getMyAttemptClock`, `lockInProgress` | Write amplification, lock waits with autosave/events | Read-only clock; close expired attempts conditionally (P1) |
| 4 | No pool sizing | `src/server/db.ts:7` | Pools multiply per instance | Configure pool size per platform; use transaction pooler (P1) |
| 5 | Queued Server Actions for exam events | Next.js sequential dispatch | Proctoring reports queue behind each other (saves/submit already moved off in working tree) | Move remaining exam actions to routes (P2) |
| 6 | In-memory presence / bus / throttle | `src/server/realtime/*`, `security/rate-limit.ts` | Wrong presence, missed live events, weak throttle across instances | Shared store / pub-sub (P1) |
| 7 | Long-lived SSE on serverless | `maxDuration=300`, 270 s lifetime | ~1 function per learner and proctor constantly; cost and concurrency limits | Measure; consider a dedicated realtime service at 300+ (P2) |
| 8 | Proctor dashboard full reload per event | `live-updates.tsx`, `proctor-monitoring.ts` | DB load scales with learners × proctors | Incremental updates; bounded queries (P1) |
| 9 | Lazy auto-close loop | `closeExpiredAttempts` | Minutes-long request after a large exam | Set-based close or scheduled job (P1) |
| 10 | Uploads > 4.5 MB through functions | `files/http.ts:98`, `types.ts:52,64` | Large answer files rejected on Vercel | Direct-to-storage signed uploads (P0/P1) |
| 11 | bcryptjs CPU at login peaks | `password.ts` | Slow logins at 500+ | Native bcrypt or staggered entry; measure (P2) |
| 12 | Uncached exam content per start/resume | `loadExamContent` | Repeated heavy query, identical for all learners | Per-assessment cache (P2) |

## 6. Load-test strategy

### Tooling
- **k6** for protocol-level load (existing harness in `loadtest/k6/main.js`, uncommitted).
- **Playwright** for real-browser flows at small scale (1/5/10/20 browsers, fake camera — `loadtest/playwright/`).
- **SSE soak** (`loadtest/scripts/sse-soak.mjs`) for live-event delivery across instances.
- **Database verification** (`scripts/loadtest/verify.ts`) — checks persisted answers, deadlines, scores, evidence, auth probes.
- Safety: all data carries the LOADTEST marker; cleanup is dry-run by default and refuses non-LOADTEST learners (`scripts/loadtest/common.ts`, `cleanup.ts`).

### Required before running
1. Update k6 to drive the new `/api/attempts/[id]/{responses,submit,clock}` routes (it still calls the old Server Actions — harness drift).
2. Run against a **staging** environment with its own database, never production data. Staging must match production region and plan.
3. Run the integration suite `tests/integration/submission-reliability.test.ts` against a real PostgreSQL first.
4. Enable the structured timing logs (`attempt.save` / `attempt.submit` JSON lines) and database monitoring (Supabase/Cloud SQL dashboards: connections, CPU, lock waits, slow queries).

### Scenarios
| # | Scenario | What it proves | Persistence check |
|---|---|---|---|
| S1 | N simultaneous logins (25 → 500) | Login latency, CPU, throttle not tripping legitimate users | Session rows = N |
| S2 | N learners start within 2 min | Start latency, content query, no duplicate attempts | 1 attempt per candidate |
| S3 | Concurrent autosaves (each learner edits every 5–30 s, random questions) | Save p95, no lost/overwritten answers | Final DB answer = last client value per question (clientSeq) |
| S4 | Browser refresh mid-exam (Playwright, 20% of browsers) | Recovery of unsaved answers, same attempt, correct remaining time | No new attempts; answers present |
| S5 | Simultaneous submission (fixed-window end) + duplicate submits (10%) | Submit latency, idempotency, no P2028 | Exactly one SUBMITTED/AUTO_SUBMITTED per attempt; 1 audit entry each |
| S6 | Network interruption (k6 drops 5% of requests; Playwright offline 30–60 s) | Retry/backoff, nothing silently lost | Every acknowledged save present; failed ones recovered |
| S7 | Proctoring uploads at 3–5 min cadence + violations | Upload latency, storage writes | Evidence rows = stored objects |
| S8 | Proctor dashboards (1 per 25 learners) with SSE | Event delivery latency across instances, dashboard query cost | Presence and counts match DB |
| S9 | Post-exam consistency sweep | No attempts left IN_PROGRESS past deadline; no responses updated after `submittedAt` | SQL checks in `verify.ts` |

Stages: **25 → 50 → 100**, then **300 → 500** only after the 100 stage passes twice. Each stage: 10-minute ramp, 30–60-minute exam, deadline burst.

### Acceptance criteria (per stage; proposed — team to approve)
| Metric | Target |
|---|---|
| Data integrity (S3–S6, S9) | **100%** — zero lost acknowledged answers, zero duplicate submissions, zero writes after submission |
| Autosave latency | p95 < 800 ms, p99 < 2 s |
| Submit latency | p95 < 2 s, p99 < 5 s; 100% complete within 60 s of deadline |
| Clock / presence / notifications | p95 < 500 ms |
| Start / resume | p95 < 3 s |
| Login | p95 < 2 s |
| HTTP 5xx | < 0.1%, and zero on submit |
| Prisma P2028 / P2024 | zero |
| DB connections | < 70% of the pooler/instance limit at peak |
| DB CPU | < 70% sustained |
| Live event delivery | p95 < 5 s (proctor sees violation) |

Results, environment details, and dates must be recorded with each run; a stage is "supported" only after it passes.
