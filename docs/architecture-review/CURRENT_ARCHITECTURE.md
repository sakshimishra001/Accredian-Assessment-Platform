# Current Architecture — Accredian Assessment Platform

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Audit date: 2026-11-19.
> Repository state audited: `main` at commit `eedafa7` **plus uncommitted working-tree changes** (listed in §11).
> **Superseded database description (2026-12-17):** this audit describes the PostgreSQL/Supabase database of 2026-11-19. The application now uses MySQL 8.4 only (Prisma with `@prisma/adapter-mariadb`; `docker/compose.mysql.yml` for local development); PostgreSQL, `pg`, `@prisma/adapter-pg` and `docker-compose.yml` were removed in Stage 2. Supabase Storage is still in use. See `docs/implementation/mysql/CLIENT_TOOLING.md`.
> Evidence labels used throughout: **[Verified]** = read in the repository; **[Historical]** = reported from earlier tests/incidents, not re-measured; **[Assumption]**; **[Open question]** = needs confirmation from the infrastructure owner.

---

## 1. Summary

The platform is a **single Next.js 16 application (modular monolith)** that contains the UI, the server-side business logic and all data access. It is deployed to **Vercel** (serverless functions) and uses **PostgreSQL hosted by Supabase** (via Prisma 7) and **Supabase Storage** (server-side only) for files and proctoring evidence. There is no separate backend service, no cache, no message broker, no background worker deployment, no CI pipeline and no error-tracking service.

The code quality of the service layer is high (role checks in every service, ownership checks, parameterised SQL, audit logging, fail-closed production configuration). The main weaknesses are **operational**: in-memory state that does not work across serverless instances, interactive database transactions on hot exam paths, unverified regional placement, and missing operational tooling.

## 2. Technology stack [Verified — `package.json`]

| Layer | Technology | Version |
|---|---|---|
| Framework | Next.js (App Router, Server Components, Server Actions, Route Handlers) | 16.3.6 |
| UI | React, Tailwind CSS, Base UI / shadcn components, lucide icons | React 19.2.8 |
| Validation | zod | ^4.6.5 |
| ORM / DB driver | Prisma Client 7 with `@prisma/adapter-pg` over `pg` | ^7.10.0 / ^8.23.0 |
| Database | PostgreSQL (Supabase-hosted per local `.env`; production value unverified) | — |
| Object storage | `@supabase/storage-js` (`SupabaseStorage` driver) | 2.117.2 |
| Password hashing | `bcryptjs` (pure JavaScript), cost 12 | ^3.0.3 |
| PDF reports | `pdf-lib` | 1.17.1 |
| In-browser face detection | `@mediapipe/tasks-vision` (BlazeFace short-range, self-hosted assets) | 1.0.1 |
| Runtime | Node.js `>=20.9` (`engines`) | — |

## 3. Logical architecture

```mermaid
flowchart LR
  subgraph Browser
    L[Learner exam page<br/>exam-screen.tsx]
    P[Proctor dashboard<br/>live-updates.tsx]
    A[Admin / Examiner pages]
  end

  subgraph Vercel["Vercel — one Next.js app (serverless instances)"]
    RSC[Server Components<br/>52 pages]
    SA[Server Actions<br/>68 functions]
    API[Route Handlers<br/>17 routes incl. 2 SSE]
    SVC[Service layer<br/>33 modules in src/server/services]
    MEM[(In-memory per instance:<br/>event bus, presence,<br/>login throttle)]
  end

  subgraph Supabase
    PG[(PostgreSQL<br/>29 tables)]
    ST[(Storage buckets<br/>files + evidence)]
  end

  L -- fetch / Server Actions / SSE --> API
  L -- Server Actions --> SA
  P -- SSE + router.refresh --> API
  P --> RSC
  A --> RSC
  A --> SA
  RSC --> SVC
  SA --> SVC
  API --> SVC
  SVC --> MEM
  SVC -- Prisma, interactive transactions --> PG
  SVC -- service-role key, server only --> ST
  P -. 60 s signed URL redirect .-> ST
```

