# Phase 2 — Security and IAM Design

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** the database roles that own or use the `pgboss` schema and the PostgreSQL-specific grants; database users and privileges must be re-derived for MySQL 8.4 and the application-owned jobs table. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the key-less WIF approach, service-account separation and least-privilege principles. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL].

## 1. Principles [REC]
1. **No long-lived Google credentials anywhere.** Vercel uses WIF with Vercel OIDC; Cloud Run uses attached service accounts; CI uses WIF. Organisation policy `iam.disableServiceAccountKeyCreation` is enforced.
2. **Least privilege per workload**, with separate service accounts and separate database roles.
3. **Server-side authorisation is the only gate to data.** Buckets are private; signed URLs are issued only after the existing application checks.
4. **Environments are isolated.** Separate GCP projects (or at minimum separate resources) for staging and production; WIF conditions bind each Vercel environment to its own project resources.
5. **No secrets in logs.** Existing practice already avoids this in several services ([CODE] e.g. `src/server/services/learner-passwords.ts` logs only error codes). Raw error logging in `src/server/action-result.ts:16` and `src/server/files/http.ts:29` must be fixed (known finding M-3).

## 2. Identities

| Principal | Used by | GCP roles (scope) | Notes |
|---|---|---|---|
| WIF pool `vercel` / provider `vercel-{team}` | Vercel functions | — | Issuer `https://oidc.vercel.com/{TEAM_SLUG}`. Attribute mapping `google.subject = assertion.sub`. **Attribute condition** restricts to `owner:{TEAM}:project:{PROJECT}:environment:production` (separate provider or condition for `preview`/staging) [DOC https://vercel.com/docs/oidc/gcp] |
| `sa-web@` | Vercel (impersonated through WIF) | `roles/cloudsql.client`, `roles/cloudsql.instanceUser` (project); `roles/storage.objectCreator` + `roles/storage.objectViewer` on the two buckets (no delete); `roles/iam.serviceAccountTokenCreator` **on itself** (signBlob for signed URLs) | `roles/iam.workloadIdentityUser` granted to the WIF principal for the production subject only |
| `sa-worker@` | Cloud Run worker pool | `roles/cloudsql.client`, `roles/cloudsql.instanceUser`; `roles/storage.objectAdmin` on both buckets (retention deletes, finalise copy); `roles/secretmanager.secretAccessor` (named secrets); `roles/logging.logWriter`, `roles/monitoring.metricWriter` | No WIF; attached SA |
| `sa-deploy@` | GitHub Actions (WIF, `id-token: write`) | `roles/artifactregistry.writer` (repo), `roles/run.developer` (worker pool), `roles/iam.serviceAccountUser` on `sa-worker` only | Restricted to the repository and `main` / tagged refs |
| `sa-migrate@` | CI migration job | `roles/cloudsql.client`, `roles/cloudsql.instanceUser` | Maps to the DB owner role |
| Humans | Engineers | Viewer by default; break-glass group for admin; Cloud SQL access via IAM group users | MFA via Google Workspace [A] |

## 3. Database roles [REC][VAL]

| PostgreSQL role | Login | Privileges |
|---|---|---|
| `app_owner` | `sa-migrate@…iam` (IAM user) | Owns schemas `public` and `pgboss`; runs Prisma migrations and the pg-boss install |
| `app_web` | `sa-web@…iam` | `SELECT, INSERT, UPDATE, DELETE` on application tables; `USAGE` + DML on `pgboss` for `send` only; **no DDL** |
| `app_worker` | `sa-worker@…iam` | Same DML as web + pg-boss consumer privileges |
| `postgres` (built-in) | Break-glass only | Password in Secret Manager; use is audited |

IAM DB users are created as `sa-name@project-id.iam` [DOC https://docs.cloud.google.com/sql/docs/postgres/iam-authentication]. Application roles must **not** own tables, so future RLS (multi-tenancy) cannot be bypassed by ownership.

## 4. Network paths and TLS

| Path | Transport | AuthN | AuthZ |
|---|---|---|---|
| Browser → Vercel | HTTPS (Vercel edge) | App session cookie `__Host-aap_session` ([CODE] `src/lib/auth/constants.ts:7`) | App roles/ownership ([CODE] `src/server/authz.ts`, `src/lib/learner/ownership.ts`) |
| Vercel → Cloud SQL | Connector mTLS; `ENCRYPTED_ONLY`; connector enforcement | IAM DB auth (`sa-web`) | DB grants |
| Vercel → Google APIs | HTTPS | WIF → `sa-web` access token | IAM roles above |
| Vercel → Upstash | HTTPS REST | Bearer token (Vercel env, encrypted) | Separate token per database; read-only token where possible |
| Browser → GCS | HTTPS | Signed URL (V4) | Object-scoped, ≤5 min upload / 60 s download |
| Cloud Run → Cloud SQL / GCS / Upstash | Connector mTLS or private IP / HTTPS / HTTPS | Attached SA / Upstash token from Secret Manager | IAM / grants |
| CI → GCP | HTTPS | WIF (GitHub OIDC) | `sa-deploy`, `sa-migrate` |

## 5. Secrets inventory (names only)

| Secret | Where | Rotation |
|---|---|---|
| `UPSTASH_RT_REST_URL` / `_TOKEN`, `UPSTASH_CACHE_REST_URL` / `_TOKEN` | Vercel env (prod / preview separate); Secret Manager for the worker | Rotate on staff change; reset invalidates the old token [DOC https://upstash.com/docs/redis/features/restapi] |
| Email provider API key (future) | Secret Manager / Vercel env | Per provider |
| `postgres` break-glass password | Secret Manager only | Quarterly or after use |
| WIF configuration (`GCP_PROJECT_NUMBER`, pool/provider IDs, SA email, instance connection name, bucket names) | Vercel env, **non-secret identifiers** | — |
| Current Supabase secrets (`SUPABASE_SERVICE_ROLE_KEY`, DB URL) | Vercel env today | **Rotate** at cut-over; removed after the rollback window. The local `.env` holds the live DB credential (Phase 1 finding) and should be rotated now |

## 6. Rate limiting and abuse protection
Upstash-backed limits with defined fallbacks ([UPSTASH_REDIS_DESIGN.md](UPSTASH_REDIS_DESIGN.md) §3.1) + Vercel Firewall rules for login and upload-sign routes [VAL plan features]. Exam APIs fail open.

## 7. Storage access
Private buckets, UBLA, public access prevention, signed URLs after server-side checks. No list permission for `sa-web`. Keys are server-generated. See [STORAGE_AND_RETENTION_DESIGN.md](STORAGE_AND_RETENTION_DESIGN.md) §3.4.

## 8. Audit and monitoring
- **Application audit log:** existing; ~70 actions ([CODE] `src/server/audit.ts`). Make it append-only later (trigger or role).
- **GCP:** Admin Activity audit logs are on by default [A: standard]; enable Data Access logs for Cloud SQL and GCS on production [REC] (cost: log ingestion).
- **CERT-In:** log retention ≥180 days through a dedicated log bucket ([GOOGLE_CLOUD_SERVICE_DESIGN.md](GOOGLE_CLOUD_SERVICE_DESIGN.md) §4); incident path in the Phase 7 runbooks.

## 9. Tenant isolation (future multi-institution)
- Shared schema with `org_id` on tenant-owned tables.
- A Prisma client extension injects `org_id`.
- **PostgreSQL RLS as a second layer**, with `FORCE ROW LEVEL SECURITY`, `SET LOCAL app.org_id` per transaction, and app roles that are not table owners (as in §3).
- `org_id` prefixes storage keys, Redis keys and event streams; pg-boss job payloads carry `org_id` and the worker sets tenant context per job.
- **Not implemented in this phase.**
