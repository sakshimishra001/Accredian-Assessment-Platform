# Phase 2 — Cost Estimate

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** Cloud SQL figures modelled for the PostgreSQL design and the worker-pool form; costs must be re-estimated for Cloud SQL for MySQL 8.4 and the worker form chosen under ADR-008. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the cost structure and the non-database line items, as estimates. The original text below is unchanged and kept as the record of this phase.

> **Estimates, not quotes.** USD, on-demand list prices, no taxes (GST excluded), no committed-use discounts. GCP prices are **asia-south1** values read from official pricing pages on 2026-11-23. Vercel prices are the `bom1` regional page. Upstash prices are from its pricing page. Usage figures are **assumptions** until measured in load tests.

## 1. Workload assumptions [A]

| Assumption | Value |
|---|---|
| Exams per month | 8 |
| Exam length | 60 minutes |
| Cohort per exam | Equal to the scenario's concurrency, and each exam is a separate cohort. **Concurrent capacity ≠ monthly learner volume.** |
| Monthly learner-hours | concurrent × 8 (100 → 800; 500 → 4,000; 1,000 → 8,000) |
| Evidence | ≈3.3 MB per learner-hour (camera ≈0.83 MB + screen ≈2.48 MB). Derivation in [STORAGE_AND_RETENTION_DESIGN.md](STORAGE_AND_RETENTION_DESIGN.md) §5 |
| Evidence retention | 12 months (steady state = 12 × monthly volume) |
| Answer attachments | 1 MB per learner per exam |
| DB response traffic to Vercel | ≈2 KB per DB round trip × ~1.1 round trips/s per learner (model from the earlier capacity analysis) |
| Proctor downloads | 20% of evidence viewed once |

## 2. Evidence storage calculation

| | 100 | 500 | 1,000 |
|---|---:|---:|---:|
| Learner-hours / month | 800 | 4,000 | 8,000 |
| Evidence / month (× 3.3 MB) | 2.64 GB | 13.2 GB | 26.4 GB |
| Evidence steady state (× 12) | **31.7 GB** | **158 GB** | **317 GB** |
| Answers / month (× 1 MB) | 0.8 GB | 4 GB | 8 GB |
| Answers after 12 months | 9.6 GB | 48 GB | 96 GB |
| Storage cost at $0.020/GiB-month | ≈ $0.83 | ≈ $4.12 | ≈ $8.26 |

## 3. Monthly cost by scenario

Instance sizes below are **starting points to validate by load test**, not proven capacity.

