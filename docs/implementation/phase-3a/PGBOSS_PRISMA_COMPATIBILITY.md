# Phase 3A — pg-boss and Prisma Compatibility

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** pg-boss is PostgreSQL-only and was not adopted (ADR-007); these results were obtained on a throwaway PostgreSQL 17.5. **Still applicable:** nothing for the approved queue design beyond general lessons on transactional enqueue testing. The results below are unchanged.

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified (repository or library source)
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

## Test environment (isolated; nothing added to the application)
| Item | Value |
|---|---|
| Location | Job temp folder `spike3a/` (outside the repository); scripts copied to `docs/implementation/phase-3a/spikes/` |
| Database | **Throwaway local PostgreSQL 17.5** (`embedded-postgres`), port 55432, random credentials, data deleted on stop. The target is PostgreSQL 16; PG16 itself was not tested [UNVERIFIED] |
| Runtime | Node v24.13.0 |
| Libraries | pg-boss 12.39.0, prisma / @prisma/client / @prisma/adapter-pg 7.10.0 (`prisma-client` generator), pg 8.23.1 |
| Production / Supabase | **Not contacted** |

## Results

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Current version | 12.39.0 (2026-11-21) | [DOC registry.npmjs.org] |
| 2 | Node support | `engines >=22.12.0` | [CODE package.json] |
| 3 | PostgreSQL support | ≥13 documented | [DOC README]; ran on PG 17.5 [TEST] |
| 4 | Prisma 7 compatibility | `fromPrisma(tx)` exported (`dist/adapters/prisma.js`); it runs pg-boss SQL through `tx.$queryRawUnsafe` | [CODE] |
| 5 | **Enqueue in the same transaction** | **PASS.** Item row + job committed together (jobs 0→1, items 1) | [TEST] `spike-db.mts` T3 |
| 5b | Rollback | **PASS.** Thrown error rolled back both (jobs unchanged, items 0) | [TEST] T4 |
| 6 | Officially supported? | Yes: docs/api/adapters.md "Requires Prisma v7+ with @prisma/adapter-pg"; per-call `db` option only, not as the constructor `db` while `migrate`/`supervise` is on | [DOC] + [CODE] source comment |
| 7 | Duplicate jobs | `singletonKey` alone on a **standard** queue did **not** de-duplicate (T5 FAIL). With queue `policy: "exclusive"` the same key returned `null` and a different key was accepted (T5b **PASS**). **Design must set the queue policy** (`short`, `singleton`, `stately`, `exclusive`) | [TEST] T5, T5b; [CODE] `types.d.ts:852-870` |
| 8 | Retries and backoff | **PASS.** First run threw, retried and completed (`retry_count=1`) with `retryLimit:2, retryDelay:1`. Defaults are weak (2 retries, no backoff), so set them per queue; `retryBackoff`, `retryDelayMax` are available | [TEST] T6; [CODE] `types.d.ts:631-673` |
| 9 | Failed-job monitoring | `deadLetter` queue option, `error`/`warning` events, job states in `pgboss.job` | [CODE] `types.d.ts:701`; [DOC] |
| 10 | Worker restart / abandoned job | A fetched job that was never completed was **returned to `retry` state** by supervision (`superviseIntervalSeconds: 1`, `expireInSeconds: 2`). Default supervision intervals were slower: not observed within 40 s in T8. The script's stricter `retry_count ≥ 1` check did not pass, because the count increments only on the next fetch | [TEST] T8 (FAIL at defaults), T8b (state=`retry` observed) |
| 11 | Worker concurrency | **PASS.** `localConcurrency: 2` → max 2 handlers active while 8 jobs completed | [TEST] T7 |
| 12 | Schema ownership / migrations | **PASS.** `start()` created schema `pgboss` automatically. For production: install once with the owner role (CLI or a controlled `start`), then run `migrate: false` in the web app | [TEST] T9; [DOC docs/api/constructor.md] |
| — | Prisma over a connector-style pool | **PASS** (see auth spike) | [TEST] T1, T2 |

## Graphile Worker comparison (research only; not tested)
| Point | Graphile Worker 0.18.0 | Effect |
|---|---|---|
| Transactional enqueue from Prisma | Via SQL `graphile_worker.add_job()` + `$executeRaw`. Possible, not documented for Prisma. `add_job` needs database-owner privileges or a SECURITY DEFINER wrapper | More custom code and privileges |
| Pickup | LISTEN/NOTIFY always on, cannot be disabled | Needs a direct or session connection |
| Maturity | Pre-1.0, breaking changes in 0.18 (ESM-only) | Upgrade risk |
| Strengths | Fast; good retry defaults; built-in SIGTERM handling | — |

Sources: worker.graphile.org/docs, github.com/graphile/worker, registry.npmjs.org (2026-11-23) [DOC].

## Recommendation [REC]
Keep **pg-boss 12.x** (Phase 2 AD-11 confirmed by test). Required configuration:
- Per-queue `policy` for anything that must not duplicate, e.g. `exclusive` with `singletonKey = attemptId`.
- Explicit `retryLimit`, `retryBackoff`, `retryDelayMax`, `expireInSeconds` and `deadLetter` per queue.
- `superviseIntervalSeconds` tuned (e.g. 10–30 s) so abandoned jobs recover promptly.
- Web app: `send` only, via `fromPrisma(tx)`, with `supervise/migrate/schedule: false`.
- Worker owns consumption, schedules and maintenance; SIGTERM → `stop({ timeout: 8000 })`.
- Every task idempotent (at-least-once delivery).
