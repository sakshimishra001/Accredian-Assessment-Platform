# Phase 3B.1 — GCP Staging Foundation (prepared, NOT provisioned)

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

**Status: [BLOCKED]** by the prerequisite gate ([STAGING_PREREQUISITES.md](STAGING_PREREQUISITES.md)). Nothing below has been created. Terraform is not installed, so the draft is **not validated** (`terraform validate`/`plan` not run).

## 1. Smallest viable configuration for the authentication spike [REC]
The spike proves authentication, not capacity, so the Phase 2 production sizing (2 vCPU / 8 GB HA) is **not** needed.

| Resource | Name | Setting | Why |
|---|---|---|---|
| Project | `<STAGING_PROJECT_ID>` (supplied by owner) | Dedicated non-production, asia-south1 | Isolation |
| APIs | — | `sqladmin`, `iam`, `iamcredentials`, `sts`, `cloudresourcemanager`, `logging`, `monitoring` | Connector + WIF + diagnostics |
| Cloud SQL | `aap-stg-auth-pg16` | PostgreSQL 16, **Enterprise** (set explicitly; PG16+ otherwise defaults to Enterprise Plus [DOC editions-intro]), tier **`db-f1-micro`** (shared core, no SLA, "test and development only" [DOC instance-settings]), **zonal**, 10 GB SSD | Cheapest tier that runs the connector and IAM auth [ASSUMPTION: IAM DB auth works on shared-core; to be confirmed at provisioning] |
| Connectivity | — | Public IPv4 **on**, **no authorised networks**, `ssl_mode = ENCRYPTED_ONLY`, **connector enforcement `REQUIRED`** | Only connector/Auth Proxy clients can connect [DOC connect-connectors]; the IP is not openly reachable |
| Flags | — | `cloudsql.iam_authentication = on`, `log_connections = on`, `log_disconnections = on` | IAM DB login; connection diagnostics in Cloud Logging |
| Backups | — | Automated daily backups, 7 retained; PITR on, transaction-log retention **1 day** | Matches the production pattern at minimum cost |
| Deletion protection | — | On (Terraform and Cloud SQL) | No accidental destroy |
| Database | `spike` | Empty except one synthetic table `spike.heartbeat` | No application schema, no learner data |
| Service account | `sa-web-stg@<P>.iam.gserviceaccount.com` | No keys | Impersonated through WIF |
| IAM DB user | `sa-web-stg@<P>.iam` (type `CLOUD_IAM_SERVICE_ACCOUNT`) | Grants only on `spike.heartbeat` | Least privilege |
| WIF | pool `vercel-stg`, provider `vercel-oidc` | See [IAM_AND_WIF_CONFIGURATION.md](IAM_AND_WIF_CONFIGURATION.md) | Development-environment tokens only |

**Not created:** HA, read replicas, private IP/VPC, GCS buckets, Cloud Run, Upstash, Secret Manager secrets (none needed: IAM auth means no DB password for the test identity).