### Request entry points [Verified]
- **Server Components** (`src/app/**/page.tsx`, 52 pages; 35 call services directly) load data on the server.
- **Server Actions** (`src/server/actions/*.ts`, `src/server/auth/actions.ts`; 68 exported functions) handle most mutations. Every action calls `requireRole(...)` before doing anything (only `setPasswordAction` is public, protected by a one-time token). Next.js dispatches a client's Server Actions **one at a time** (`node_modules/next/dist/docs/01-app/02-guides/server-actions.md:28`).
- **Route Handlers** (`src/app/api/**/route.ts`, 17 files) handle uploads, downloads, SSE streams, presence, notifications, reports, and (working tree only) autosave/submit/clock.
- Full list: [API_AND_SERVICE_INVENTORY.md](API_AND_SERVICE_INVENTORY.md).

### Service layer [Verified]
`src/server/services/*.ts` (33 modules) owns every business rule. Services re-check roles (`src/server/authz.ts`), enforce ownership (`src/lib/learner/ownership.ts`, `findOwnAttempt` in `attempts.ts`), and write audit entries (`src/server/audit.ts`, ~70 action types). `src/server/services/attempts.ts` (~1,150 lines) is the exam engine (start/resume, autosave, submit, timer, auto-submit, proctoring events).

## 4. Authentication, sessions and roles [Verified]

| Aspect | Implementation | Evidence |
|---|---|---|
| Roles | ADMIN, EXAMINER, REVIEWER (= proctor / doctor reviewer), LEARNER | `prisma/schema.prisma` enum `Role` |
| Session token | 256-bit random, only SHA-256 hash stored in `sessions` | `src/server/auth/tokens.ts`, `session.ts:70-79` |
| Cookie | `__Host-aap_session` in production; `httpOnly`, `secure` (prod), `SameSite=Lax`, `Path=/` | `src/lib/auth/constants.ts:7`, `src/server/auth/current-user.ts:12-20` |
| Lifetimes | Staff 30 min idle / 12 h max; learners 120 min idle / 12 h max (env-overridable) | `src/server/env.ts:9-24`, `docs/security.md` |
| Validation | Every request re-validates the session in PostgreSQL (one query + a touch at most once a minute) | `src/server/auth/session.ts:111,54` |
| Staff passwords | Set via one-time hashed link (72 h invite / 24 h reset), min 12 chars, bcrypt cost 12 | `src/server/services/staff.ts`, `src/server/auth/password.ts` |
| Learner passwords | 10-char random password per learner (bcrypt), legacy 6-char exam codes still accepted | `learner-passwords.ts`, `exam-login.ts:79-82` |
| Brute force | Failure throttle per IP / account+IP / account — **in-memory per instance** | `src/server/security/login-throttle.ts:20`, `rate-limit.ts:27-60` |

## 5. Data layer [Verified unless marked]

- **Schema:** 29 models, 30 enums, 26 migrations (`prisma/schema.prisma`, `prisma/migrations/`). Domains: identity, academic (courses/batches), question bank & papers, assessments & candidates, attempts & responses, proctoring (events/evidence/notifications), communication (email outbox), files, audit.
- **Connection:** `src/server/db.ts:7` — `new PrismaPg({ connectionString: DATABASE_URL })` with **no pool options** (node-postgres default pool per instance, believed to be 10 — [Assumption], not checked in `node_modules`). Migrations use `DIRECT_URL` (`prisma.config.ts`).
- **Hosting [Verified from local `.env`, production unverified]:** the developer `.env` points `DATABASE_URL` at the Supabase pooler in **ap-northeast-1 (Tokyo)** on port 6543 (transaction-mode pooler) and `DIRECT_URL` at port 5432. Whether production uses the same values is an **[Open question]**.
- **Transactions:** ~90 interactive transaction call sites; only 4 set `{ timeout: 60_000 }` (`batches.ts:94`, `learners.ts:202`, `question-import.ts:244,267`); none sets `maxWait` or isolation level. **All learner hot paths use Prisma defaults (5 s timeout, 2 s maxWait).**
- **Row-lock pattern:** `lockInProgress` (`attempts.ts:171-174`) serialises all writes to an attempt with a no-op `updateMany` (a real row UPDATE). It is used by autosave, submit, proctoring events **and the clock poll** (`getMyAttemptClock`, `attempts.ts:580-606`), so each learner's attempt row is updated ~240 times/hour by polling alone.
- **PostgreSQL-specific features:** `String[]` arrays (2), `Json` (4), native enums (30), `Decimal(7,2)` (7), raw SQL using `RETURNING`, `FOR UPDATE SKIP LOCKED`, `make_interval`, `UPDATE … FROM (VALUES …)` (4 statements, all parameterised), `mode: "insensitive"` (12).
- **Row Level Security:** no migration enables RLS or revokes default grants (searched `prisma/migrations/**` — 0 matches). See [SECURITY_AUDIT.md](SECURITY_AUDIT.md) H-1.

