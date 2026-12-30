# Phase 3B.1 — Vercel OIDC → WIF → Cloud SQL Authentication Spike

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

**Overall: NOT TESTED.** It is blocked by the prerequisite gate: no staging project, no Vercel identifiers, no tools installed.

**Structural limit (independent of the gate):** the token-delivery path that carries the real risk exists **only in a deployed Vercel function**: a request-header token, valid 2 h, with background refresh outside a request. A staging deployment is **not authorised** in this phase, so that part cannot be tested here even after the gate opens.

## Test A — OIDC identity

| Item | What is known | Testable locally once the gate opens? | Status |
|---|---|---|---|
| Issuer | `https://oidc.vercel.com/<TEAM_SLUG>` (team mode) | Yes: decode the **header and claims only** of the pulled development token. Never print the token | [DOC]; live NOT TESTED |
| Audience | `https://vercel.com/<TEAM_SLUG>` | Yes (claims) | [DOC]; NOT TESTED |
| Subject | `owner:<TEAM>:project:<PROJECT>:environment:development` | Yes (claims) | [DOC]; NOT TESTED |
| Expiry | Development **12 h**; function tokens **2 h** | Development only | [DOC]; NOT TESTED |
| Delivery mechanism | Development: `VERCEL_OIDC_TOKEN` written by `vercel env pull` (refreshed only by pulling again). Functions: `x-vercel-oidc-token` request header | Development only | [DOC] |
| Available in the intended runtime context? | Functions: yes, inside a request. Outside a request (background timers, Fluid-compute idle periods): only what the request-context store or env provides ([CODE] `@vercel/oidc` `get-context.js`, `get-vercel-oidc-token-sync.js:26`) | **No.** Needs a deployment | **[BLOCKED]** (deployment not authorised) |
| Request-scoped? | Yes for functions ([DOC] header; [CODE] context lookup) | No | [DOC][CODE] |
| Local vs deployed differences | Local: env or file token, 12 h, no request context; deployed: header token, 2 h, per request. **A local success does not prove the deployed path** | — | [DOC][CODE] |

**Safe local procedure (after the gate opens) [REC]:**
1. Use a temporary folder **outside the repository**.
2. Run `npx vercel@<pinned> env pull .env.vercel-dev --environment=development`, with `VERCEL_ORG_ID`/`VERCEL_PROJECT_ID` set, so no `.vercel/` link is written into the repo.
3. Decode the claims with a script that prints only `iss`, `aud`, `sub`, `exp`, `iat`. The token itself is never printed.
4. Delete the file afterwards.

## Test B — Workload Identity Federation
- **Plan:** an STS exchange (`ExternalAccountClient` with `subject_token_supplier` reading the development token file), then IAM Credentials `generateAccessToken` for `sa-web-stg`.
- **Negative tests:** listed in [IAM_AND_WIF_CONFIGURATION.md](IAM_AND_WIF_CONFIGURATION.md) §6.
- **Status:** **NOT TESTED** ([BLOCKED] by the gate).
- **Prior evidence:**
  - [DOC] the official Vercel GCP guide;
  - [MOCK] the Phase 3A wiring test (connector calls the supplier).

## Test C — Cloud SQL IAM database authentication
- **Plan:** a connector with `authType: 'IAM'` connects as `sa-web-stg@<P>.iam`, then `SELECT current_user`.
  - **Negative tests:** password login refused; `spike.forbidden` denied.
  - **Logging:** confirm that `log_connections` records the IAM user and that no token appears in any log.
- **Status:** **NOT TESTED** ([BLOCKED]).

## Tests D and E
See [CLOUD_SQL_CONNECTOR_PRISMA_RESULTS.md](CLOUD_SQL_CONNECTOR_PRISMA_RESULTS.md). **NOT TESTED** ([BLOCKED]).

## What a staging deployment would add (needs separate approval)
A minimal **staging-only** Vercel project (not the production project), containing one function that:
1. builds the connector with a "latest token seen on any request" supplier;
2. serves `/probe` (runs a query);
3. is called by an external pinger on a schedule that includes **gaps longer than 2 h**, so connector background refresh, token expiry and recovery happen in the real runtime.

This is the **only** way to satisfy the soak pass criteria for the design as intended. [REC]
