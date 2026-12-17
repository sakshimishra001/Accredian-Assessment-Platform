# Phase 3B.1 — Staging Prerequisites and Gates

**Labels:**
- **[LIVE]** verified by live staging test
- **[LOCAL]** verified by local test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[BLOCKED]**
- **[REC]** recommendation

Date: 2026-11-23. **Gate status: NOT PASSED. No resources were provisioned.**

## 1. Pre-flight (recorded) [LOCAL]
| Check | Result |
|---|---|
| Branch / HEAD | `arch/production-architecture` @ `eedafa79ddc442b60c8186dae22b2cb8a122d2e4`; 0 commits beyond `main`; no upstream |
| `main` / `origin/main` | Both `eedafa7`, untouched |
| Working tree | 8 modified tracked files (unchanged since Phase 1); 68 untracked files = 50 from Phases 0–2 + 18 from Phase 3A. **Correction:** the Phase 3A report said "54" earlier untracked files; a recount of that listing gives 50 |
| Phase 1 backup | Present (`…-backups/2026-11-23-pre-architecture.{tar,tracked.patch,files.txt,HEAD.txt}`) |
| Phase 2 / 3A documents | Present (11 + 8 documents, plus spikes) |
| `gcloud` | **Not installed** |
| Terraform | **Not installed** |
| Vercel CLI | **Not installed** |
| Docker | Installed; engine **not running** (WSL missing) |
| Local PostgreSQL | None installed. The Phase 3A throwaway `embedded-postgres` approach exists in the job temp folder |
| `.env` | Not loaded; no values printed |

## 2. Prerequisite gate

