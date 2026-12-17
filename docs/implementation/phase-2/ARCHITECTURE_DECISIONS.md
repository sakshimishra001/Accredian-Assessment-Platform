# Phase 2 — Architecture Decisions

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** AD-2 and AD-3 (PostgreSQL retained, Cloud SQL for PostgreSQL 16) → ADR-001; AD-9 (Redis Streams) → ADR-005 (pub/sub); AD-11 (pg-boss) → ADR-007 (application-owned jobs table); AD-17 (Node ≥ 22) → ADR-009 (Node.js 24.x). AD-12 (Cloud Run worker pool) is an open question under ADR-008. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the remaining entries (region, connector + IAM + WIF, Static IPs fallback, GCS layout, retention, CI) as proposals to be reviewed against the approved design. 'Confirmed' in this document reflects the Phase 2 brief, not the current approval. The original text below is unchanged and kept as the record of this phase.

Status values: **Confirmed** (decided by the project owner in the Phase 2 brief) · **Recommended** (this design; needs engineering approval) · **Pending** (needs a decision).

| Id | Decision | Status | Rationale / evidence |
|---|---|---|---|
| AD-1 | Next.js application stays on Vercel; functions pinned to `bom1` | Confirmed + Recommended (region) | No backend rewrite; `bom1` exists, default region is `iad1` [DOC https://vercel.com/docs/functions/configuring-functions/region] |
| AD-2 | PostgreSQL engine retained; no MySQL | Confirmed | Code depends on PostgreSQL features ([CODE] `prisma/schema.prisma:663,798`, four PostgreSQL-only raw SQL statements). Supersedes the MySQL notes in `docs/ARCHITECTURE_DESIGN.md` rev 2 and ADR-001 |
| AD-3 | Cloud SQL for PostgreSQL 16, **Enterprise** edition, **regional HA**, asia-south1 | Confirmed (Cloud SQL, Mumbai, HA) + Recommended (Enterprise, PG16) | Enterprise must be set explicitly (PG16+ defaults to Enterprise Plus [DOC editions-intro]) |
| AD-4 | Starting size **2 vCPU / 8 GB** for 100 learners (1 vCPU/3.75 GB as the minimum viable) | Recommended, **validate by load test** | Connection budget (400 vs 100) [DOC flags] |
| AD-5 | Vercel → Cloud SQL via **Cloud SQL Node.js connector + IAM DB auth + WIF**, public IP with no authorised networks, connector enforcement | Recommended, **spike S-1** | Identity-based, no keys, no open ranges; WIF use with the connector is undocumented |
| AD-6 | Fallback: **Vercel Static IPs + authorised networks + TLS + password** | Recommended fallback | $100/month per project; shared egress, not private networking [DOC static-ips] |
| AD-7 | Not now: Vercel Secure Compute; Cloud Run data-access layer; Memorystore | Recommended | Enterprise-only and VPN for GCP [DOC secure-compute]; rewrite risk; Vercel can't reach private Memorystore |
| AD-8 | **Upstash Redis**, AWS ap-south-1, REST client, two databases (`rt` eviction off, `cache` eviction on) | Confirmed (Upstash) + Recommended (layout) | Eviction is a per-database toggle only [DOC eviction] |
| AD-9 | Event fan-out via **Redis Streams + per-instance short polling**, PostgreSQL replay on reconnect; not REST pub/sub | Recommended | REST has no blocking reads; pub/sub billing undocumented; no history |
| AD-10 | Exam-content cache holds only the learner-facing projection, versioned key, DB fallback | Recommended | Never cache correctness data |
| AD-11 | Queue: **pg-boss 12.x** (not Graphile Worker) | Recommended | Documented `fromPrisma(tx)` for Prisma 7 + adapter-pg; works with or without a pooler. Reverses the earlier preference for graphile-worker |
| AD-12 | Worker on **Cloud Run worker pool**, same repository image | Recommended | GA, no ingress, cheaper than an always-on service [DOC run pricing] |
| AD-13 | Request-time deadline enforcement stays; the worker only takes over sweeps, delivery and scheduled work | Recommended | Avoids duplicate logic; correctness doesn't depend on the worker |
| AD-14 | GCS: two private buckets (files, evidence), new prefix-first key layout for new objects; evidence keeps the server-side upload path | Recommended | Snapshots ≤1 MB fit the 4.5 MB limit; lifecycle needs prefixes |
| AD-15 | Answers and materials use signed direct upload + worker finalisation | Recommended | Removes the 4.5 MB limit problem ([CODE] 50 MB / 25 MB limits) |
| AD-16 | Evidence retention **12 months**, DB-first deletion by the worker; lifecycle at 395 days as a backstop | Confirmed (12 months) + Recommended (mechanism) | Rows use `onDelete: Restrict` |
| AD-17 | Node.js ≥ 22 for web and worker | Recommended (required by pg-boss) | `package.json` currently declares `>=20.9` |
| AD-18 | GitHub Actions + WIF for worker builds and deploys | Recommended | No new CI vendor |

## Pending decisions

| Id | Question | Needed by |
|---|---|---|
| D-1 | Approve the Phase 2 design (this folder) | Phase 3 start |
| D-2 | Non-production GCP project, billing account, and approval to create **staging** resources | Phase 3 |
| D-3 | Staging data source: synthetic seed vs an approved, anonymised production copy | Phase 3 migration rehearsal |
| D-4 | Vercel team slug / OIDC issuer mode (team recommended) and Node 22/24 runtime | Phase 3 spike S-1 |
| D-5 | Final DB size after the load test (AD-4) | Before production cut-over |
| D-6 | RPO/RTO targets; cross-region backup copies (yes/no) | Phase 7 |
| D-7 | Email provider | Phase 5 |
| D-8 | Malware scanning engine (ClamAV container vs cloud API) | Phase 4/5 |
| D-9 | Retention of learner attachments; soft-delete setting for evidence | Phase 4 |
| D-10 | Audit-record retention period (legal) | Phase 7 |
| D-11 | Vercel log drain destination and retention (≥180 days, CERT-In) | Phase 7 |
| D-12 | Cache validated sessions in Redis (with revocation design) or not | Phase 6 |
| D-13 | Approval for a staging-only Vercel deployment to run load tests | Phase 8 |
