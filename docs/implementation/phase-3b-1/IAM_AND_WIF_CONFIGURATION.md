# Phase 3B.1 — IAM and Workload Identity Federation Configuration (prepared, NOT applied)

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

**Status: [BLOCKED]** (prerequisite gate). Values in `<>` must be supplied by the owner and are never inferred.

## 1. Vercel token facts used [DOC]
| Claim | Value | Source |
|---|---|---|
| Issuer (team mode) | `https://oidc.vercel.com/<TEAM_SLUG>` | https://vercel.com/docs/oidc/reference ; https://vercel.com/docs/oidc/gcp |
| Audience (default) | `https://vercel.com/<TEAM_SLUG>` | same |
| Subject | `owner:<TEAM_SLUG>:project:<PROJECT>:environment:<development\|preview\|production>` | same |
| Development token | From `vercel env pull`; valid **12 h**; includes `user_id`; refreshed only by pulling again | https://vercel.com/docs/oidc/reference ; https://vercel.com/docs/cli/env |
| Function token (preview/production) | `x-vercel-oidc-token` request header; valid **2 h** | https://vercel.com/docs/oidc/access-other-services |

## 2. WIF pool and provider [REC]
| Setting | Value |
|---|---|
| Pool | `vercel-stg` (project `<STAGING_PROJECT_ID>`) |
| Provider | `vercel-oidc`, type OIDC |
| Issuer URI | `https://oidc.vercel.com/<TEAM_SLUG>` |
| Allowed audiences | `https://vercel.com/<TEAM_SLUG>` |
| Attribute mapping | `google.subject = assertion.sub`; `attribute.environment = assertion.sub.extract("environment:{env}")` [ASSUMPTION: CEL `extract` usable here; otherwise keep subject-only] |
| **Attribute condition** | `assertion.sub == "owner:<TEAM_SLUG>:project:<PROJECT>:environment:development"`. Only **this** project's **development** tokens are accepted; preview and production are rejected by design in staging |

```hcl
resource "google_iam_workload_identity_pool" "vercel" {
  workload_identity_pool_id = "vercel-stg"
  display_name              = "Vercel (staging auth spike)"
}
resource "google_iam_workload_identity_pool_provider" "vercel" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.vercel.workload_identity_pool_id
  workload_identity_pool_provider_id = "vercel-oidc"
  oidc {
    issuer_uri        = "https://oidc.vercel.com/${var.vercel_team_slug}"
    allowed_audiences = ["https://vercel.com/${var.vercel_team_slug}"]
  }
  attribute_mapping   = { "google.subject" = "assertion.sub" }
  attribute_condition = "assertion.sub == \"owner:${var.vercel_team_slug}:project:${var.vercel_project}:environment:development\""
}
```

## 3. Service account impersonation [REC]
| Principal | Role | Scope |
|---|---|---|
| `principal://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/vercel-stg/subject/owner:<TEAM_SLUG>:project:<PROJECT>:environment:development` | `roles/iam.workloadIdentityUser` | **on `sa-web-stg` only** (service-account resource, not project) |

```hcl
resource "google_service_account_iam_member" "wif_impersonate" {
  service_account_id = google_service_account.web_stg.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principal://iam.googleapis.com/projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/${google_iam_workload_identity_pool.vercel.workload_identity_pool_id}/subject/owner:${var.vercel_team_slug}:project:${var.vercel_project}:environment:development"
}
data "google_project" "this" {}
```
The Vercel GCP guide refers to the "Service Account User" role for this binding; `roles/iam.workloadIdentityUser` is the narrower role for impersonation by federated principals [ASSUMPTION: confirm the exact role the guide's `generateAccessToken` flow requires during the spike].

## 4. Least-privilege roles for `sa-web-stg`
| Role | Scope | Purpose |
|---|---|---|
| `roles/cloudsql.client` | Project (the project contains only this instance) [REC: add an IAM condition on the instance resource name if supported] | Ephemeral certificate + instance metadata (connector) |
| `roles/cloudsql.instanceUser` | Same | IAM database login |
| *(none else)* | — | No storage, no secrets, no admin |

```hcl
resource "google_project_iam_member" "web_sql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.web_stg.email}"
}
resource "google_project_iam_member" "web_sql_instance_user" {
  project = var.project_id
  role    = "roles/cloudsql.instanceUser"
  member  = "serviceAccount:${google_service_account.web_stg.email}"
}
```
**Database privileges:** only `SELECT, INSERT` on `spike.heartbeat` ([GCP_STAGING_FOUNDATION.md](GCP_STAGING_FOUNDATION.md) §3).

## 5. Human operator permissions (to provision, staging project only)
`roles/cloudsql.admin`, `roles/iam.serviceAccountAdmin`, `roles/iam.workloadIdentityPoolAdmin`, `roles/resourcemanager.projectIamAdmin`, `roles/serviceusage.serviceUsageAdmin`. Remove them after the spike if not needed.

## 6. Negative tests planned (Test B)
| Attempt | Expected |
|---|---|
| Token whose audience ≠ the allowed audience (e.g. `getVercelOidcToken({ audience: 'x' })` is not available locally, so instead an STS exchange with a modified audience parameter) | STS rejects |
| Subject of another Vercel project, or a preview/production subject | Attribute condition rejects (needs a second token; [UNVERIFIED] whether obtainable without deployment) |
| `sa-web-stg` calls an unrelated API (e.g. list buckets in the staging project) | `PERMISSION_DENIED` |
| `sa-web-stg` queries `spike.forbidden` | `permission denied` |
| `sa-web-stg` connects with a password (no connector) | Refused (connector enforcement + IAM user has no password) |

**No service-account keys** are created. The organisation policy `iam.disableServiceAccountKeyCreation` is recommended on the staging project [REC].
