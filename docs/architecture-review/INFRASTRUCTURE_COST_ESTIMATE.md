# Infrastructure Cost Estimate

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Prices checked **2026-11-19** from official vendor pages (sources in §6).
> **These are planning estimates, not quotes.** Usage-based lines depend on load-test measurements that do not exist yet. Google Cloud rates are **us-central1** (Mumbai `asia-south1` rates could not be read — they are usually equal or higher), so GCP totals are **lower bounds**.
> Exchange rate: **₹93.35 per USD** (FBIL reference rate, 19 Nov 2026, https://www.rbi.org.in/Home.aspx). INR figures are rounded.

## 1. Usage assumptions

| Assumption | Value |
|---|---|
| Exams per month | 8 sessions at the scenario's concurrency |
| Exam length | 60 minutes |
| Proctoring | Camera + screen snapshots every 3–5 min (≈3.3 MB per learner-exam-hour, see [SCALABILITY_AND_LOAD_TEST_PLAN.md](SCALABILITY_AND_LOAD_TEST_PLAN.md)) |
| Evidence retention | 12 months (pending legal decision) |
| Answer-file uploads | Not included (depends on question design) |
| Page download | 5–10 MB per learner per exam (bundle + face-detection model) |
| Team | 2 deploying seats on Vercel |
| Staging | One small additional environment |

Evidence stored after 12 months: 100 learners ≈ 32 GB; 300 ≈ 95 GB; 500 ≈ 158 GB; 1,000 ≈ 317 GB.

## 2. Option A+ (recommended): Vercel Pro + Supabase Pro + Upstash Redis + Sentry

| Line item | Type | 100 | 300 | 500 | 1,000 | Basis |
|---|---|---:|---:|---:|---:|---|
| Vercel Pro platform + 1 extra seat | Fixed | $40 | $40 | $40 | $40 | $20/month incl. $20 usage credit; $20/seat |
| Vercel usage beyond credit (CPU, memory for SSE streams, invocations) | Usage | $0–20 | $10–50 | $20–100 | $50–200 | Active CPU $0.14/CPU-h and memory $0.0116/GB-h in bom1; **unmeasured — widest uncertainty** |
| Supabase Pro plan | Fixed | $25 | $25 | $25 | $25 | includes $10 compute credit |
| Supabase compute (net of credit) | Fixed | $5–50 (Small–Medium) | $50–100 (Medium–Large) | $100 (Large) | $200 (XL)+ | Small $15, Medium $60, Large $110, XL $210/month |
| Supabase PITR (7 days) — recommended | Fixed | $100 | $100 | $100 | $100 | daily backups (7-day) included without it |
| Supabase storage beyond 100 GB | Usage | $0 | $0 | ~$1 | ~$5 | $0.0213/GB |
| Supabase egress beyond 250 GB | Usage | $0 | $0 | $0–5 | $0–10 | $0.09/GB |
| Staging project compute | Fixed | ~$10 | ~$10 | ~$10 | ~$10 | Micro ≈ $10/month |
| Upstash Redis | Usage | $0–10 | $5–20 | $10–20 | $20–40 | $0.20/100K commands or fixed $10–20 plans |
| Sentry Team | Fixed | $29 | $29 | $29 | $29 | $26 annual / $29 monthly |
| Uptime monitoring (Better Stack free) | Fixed | $0 | $0 | $0 | $0 | free tier: 10 monitors |
| **Total (USD / month)** | | **$210–285** | **$270–375** | **$335–430** | **$480–660** | |
| **Total (INR / month)** | | **₹19,600–26,600** | **₹25,200–35,000** | **₹31,300–40,100** | **₹44,800–61,600** | |

Without PITR subtract $100 (₹9,335). Not priced (vendor not chosen): email provider, malware-scanning service, log drain beyond Vercel's built-in retention.

## 3. Option B: Hybrid on Google Cloud (Cloud Run backend + Cloud SQL PostgreSQL HA + Redis + GCS + Load Balancer + Cloud Armor; Vercel frontend kept)

| Line item | 100 | 300 | 500 | 1,000 | Basis (us-central1, lower bound) |
|---|---:|---:|---:|---:|---|
| Cloud SQL PostgreSQL Enterprise **HA** | ~$215 (2 vCPU/8 GB) | ~$215–225 | ~$420 (4/16) | ~$830 (8/32) | vCPU $0.0826/h HA, memory $0.014/GiB-h HA, SSD ~$0.17/GiB-month (HA storage rate not captured) |
| Cloud SQL backups | ~$5 | ~$5 | ~$10 | ~$15 | ~$0.08/GiB-month |
| Cloud Run (2 warm min instances + active) | ~$45 | ~$55 | ~$70 | ~$100–200 | idle CPU $0.0000025/vCPU-s, memory $0.0000025/GiB-s; active $0.000024/vCPU-s |
| Redis (Memorystore 1 GB Standard — **unconfirmed** — or Upstash) | ~$20–47 | ~$20–47 | ~$20–47 | ~$40–60 | Memorystore page unavailable; Upstash as alternative |
| External HTTPS load balancer | ~$20 | ~$20 | ~$22 | ~$25 | $0.025/h forwarding rule + $0.008/GiB |
| Cloud Armor (policy, rules, requests) | ~$12 | ~$13 | ~$15 | ~$20 | $5 policy + $1/rule + $0.75/1M requests |
| GCS storage + operations | ~$1 | ~$2 | ~$4 | ~$7 | $0.020/GB-month |
| Internet egress | ~$1–5 | ~$3–10 | ~$5–15 | ~$10–25 | $0.12/GiB to Asia |
| Logging, Secret Manager, Artifact Registry | ~$0–5 | ~$0–5 | ~$0–10 | ~$5–25 | 50 GiB logs free, then $0.50/GiB |
| Vercel Pro (frontend) | $40 | $40 | $40 | $40 | as above |
| Sentry | $29 | $29 | $29 | $29 | |
| **Total (USD / month)** | **~$390–425** | **~$400–450** | **~$635–685** | **~$1,120–1,280** | |
| **Total (INR / month)** | **~₹36,400–39,700** | **~₹37,300–42,000** | **~₹59,300–63,900** | **~₹1.05–1.19 lakh** | |

## 4. Option C: Full redesign (separate frontend + Docker backend services, dedicated realtime service, full staging copy, IaC)

Option B plus: a full staging copy of the GCP stack (≈ +40–60%), a separate realtime service, a separate worker service, CI runners and IaC state. **Estimate: ≈1.5–2× Option B** → **~$600–850/month at 100 learners (₹56k–79k)** and **~$1,700–2,550/month at 1,000 (₹1.6–2.4 lakh)**. Engineering effort dominates (see §5).

## 5. One-time costs (engineering effort, not salary-priced)

Phases as defined in [MIGRATION_ROADMAP.md](MIGRATION_ROADMAP.md).

| Work | Option A+ | Option B | Option C |
|---|---:|---:|---:|
| Phase 0 — reliability + critical security (incl. real-DB verification) | 10–15 days | 10–15 days | 10–15 days |
| Phase 1 — foundation: region move (Supabase → Mumbai) or GCP build-out, pooling, staging, CI, monitoring | 12–18 days | 20–30 days (Docker, Cloud Run, LB, Armor, secrets, Cloud SQL + data migration) | 25–35 days |
| Phase 2 — scalability: Redis, cron jobs, query work, uploads, scanner, email | 15–25 days | 15–25 days | 15–25 days |
| Separate HTTP API backend (rewrite of Server Actions and server-rendered pages) | — | — | 35–60 days |
| Phase 3 — load testing and fixes (25→500) | 10–15 days | 10–15 days | 15–20 days |
| Phase 4 — production readiness | 5–8 days | 6–10 days | 8–12 days |
| **Total** | **≈ 52–81 days** | **≈ 61–95 days** | **≈ 108–167 days** |

## 6. Pricing sources (all checked 2026-11-19)

| Vendor | Source |
|---|---|
| Vercel Pro plan & credit | https://vercel.com/docs/plans/pro-plan , https://vercel.com/pricing |
| Vercel usage rates (incl. Mumbai bom1) | https://vercel.com/docs/limits/fair-use-guidelines , https://vercel.com/docs/pricing/regional-pricing/bom1 |
| Vercel limits / Hobby terms / regions | https://vercel.com/docs/functions/limitations , https://vercel.com/legal/terms , https://vercel.com/docs/regions |
| Supabase pricing, compute, PITR, regions | https://supabase.com/pricing , https://supabase.com/docs/guides/platform/compute-and-disk , https://supabase.com/docs/guides/platform/manage-your-usage/point-in-time-recovery , https://supabase.com/docs/guides/platform/regions |
| Cloud Run | https://cloud.google.com/run/pricing |
| Cloud SQL | https://cloud.google.com/sql/pricing |
| Cloud Storage | https://cloud.google.com/storage/pricing |
| Network / load balancing | https://cloud.google.com/vpc/network-pricing |
| Cloud Armor | https://cloud.google.com/armor/pricing |
| Logging, Secret Manager, Artifact Registry | https://cloud.google.com/stackdriver/pricing , https://cloud.google.com/secret-manager/pricing , https://cloud.google.com/artifact-registry/pricing |
| Upstash Redis | https://upstash.com/pricing/redis |
| Redis Cloud | https://redis.io/pricing/ |
| Sentry | https://sentry.io/pricing/ |
| Better Stack | https://betterstack.com/pricing |
| USD→INR | https://www.rbi.org.in/Home.aspx (FBIL reference rate 19 Nov 2026: ₹93.3461) |

### Could not be confirmed
GCP `asia-south1` rates (Cloud SQL, GCS, egress, LB); Memorystore pricing (page returned 404); Cloud SQL HA storage rate; Vercel Pro included CDN requests (docs say 1M, pricing page 10M); Supabase pooler pool size per compute tier (only max clients published); Upstash Mumbai region availability.
