# Phase 3A — Vercel → Cloud SQL Authentication Spike

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** the spike instance and examples target Cloud SQL for PostgreSQL 16; IAM database authentication for MySQL 8.4 is unverified. **Still applicable:** the analysis of the Vercel OIDC → WIF → Cloud SQL connector path and its token-refresh risks (ADR-010). The results below are unchanged.

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified (repository or library source)
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

**Overall result:** **NOT TESTED end-to-end.** No GCP resources exist. Every link in the chain was checked against documentation and library source, and three links were exercised locally (mocked or with a local database). The chain is **feasible on paper**, with one **newly identified risk** (background certificate refresh versus request-scoped OIDC tokens).

## 1. The chain and the status of each link

| # | Link | Status | Evidence |
|---|---|---|---|
| 1 | Vercel issues an OIDC token to functions | **Supported** [DOC] | `x-vercel-oidc-token` request header; `getVercelOidcToken()` from `@vercel/oidc`; tokens valid 2 h; "don't cache the helper's result" — https://vercel.com/docs/oidc/access-other-services |
| 2 | Google WIF trusts the Vercel token | **Supported** [DOC] | Official guide: pool + OIDC provider with issuer `https://oidc.vercel.com/[TEAM_SLUG]`; audience `https://vercel.com/[TEAM_SLUG]`; mapping `google.subject = assertion.sub` — https://vercel.com/docs/oidc/gcp |
| 3 | Subject / attribute conditions | **Supported** [DOC] | `sub = owner:[TEAM]:project:[PROJECT]:environment:[ENV]`; grant `roles/iam.workloadIdentityUser` (Service Account User per the guide) to `principal://iam.googleapis.com/projects/NUM/locations/global/workloadIdentityPools/POOL/subject/owner:TEAM:project:PROJECT:environment:production` |
| 4 | Federated identity obtains Cloud SQL permissions | **Supported via SA impersonation** [DOC] | The guide uses `service_account_impersonation_url` (IAM Credentials `generateAccessToken`). The impersonated SA gets `roles/cloudsql.client` + `roles/cloudsql.instanceUser` — https://docs.cloud.google.com/sql/docs/postgres/roles-and-permissions |
| 5 | Authenticate as a Cloud SQL **IAM DB user** | **Supported for service accounts** [DOC] | IAM DB user `sa-name@project-id.iam`; tokens 1 h; automatic IAM auth via connectors recommended — https://docs.cloud.google.com/sql/docs/postgres/iam-authentication |
| 6 | Connector accepts the federated credential | **Technically possible; not officially documented** | [CODE] connector 1.13.0 `sqladmin-fetcher.js:65-96`: any `AuthClient` passed as `auth` is wrapped in `GoogleAuth` for the `sqlservice.admin` and `sqlservice.login` scopes. [MOCK] `connector-wiring.test.mjs`: `new Connector({ auth: ExternalAccountClient })` → `getOptions({ authType: IAM })` **invoked the Vercel-style subject-token supplier**. Google docs only describe ADC or a custom `GoogleAuth`/`AuthClient` and say nothing about external accounts outside GCP [UNVERIFIED] |
| 7 | Prisma 7.10 connects through the mechanism | **Path works with a stand-in socket** [TEST] | `spike-db.mts` T1: `new PrismaPg(pg.Pool)` where the Pool's `stream` factory returns an already-dialled socket with `connect()` made a no-op, **exactly as the connector does** ([CODE] connector `socket.js:114-118`). Queries succeeded on a local PostgreSQL. T2: pool `max=5` capped connections under 40 concurrent queries [TEST]. The real TLS socket was not tested [UNVERIFIED] |
| 8 | Token expiry and refresh | **Risk identified** | See §2 |
| 9 | Cold starts / instance restarts | Each new instance builds a Connector: Admin API calls for instance metadata + ephemeral certificate, then a TLS handshake and IAM login per new connection [CODE]. Cost and latency **not measured** [UNVERIFIED] |
| 10 | Works on the intended runtime | Connector engines `>=22`; Vercel Node 22/24/26 [DOC]; standard `node:tls` and `net` [CODE]. **Not tested on Vercel** [UNVERIFIED] |

## 2. New risk: background certificate refresh vs request-scoped OIDC token [CODE]
- **The connector refreshes in the background.** It schedules certificate refreshes on a timer (`cloud-sql-instance.js:154,216-231`), with no lazy or on-demand mode in the Node connector. The mocked test confirmed that a refresh fires after `close()` and calls the token supplier again (an unhandled rejection in the test).
- **The token comes from the request.** `@vercel/oidc` reads it from the per-request context (`get-context.js`: `globalThis[Symbol.for("@vercel/request-context")]`) and falls back to `VERCEL_OIDC_TOKEN` (`get-vercel-oidc-token-sync.js:26`). Functions receive the token in the request header.
- **Consequence [ASSUMPTION]:** a refresh timer created during one request keeps that request's context, so it reuses that request's token. Vercel tokens are valid for 2 h, and refreshes run about every hour, so a later refresh may present an **expired** token. That would make refresh fail and new connections fail once the 1-hour ephemeral certificate expires. Existing connections continue.
- **Mitigation to validate [REC]:**
  - (a) A `subject_token_supplier` that returns the **most recent token seen on any request**, refreshed by a small per-request hook before database use.
  - (b) Explicit handling of connector refresh errors (no unhandled rejections).
  - (c) A staging soak test running longer than **2 h** with idle gaps.
  - (d) If unreliable: fallback A below.

