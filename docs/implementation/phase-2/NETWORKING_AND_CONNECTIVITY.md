# Phase 2 — Networking and Connectivity

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** the pg-boss pool figures and the managed-connection-pooling finding, which was documented for Cloud SQL for PostgreSQL; MySQL behaviour must be verified separately. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the Vercel → Cloud SQL connector path, the Static IPs fallback analysis and per-instance pool budgeting. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL] — see [TARGET_ARCHITECTURE.md](TARGET_ARCHITECTURE.md).

## 1. Vercel → Cloud SQL: options compared

| Option | What it really is | Plan / cost | Security | Fits our stack? | Verdict |
|---|---|---|---|---|---|
| **A. Public IP + authorised networks (open ranges)** | Direct TCP to the public IP; Vercel egress IPs are not fixed | — | Would require opening broad ranges | Works with `pg` | **Rejected**: cannot be restricted safely |
| **B. Vercel Static IPs + authorised networks + password over TLS** | Fixed **outbound** IPs from a **shared** Vercel VPC behind NAT. **Not private networking**, not dedicated to your team, no peering [DOC https://vercel.com/docs/networking/static-ips] | Pro/Enterprise add-on, **$100/month per project** plus Private Data Transfer ($0.187/GB in bom1) [DOC https://vercel.com/docs/pricing/regional-pricing/bom1]; bom1 support not stated explicitly [VAL] | Network allowlist + DB password (secret in Vercel env); `ssl_mode=ENCRYPTED_ONLY` | Works with plain `pg` | **Fallback** if option D fails validation |
| **C. Vercel Secure Compute** | Dedicated private network per team. **Enterprise only**. AWS VPC peering; **Google Cloud via site-to-site VPN** [DOC https://vercel.com/docs/networking/secure-compute] | Contact sales | Strongest network isolation | Works | **Not now**: needs the Enterprise plan and VPN operation |
| **D. Cloud SQL Node.js connector + IAM DB auth + WIF credentials (public IP, no authorised networks)** | Connector opens an mTLS connection authorised by IAM. Public IP **without** authorised networks is supported for connectors [DOC https://docs.cloud.google.com/sql/docs/postgres/connect-overview]. Supports `pg`, `authType: 'IAM'` [DOC https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector] | Free (IAM + Cloud SQL Admin API) | Identity-based, short-lived credentials, no keys, no open IP ranges; `connectorEnforcement=REQUIRED` blocks every other client [DOC https://docs.cloud.google.com/sql/docs/postgres/connect-connectors] | `pg` Pool from connector options → `new PrismaPg(pool)` [A: adapter accepts a Pool; VAL] | **Recommended** [REC][VAL] |
| **E. Cloud Run as a private DB-access layer (API in front of the DB)** | Move data access behind a Cloud Run service on the VPC | Cloud Run cost + extra hop | Private IP possible | Requires moving the data layer and many Server Actions/pages behind HTTP; contradicts "no backend rewrite" | **Rejected for now**; revisit only on measured triggers |
| **F. Cloud SQL Auth Proxy on Vercel** | Sidecar binary | — | — | Not possible on Vercel functions; the connector's `startLocalProxy()` exists for Prisma-only drivers [DOC connector README] but is unnecessary with `pg` | **Not needed** |

## 2. Recommended design: option D

### 2.1 Network and trust flow
```mermaid
sequenceDiagram
  participant F as Vercel function (bom1)
  participant O as Vercel OIDC (x-vercel-oidc-token)
  participant STS as Google STS (WIF)
  participant IAM as IAM Credentials
  participant ADM as Cloud SQL Admin API
  participant DB as Cloud SQL (public IP, connector-only)
  F->>O: getVercelOidcToken() (per request; do not cache)
  F->>STS: exchange OIDC token (pool/provider audience)
  STS-->>F: federated token
  F->>IAM: generateAccessToken (impersonate sa-web)
  IAM-->>F: 1 h access token
  F->>ADM: connector: get ephemeral client cert + instance metadata
  F->>DB: mTLS (client cert) + IAM DB login (OAuth token as password)
  DB-->>F: session as sa-web@PROJECT.iam
```
- **Vercel OIDC token:** delivered in the `x-vercel-oidc-token` header to functions, read with `getVercelOidcToken()` from `@vercel/oidc`. It is valid for 2 h and the docs say not to cache it. Issuer `https://oidc.vercel.com/[TEAM_SLUG]` (team mode); `sub = owner:[TEAM]:project:[PROJECT]:environment:[ENV]` [DOC https://vercel.com/docs/oidc/gcp].
- **Google side:** `ExternalAccountClient` from `google-auth-library` with `subject_token_supplier` calling `getVercelOidcToken()` and `service_account_impersonation_url` for `sa-web` [DOC https://vercel.com/docs/oidc/gcp].
- **Connector:** that auth client is passed to the connector's `auth` option [DOC connector README: custom `GoogleAuth`/`AuthClient` accepted]. **Using it with an external-account (WIF) credential outside GCP is not documented** → [VAL] Phase 3 spike S-1.

### 2.2 Trust boundaries
| Boundary | Control |
|---|---|
| Internet → Vercel | Vercel TLS edge; app authentication (existing sessions [CODE] `src/server/auth/session.ts`) |
| Vercel → Google APIs | OIDC federation; WIF attribute condition restricted to the Vercel team, project and **environment** (separate provider or condition for production vs preview) [REC] |
| Vercel → Cloud SQL | mTLS via connector + IAM DB auth; `connectorEnforcement=REQUIRED`; no authorised networks; `ssl_mode=ENCRYPTED_ONLY` as an extra guard [DOC configure-ssl-instance] |
| Cloud Run → Cloud SQL | Attached service account `sa-worker`; connector IAM auth (public) or private IP via Direct VPC egress [DOC https://docs.cloud.google.com/sql/docs/postgres/connect-run] |
| DB roles | IAM DB users get only the PostgreSQL grants they need (see [SECURITY_AND_IAM_DESIGN.md](SECURITY_AND_IAM_DESIGN.md)) |

### 2.3 TLS and authentication
- TLS: connector-managed mTLS (server and client identity verified) [DOC connect-connectors]. TLS version not stated in the docs [A: TLS 1.3].
- DB authentication: IAM database authentication (`cloudsql.iam_authentication=on`). The login is the service account `sa-web@PROJECT.iam`. Tokens last 1 hour and the connector refreshes them [DOC https://docs.cloud.google.com/sql/docs/postgres/iam-authentication].
- **No database password for the web role.** A break-glass built-in user is kept in Secret Manager for operations only. [REC]

### 2.4 Connection limits and pool sizing
| Item | Value | Label |
|---|---|---|
| `max_connections` default by memory | 3.75–<6 GB → 100; 7.5–<15 GB → 400; 15–<30 GB → 500; 30–<60 GB → 600 | [DOC https://docs.cloud.google.com/sql/docs/postgres/flags] |
| Managed Connection Pooling | GA, but **Enterprise Plus only**, and **not usable via language connectors** (direct or Auth Proxy only) | [DOC https://docs.cloud.google.com/sql/docs/postgres/managed-connection-pooling] |
| Vercel guidance | Pool at module scope; `attachDatabasePool(pool)` from `@vercel/functions`; idle timeout ≈5 s; min 1 rather than max 1 | [DOC https://vercel.com/kb/guide/connection-pooling-with-functions] |
| Per-instance pool (web) | `max = 5`, `idleTimeoutMillis = 5000` | [REC][VAL] |
| Worker pool | `max = 10` (pg-boss + task queries) | [REC] |
| Reserved | 10 (superuser/maintenance) + 5 (operators) + 2 (migrations) | [REC] |
| **Budget rule** | `vercel_instances_peak × 5 + 10 + 17 ≤ max_connections × 0.8` | [REC] |
| Consequence | 2 vCPU/8 GB (400): up to ~59 concurrent Vercel instances. 1 vCPU/3.75 GB (100): ~10 instances. **Peak instance count must be measured.** | [VAL] |

### 2.5 Latency
- Vercel `bom1` runs in AWS ap-south-1 [DOC https://vercel.com/docs/regions]. Cloud SQL is in GCP asia-south1. Both are in Mumbai but on **different clouds**, connected over the internet. [A] Round trip in low single-digit milliseconds. **Must be measured** (spike S-2).
- New connections pay a TLS handshake + IAM login. The connector caches the ephemeral certificate per process [A]. Pools amortise this.
- Today's suspected cross-region path (Tokyo database, possibly US functions) was the main latency risk (Phase 1 audit). Co-location in Mumbai removes it.

### 2.6 Failure modes
| Failure | Effect | Mitigation |
|---|---|---|
| WIF/STS or IAM Credentials API error | New connections can't authenticate; existing pooled connections continue | Pool reuse; alert on auth errors; fallback runbook (option B) |
| Cloud SQL Admin API quota or unavailability (ephemeral certs) | New connections fail on cold instances [A] | Keep pools warm; measure Admin API call rate under load [VAL] |
| HA failover (~60 s) | Queries fail during failover; same IP afterwards [DOC https://docs.cloud.google.com/sql/docs/postgres/high-availability] | Client retry with backoff (exam client already retries); idempotent writes ([CODE] `clientSeq`, idempotent submit) |
| Connection exhaustion | `too many connections` | Budget rule, alerts at 70%, pool `max` small |
| Vercel instance burst at deploy | Connection spike | Rolling releases [DOC Vercel connection pooling guide] |

## 3. Upstash access from Vercel
- **Transport:** `@upstash/redis` REST over HTTPS (TLS always on), recommended for serverless [DOC https://upstash.com/docs/redis/howto/connect-client].
- **Auth:** bearer token in Vercel env (`UPSTASH_REDIS_REST_URL`/`TOKEN`, one pair per database). A read-only token is used where possible [DOC https://upstash.com/docs/redis/features/restapi].
- **IP allowlist:** not used, because Vercel egress IPs are unknown [DOC https://upstash.com/docs/redis/howto/ipallowlist].
- **Region:** AWS ap-south-1 (same city as `bom1`) [DOC https://upstash.com/docs/redis/features/globaldatabase].
- Command compatibility and limitations: [UPSTASH_REDIS_DESIGN.md](UPSTASH_REDIS_DESIGN.md).

## 4. Cloud Storage access
- The browser never receives Google credentials. Vercel authorises in application code, then returns a **V4 signed URL** for one specific object key [DOC https://cloud.google.com/storage/docs/access-control/signed-urls].
- **Signing:** "identity federation users and workloads cannot generate signed URLs" [DOC https://cloud.google.com/iam/docs/federated-identity-supported-services]. Signing therefore uses the **impersonated service account** (`sa-web`) via IAM `signBlob`, which needs `roles/iam.serviceAccountTokenCreator` on itself [DOC https://cloud.google.com/storage/docs/access-control/signing-urls-with-helpers]. [VAL spike S-3]. Fallback: a signing endpoint on the worker's attached service account.
- Detail: [STORAGE_AND_RETENTION_DESIGN.md](STORAGE_AND_RETENTION_DESIGN.md).

## 5. Fallback order if spikes fail
1. Option D fails on WIF + connector → **Option B** (Static IPs + authorised networks + TLS + password from secret), at $100/month.
2. Option B unavailable for `bom1` → pin functions to a supported region near Mumbai [VAL], or evaluate Secure Compute (Enterprise).
3. Last resort: option E (Cloud Run data-access layer) for the exam hot path only.
