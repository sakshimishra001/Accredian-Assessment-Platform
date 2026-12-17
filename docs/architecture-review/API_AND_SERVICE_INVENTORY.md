# API and Service Inventory

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Audit date: 2026-11-19, `main@eedafa7` + working tree.
> Counts [Verified]: **17 route-handler files** (3 uncommitted), **68 Server Actions** (64 in `src/server/actions/`, 4 in `src/server/auth/actions.ts`), **33 service modules**, **52 pages**.

Shared guards:
- `src/server/auth/guards.ts` — `requireRole(...)` (pages and Server Actions; redirects on failure).
- `src/server/files/http.ts` — `requireApiUser`, `assertSameOrigin` (CSRF guard for route handlers), `errorResponse`, `readUpload`, `fileResponse`.
- `src/server/attempt-api/http.ts` *(uncommitted)* — `learnerRoute()` = signed-in + same-origin + `role === LEARNER`; `readJson()` caps bodies at 4 MB.
- `src/server/authz.ts` — `assertRole` / `assertAdmin`, re-checked inside services.

## 1. Route handlers (`src/app/api/**/route.ts`)

| Path | Methods | Guard | Service | Purpose | Config |
|---|---|---|---|---|---|
| `/api/attempts/[attemptId]/responses` *(uncommitted)* | POST | `learnerRoute` (write) | `attempts.saveResponses` | Autosave | `force-dynamic` |
| `/api/attempts/[attemptId]/submit` *(uncommitted)* | POST | `learnerRoute` (write) | `attempts.submitAttempt` | Idempotent submit | `force-dynamic` |
| `/api/attempts/[attemptId]/clock` *(uncommitted)* | POST | `learnerRoute` (write — may auto-close attempt) | `attempts.getMyAttemptClock` | Timer / status | `force-dynamic` |
| `/api/attempts/[attemptId]/evidence` | POST | `requireApiUser` + `assertSameOrigin`; own running attempt | `proctoring-evidence.uploadEvidence` | Camera/screen snapshot upload | — |
| `/api/attempts/[attemptId]/files` | POST | `requireApiUser`, `assertCanUpload("answer")`, same-origin | `files.uploadAnswerFile` | Answer file upload | — |
| `/api/attempts/[attemptId]/presence` | POST, DELETE | `requireApiUser` + same-origin | `presence.recordPresence/leavePresence` | Heartbeat (in-memory) | `force-dynamic` |
| `/api/attempts/[attemptId]/notifications` | GET | `requireApiUser`; ownership in service | `proctor-notifications.listMyUnreadNotifications` | Unread proctor messages | `force-dynamic` |
| `/api/attempts/[attemptId]/notifications/[notificationId]` | GET | same | `getMyNotification` | One message | `force-dynamic` |
| `/api/attempts/[attemptId]/notifications/[notificationId]/read` | POST | + same-origin | `markNotificationRead` | Mark read | — |
| `/api/attempts/[attemptId]/notifications/stream` | GET (SSE) | `requireApiUser` + `authorizeMyNotificationStream`; session re-validated while open | `learnerNotificationBus` | Live proctor messages (≤3 streams/attempt) | `maxDuration=300` |
| `/api/files/[id]` | GET | `requireApiUser`; `files.canRead` scoping | `files.readFile` | Download / preview | — |
| `/api/files/materials` | POST | ADMIN upload + same-origin | `files.addMaterial` | Question material upload | — |
| `/api/proctor/assessments/[id]/stream` | GET (SSE) | `authorizeMonitoringStream` (admin or assigned proctor), periodic recheck | `monitoringBus` | Live proctor dashboard (≤200 subscribers/assessment/instance) | `maxDuration=300` |
| `/api/proctor/assessments/[id]/attempts/[attemptId]/evidence/[evidenceId]` | GET | `assertCanProctor` + ids must match | `proctoring-evidence.evidenceImage` | 302 to 60 s signed URL (Supabase) or bytes | `force-dynamic` |
| `/api/proctor/assessments/[id]/attempts/[attemptId]/violations/[eventId]` | GET | `assertCanProctor` | `proctor-monitoring.getProctorViolationAlert` | Violation alert detail | `force-dynamic` |
| `/api/reports/assessments/[id]/results` | GET | admin (service) | `reports.assessmentResultsCsv` | Results CSV (built in-request) | — |
| `/api/reports/attempts/[attemptId]/[kind]` | GET | ADMIN or assigned EXAMINER | `reports.attemptReport` | Result / evaluation PDF (pdf-lib, in-request) | — |