## 3. What a real test needs (NOT TESTED; resources not created)

### Minimum staging resources
| Resource | Setting |
|---|---|
| Non-production GCP project | Billing on; APIs: `sqladmin`, `iam`, `iamcredentials`, `sts` |
| Cloud SQL | PostgreSQL 16, **Enterprise**, zonal is enough for the spike, smallest dedicated tier (or shared-core for the auth test only), public IP, **no authorised networks**, flag `cloudsql.iam_authentication=on`, connector enforcement `REQUIRED` |
| Service account `sa-web-staging` | `roles/cloudsql.client`, `roles/cloudsql.instanceUser` (project); IAM DB user `sa-web-staging@PROJECT.iam` with `GRANT CONNECT` and a test schema |
| WIF pool `vercel-staging` + OIDC provider | Issuer `https://oidc.vercel.com/<TEAM_SLUG>`; allowed audience `https://vercel.com/<TEAM_SLUG>`; mapping `google.subject=assertion.sub`; **attribute condition** restricting to `owner:<TEAM>:project:<PROJECT>:environment:development` (and `preview` later) |
| Binding | `roles/iam.workloadIdentityUser` on `sa-web-staging` for the principal of that subject |

### Minimum human permissions to create them
`roles/cloudsql.admin`, `roles/iam.serviceAccountAdmin`, `roles/iam.workloadIdentityPoolAdmin`, `roles/resourcemanager.projectIamAdmin` (on the non-production project only).

### Procedure
1. `vercel link` (read-only use) → `vercel env pull` to obtain a **development** `VERCEL_OIDC_TOKEN` locally. No deployment is needed.
2. A local script builds an `ExternalAccountClient` with the supplier reading that token, then `new Connector({ auth })`, `getOptions({ instanceConnectionName, authType: 'IAM', ipType: 'PUBLIC' })`, then `pg.Pool` → `PrismaPg(pool)` → `SELECT current_user`.
3. **Pass:** `current_user = sa-web-staging@PROJECT.iam`; no key file exists; direct `psql` to the public IP is refused (connector enforcement).
4. **Soak:** run the pool for **3 h** with idle gaps and new connections every 10 min (covers §2).
5. Repeat from a **staging Vercel deployment** only if approved (decision D-13), to test the real request-context token path.

## 4. Fallbacks

| Option | How | Cost | Security | Operations | Verdict |
|---|---|---|---|---|---|
| **A. Vercel Static IPs + authorised networks + TLS + password** | Fixed outbound IPs (shared Vercel VPC behind NAT, **not private**) added to Cloud SQL authorised networks; built-in DB user with password in Vercel env; `ssl_mode=ENCRYPTED_ONLY` (or `TRUSTED_CLIENT_CERTIFICATE_REQUIRED` with client certificates) | **$100/month per project** + Private Data Transfer $0.187/GB (bom1) [DOC https://vercel.com/docs/networking/static-ips ; …/regional-pricing/bom1] | IP allowlist **shared with other Vercel customers on the same NAT** [DOC]; long-lived password to rotate | Simple; no token refresh issues; `bom1` support not explicitly documented [UNVERIFIED] | **Primary fallback** |
| **B. Vercel Secure Compute** | Dedicated network; GCP via **site-to-site VPN** (peering is AWS only) [DOC https://vercel.com/docs/networking/secure-compute] | Enterprise plan; contact sales | Strongest isolation; private IP possible over VPN | Enterprise contract + VPN operation (HA VPN on GCP) | Only if moving to Enterprise |
| **C. Cloud Run DB-access layer** | Exam and admin data operations move behind an authenticated Cloud Run API (private IP to Cloud SQL); Vercel calls it with an OIDC-validated token | Cloud Run service cost (~$20–60/month for min instances) | Database never exposed publicly | **Large code change** (data layer behind HTTP), an extra network hop on every request | Not recommended unless A and the connector both fail |
| **D. Cloud SQL Auth Proxy as a sidecar** | Not possible on Vercel functions | — | — | — | Not applicable |

## 5. Conclusion
- **Recommended path:** connector + IAM DB auth + WIF. Proceed to the **staging spike in §3** in Phase 3B, with the §2 mitigation built in. [REC]
- **Fallback:** Vercel Static IPs (A). Decide after the spike, using the soak result.
- **Not claimed:** authentication was **not** verified against Google.
