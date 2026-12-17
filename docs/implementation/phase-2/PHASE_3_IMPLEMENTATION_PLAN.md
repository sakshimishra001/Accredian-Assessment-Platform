# Phase 3 — Implementation Plan: Cloud SQL Integration and Staging Database Migration

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** the PostgreSQL 16 local and Cloud SQL instances, the `pg_dump`/`pg_restore` rehearsal, pg-boss, and 'Node.js 22 or 24'. The current plan is IMPLEMENTATION_STEPS.md revision 3 (PostgreSQL baseline → MySQL 8.4 compatibility gate → port → cut-over). Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the prerequisite and access lists, re-checked against the approved design. The original text below is unchanged and kept as the record of this phase.

> Plan only. **Nothing in this file has been executed.** Phase 3 starts only after explicit approval.

## 1. Exact prerequisites (all required)

| # | Prerequisite | Owner | Why |
|---|---|---|---|
| P3-1 | Phase 2 design approved (D-1) | Engineering lead | Scope |
| P3-2 | **Local `.env` no longer points at the live Supabase database** (move live credentials out; set `DATABASE_URL` to local or staging). **Rotate the live DB password** (exposed on a developer machine; Phase 1 finding) | Project owner | Rule 6; safety |
| P3-3 | Local PostgreSQL 16: `wsl --install` (admin + reboot) so Docker runs, or a native PostgreSQL install | Project owner | Integration tests |
| P3-4 | **Non-production** GCP project with billing; approval to create billable staging resources (D-2) | Project owner / infra | Staging Cloud SQL |
| P3-5 | `gcloud` CLI and Terraform installed locally, authenticated to the **non-production** project only | Engineer | Provisioning |
| P3-6 | Vercel: team slug and OIDC issuer mode confirmed (team mode); Vercel CLI login with read access for `vercel env pull` (development OIDC token for local spikes) (D-4) | Project owner | Spike S-1 without deploying |
| P3-7 | Staging data source decided (D-3): synthetic seed (recommended) or an approved, anonymised copy | Data owner | Migration rehearsal |
| P3-8 | Node.js 22 or 24 for the project runtime (AD-17) | Engineering lead | pg-boss later; consistency |

## 2. Spikes (first; each one ends in a written result)

| Spike | Question | Method | Pass criterion |
|---|---|---|---|
| S-1 | Can Vercel credentials (WIF via `ExternalAccountClient` + `getVercelOidcToken`) drive the Cloud SQL Node.js connector with `authType: 'IAM'`? | Local Node script using a development OIDC token from `vercel env pull`, against the **staging** instance | Query succeeds as `sa-web@…iam`; no keys used |
| S-2 | Does `new PrismaPg(pool)` accept a `pg.Pool` built from connector options, inside the existing Prisma 7 setup? | Local integration test against staging | Full unit suite + key integration tests pass on that pool |
| S-3 | Can `sa-web` (impersonated via WIF) sign GCS URLs with `signBlob`? (Needed in Phase 4; cheap to check now) | Local script | Valid V4 signed URL works |
| S-4 | Round-trip latency and connection set-up time from a `bom1` function to asia-south1 | **Needs a staging deployment (D-13)**; otherwise measured from a GCP VM in asia-south1 as a proxy | p50/p95 recorded |
| S-5 | Cloud SQL Admin API calls per new connection, and quota headroom under cold starts | Script opening N pools | Calls per minute recorded vs quota |

If S-1 fails → fallback AD-6 (Static IPs + password) needs approval of the $100/month add-on and confirmation of `bom1` support.

## 3. Infrastructure (staging only, Terraform, after approval)

| Resource | Setting |
|---|---|
| Cloud SQL | PG16, **Enterprise**, zonal for staging (cost) or HA to rehearse failover once; 1 vCPU/3.75 GB; IAM auth flag; connector enforcement; `ENCRYPTED_ONLY`; backups + PITR on |
| Service accounts | `sa-web`, `sa-migrate` (worker SA later) |
| WIF | Pool + provider for Vercel (staging/development subjects only) |
| IAM DB users | `sa-web@…iam`, `sa-migrate@…iam`; roles `app_web`, `app_owner` |

