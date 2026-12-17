# Phase 3A — Environment Security Review

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** the PostgreSQL connection-string templates apply to the local PostgreSQL baseline only. **Still applicable:** the environment-safety findings (live database in the local `.env`, unguarded database commands), which are engine-independent and remain open. The results below are unchanged.

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified (repository or library source)
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

No credential values were read into this report. Only variable names and hostnames were inspected (Phase 1 method). `.env` was **not** loaded by any command in this phase.

## 1. Environment files [CODE]
| File | Present | Git-ignored | Tracked |
|---|---|---|---|
| `.env` | yes | yes (`.gitignore:34` `.env*`) | no |
| `.env.local`, `.env.production`, `.env.development`, `.env.staging` | no | yes (`.env*`) | no |
| `.env.loadtest` | no | yes (`.gitignore:54`) | no |
| `.env.example` | yes | negated (tracked) | **yes**, placeholders only |
| `.vercel/` (project link) | no | — | — |

## 2. Variables in the local `.env` (names → target) [CODE]
| Name | Target | Risk |
|---|---|---|
| `DATABASE_URL` | Supabase pooler, ap-northeast-1 (Tokyo), port 6543 | **Live database** (Phase 1) |
| `DIRECT_URL` | Same host, port 5432 | **Live database**; used by the Prisma CLI (`prisma.config.ts`) |
| `TEST_DATABASE_URL` | `localhost` | Safe |
| `POSTGRES_USER/PASSWORD/DB/PORT` | docker-compose local DB | Safe |
| `SESSION_TTL_HOURS` | Not read by current code (stale) | None |
| `SEED_USER_PASSWORD` | Dev seed | Local only |

**Accidental-production paths [CODE]:**
- `next dev`, `npm run db:*`, the seed, and `loadtest:seed/verify/cleanup` (`package.json` scripts load `.env`) would all reach the live database.
- `scripts/db-guard.ts` refuses reset/migrate/seed against non-dev database names. **`db:deploy` (`prisma migrate deploy`) is not guarded by name.**

## 3. Variables the application reads [CODE]
- `src/server/env.ts` schema: `APP_URL`, `DATABASE_URL`, `EMAIL_PROVIDER`, `LEARNER_SESSION_IDLE_MINUTES`, `LEARNER_SESSION_MAX_HOURS`, `MALWARE_SCANNER`, `NODE_ENV`, `RESULTS_ACCESS_DAYS`, `STAFF_SESSION_IDLE_MINUTES`, `STAFF_SESSION_MAX_HOURS`, `STORAGE_DRIVER`, `STORAGE_LOCAL_DIR`, `SUPABASE_EVIDENCE_BUCKET`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`, `SUPABASE_URL`, `TRUST_PROXY`.
- Elsewhere: `DIRECT_URL`, `OUTBOX_POLL_SECONDS`, `LOADTEST_BASE_URL`, `LOADTEST_PASSWORD`, `NEXT_PHASE`, `NEXT_RUNTIME`.

## 4. Public exposure [CODE]
- No `NEXT_PUBLIC_*` variable is used anywhere in `src/`.
- `src/server/env.ts:139-140` refuses to start if any `NEXT_PUBLIC_*SERVICE_ROLE*` variable exists.
- Supabase access is server-only (`import "server-only"` in `src/server/storage/index.ts`).

## 5. Vercel vs local risk
| Risk | Assessment |
|---|---|
| Local `.env` = live database | **High.** Any local DB command touches production. Rotate the live password and replace `.env` (template below) [REC] |
| Preview deployments using production env | [UNVERIFIED]: Vercel env scoping (Production / Preview / Development) not visible from the repository. Check that Preview has **no** production database or Supabase keys [REC] |
| `vercel env pull` (planned for spike S-1) | Writes `.env.local`, which overrides `.env` for Next.js. Pull **only the Development environment**, and confirm it contains no production values [REC] |
| Node version drift | `>=20.9` floats to Node 26 on Vercel ([NODE_AND_DEPENDENCY_COMPATIBILITY.md](NODE_AND_DEPENDENCY_COMPATIBILITY.md)) |

## 6. Safe replacement template (placeholders only) [REC]
Proposed as `.env.example` additions or a local `.env` replacement. **Not applied in this phase.**
```dotenv
# ---------- Database (LOCAL or STAGING only — never production on a developer machine) ----------
DATABASE_URL="postgresql://<local_user>:<local_password>@localhost:5432/assessment_dev?schema=public"
DIRECT_URL="postgresql://<local_user>:<local_password>@localhost:5432/assessment_dev?schema=public"
TEST_DATABASE_URL="postgresql://<local_user>:<local_password>@localhost:5432/assessment_test?schema=public"

# Cloud SQL connector mode (staging spike only; non-secret identifiers)
# DB_CONNECTOR="cloudsql"
# CLOUD_SQL_INSTANCE="<staging-project>:asia-south1:<staging-instance>"
# DB_IAM_USER="<sa-web-staging>@<staging-project>.iam"
# DB_POOL_MAX="5"
# DB_IDLE_MS="5000"
# GCP_PROJECT_NUMBER="<staging-project-number>"
# GCP_WIF_POOL_ID="<pool-id>"
# GCP_WIF_PROVIDER_ID="<provider-id>"
# GCP_SERVICE_ACCOUNT_EMAIL="<sa-web-staging>@<staging-project>.iam.gserviceaccount.com"

# ---------- App ----------
APP_URL="http://localhost:3000"
STAFF_SESSION_IDLE_MINUTES="30"
STAFF_SESSION_MAX_HOURS="12"
LEARNER_SESSION_IDLE_MINUTES="120"
LEARNER_SESSION_MAX_HOURS="12"
RESULTS_ACCESS_DAYS="30"
TRUST_PROXY="false"

# ---------- Storage (local disk for development) ----------
STORAGE_DRIVER="local"
# STORAGE_LOCAL_DIR="<absolute path outside synced folders>"
# GCS (staging spike only)
# GCS_FILES_BUCKET="<aap-staging-files>"
# GCS_EVIDENCE_BUCKET="<aap-staging-evidence>"

# ---------- Redis (staging Upstash databases only; leave unset locally to use in-memory fallbacks) ----------
# UPSTASH_RT_REST_URL="https://<staging-rt>.upstash.io"
# UPSTASH_RT_REST_TOKEN="<staging-token>"
# UPSTASH_CACHE_REST_URL="https://<staging-cache>.upstash.io"
# UPSTASH_CACHE_REST_TOKEN="<staging-token>"

# ---------- Other ----------
MALWARE_SCANNER="none"
EMAIL_PROVIDER="outbox"
SEED_USER_PASSWORD="<local-only-demo-password>"
POSTGRES_USER="<local_user>"
POSTGRES_PASSWORD="<local_password>"
POSTGRES_DB="assessment_dev"
POSTGRES_PORT="5432"
```

**Never on a developer machine:**
- production `DATABASE_URL` / `DIRECT_URL`;
- `SUPABASE_SERVICE_ROLE_KEY`;
- Google service-account key files.

## 7. Actions (owner: project owner; not performed here) [REC]
1. Rotate the live Supabase database password.
2. Replace the local `.env` with the template above.
3. Add a name guard to `db:deploy` (Phase 3B code change).
4. Audit Vercel environment scoping (Preview vs Production).
5. Pin the Node version.
