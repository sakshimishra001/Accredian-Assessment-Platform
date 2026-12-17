# Phase 3A spike sources (for reproducibility)

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** these spike sources target PostgreSQL (`embedded-postgres`, `@prisma/adapter-pg`, pg-boss) and are kept for reproducibility only. **Still applicable:** the connector-wiring approach as a reference for the MySQL driver spike. The results below are unchanged.

These files were run from an isolated temp folder outside the repository. They are **not** part of the application, they contain **no credentials**, and they never touched production or Supabase.

| File | What | Result |
|---|---|---|
| `pg-start.mjs` | Starts a throwaway local PostgreSQL 17.5 (`embedded-postgres`), random credentials written to a local file that was not copied here | — |
| `schema.prisma`, `prisma.config.ts` | Minimal Prisma 7.10 schema (one `Item` model, `prisma-client` generator) | — |
| `spike-db.mts` | T1–T9: PrismaPg over a connector-style `pg.Pool`, pool cap, pg-boss transactional enqueue / rollback / de-dup / retry / concurrency / expiry / schema | `spike-db-results.json`: 7/9 pass (T5, T8 configuration) |
| `spike-db2.mts` | T5b (exclusive policy de-dup), T8b (supervised expiry) | `spike-db2-results.json`: T5b pass; T8b job observed back in `retry` (strict check failed, see report) |
| `stream-fanout.test.mjs` | **Mocked** Redis-Streams fan-out design (8 scenarios) | 8/8 pass (mocked) |
| `connector-wiring.test.mjs` | **Mocked** Cloud SQL connector + `ExternalAccountClient` wiring (no network) | Supplier invoked (pass); exposed a background refresh after `close()` |

**To reproduce:**
1. `npm i pg-boss@12 pg prisma@7.10.0 @prisma/client@7.10.0 @prisma/adapter-pg@7.10.0 @google-cloud/cloud-sql-connector google-auth-library tsx embedded-postgres` in an empty folder.
2. `npx prisma generate`.
3. `node pg-start.mjs` (adjust its import path), then `npx tsx spike-db.mts`.
4. Run `node --test *.test.mjs`.