## 6. Files and proctoring evidence [Verified]

- **Storage abstraction:** `src/server/storage/index.ts` — `StorageProvider` interface with `LocalDiskStorage`, `MemoryStorage`, `SupabaseStorage`; optional separate evidence bucket (`SUPABASE_EVIDENCE_BUCKET`). Keys are server-generated; no public URLs.
- **Uploads:** route handlers buffer the whole body (`src/server/files/http.ts:98,108`). Learner answer files allowed up to **50 MB** (default 20 MB), materials up to **25 MB** (`src/lib/files/types.ts:52,64`). Vercel's function request-body limit is **4.5 MB** (https://vercel.com/docs/functions/limitations, checked 2026-11-19) — see P0 issue in the proposal.
- **Validation:** extension allow-list, magic-byte checks, macro/ActiveX rejection (`src/server/files/validate.ts`). **No malware scanner** (`src/server/files/scan.ts`: only `none`/`test`).
- **Evidence:** camera and screen JPEG snapshots, randomised every **3–5 min** per stream (`src/lib/proctoring/evidence.ts:17`), ≤1 MB each, server-enforced min gap 60 s and max 200 per type per attempt. Proctors view via a **60 s signed URL** (`proctoring-evidence.ts:36`). **No retention/deletion job** (`proctoring-evidence.ts:30-33`).

## 7. Real-time and presence [Verified]

| Component | Implementation | Multi-instance behaviour |
|---|---|---|
| Monitoring event bus | `src/server/realtime/bus.ts` — in-process Map of listeners (`globalThis` singleton) | Events published on instance A never reach SSE subscribers on instance B. Fallback: proctor dashboard polls every 60 s (live) / 20 s (`src/lib/proctoring/monitoring-events.ts:61-63`). |
| Learner notifications bus | same file | Fallback poll 30 s / 15 s (`src/lib/proctoring/notifications.ts:59`). |
| Presence | `src/server/realtime/presence.ts` — in-memory store + 15 s sweeper, **not persisted** | **No cross-instance fallback.** Learners can appear offline on the instance serving the proctor. |
| SSE | `src/server/realtime/sse.ts` — heartbeat 25 s, auth recheck 60 s, self-close 270 s; routes set `maxDuration = 300` | Each open stream occupies a function invocation for ~4.5 minutes, then reconnects. |

## 8. Exam client behaviour (per learner) [Verified]

| Activity | Interval / trigger | Transport (committed `HEAD`) | Transport (working tree) |
|---|---|---|---|
| Autosave | 2 s after last edit; retry 10 s fixed | Server Action (queued) | `POST /api/attempts/[id]/responses`, timeout 20 s, backoff 2→30 s, localStorage recovery |
| Submit | manual / timer zero | Server Action (queued, no timeout) | `POST …/submit`, single-flight, 45 s timeout, 4 tries |
| Clock poll | 15 s (5 s paused) | Server Action (queued) | `POST …/clock`, 15 s timeout |
| Presence heartbeat | 20 s | `fetch` route | unchanged |
| Notifications | SSE + poll 15/30 s | `fetch` / EventSource | unchanged |
| Camera / screen snapshot | random 3–5 min each | `fetch` multipart | unchanged |
| Face / focus / fullscreen / clipboard events | event-driven | Server Actions (queued) | unchanged |

