# Phase 3B.1 — Cost and Resource Inventory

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

## 1. Resources created in this phase
**None.** No GCP project, Cloud SQL instance, service account, WIF pool, Vercel resource, Upstash database or other cloud resource was created or modified. **Actual cost incurred: $0.**

## 2. Proposed resources (for approval)
| Resource | Project | Region | Type / size | Storage | Availability | Backups | Est. monthly cost | Basis |
|---|---|---|---|---|---|---|---|---|
| Cloud SQL `aap-stg-auth-pg16` (PG16, Enterprise) | `<STAGING_PROJECT_ID>` | asia-south1 | `db-f1-micro` (shared core, 0.6 GB) | 10 GB SSD | Zonal | Daily, 7 retained; PITR 1 day | **≈ $11.3** (instance $9.20 + SSD $2.04 + backups ~$0.10) | Mumbai: f1-micro $0.0126/h; SSD zonal $0.204/GiB-mo; backups $0.096/GiB-mo [DOC https://cloud.google.com/sql/pricing] |
| Public IPv4 on the instance | same | same | — | — | — | — | $0–8.76 | Mumbai idle IPv4 $0.012/h; whether it applies to an attached, in-use IP: [UNVERIFIED] |
| Service account `sa-web-stg`, WIF pool and provider, IAM bindings | same | global | — | — | — | — | $0 | [ASSUMPTION: IAM, STS and IAM Credentials have no direct charge] |
| Cloud Logging (connection logs, audit logs) | same | — | — | — | — | — | $0 | 50 GiB/project/month free [DOC https://cloud.google.com/stackdriver/pricing] |
| **Total** | | | | | | | **≈ $11–20 per month** | |

| | |
|---|---|
| Expected test duration | Up to **7 days** (provision, local 3-hour soak, report); possibly extended for a later deployed soak if approved |
| Expected charge for 7 days | ≈ **$3–5** |
| One-time charges | None expected [ASSUMPTION] |
| Proposed budget ceiling | **$25**, with a GCP budget alert at 50% / 90% (set by the billing admin) |
| Alternative tier if shared-core lacks IAM auth or connector support | `db-g1-small` zonal $0.042/h ≈ $30.66/month (+ storage), which needs budget re-approval |

## 3. Cleanup plan (approval required; not automatic)
1. After the report is accepted: a Terraform change disabling deletion protection, then `terraform destroy` scoped to the staging module, with the plan reviewed (only the resources in §2).
2. Delete the WIF pool and provider.
3. Delete the local temporary spike folder, including the token file.
4. Check billing after 48 h to confirm charges stopped.

**Not done automatically.** Resources won't be left running past the approved window without permission.

## 4. Fallback cost reference (evaluation only; not activated)
| Option | Cost | Notes |
|---|---|---|
| Vercel Static IPs | **$100/month per project** + Private Data Transfer ($0.187/GB in `bom1`) [DOC https://vercel.com/docs/networking/static-ips ; …/regional-pricing/bom1] | Pro/Enterprise; applies to all environments of the project; takes effect after a **redeploy**; `bom1` **not explicitly listed** as a Static IPs region [UNVERIFIED]; outbound-only, from a shared VPC, **not private networking** |