| Line item | A: 100 concurrent | B: 500 concurrent | C: 1,000 concurrent | Basis |
|---|---:|---:|---:|---|
| Cloud SQL primary + standby (HA compute) | 2 vCPU/8 GB: **$242.80** | 4 vCPU/16 GB: **$485.60** | 8 vCPU/32 GB: **$971.20** | HA $72.343/vCPU-mo + $12.264/GiB-mo |
| Cloud SQL SSD storage (HA) | 50 GB: $20.40 | 100 GB: $40.80 | 200 GB: $81.60 | $0.408/GiB-mo |
| Cloud SQL backups | ~20 GB: $1.92 | ~40 GB: $3.84 | ~80 GB: $7.68 | $0.096/GiB-mo [A volume] |
| Cloud Storage (storage) | $0.83 | $4.12 | $8.26 | §2 |
| Storage operations | ≈ $0.15 | ≈ $0.70 | ≈ $1.40 | ~32 Class A per learner-hour × $0.005/1k + reads [A] |
| Egress: GCS → proctors (internet) | ≈ $0.06 | ≈ $0.32 | ≈ $0.64 | 20% of monthly evidence × $0.12/GiB |
| Egress: Cloud SQL → Vercel (internet) | ≈ $1.20 | ≈ $6 | ≈ $12 | ~6 / 30 / 60 GiB × $0.19/GiB [A bytes] |
| Upstash Redis (2 DBs, pay-as-you-go) | ≈ $2 | ≈ $6–8 | ≈ $12–16 | $0.20/100K commands; [UPSTASH_REDIS_DESIGN.md](UPSTASH_REDIS_DESIGN.md) §4 |
| Cloud Run worker pool | 1 inst: ≈ $27.60 | 1–2 inst: ≈ $28–60 | 2 inst: ≈ $60 | $0.000011244/vCPU-s, $0.000001235/GiB-s, minus free tier |
| Logging & Monitoring | ≈ $0–2 | ≈ $0–5 | ≈ $2–10 | 50 GiB free; $0.01/GiB-mo beyond 30 days; alerting free until 2027-09-01 |
| Secret Manager + Artifact Registry | ≈ $0.5 | ≈ $0.5 | ≈ $1 | |
| Networking (no load balancer, no NAT, no VPN) | $0 | $0 | $0 | worker pools have no ingress; Cloud SQL public IP + connector |
| **GCP + Upstash subtotal** | **≈ $298–300** | **≈ $575–615** | **≈ $1,160–1,175** | |
| Vercel Pro (separate) | $20 platform + seats ($20 each) + usage beyond the $20 credit ≈ **$40–60** [A] | ≈ **$60–100** [A] | ≈ **$90–180** [A] | bom1: Active CPU $0.14/h, memory $0.0116/GB-h, Fast Data Transfer $0.20/GB, invocations $0.60/1M (global) [DOC https://vercel.com/docs/pricing/regional-pricing/bom1] |
| **Indicative total** | **≈ $340–360** | **≈ $635–715** | **≈ $1,250–1,355** | |

### Variants
| Variant | Change vs A |
|---|---|
| Minimum viable DB (1 vCPU/3.75 GB HA, 20 GB) | Cloud SQL ≈ $127 instead of ≈ $265, saving ≈ $138/month. Connection budget is only 100 (see networking doc) |
| Without HA (zonal) | Compute and storage roughly halve (zonal vCPU $36.208/mo, memory $6.132/GiB-mo, SSD $0.204). **Not recommended for exams** (zone failure = outage) |
| Staging environment | Shared-core `db-g1-small` zonal ≈ $30.66 + storage, or 1 vCPU/3.75 GB zonal ≈ $59 + storage; worker on demand; Upstash free tier |
| Vercel Static IPs (networking fallback) | + $100/month per project + $0.187/GB Private Data Transfer |
| Enterprise Plus | ≈ +30% compute; adds managed pooling and 35-day PITR |
| 1- or 3-year commitments | Lower Cloud SQL compute (Mumbai commitment rates not captured) |

## 4. Fixed vs usage-based

| Fixed (paid whether or not exams run) | Usage-based |
|---|---|
| Cloud SQL compute + storage (HA) ≈ 89% of the A subtotal | Upstash commands, GCS operations and egress |
| Cloud Run worker pool (always-on instance) | Cloud SQL egress to Vercel |
| Vercel platform fee + seats | Vercel CPU, memory, data transfer |

## 5. One-time costs (not priced here)
Engineering effort for Phases 3–9; data migration rehearsals (temporary staging instances for days, ≈ $2–8/day at the sizes above); load-test runs (temporary Vercel and Cloud SQL usage).

## 6. Cost drivers that need real usage data
1. **Peak Vercel instance count and SSE duration.** Drives Vercel memory cost and the DB connection budget (and therefore DB size).
2. **DB CPU per learner under the real exam workload.** Decides 1, 2 or 4 vCPU.
3. **Bytes per DB round trip.** Drives Cloud SQL internet egress.
4. **Actual monthly cohorts and exam frequency.** Drives evidence volume (§2 scales linearly).
5. **Upstash command count per learner-hour.**
6. **Proctor evidence viewing behaviour.** Drives GCS egress.
7. **Log volume.**

**INR:** not converted here. Convert at the current RBI/FBIL reference rate at approval time.
