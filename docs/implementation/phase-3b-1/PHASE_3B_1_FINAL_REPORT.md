# Phase 3B.1 — Final Report: Staging Foundation and Isolated Authentication Feasibility

| | |
|---|---|
| **Date** | 2026-11-23 |
| **Branch / HEAD** | `arch/production-architecture` @ `eedafa79ddc442b60c8186dae22b2cb8a122d2e4` (unchanged; no upstream) |
| **Outcome** | **STOPPED AT THE PREREQUISITE GATE.** Nothing provisioned; authentication chain **NOT TESTED**; design status remains **UNVERIFIED** |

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

**Documents in this phase:**
- [Prerequisites & gates](STAGING_PREREQUISITES.md)
- [GCP staging foundation](GCP_STAGING_FOUNDATION.md)
- [IAM & WIF](IAM_AND_WIF_CONFIGURATION.md)
- [OIDC spike](VERCEL_OIDC_AUTHENTICATION_SPIKE.md)
- [Connector & Prisma](CLOUD_SQL_CONNECTOR_PRISMA_RESULTS.md)
- [Soak test](THREE_HOUR_AUTHENTICATION_SOAK_TEST.md)
- [Cost & resources](COST_AND_RESOURCE_INVENTORY.md)
- [Prepared runner](spikes/auth-soak.mjs)

## 1. Why the phase stopped [BLOCKED]
| Gate | Status |
|---|---|
| Staging GCP project ID, billing, budget | **Not supplied.** Not inferred, as instructed |
| Vercel team slug, project identity, OIDC issuer mode | **Not supplied** |
| `gcloud`, Terraform, Vercel CLI | **Not installed.** User-level installs need approval |
| Environment security gate | **Failed.** Local `.env` targets the live Supabase database; `db:deploy` (migrations), `db:status` and `db:studio` have **no guard** and would act on production. The live-password rotation is **not confirmed** |
| Local PostgreSQL / Docker | Docker engine not running (no WSL). Not needed for the live spike |

## 2. Required handover items
| # | Item | Answer |
|---|---|---|
| 1 | Resources created | **None** |
| 2 | GCP project and region | None used; target region `asia-south1` |
| 3 | Costs | **$0 actual**. Proposed spike ≈ $11–20/month (≈ $3–5 for 7 days), ceiling $25 |
| 4 | IAM identities and permissions | None created. Proposed: `sa-web-stg` with `cloudsql.client` + `cloudsql.instanceUser`, impersonable only by the Vercel **development** subject of one project; DB grants only on `spike.heartbeat` |
| 5 | Authentication results | **NOT TESTED** (Tests A–E) |
| 6 | Soak-test outcome | **NOT RUN** |
| 7 | Unverified assumptions | §4 |
| 8 | Remaining blockers | §3 |
| 9 | Git status | §6 |
| 10 | Existing uncommitted work preserved | Yes: same 8 modified files; untracked files unchanged except the new `docs/implementation/phase-3b-1/` |
| 11 | Source code or dependency files changed | **No** |
| 12 | Production database accessed | **No** (`.env` never loaded) |
| 13 | Production cloud resources modified | **No** |
| 14 | Commits, pushes, merges, deployments | **None** |

## 3. Remaining blockers (in order)
1. **Owner supplies:**
   - staging GCP project ID;
   - billing confirmation;
   - budget (proposed $25);
   - Vercel team slug and project name;
   - OIDC team mode confirmed.
2. **Approve user-level installs:** Google Cloud SDK, Terraform, Vercel CLI via `npx`.
3. **Security actions by an authorised administrator** ([STAGING_PREREQUISITES.md](STAGING_PREREQUISITES.md) §4):
   - rotate the live Supabase password, with a coordinated Vercel production env update and redeploy;
   - replace the local `.env` with placeholders.
4. **Then I can:**
   - authenticate `gcloud` to the staging project only;
   - run `terraform plan` and present it;
   - after approval, `apply`;
   - run the local Tests A–E and the **local 3-hour soak**.
5. **A separate approval for a staging-only Vercel deployment** is needed to test the request-scoped 2-hour token path. Without it, the design **cannot be fully approved**, because the main identified risk lives there.

## 4. Unverified assumptions
- Shared-core `db-f1-micro` supports IAM DB auth and connector enforcement.
- `roles/iam.workloadIdentityUser` (vs "Service Account User" in Vercel's guide) is the right impersonation role.
- The ephemeral certificate lifetime (~1 h) and the refresh cadence.
- The connector works with an `ExternalAccountClient` against real Google services (only the wiring was mocked).
- The "latest token seen" supplier prevents expired-token refreshes in the deployed runtime.
- Whether the attached public IPv4 is billed.
- `bom1` availability of Vercel Static IPs.
- Whether IAM, STS and IAM Credentials have no direct charges.

## 5. Recommendations [REC]
1. Supply the gate items. I will then provision only the inventory in [COST_AND_RESOURCE_INVENTORY.md](COST_AND_RESOURCE_INVENTORY.md), after showing the plan.
2. Run the local live chain and 3-hour soak first. It is cheap and proves the Google side with a real Vercel-issued token.
3. Approve, separately, a **staging-only** Vercel project for the deployed soak. That project would be distinct from production and contain no application code: one probe function.
4. Keep the **Static IPs fallback** documented but inactive. If adopted it costs $100/month per project, and `bom1` support must be confirmed in the dashboard.
5. **Upstash:** no staging database is needed for 3B.1. For the later stage, create a free-tier database in AWS `ap-south-1`, named `aap-stg-rt`, with eviction off; tokens are kept outside the repository.

## 6. Git status at completion
```
 M .gitignore
 M eslint.config.mjs
 M package.json
 M src/app/learner/(portal)/assessment/[id]/exam-screen.tsx
 M src/server/services/attempts.ts
 M tests/unit/attempt-ownership.test.ts
 M tests/unit/batch-extension.test.ts
 M tsconfig.json
?? docs/ARCHITECTURE_DESIGN.md
?? docs/IMPLEMENTATION_STEPS.md
?? docs/architecture-review/
?? docs/implementation/        (now includes phase-3b-1/)
?? loadtest/
?? scripts/loadtest/
?? src/app/api/attempts/[attemptId]/clock/
?? src/app/api/attempts/[attemptId]/responses/
?? src/app/api/attempts/[attemptId]/submit/
?? src/lib/learner/answer-sync.ts
?? src/server/attempt-api/
?? tests/integration/submission-reliability.test.ts
?? tests/unit/answer-sync.test.ts
?? tests/unit/loadtest-harness.test.ts
```
Phase 3B.2 and later are **not started**. I'm waiting for explicit approval.
