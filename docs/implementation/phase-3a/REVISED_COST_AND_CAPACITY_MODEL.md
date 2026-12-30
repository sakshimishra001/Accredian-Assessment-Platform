# Phase 3A — Revised Cost and Capacity Model

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** Cloud SQL and worker-pool figures were modelled for the PostgreSQL design and must be re-checked for Cloud SQL for MySQL 8.4 and the approved worker form. **Still applicable:** the capacity-model method and the non-database cost lines, as estimates. The results below are unchanged.

**Category labels:**
- **[PUBLISHED]** published price (official page, read 2026-11-23, Mumbai/asia-south1 or Vercel `bom1` where available)
- **[CALC]** calculated estimate
- **[USAGE]** usage assumption
- **[UNVERIFIED]** unverified cost

USD, on-demand list prices, GST excluded, no commitments. **Vercel usage is an estimate, not a bill.**

## 1. Published prices used [PUBLISHED]
| Item | Price | Source |
|---|---|---|
| Cloud SQL Enterprise vCPU, HA | $0.0991/h ($72.343/month) | https://cloud.google.com/sql/pricing (Mumbai table) |
| Cloud SQL Enterprise memory, HA | $0.0168/GiB-h ($12.264/GiB-month) | same |
| Cloud SQL SSD, HA | $0.408/GiB-month | same |
| Cloud SQL backups | $0.096/GiB-month | same |
| Cloud SQL internet egress | $0.19/GiB (global table) | same |
| GCS Standard (regional) | $0.020/GiB-month; Class A $0.005/1k; Class B $0.0004/1k | https://cloud.google.com/storage/pricing |
| GCS egress to Asia | $0.12/GiB (first TiB) | https://cloud.google.com/vpc/network-pricing |
| Cloud Run worker pool | $0.000011244/vCPU-s; $0.000001235/GiB-s; free 384,204 vCPU-s and 728,744 GiB-s per month | https://cloud.google.com/run/pricing |
| Cloud Logging | 50 GiB/project/month free; $0.50/GiB; $0.01/GiB-month beyond 30 days | https://cloud.google.com/stackdriver/pricing |
| Alerting policies | Not charged before 2027-09-01 | same |
| Secret Manager | $0.06/version-month; free 6 versions | https://cloud.google.com/secret-manager/pricing |
| Upstash pay-as-you-go | $0.20/100K commands; 1 GB storage free; 200 GB bandwidth free; first 10 DBs free | https://upstash.com/docs/redis/overall/pricing |
| Vercel Pro | $20/month incl. $20 usage credit; +$20 per deploying seat | https://vercel.com/docs/plans/pro-plan |
| Vercel bom1 usage | Active CPU $0.14/h; memory $0.0116/GB-h; Fast Data Transfer $0.20/GB; invocations $0.60/1M (global) | https://vercel.com/docs/pricing/regional-pricing/bom1 |
| Vercel Static IPs (fallback only) | $100/month per project + $0.187/GB | https://vercel.com/docs/networking/static-ips |

## 2. Workload assumptions [USAGE]
- 8 exams/month × 60 min; each exam a separate cohort of the scenario size.
  - Monthly learner-hours = concurrent × 8.
  - **Concurrency is not monthly volume.**
- Evidence 3.3 MB per learner-hour; 12-month retention.
- Answer files 1 MB per learner per exam.
- Vercel peak instances: 10 / 25 / 50 for 100 / 500 / 1,000 learners. **Pure assumption; the main unknown.**
- DB response traffic ≈ 2 KB per round trip, ≈ 1.1 round trips/s per learner (earlier model).

## 3. Evidence storage [CALC]
| | 100 | 500 | 1,000 |
|---|---:|---:|---:|
| Learner-hours/month | 800 | 4,000 | 8,000 |
| Evidence/month (× 3.3 MB) | 2.64 GB | 13.2 GB | 26.4 GB |
| Evidence at 12 months (× 12) | 31.7 GB | 158 GB | 317 GB |
| Answers at 12 months (1 MB × learners × 8 × 12) | 9.6 GB | 48 GB | 96 GB |
| Storage cost ($0.020) | $0.83 | $4.12 | $8.26 |

## 4. Monthly cost [CALC]
| Line | 100 (2 vCPU/8 GB HA) | 500 (4/16 HA) | 1,000 (8/32 HA) |
|---|---:|---:|---:|
| Cloud SQL compute, primary + standby | 242.80 | 485.60 | 971.20 |
| Cloud SQL SSD (50/100/200 GB HA) | 20.40 | 40.80 | 81.60 |
| Backups + PITR logs (20/40/80 GB) [USAGE volume] | 1.92 | 3.84 | 7.68 |
| GCS storage | 0.83 | 4.12 | 8.26 |
| GCS operations | ~0.15 | ~0.70 | ~1.40 |
| GCS egress (20% of evidence viewed) | ~0.06 | ~0.32 | ~0.64 |
| Cloud SQL egress to Vercel | ~1.20 | ~6.00 | ~12.00 |
| Upstash, from [UPSTASH_REDIS_FEASIBILITY.md](UPSTASH_REDIS_FEASIBILITY.md) §3 (10/25/50 instances) | ~2.2 | ~6–8 | ~15.8 |
| Cloud Run worker pool (1 / 1–2 / 2 instances) | ~27.60 | ~28–60 | ~60 |
| Logging & monitoring | ~0–2 | ~0–5 | ~2–10 |
| Secret Manager + Artifact Registry | ~0.5 | ~0.5 | ~1 |
| **GCP + Upstash** | **≈ $298–300** | **≈ $576–616** | **≈ $1,162–1,170** |
| Vercel platform + 1 extra seat [PUBLISHED] | 40 | 40 | 40 |
| Vercel usage beyond the credit [UNVERIFIED] | ~0–20 | ~20–60 | ~50–140 |
| **Indicative total** | **≈ $340–360** | **≈ $636–716** | **≈ $1,252–1,350** |

**Changes from Phase 2:**
- **Upstash is now driven by Vercel instance count** (polling), not only by learners. It stays small.
- Totals are otherwise unchanged; prices were re-read the same day.

### Fallback and variant deltas
| Variant | Monthly delta |
|---|---|
| Networking fallback A (Static IPs) | **+$100** + $0.187/GB [PUBLISHED] |
| Minimum viable DB (1 vCPU/3.75 GB HA, 20 GB) | **−$138** (≈ $127 instead of ≈ $265). Connection budget exhausted beyond ~10 instances ([DATABASE_CONNECTION_CAPACITY.md](DATABASE_CONNECTION_CAPACITY.md)) |
| Staging for Phase 3B (zonal shared-core `db-g1-small` $30.66 + 10 GB SSD $2.04; Upstash free tier; worker on demand) [CALC] | ≈ **$35–60/month** while it exists |
| Enterprise Plus (for managed pooling or 35-day PITR) | ≈ +30% compute (N2 HA vCPU $0.1289/h vs $0.0991/h) [PUBLISHED] |

## 5. Cost drivers that need real usage data
1. **Peak Vercel instance count.** Drives Upstash polling, the DB connection budget (and therefore DB tier) and Vercel memory.
2. **DB CPU per learner** at exam peaks. Decides the vCPU count.
3. **Vercel active CPU and provisioned memory for long-lived SSE.**
4. **Bytes per DB round trip** (egress).
5. Real exam frequency and cohort sizes (evidence scales linearly).
6. Log volume.

Capacity remains **unproven** until load tests on staging.