Proctor dashboard: SSE + `router.refresh()` (debounced 400 ms) on each relevant event, plus a 20–60 s poll. Each refresh re-runs `getProctorMonitoring` (`proctor-monitoring.ts:105-118`), which includes `closeExpiredAttempts` and an **unbounded** query of all finished attempts.

## 9. Background work [Verified]

| Job | How it runs today |
|---|---|
| Email delivery | Outbox rows in `communication_logs`; delivery attempted via Next.js `after()` after the response; retries need `npm run outbox:work` (`scripts/outbox-worker.ts`) — **not scheduled anywhere** (no `vercel.json`, no cron). `EMAIL_PROVIDER` supports only `outbox`/`test`: **no email is actually sent**. |
| Assessment status changes (scheduled → active → ended) | Lazy: `syncTimeBasedStatuses` (`assessments.ts:64-97`) runs at the start of many requests. |
| Auto-submit of expired attempts | Lazy: `closeExpiredAttempts` (`attempts.ts:194-206`), one transaction per expired attempt, called from 12 sites including every proctor dashboard refresh. |
| Evidence / file retention | **None.** |

## 10. Deployment and operations [Verified unless marked]

| Item | Status |
|---|---|
| Hosting | Vercel (production URL `accredian-assessment-platform.vercel.app` per `loadtest/README.md:33`). Plan, region and Fluid-compute setting: **[Open question]**. |
| `vercel.json` / region pin / cron | **Absent.** No `preferredRegion` in code. Vercel's default function region is `iad1` (US East) unless changed in project settings (https://vercel.com/docs/regions) — **[Open question]** whether it was changed. |
| Docker | `docker-compose.yml` defines a **local development Postgres only**; no app image. |
| CI/CD | **None** in the repository (no `.github/workflows`). Deploys happen by Vercel Git integration on push to `main` [Historical]. |
| Environments | No staging environment documented. Whether Vercel preview deployments share production secrets/database: **[Open question]**. |
| Migrations | `npm run db:deploy` (`prisma migrate deploy`) run manually; not part of the build. |
| Monitoring / error tracking | **None.** `console.*` only; no Sentry/OpenTelemetry; no health endpoint. |
| Startup validation | `src/instrumentation.ts` → `src/server/env.ts` refuses to start with unsafe production config (fail-closed). |
| Backups | Supabase-managed; plan and PITR status **[Open question]**. |

## 11. Uncommitted working-tree changes (not in production)

| Change | Files |
|---|---|
| P0 autosave/submit reliability fix (route handlers, `AnswerSync`, bulk `writeAnswers`, structured timing logs) | `src/lib/learner/answer-sync.ts`, `src/server/attempt-api/http.ts`, `src/app/api/attempts/[attemptId]/{responses,submit,clock}/route.ts`, `src/server/services/attempts.ts`, `exam-screen.tsx`, tests |
| Load-test harness | `loadtest/`, `scripts/loadtest/`, `package.json` scripts, `.gitignore`, `eslint.config.mjs`, `tsconfig.json` |

The P0 fix passed unit tests, typecheck, lint and build, but **has not been run against a real PostgreSQL database** (integration tests require Docker, which is unavailable on the development machine) and **is not deployed**. The k6 script still drives the old Server Action endpoints for autosave/clock/submit and must be updated before it measures the new path.

## 12. Historical observations (not re-measured in this audit)

- ~22–24-learner internal test: 3–4 learners saw 10–15 min submission delays, unexpected automatic submission, and answers missing after refresh. Code analysis explains the mechanism (queued Server Actions without timeouts; unsaved answers held only in page memory), but **production logs were not available** to confirm it.
- Question import of 50 questions and batch password reset failed with Prisma `P2028` (transaction expired). Both were fixed in commits `2f9d1e8` and `eedafa7` by replacing per-row queries with bulk statements. The import incident (≈500 sequential queries exceeding 60 s) implies **≈120 ms per database round trip** — consistent with application functions running far from the Tokyo database ([Assumption] inferred, not measured).