## 2. Server Actions

| File | Actions (guard) | Main services |
|---|---|---|
| `academic.ts` (10) | course create/update/activate; batch create (optional CSV)/update/activate; learner add/import/remove/status — **ADMIN** | `courses`, `batches`, `learners` |
| `assessments.ts` (13) | save, publish, pause, resume, terminate (one/all), extend (one/many), move to draft, archive, issue learner passwords, assign/unassign proctor — **ADMIN** | `assessments`, `assessment-pause`, `attempt-termination`, `attempt-extension`, `learner-passwords`, `proctor-assignments`, `communication.notify` |
| `attempts.ts` (7) | start/resume, save*, submit*, clock*, focus loss, proctoring event, remove answer file — **LEARNER** (*superseded by routes in the working tree; still exported) | `attempts`, `files` |
| `communication.ts` (4) | template create/update/duplicate; per-assessment email settings — **ADMIN** | `communication` |
| `evaluations.ts` (2) | save / finalise evaluation — **EXAMINER** | `evaluations` |
| `proctor.ts` (3) | lock attempt, terminate attempt, send notification — **REVIEWER or ADMIN** | `attempt-lock`, `attempt-termination`, `proctor-notifications` |
| `question-papers.ts` (17) | import preview/create/append; paper, section, item CRUD/reorder; revision; remove material — **ADMIN** | `question-import`, `question-papers`, `files` |
| `results.ts` (3) | results lifecycle, assign examiner, reopen evaluation — **ADMIN** | `assessments`, `candidates`, `results` |
| `staff.ts` (5) | create staff, reset password, reissue invite, enable/disable — **ADMIN**; `setPasswordAction` — **public, one-time token** | `staff` |
| `auth/actions.ts` (4) | staff login, legacy exam-code login, learner login, logout — public + throttle | `auth/service`, `auth/exam-login`, `auth/session` |

## 3. Services (`src/server/services/`)

"tx" = uses interactive transactions (`db.$transaction` or `transaction()` from `src/server/realtime/publish.ts`, which publishes realtime events after commit). Explicit `{ timeout: 60_000 }` only where noted; everything else uses Prisma defaults (5 s / 2 s maxWait).

| Module | Responsibility | Key dependencies | tx |
|---|---|---|---|
| `attempts.ts` | Exam engine: start/resume, autosave, submit, clock, auto-submit, proctoring/focus events, admin attempt views | `assessments`, `evaluation-status`, realtime publish, audit | yes (~11) |
| `assessments.ts` | Assessment CRUD, lifecycle, time-based status sync, pause credit (raw SQL) | `candidates`, `question-papers`, audit | yes |
| `assessment-pause.ts` | Pause/resume live exams | `assessments`, `attempts` | yes |
| `attempt-extension.ts` | Extra time (one/bulk/batch) — per-attempt loop inside default-timeout tx | `attempts` | yes |
| `attempt-lock.ts` / `attempt-termination.ts` | Proctor/admin lock and termination (bulk termination uses raw `UPDATE … RETURNING`) | `proctor-assignments` | yes |
| `batches.ts`, `courses.ts`, `learners.ts`, `candidates.ts` | Academic records, CSV learner import (60 s tx), candidate assignment | audit | yes |
| `question-papers.ts`, `questions.ts`, `question-import.ts` | Question bank, papers, versioned snapshots, bulk import (60 s tx, bulk inserts) | `files`, `ids` | yes |
| `exam-credentials.ts`, `learner-passwords.ts` | Legacy exam codes; learner passwords (bulk raw-SQL update) | `auth/password` | yes |
| `staff.ts` | Staff accounts, one-time password links | `auth/tokens` | yes |
| `evaluations.ts`, `evaluation-status.ts`, `results.ts` | Marking, evaluation status, results and visibility | `attempts` | yes (few) |
| `reports.ts`, `analytics.ts`, `dashboard.ts`, `examiners.ts` | CSV/PDF reports, analytics, dashboards (read-only) | `reports/pdf` | no |
| `files.ts` | Uploads, downloads, access control, unreferenced-file deletion | `storage`, `files/scan`, `files/validate` | yes |
| `proctoring-evidence.ts` | Snapshot upload/list/view (signed URLs) | `storage` (evidence bucket) | no |
| `proctor-monitoring.ts`, `proctoring.ts`, `proctor-assignments.ts`, `proctor-notifications.ts` | Proctor dashboard data, event log, assignment-based authorisation, proctor→learner messages | realtime, presence | some |
| `presence.ts`, `running-attempt.ts`, `learner-home.ts` | Presence (in-memory), own-running-attempt lookup, learner landing | realtime presence | no |
| `communication.ts` | Email templates, event dispatch into the outbox | `email/outbox` | yes |

