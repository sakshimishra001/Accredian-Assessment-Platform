# Phase 2 — Google Cloud Service Design (asia-south1)

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** §1 Cloud SQL for PostgreSQL 16 (edition, version, backups and flags must be re-derived for Cloud SQL for MySQL 8.4), the pg-boss queue references, and the Node 22/24 worker image (now Node.js 24.x). Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the Cloud Run, GCS, logging and monitoring design, as proposals. Nothing here is approved for provisioning; cloud changes need separate approval. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL]. Prices are **Mumbai (asia-south1) list prices, USD, on-demand**, read from the region tables embedded in the official pricing pages on 2026-11-23 unless marked otherwise. Monthly = 730 hours. No commitments or discounts applied.

## 1. Cloud SQL for PostgreSQL

| Aspect | Specification |
|---|---|
| Purpose | System of record (all current Prisma models) + the pg-boss queue schema |
| Region | asia-south1, **regional HA** (primary + standby in two zones, synchronous replication, ~60 s failover, same IP) [DOC https://docs.cloud.google.com/sql/docs/postgres/high-availability] |
| Edition | **Enterprise**, set explicitly. For PG 16+, gcloud/API default to Enterprise Plus unless the edition is specified [DOC https://docs.cloud.google.com/sql/docs/postgres/editions-intro]. Enterprise SLA 99.95% (excluding maintenance), maintenance downtime <30 s; Enterprise Plus 99.99%, <1 s |
| Version | PostgreSQL 16 (available) [DOC editions-intro] |
| Connectivity | Public IP, **no authorised networks**, `connectorEnforcement=REQUIRED`, `ssl_mode=ENCRYPTED_ONLY`, `cloudsql.iam_authentication=on`; private IP (PSA) for the worker optional. See [NETWORKING_AND_CONNECTIVITY.md](NETWORKING_AND_CONNECTIVITY.md) |
| Backups / PITR | Automated daily backups, retain **30** [REC] (1–365 allowed); transaction-log retention **7 days** (Enterprise max 7; Enterprise Plus up to 35) [DOC https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/configure-pitr]. Log retention ≤ backup retention |
| Maintenance | Window outside exam hours (e.g. Sun 02:00 IST); deny maintenance periods for exam weeks [REC] |
| Flags | `cloudsql.iam_authentication=on`; `max_connections` from memory default; `log_min_duration_statement=500` [REC]; `pg_stat_statements` on [REC] |
| Minimum viable (100 learners) | **1 vCPU / 3.75 GB, HA**, 20 GB SSD. `max_connections` 100 [DOC flags] limits Vercel fan-out to ~10 instances at pool 5 → **risky** |
| **Production recommendation (100 learners)** | **2 vCPU / 8 GB, HA**, 50 GB SSD (auto-increase on). `max_connections` 400 |
| Monthly cost (HA) | vCPU $72.343 per vCPU-month; memory $12.264 per GiB-month; SSD HA $0.408/GiB-month; backups $0.096/GiB-month [DOC https://cloud.google.com/sql/pricing]. **1 vCPU/3.75 GB ≈ $127**; **2 vCPU/8 GB ≈ $265**; 4/16 ≈ $530; 8/32 ≈ $1,060 (incl. storage and backups; see [COST_ESTIMATE.md](COST_ESTIMATE.md)) |
| Not recommended | Shared-core `db-f1-micro`/`db-g1-small`: **no SLA, "test and development only"** [DOC https://docs.cloud.google.com/sql/docs/postgres/instance-settings]. Fine for staging |
| Scaling trigger | CPU > 60% sustained or connections > 70% at peak in a load test → next tier; reporting load affects exam p95 → read replica (billed as a standalone instance) |
| Enterprise Plus trigger | Need for managed connection pooling, sub-second maintenance or >7-day PITR (+~30% compute: Mumbai N2 HA vCPU $0.1289/h vs $0.0991/h) |
| Security | IAM DB users only for applications; no public authorised networks; break-glass `postgres` password in Secret Manager; deletion protection on; CMEK not required initially [A] |

## 2. Google Cloud Storage

| Aspect | Specification |
|---|---|
| Purpose | Answers, materials, exports (`aap-{env}-files`); camera and screen evidence (`aap-{env}-evidence`) |
| Region | asia-south1 regional, Standard class |
| Configuration | UBLA, public access prevention enforced, versioning off, lifecycle rules per prefix, soft delete 7 days (files) / off or 1–3 days (evidence). See [STORAGE_AND_RETENTION_DESIGN.md](STORAGE_AND_RETENTION_DESIGN.md) |
| Minimum viable | One bucket with prefixes (lifecycle per prefix works) |
| Production recommendation | Two buckets (different soft-delete and IAM needs) |
| Cost | $0.020/GiB-month; Class A $0.005/1k; Class B $0.0004/1k; egress to Asia $0.12/GiB [DOC https://cloud.google.com/storage/pricing, https://cloud.google.com/vpc/network-pricing]. ≈ $1 (100), ≈ $5 (500), ≈ $10 (1,000) per month at steady state |
| Scaling trigger | None for capacity; consider Nearline ($0.016) for evidence older than 3 months if volume grows |
| Security | Server-side authorisation before signing; signed URLs ≤5 min (upload) and 60 s (download); no list permission for the web role; audit access via application audit log |

## 3. Cloud Run (worker pool)

| Aspect | Specification |
|---|---|
| Purpose | pg-boss consumer and scheduler. See [BACKGROUND_WORKER_AND_QUEUE.md](BACKGROUND_WORKER_AND_QUEUE.md) |
| Region | asia-south1 (Tier 1 pricing) [DOC https://cloud.google.com/run/pricing] |
| Configuration | Worker pool, 1 instance, 1 vCPU, 1 GiB, Node 22/24 image from Artifact Registry, attached SA `sa-worker`, SIGTERM → stop within 8 s (10 s grace [DOC https://cloud.google.com/run/docs/container-contract]) |
| Minimum viable | 1 instance |
| Production recommendation | 1 instance at 100 learners; 2 at 500+ for continuity |
| Cost | Worker pool CPU $0.000011244/vCPU-s, memory $0.000001235/GiB-s; free tier 384,204 vCPU-s and 728,744 GiB-s per month. **1 instance ≈ $32.80 − free tier ≈ $27.60/month; 2 instances ≈ $60/month** |
| Scaling trigger | Queue oldest-job age > 60 s at p95, or CPU > 70% |
| Security | No ingress (worker pools have no URL); egress to Cloud SQL, GCS, Upstash, email provider; least-privilege SA |

## 4. Cloud Logging and Monitoring

| Aspect | Specification |
|---|---|
| Purpose | Worker and Cloud SQL logs and metrics; alerting; ≥180-day log retention (CERT-In) |
| Configuration | Log bucket `retained-180d` via a sink for security-relevant logs [REC]; `_Default` 30 days; uptime check on the Vercel health endpoint; alert policies (DB CPU/connections, failover, queue age, worker liveness, error rate) |
| Cost | First 50 GiB/project/month free, then $0.50/GiB (includes 30 days); retention beyond 30 days $0.01/GiB-month; system metrics free; alerting policies **not charged before 2027-09-01** [DOC https://cloud.google.com/stackdriver/pricing]. Expected ≈ $0–2 at 100 learners [A] |
| Vercel logs | Vercel's own log retention is plan-dependent [A]; a Vercel log drain to Cloud Logging or another sink is decision D-11 |
| Scaling trigger | Ingestion > 40 GiB/month → reduce log verbosity or sample |

## 5. Secret Manager

| Aspect | Specification |
|---|---|
| Purpose | Worker secrets (Upstash tokens, email provider key), break-glass DB password |
| Cost | $0.06 per active version per month; $0.03 per 10k accesses; free 6 versions and 10k accesses [DOC https://cloud.google.com/secret-manager/pricing]. ≈ $0–1/month |
| Note | Vercel functions keep their secrets in Vercel encrypted env vars (Upstash tokens); **no Google credentials are stored anywhere** (WIF) |

## 6. IAM and service accounts
See [SECURITY_AND_IAM_DESIGN.md](SECURITY_AND_IAM_DESIGN.md). Summary: `sa-web` (Vercel via WIF), `sa-worker` (Cloud Run), `sa-deploy` (CI via WIF), `sa-migrate` (CI migrations). No keys; organisation policy `iam.disableServiceAccountKeyCreation` [REC].

## 7. Build and deploy: GitHub Actions vs Cloud Build

| Option | Fit | Cost |
|---|---|---|
| **GitHub Actions + WIF** (`google-github-actions/auth`, `permissions: id-token: write`) [DOC https://github.com/google-github-actions/auth] | Code is already on GitHub; one pipeline for tests, image build, push to Artifact Registry, deploy to the Cloud Run worker; Vercel keeps its Git integration for the web app | GitHub plan minutes (not priced here) |
| Cloud Build | Native, 2,500 free min/month [DOC https://cloud.google.com/build/pricing] | Free tier, then per-minute |

**Recommendation:** GitHub Actions + WIF [REC]. Artifact Registry storage costs $0.10/GiB-month (0.5 GiB free) [DOC https://cloud.google.com/artifact-registry/pricing], so ≈ $0.10/month.

## 8. Backup and point-in-time recovery

| Layer | Mechanism | RPO / RTO target [REC, decision D-6] |
|---|---|---|
| Database | Automated backups (30 retained) + PITR (7-day logs); HA for zone failure | RPO ≤ 5 min (PITR), RTO ≤ 1 h (restore to new instance + switch connection name) [VAL by drill] |
| Object storage | Regional bucket (zone-redundant); soft delete 7 days on files | Accidental-delete recovery ≤ 7 days |
| Queue | Lives in the database, recovered with it; at-least-once jobs re-run safely | — |
| Redis | Rebuildable; no backup required | — |
| Drill | Quarterly restore to a scratch instance; exam-day runbook | — |
