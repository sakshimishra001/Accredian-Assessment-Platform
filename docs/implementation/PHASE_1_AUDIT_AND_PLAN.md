# Phase 1 — Local Repository Audit and Implementation Plan

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** the Cloud SQL PostgreSQL 16 target, graphile-worker as the queue, and the instruction near the end to update ARCHITECTURE_DESIGN.md and ADR-001 to PostgreSQL (reversed: MySQL 8.4 is the approved final database). Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the repository audit findings, which describe the code as it was and are engine-independent. The original text below is unchanged and kept as the record of this phase.

| | |
|---|---|
| **Date** | 2026-11-23 |
| **Mode** | LOCAL ONLY: no commit, push, merge, PR or deployment |
| **Branch** | `arch/production-architecture` (local, no upstream), created from `main@eedafa7` |
| **Status** | Phase 1 complete. **Phases 2–9 await approval and the prerequisites in §5.** |

Labels: **[M]** measured in this session · **[V]** verified in code/config · **[A]** assumption · **[P]** proposal.

## 1. Repository state and preservation

| Item | Result |
|---|---|
| Starting branch | `main` at `eedafa7`, level with `origin/main` [M] |
| Other branches / worktrees / stashes | None [M] |
| Uncommitted tracked changes (8) | `.gitignore`, `eslint.config.mjs`, `package.json`, `src/app/learner/(portal)/assessment/[id]/exam-screen.tsx`, `src/server/services/attempts.ts`, `tests/unit/attempt-ownership.test.ts`, `tests/unit/batch-extension.test.ts`, `tsconfig.json` [M] |
| Untracked work (38 files) | Persistence fix (`src/lib/learner/answer-sync.ts`, `src/server/attempt-api/`, `src/app/api/attempts/[attemptId]/{responses,submit,clock}/`), load-test harness (`loadtest/`, `scripts/loadtest/`), tests, docs (`docs/ARCHITECTURE_DESIGN.md`, `docs/IMPLEMENTATION_STEPS.md`, `docs/architecture-review/`) [M] |
| Untracked, not ours, left untouched | `.claude/`, `public/vendor/`, `src/generated/` (generated output; not in `.gitignore`) [M] |
| **Backup** | `C:\Users\hp\OneDrive\Desktop\accredian-assessment-platform-backups\` — `2026-11-23-pre-architecture.tar` (46 files), `.tracked.patch`, `.files.txt`, `.HEAD.txt` (`eedafa7…`) [M] |
| **Isolation** | `git switch -c arch/production-architecture`. The working tree is carried over unchanged; `main` is untouched; no upstream is configured [M] |

### Rollback for this phase
- Return to `main`: `git switch main` (the working tree is shared; nothing is committed on either branch).
- Restore the pre-phase files exactly: `tar -xf <backup>.tar` from the repository root, then `git apply --check <backup>.tracked.patch` for verification.
- Delete the branch: `git branch -D arch/production-architecture` (no commits exist on it).

## 2. Local baseline (before any implementation) [M]

| Check | Result |
|---|---|
| Typecheck (`tsc --noEmit`) | 0 errors |
| Unit tests (`vitest tests/unit`, single worker) | **686 / 686 passed**, 39 files |
| Lint | Clean |
| Integration tests (real PostgreSQL) | **Not runnable.** `TEST_DATABASE_URL` → `localhost`, and no local PostgreSQL is available (below) |

## 3. Environment safety check (rule 6)

Values were not printed; only variable names and hostnames were inspected.

| File | Variable | Target | Assessment |
|---|---|---|---|
| `.env` | `DATABASE_URL` | Supabase pooler, `aws-0-ap-northeast-1` (Tokyo) | **Points at the live Supabase database** (the deployed app's database [A]) |
| `.env` | `DIRECT_URL` | same host | **Live** |
| `.env` | `TEST_DATABASE_URL` | `localhost` | Safe |
| `.env.local`, `.env.production`, `.env.loadtest` | — | not present | — |

**Consequence:** the local environment does **not** meet rule 6. Until `.env` is changed by you, I will not run anything that reads `DATABASE_URL`/`DIRECT_URL`: no `next dev`/`next start` against data, no `prisma migrate`, no seed, and no `loadtest:seed/verify/cleanup`.

**Recommendation [P]:**
- Move the live credentials out of the local `.env`.
- Point `DATABASE_URL` at a local or staging database.
- Rotate the live database password: it is stored on a developer machine, and it contains an unencoded `@`.

## 4. Local tooling

| Tool | Status | Impact |
|---|---|---|
| Node.js / npm | Available | Code, unit tests, build OK |
| Docker Desktop | Installed; engine **not running** — "Windows Subsystem for Linux is not installed" [M] | No local PostgreSQL, Redis, fake GCS or container build |
| `gcloud` CLI | **Not installed** | No GCP resources can be created or validated |
| `terraform` | **Not installed** | Infrastructure code cannot be validated or planned |
| `k6` | Not checked (load-test harness has its own runner scripts) | — |

## 5. Prerequisites before Phases 2–9 can be implemented *and tested*

| # | Prerequisite | Needed for | Who |
|---|---|---|---|
| P-1 | Local PostgreSQL 16: install WSL (`wsl --install`, admin + reboot) so Docker runs, **or** install PostgreSQL for Windows | Integration tests; Phases 3, 5, 6, 8 | You |
| P-2 | Remove the live credentials from local `.env`; point it at local or staging | Rule 6; any DB-touching step | You |
| P-3 | A **non-production** GCP project (billing enabled), `gcloud` and `terraform` installed, and approval to create billable resources | Phase 2 apply, Phases 3–5 on staging | You / infra owner |
| P-4 | A staging source database. Today only the live Supabase database exists. Choose: (a) seeded synthetic data, or (b) an approved, read-only, anonymised copy of production | Phase 3 staging migration rehearsal | Engineering + data owner |
| P-5 | **Redis connectivity decision** (§6) | Phase 6 | Engineering |
| P-6 | A staging Vercel deployment (preview with staging env) to run the 100-user test | Phase 8 load test. **This conflicts with "no deployment"; needs explicit approval** | You |

## 6. Design checks found during the audit

| Topic | Finding | Proposal |
|---|---|---|
| **Memorystore from Vercel** | Memorystore for Redis/Valkey has only private VPC endpoints [A — vendor docs; to confirm]. Vercel functions run outside your VPC; reaching a VPC needs Vercel Secure Compute (Enterprise tier) [A] or a proxy you operate. The SSE fan-out and rate limiting run on Vercel. | **Connectivity validation fails on design grounds for Vercel.** Options: (a) Upstash Redis (TLS over the internet, Mumbai region) for Vercel-facing uses; (b) Memorystore used only by the Cloud Run worker, with Vercel using PostgreSQL-backed fallbacks; (c) Vercel Secure Compute. **Decision required (P-5).** |
| **Cloud SQL from Vercel** | Requires the Cloud SQL Node.js connector with IAM database auth, and Google credentials inside Vercel functions via Workload Identity Federation from Vercel's OIDC token [A, to prove in a spike]. Pool per instance must be small; total connections must fit the tier. | Implement behind a flag in `src/server/db.ts` so local/Supabase connection strings keep working (rollback). |
| **Queue** | PostgreSQL-backed: graphile-worker (jobs addable from SQL inside Prisma transactions) [P] | Confirm in Phase 5. |
| **100-user load test** | Must target a deployed staging stack; a local laptop run would not represent production | Requires P-6. |
| **Evidence retention 12 months** | No retention exists today (`src/server/services/proctoring-evidence.ts:30-33` on `main`) [V] | GCS lifecycle rule on the `evidence/` prefix + DB row cleanup job in the worker (Phase 4/5). |
| **Existing uncommitted persistence fix** | `src/server/services/attempts.ts` changed after the last review (2026-11-19); the unit suite passes on the current state [M] | Re-review before Phase 8 load tests; it is part of the exam path under test. |

## 7. Implementation plan by phase (scope, exact files, tests, rollback)

All new behaviour sits behind configuration (driver/feature flags) so the current Supabase setup keeps working until replacements pass testing (rule 7).

### Phase 2 — GCP infrastructure and secure connectivity (code only until P-3)
- **Changes:** Terraform for a non-production project:
  - APIs; VPC + Private Service Access;
  - Cloud SQL PostgreSQL 16 (asia-south1, HA, PITR, IAM auth, private + public IP for the connector);
  - GCS bucket (uniform access, public-access prevention, versioning, lifecycle 12 months on `evidence/`);
  - Artifact Registry; Cloud Run worker service (min 1 instance);
  - Secret Manager;
  - service accounts with least-privilege IAM;
  - Workload Identity Federation pool and provider for Vercel OIDC.
- **Files (new):** `infra/terraform/{versions.tf,variables.tf,main.tf,network.tf,cloudsql.tf,storage.tf,run.tf,iam.tf,wif.tf,outputs.tf,README.md}`, `infra/terraform/envs/staging.tfvars.example`.
- **Tests:** `terraform fmt`/`validate`/`plan` (needs P-3). Nothing is applied without approval.
- **Rollback:** nothing is applied, so nothing to roll back; once applied, `terraform destroy` on the non-production project.

### Phase 3 — Cloud SQL integration and staging database migration
- **Changes:** optional connector-based pool (`DB_CONNECTOR=cloudsql`), explicit pool size, IAM auth via WIF; migration runbook and script (dump from the approved source → restore to staging Cloud SQL → `prisma migrate status` → row-count verification).
- **Files:**
  - modified: `src/server/db.ts`, `src/server/env.ts`, `.env.example`, `package.json`;
  - new: `src/server/gcp/credentials.ts`, `scripts/migrate/pg-to-cloudsql.md`, `scripts/migrate/verify-counts.ts`, unit tests.
- **Tests:** unit (config selection, no-secret logging); integration on local PostgreSQL (P-1); staging rehearsal (P-3, P-4).
- **Rollback:** flag off → current `DATABASE_URL` path.

### Phase 4 — Cloud Storage integration and staging file migration
- **Changes:**
  - `gcs` driver (put/get/delete, V4 signed download and upload URLs);
  - signed direct-upload + finalise flow;
  - CSP origin for evidence images;
  - copy script (dry-run by default) with checksum verification;
  - `storageDriver` rewrite plan for `stored_files` and `proctoring_evidence` (reads fail on driver mismatch, `src/server/storage/index.ts:193-205` on `main` [V]).
- **Files:**
  - modified: `src/server/storage/index.ts`, `src/server/env.ts`, `src/proxy.ts`, `src/lib/security/csp.ts`, `src/server/services/files.ts`, `src/server/services/proctoring-evidence.ts`, `.env.example`, `package.json`;
  - new: `src/server/storage/gcs.ts`, `src/app/api/uploads/sign/route.ts`, `src/app/api/uploads/finalize/route.ts`, `scripts/migrate/copy-storage-to-gcs.ts`, tests.
- **Tests:** unit with a mocked GCS client; signed-URL contract tests; staging copy rehearsal (P-3).
- **Rollback:** `STORAGE_DRIVER=supabase` unchanged until cut-over; the copy is non-destructive.

### Phase 5 — Cloud Run worker and durable job queue
- **Changes:**
  - graphile-worker; transactional enqueue helper;
  - jobs: deadline sweep (set-based auto-submit), time-based status transitions, outbox delivery, reminders, evidence retention (12 months);
  - worker entrypoint and container image.
  - Request-time deadline checks stay as the correctness backstop.
- **Files:**
  - new: `src/server/jobs/{index.ts,enqueue.ts,tasks/*.ts}`, `scripts/worker.ts`, `Dockerfile.worker`, `.dockerignore`, tests;
  - modified: `src/server/services/attempts.ts`, `src/server/services/assessments.ts`, `src/server/email/outbox.ts`, `src/server/services/communication.ts`, `package.json`.
- **Tests:** unit; integration against local PostgreSQL (P-1): enqueue-in-transaction, crash/retry, no double auto-submit; container build (needs Docker, P-1).
- **Rollback:** worker disabled → existing lazy paths still enforce deadlines.

### Phase 6 — Redis and real-time
- **Changes (per P-5):**
  - Redis client with timeouts and circuit breaker;
  - Redis `RateLimitStore`;
  - presence with TTL keys;
  - pub/sub fan-out for SSE with PostgreSQL replay on reconnect;
  - learner-facing exam-content cache (never correctness data). Every use falls back to current behaviour.
- **Files:**
  - new: `src/server/redis/{client.ts,fallback.ts}`, tests;
  - modified: `src/server/security/rate-limit.ts`, `src/server/security/login-throttle.ts`, `src/server/realtime/{bus.ts,presence.ts,sse.ts}`, `src/server/services/attempts.ts`, `src/server/env.ts`, `.env.example`, `package.json`.
- **Tests:** unit with fake Redis; local Redis integration (P-1).
- **Rollback:** unset `REDIS_URL` → in-memory behaviour as today.

### Phase 7 — Security, monitoring, backups, recovery
- **Changes:**
  - error-log hygiene (no raw error objects);
  - health endpoint; structured request IDs;
  - error tracking integration (vendor decision);
  - backup/PITR settings in Terraform;
  - restore and exam-day runbooks.
- **Files:**
  - modified: `src/server/action-result.ts`, `src/server/files/http.ts`, `src/instrumentation.ts`;
  - new: `src/app/api/health/route.ts`, `docs/runbooks/{restore.md,exam-day.md,incident.md}`, tests.
- **Rollback:** additive.

### Phase 8 — Automated testing and 100-user load test
- **Changes:**
  - CI workflow file (local only, not pushed);
  - integration tests on PostgreSQL;
  - load-test harness updated to the new exam routes;
  - 100-user run on staging (P-6) with DB verification.
- **Files:** new `.github/workflows/ci.yml`; modified `loadtest/k6/main.js`, `loadtest/scripts/prepare.mjs`, `scripts/loadtest/verify.ts`.

### Phase 9 — Documentation and handover
- **Files:** new `docs/implementation/HANDOVER.md`, which contains the final report: files changed, infrastructure, tests, known issues, configuration, rollback, approval checklist.
- **Updates:** `docs/ARCHITECTURE_DESIGN.md` and ADR-001 currently say **MySQL**; to be updated to Cloud SQL PostgreSQL per this mandate.

## 8. What can be done immediately without the prerequisites
- Phase 2 Terraform **written** but not validated.
- Phase 3, 4, 6 and 7 **code behind flags with unit tests** (mocked clients).
- Phase 5 **code with unit tests**.

Integration tests, container builds, staging migrations and the load test remain blocked by P-1, P-3, P-4 and P-6. These would be reported as "implemented, not integration-tested".

## 9. Phase 1 approval checklist
- [ ] Backup location and branch strategy accepted
- [ ] P-2: live credentials removed from local `.env` (and password rotation decided)
- [ ] P-1: local PostgreSQL route chosen (WSL + Docker, or native install)
- [ ] P-3: non-production GCP project and tool installation approved, or Phase 2 limited to unvalidated code
- [ ] P-5: Redis option chosen (Upstash / Memorystore worker-only / Vercel Secure Compute)
- [ ] P-4, P-6: staging data source and staging deployment policy decided
- [ ] Approval to start Phase 2