**New files (proposed):**
- `infra/terraform/{versions.tf,variables.tf,providers.tf,cloudsql.tf,iam.tf,wif.tf,outputs.tf,README.md}`
- `infra/terraform/envs/staging.tfvars.example`

## 4. Application changes (behind flags; local branch only)

| File | Change |
|---|---|
| `src/server/db.ts` | If `DB_CONNECTOR=cloudsql`: build a `pg.Pool` from `Connector.getOptions({ instanceConnectionName, authType: 'IAM', ipType })` with `max`/`idleTimeoutMillis` from env, call `attachDatabasePool(pool)` (Vercel), then `new PrismaPg(pool)`. **Otherwise the current `connectionString` path is unchanged.** |
| `src/server/env.ts` | New optional settings: `DB_CONNECTOR` (`url`/`cloudsql`), `CLOUD_SQL_INSTANCE`, `DB_IAM_USER`, `DB_POOL_MAX`, `DB_IDLE_MS`, `GCP_PROJECT_NUMBER`, `GCP_WIF_POOL_ID`, `GCP_WIF_PROVIDER_ID`, `GCP_SERVICE_ACCOUNT_EMAIL`; production validation |
| `src/server/gcp/credentials.ts` (new) | WIF `ExternalAccountClient` using `getVercelOidcToken()` on Vercel; ADC elsewhere (Cloud Run, local `gcloud`) |
| `package.json` | Add `@google-cloud/cloud-sql-connector`, `google-auth-library`, `@vercel/oidc`, `@vercel/functions` (exact versions pinned) |
| `.env.example` | Document the new variables (names only) |
| `scripts/migrate/README.md`, `scripts/migrate/verify-counts.ts` (new) | Runbook and a read-only row-count / checksum comparison between source and target |
| Tests | Unit: env validation, pool selection, no secrets in logs. Integration: run the existing suite against local PostgreSQL and the staging connector |

## 5. Staging database migration rehearsal

1. Provision staging Cloud SQL (Terraform plan → review → apply, **staging only**).
2. Create roles and IAM users (`app_owner`, `app_web`).
3. Load the schema: `prisma migrate deploy` with `sa-migrate` (non-destructive on an empty database).
4. Load data per D-3:
   - **Synthetic:** the existing seed (guarded to non-production names, [CODE] `scripts/db-guard.ts`).
   - **Approved copy:** `pg_dump --no-owner --no-privileges` from an approved source into `pg_restore` on staging.
   - Google DMS is not used: Supabase isn't a listed source [DOC https://docs.cloud.google.com/database-migration/docs/postgres/migration-src-and-dest].
5. Verify: `verify-counts.ts` (row counts per table + checksums of key columns) and `prisma migrate status`.
6. Run the full unit and integration suites with `DB_CONNECTOR=cloudsql` against staging.

**No production database is read or written in Phase 3** unless D-3 explicitly approves a read-only, anonymised export performed by the data owner.

## 6. Tests and exit criteria
- **Spikes:** S-1, S-2, S-3 pass (S-4 and S-5 recorded if D-13 is approved).
- **Unit:** the 686 existing tests still pass, plus new tests.
- **Integration:** the existing suite passes on local PostgreSQL **and** on staging via the connector.
- **Migration rehearsal:** counts and checksums match; `migrate status` is clean.
- **Rollback:** with `DB_CONNECTOR` unset, the app behaves exactly as today (test).
- **Security:** no service-account keys created; no secrets in logs or the repository; connector enforcement verified (a direct `psql` without the connector is refused).

## 7. Rollback
- **Code:** flag off, or discard the branch changes (backup tar from Phase 1 + `git` working tree).
- **Infrastructure:** `terraform destroy` on staging resources only.
- **Data:** staging only; production untouched.

## 8. Estimated effort [A]
| Item | Engineer-days |
|---|---|
| Spikes S-1 to S-3 | 2–3 |
| Terraform (staging Cloud SQL, IAM, WIF) | 2–3 |
| `db.ts` / `env.ts` / credentials + tests | 2–3 |
| Migration rehearsal + verification script | 2–3 |
| **Total** | **8–12** |

Not included: S-4/S-5 if a staging deployment is approved (+1–2 days).