## 2. Draft Terraform (review copy; not applied, not validated)
```hcl
# infra/terraform-staging-auth/main.tf  — DRAFT for review. Target: ONE explicitly approved non-production project.
terraform {
  required_providers { google = { source = "hashicorp/google", version = ">= 6.0" } }  # [ASSUMPTION] pin exact version at review
}

variable "project_id"        { type = string }                    # supplied by the owner; never inferred
variable "allowed_project"   { type = string }                    # must equal project_id (guard)
variable "region"            { type = string  default = "asia-south1" }
variable "vercel_team_slug"  { type = string }
variable "vercel_project"    { type = string }

provider "google" {
  project = var.project_id
  region  = var.region
}

resource "terraform_data" "project_guard" {
  lifecycle {
    precondition {
      condition     = var.project_id == var.allowed_project && can(regex("stag|test|nonprod", var.project_id))
      error_message = "Refusing: project_id is not the explicitly approved non-production project."
    }
  }
}

resource "google_project_service" "apis" {
  for_each = toset(["sqladmin.googleapis.com", "iam.googleapis.com", "iamcredentials.googleapis.com", "sts.googleapis.com",
                    "cloudresourcemanager.googleapis.com", "logging.googleapis.com", "monitoring.googleapis.com"])
  service            = each.value
  disable_on_destroy = false
  depends_on         = [terraform_data.project_guard]
}

resource "google_sql_database_instance" "auth_spike" {
  name                = "aap-stg-auth-pg16"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = true
  settings {
    edition                     = "ENTERPRISE"
    tier                        = "db-f1-micro"
    availability_type           = "ZONAL"
    disk_size                   = 10
    disk_type                   = "PD_SSD"
    deletion_protection_enabled = true
    connector_enforcement       = "REQUIRED"
    ip_configuration {
      ipv4_enabled = true          # reachable only via connector (enforcement) — no authorized_networks blocks
      ssl_mode     = "ENCRYPTED_ONLY"
    }
    database_flags { name = "cloudsql.iam_authentication" value = "on" }
    database_flags { name = "log_connections"             value = "on" }
    database_flags { name = "log_disconnections"          value = "on" }
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = 1
      backup_retention_settings { retained_backups = 7 }
    }
    user_labels = { env = "staging", purpose = "auth-spike", owner = "architecture" }
  }
  depends_on = [google_project_service.apis]
}

resource "google_sql_database" "spike" {
  name     = "spike"
  instance = google_sql_database_instance.auth_spike.name
}

resource "google_service_account" "web_stg" {
  account_id   = "sa-web-stg"
  display_name = "Vercel web (staging auth spike) — impersonated via WIF, no keys"
}

resource "google_sql_user" "web_stg_iam" {
  name     = trimsuffix(google_service_account.web_stg.email, ".gserviceaccount.com")   # sa-web-stg@<P>.iam
  instance = google_sql_database_instance.auth_spike.name
  type     = "CLOUD_IAM_SERVICE_ACCOUNT"
}
# IAM bindings and WIF: see IAM_AND_WIF_CONFIGURATION.md (same module).
```

**Review points before any `apply`:**
1. `terraform plan` shows **only** the resources above, all in `<STAGING_PROJECT_ID>`.
2. **No destroy or replace actions.**
3. IAM review per the IAM document.
4. `gcloud config get-value project` equals the approved ID.
5. The cost in [COST_AND_RESOURCE_INVENTORY.md](COST_AND_RESOURCE_INVENTORY.md) is approved.

## 3. Database bootstrap (operator, after apply) [REC]
IAM users start with no privileges. An operator connects **once** as the built-in `postgres` user, either through Cloud SQL Studio or through `gcloud sql connect` (the Auth Proxy, which satisfies connector enforcement), using a password set interactively and never stored. They then run:
```sql
\c spike
CREATE SCHEMA IF NOT EXISTS spike;
CREATE TABLE IF NOT EXISTS spike.heartbeat (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), note text NOT NULL);
CREATE TABLE IF NOT EXISTS spike.forbidden (id int PRIMARY KEY);            -- negative-permission check
GRANT CONNECT ON DATABASE spike TO "sa-web-stg@<P>.iam";
GRANT USAGE ON SCHEMA spike TO "sa-web-stg@<P>.iam";
GRANT SELECT, INSERT ON spike.heartbeat TO "sa-web-stg@<P>.iam";
GRANT USAGE ON SEQUENCE spike.heartbeat_id_seq TO "sa-web-stg@<P>.iam";
-- no grant on spike.forbidden; no CREATE on schema; not a member of cloudsqlsuperuser
```

## 4. Logging and monitoring for diagnosis
- **Cloud SQL logs:** `log_connections` / `log_disconnections` record connections and IAM login failures (user names, no tokens).
- **Admin Activity audit logs:** on by default [ASSUMPTION].
- **Data Access audit logs** for `sqladmin` and `iamcredentials`: enable for the staging project, so token generation and ephemeral-certificate calls are visible.
- **Spike runner:** JSON lines with timestamps, event types and error codes. **Tokens are never logged.**

## 5. Cleanup plan (requires approval; not automatic)
1. After the soak and the report: disable deletion protection (a reviewed Terraform change), then `terraform destroy` **scoped to this module** and reviewed in the plan.
2. Delete the WIF pool and provider (pools are soft-deleted for 30 days [ASSUMPTION]).
3. Remove the local temporary spike folder, which contains the pulled development token file.
4. Confirm in the billing report that charges stopped.