| Requirement | Required | Status | What is needed and why |
|---|---|---|---|
| GCP project | Dedicated non-production | **MISSING** | A project created for staging only (e.g. `accredian-assess-staging`), so no production resource can be touched by mistake |
| GCP billing | Enabled and approved | **MISSING** | Cloud SQL is billable; billing must be attached and explicitly approved |
| Project ID | Supplied and confirmed | **MISSING** | Terraform and CLI commands are pinned to this exact ID; it will not be inferred |
| Region | `asia-south1` | Ready (design) | — |
| Cloud SQL | Staging-only instance | Ready (design, §GCP_STAGING_FOUNDATION) | — |
| Budget | Explicit amount | **MISSING** | Proposed ceiling: **$25 for the spike period** (see COST_AND_RESOURCE_INVENTORY.md); needs approval, ideally with a GCP budget alert set by the billing admin |
| Vercel team | Confirmed slug | **MISSING** | Forms the WIF issuer `https://oidc.vercel.com/<TEAM_SLUG>` and audience `https://vercel.com/<TEAM_SLUG>` |
| Vercel project | Confirmed identity | **MISSING** | Forms the token subject `owner:<TEAM>:project:<PROJECT>:environment:development` |
| Vercel OIDC issuer mode | Team mode | **UNVERIFIED** | Project Settings → Security; team mode recommended [DOC https://vercel.com/docs/oidc/gcp] |
| Vercel access | Development environment only | **MISSING** | `vercel link` + `vercel env pull --environment=development` into a **temporary folder outside the repository**, never into the repo (a repo `.env.local` would override `.env` for the app) |
| Upstash | Separate staging DB | Not needed for 3B.1 | Real Redis validation is a later stage |
| Staging data | Synthetic only | Ready (design) | The spike uses one synthetic table; no application schema, no learner data |
| CLI authentication | Only to the staging project | **MISSING** | `gcloud` not installed; a user-level install needs approval |
| Tool installs | User-level `gcloud`, Terraform, Vercel CLI | **NOT APPROVED** | Each is needed for provisioning or the token pull. User-level only (Google Cloud SDK per-user installer; Terraform zip in a user folder; `npx vercel` in a temp folder rather than a global install) |
| Local `.env` safety | No production targets | **FAILED** | See §3 |
| Password rotation | Live Supabase password rotated | **NOT CONFIRMED** | See §4 |

### What the user must supply or confirm (copy/paste checklist)
- [ ] Staging GCP **project ID**: `________________` (non-production only)
- [ ] Confirmation: billing attached to that project and the spike is approved
- [ ] Approved budget ceiling: `$________` (proposed $25)
- [ ] Name of the billing admin who will set a budget alert (optional but recommended)
- [ ] Vercel **team slug**: `________________`
- [ ] Vercel **project name** to use for the development token: `________________`
- [ ] Vercel OIDC issuer mode = **Team** (confirm in Project Settings → Security)
- [ ] Approval for **user-level** installs: Google Cloud SDK, Terraform, Vercel CLI (via `npx`)
- [ ] Confirmation that the **live Supabase password is rotated** and the local `.env` replaced (§3–4)
- [ ] Confirmation that the spike may run a **3-hour** soak from this machine (it must stay awake)

## 3. Environment security gate [CODE]

| Item | Finding |
|---|---|
| Variable names in `.env` | `DATABASE_URL`, `DIRECT_URL`, `TEST_DATABASE_URL`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `SESSION_TTL_HOURS` (stale), `SEED_USER_PASSWORD` |
| Target hosts | `DATABASE_URL`, `DIRECT_URL` → Supabase pooler `aws-0-ap-northeast-1` (**live**); `TEST_DATABASE_URL` → `localhost` |
| Git-ignored | Yes: `.gitignore:34` `.env*`; `.gitignore:54` `.env.loadtest`; only `.env.example` is tracked |
| `db:deploy` = `prisma migrate deploy` | **No guard.** Prisma CLI uses `DIRECT_URL` (`prisma.config.ts`), which is the **live** database → would apply migrations to production |
| `db:status` = `prisma migrate status` | No guard. Read-only, but **connects to production** |
| `db:studio` = `prisma studio` | No guard. Opens a **read/write browser UI on production** |
| `db:migrate`, `db:reset` | Guarded by `scripts/db-guard.ts` (database-name check) |
| `db:seed` | Seed refuses production per `docs/security.md` [CODE reference]; not re-verified here |
| `loadtest:seed/verify/cleanup` | Load `--env-file=.env`, so they **target the live database** |
| `next dev` | Reads `.env`, so the app runs against the **live database** |

**Gate result: FAILED.** Until §4 is done, no database-related local command or test runs in this repository. The Phase 3B.1 spike is designed to run from a **separate temporary folder** with its own env file, never this `.env`. [REC]

**Placeholder template:** `docs/implementation/phase-3a/ENVIRONMENT_SECURITY_REVIEW.md` §6 (placeholders only, no real values). Not applied.

## 4. Human-controlled actions (not performed by me)

### 4.1 Rotate the live Supabase database password (authorised administrator)
**Impact:** the deployed application uses this password. Between the reset and the redeploy with new values, production database connections **fail**. Do it in a window with no running assessments.

1. Confirm no assessment is ACTIVE or PAUSED and no exam is scheduled for the next hour.
2. Supabase Dashboard → the production project → **Project Settings → Database → Reset database password**. Generate a long random password, ideally **without `@`, `:`, `/` or `?`**, otherwise URL-encode them; the current one contains an unencoded `@`.
3. Vercel → production project → **Settings → Environment Variables**. Update `DATABASE_URL` and `DIRECT_URL` (and any other variable containing the password) for **Production only**. Confirm Preview and Development do **not** contain production credentials.
4. **Redeploy** production (env changes apply only to new deployments).
5. Verify: sign in, open an assessment list, check Vercel logs for database errors.
6. Ask everyone who may hold the old string (developer machines, scripts, load-test files) to delete it.
7. Record date, time and operator in the security log.

### 4.2 Replace the local `.env` (developer)
1. Move the current `.env` **out of the repository** into a protected location, or securely delete it after rotation (it becomes useless once rotated).
2. Create a new `.env` from the placeholder template, pointing `DATABASE_URL`/`DIRECT_URL` at a **local** database (`assessment_dev`).
3. Confirm with a name-only check that no host contains `supabase.com`.
4. Tell me when done. I will re-run the safety check (names and hosts only).

I will not delete, move or overwrite `.env` myself.