## 4. Other server modules

| Module | Responsibility |
|---|---|
| `src/server/auth/*` | Sessions, cookies, login (staff, learner, legacy exam code), guards, bcrypt, tokens |
| `src/server/realtime/{bus,publish,presence,sse}.ts` | In-process pub/sub, publish-after-commit, presence store, SSE helper |
| `src/server/storage/index.ts` | Storage drivers (local, memory, Supabase) |
| `src/server/files/{http,validate,scan}.ts` | Upload/download plumbing, content validation, malware-scanner interface (no engine) |
| `src/server/reports/{pdf,http}.ts` | PDF generation (pdf-lib), report responses |
| `src/server/email/{index,outbox}.ts` | Email provider interface (outbox/test only), DB-backed outbox with `SKIP LOCKED` claiming |
| `src/server/security/{login-throttle,rate-limit,recent}.ts` | In-memory throttle and audit de-duplication |
| `src/server/{audit,authz,db,env,ids,action-result}.ts` | Audit log, role checks, Prisma client, env validation (fail-closed), id generator, action result mapping |
| `src/proxy.ts`, `src/lib/security/csp.ts` | Per-request nonce CSP and headers |

## 5. Pages by area

| Area | Pages | Data loading |
|---|---|---|
| Admin (24) | dashboard, assessments (list/new/detail), batches, courses, communication, examiners, import-questions, proctoring, results (+analytics, attempt detail), users, settings, help, profile | Server Components calling services (two pages import `db` directly: proctoring, settings) |
| Proctor (6) | list, assessment dashboard, attempt detail, evidence view, help, profile | `proctor-monitoring`, `proctoring-evidence` |
| Examiner (6) | dashboard, evaluations, evaluation detail, analytics, help, profile | `evaluations`, `candidates`, `analytics` |
| Learner (7) | home, assessments, exam (`assessment/[id]`), results, result detail, help, profile | `learner-home`, `attempts`, `results` |
| Reviewer (3) | redirects to proctor, help, profile | — |
| Public/auth (6) | `/`, landing, staff login, learner login, set-password, forbidden | minimal |

## 6. Background and scheduled work

| Work | Trigger | Gap |
|---|---|---|
| Email outbox delivery | `after()` post-response; standalone `npm run outbox:work` | Worker not deployed; no email provider connected |
| Status sync / auto-submit | Lazy, inside requests | Large catch-up bursts after a big exam ends; no scheduler |
| Presence sweep | `setInterval` per instance | Lost on cold start / per instance |
| Evidence retention | — | Not implemented |

## 7. Third-party integrations

| Integration | Status |
|---|---|
| Supabase PostgreSQL (via Prisma) | In use |
| Supabase Storage (`@supabase/storage-js`, service-role key, server-only) | In use |
| Email provider | **None** (outbox records only) |
| Malware scanning | **None** |
| MediaPipe face detection (browser, self-hosted model) | In use |
| Error tracking / APM / analytics | **None** |
