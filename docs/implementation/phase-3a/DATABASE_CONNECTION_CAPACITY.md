# Phase 3A — Database Connection Capacity

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** `max_connections` figures and pool behaviour are Cloud SQL for PostgreSQL and `pg.Pool` specifics, and the pg-boss pool is no longer part of the design. **Still applicable:** the per-instance pool budgeting method, to be re-derived for Cloud SQL for MySQL 8.4 and the chosen Prisma MySQL adapter. The results below are unchanged.

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified (repository or library source)
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

> This is a **capacity model, not a capacity claim.** No load test has been run. Whether 2 vCPU / 8 GB supports 100 simultaneous learners is **UNVERIFIED**.

## 1. Facts

| Fact | Value | Label |
|---|---|---|
| Cloud SQL PostgreSQL `max_connections` default, by memory | 0.6 GB → 25; 1.7 GB → 50; **3.75–<6 GB → 100**; 6–<7.5 GB → 200; **7.5–<15 GB → 400**; **15–<30 GB → 500**; **30–<60 GB → 600**; 60–<120 GB → 800; ≥120 GB → 1,000 | [DOC https://docs.cloud.google.com/sql/docs/postgres/flags] |
| Memory-based (machine-specific), adjustable with the `max_connections` flag (restart required) | Yes | [DOC flags] |
| Edition-specific default? | Not stated in the docs | [UNVERIFIED] |
| HA effect | The standby doesn't serve connections; failover (~60 s) **drops every connection** and clients reconnect to the same IP | [DOC https://docs.cloud.google.com/sql/docs/postgres/high-availability] |
| Managed connection pooling | GA, **Enterprise Plus only**, clients connect **directly or via the Auth Proxy**; the language connectors are **not** listed. Transaction mode forbids `LISTEN`, `SET`, `PREPARE`, session advisory locks | [DOC https://docs.cloud.google.com/sql/docs/postgres/managed-connection-pooling] |
| IAM login rate limit | 12,000 IAM logins/min per instance | [DOC https://docs.cloud.google.com/sql/docs/postgres/iam-authentication] |
| Prisma 7.10 pool control | With `@prisma/adapter-pg` the pool **is** a node-postgres `Pool`, configured with `max`, `idleTimeoutMillis`, `connectionTimeoutMillis` | [CODE] [TEST spike T2: `max=5` held at 5 connections under 40 concurrent queries] |
| Vercel instance ceiling | Fluid compute "scales automatically"; no per-project instance cap is documented; multiple invocations share one instance | [DOC https://vercel.com/docs/fluid-compute] — numeric ceiling [UNVERIFIED] |
| Vercel file descriptors | 1,024 per instance, shared by concurrent invocations | [DOC https://vercel.com/docs/functions/limitations] |
| Vercel pooling guidance | Module-scope pool, `attachDatabasePool`, idle timeout ≈5 s, min 1 | [DOC https://vercel.com/kb/guide/connection-pooling-with-functions] |
| `superuser_reserved_connections` | PostgreSQL default 3; Cloud SQL may reserve more internally | [ASSUMPTION] |

## 2. Budget components [REC]
| Component | Connections |
|---|---|
| Per Vercel instance (pool `max`) | **5** |
| Worker (pg-boss pool + task queries) | **10** |
| Operators / admin tools | 5 |
| Migrations (CI, only during deploys) | 2 |
| Reserved superuser | 3 [ASSUMPTION] |
| **Fixed overhead** | **20** |
| Safety rule | Peak total ≤ **70%** of `max_connections` |

## 3. Model

Peak possible = `instances × 5 + 20`. This is a worst case: idle connections close after 5 s.

| Vercel instances | Web connections | Total peak | 1 vCPU / 3.75 GB (100) | 2 vCPU / 8 GB (400) | 4 vCPU / 16 GB (500) |
|---:|---:|---:|---|---|---|
| 5 | 25 | 45 | 45% ✓ | 11% ✓ | 9% ✓ |
| 10 | 50 | 70 | 70% ⚠ at limit | 18% ✓ | 14% ✓ |
| 25 | 125 | 145 | **145% ✗ exhausted** | 36% ✓ | 29% ✓ |
| 50 | 250 | 270 | **270% ✗** | 68% ✓ (just under 70%) | 54% ✓ |

### Burst cases
| Case | Effect | Mitigation |
|---|---|---|
| Deployment overlap (old + new instances) | Up to 2× web connections for minutes | Rolling releases [DOC Vercel guide]; **no deploys during exams** |
| HA failover reconnect storm | All pools reconnect at once: e.g. 50 × 5 = 250 IAM logins | Within 12,000/min [DOC]; client retry with jitter |
| Cold-start burst at exam start | Many instances created together | Pool `min` 0–1; budget assumes max |

## 4. Is an external pooler needed?
- **At 100 learners: no** [REC]. Small per-instance pools plus 2 vCPU / 8 GB stay under 70% up to ≈50 instances.
- **Constraint:** the recommended connector path connects **directly to the instance**. An external PgBouncer (Cloud Run/GCE) would need its own reachable endpoint and authentication, which defeats the connector design. Cloud SQL managed pooling is Enterprise Plus and doesn't support language connectors. So, for this architecture, scaling means **raising `max_connections` (larger tier), lowering per-instance `max`, or reducing instance fan-out**. [REC]
- **pg-boss** works through transaction-mode pooling (polling) if a pooler is ever introduced [DOC pg-boss workers.md].

## 5. What must be measured (Phase 3B / load test)
1. Peak Vercel instance count during a 100-learner run, which decides between 1 and 2 vCPU.
2. Actual concurrent connections (`pg_stat_activity`) and their age.
3. Connection set-up latency through the connector (TLS + IAM login).
4. DB CPU and memory per active connection under the exam workload.

**Recommendation:** start at **2 vCPU / 8 GB HA** (`max_connections` 400), pool `max=5`, idle 5 s, and alert at 70%. Revisit after the load test. [REC]

## 6. MySQL 8.4 pool (addendum, 2026-12-09)

The sections above describe the PostgreSQL `pg.Pool`. For MySQL the application uses
`@prisma/adapter-mariadb` with the `mariadb` 3.4.5 pool, configured in `src/server/db-mysql-config.ts`
and documented in [TRANSACTIONS_AND_ISOLATION.md](../mysql/TRANSACTIONS_AND_ISOLATION.md), "Central
configuration". Verified on a disposable MySQL 8.4.13 server (Task 3.3F, `tests/integration-mysql/`). [TEST]

| Setting | Value | Effect on connections |
|---|---|---|
| `connectionLimit` | `DB_POOL_MAX`: 5 per web instance, 10 for the worker | Per-process ceiling, as in §2 |
| `minimumIdle` | **1** | Every process keeps **at least one MySQL connection open, even when idle**. 0 is not an option: with `mariadb` 3.4.5 such a pool never opens a connection at all [TEST] |
| `idleTimeout` | 5 s | Closes idle connections **above** `minimumIdle` only. The §3 note "idle connections close after 5 s" holds for MySQL only down to one connection per process |
| `initSql` | READ COMMITTED + UTC | Runs on each new connection and after a reset; no extra connections |

**What changes in the budget** [REC]:
- **A floor, not just a peak.** Steady-state minimum = (running web instances) + (worker processes),
  one connection each, for as long as each process is alive. A warm but idle instance still holds its
  connection until the platform shuts the instance down.
- **The worst-case peak formula is unchanged.** It already counts each instance at its full
  `DB_POOL_MAX`: `web instances × 5 + worker 10 + operators 5 + migrations 2 + reserved`. The
  one-connection floor sits inside each process's ceiling.
- **Startup adds one short-lived connection.** With `DB_PROVIDER=mysql`, the startup session check
  (`src/server/db-session-check.ts`) opens one extra connection per process at start, then closes it.
  This matters only when many instances start together (cold-start burst, deploy overlap, failover
  reconnect).
- **Cloud SQL for MySQL `max_connections`** defaults and limits differ from the PostgreSQL figures in
  §1 and are **[UNVERIFIED]**. Re-derive §3's percentages from the Cloud SQL for MySQL 8.4
  documentation for the chosen tier before relying on them.
- **Measure** in the load test with `SHOW GLOBAL STATUS LIKE 'Threads_connected'` (or
  `performance_schema.threads`) instead of `pg_stat_activity`, at both idle and peak.

## 7. Burst handling (WP6, 2026-12-28)

Measured on MySQL 8.4 (21 December 2026): 80 simultaneous starts gave 72 successes and 100 gave 80; bursts of 80 and 100 submits also failed. Every failure was Prisma `P2028` ("Unable to start a transaction in the given time"): each start or submit holds one of the process's 5 pooled connections, and Prisma gave up after its default 2 s wait.

Changes:
- **Wait longer for a connection.** Interactive transactions now default to `maxWait` = `DB_TX_MAX_WAIT_MS` (10 s, the pool's own acquire timeout) and `timeout` = `DB_TX_TIMEOUT_MS` (10 s) instead of Prisma's 2 s and 5 s (`src/server/db.ts`). A start holds its connection for roughly 0.1 s, so 5 connections drain about 50 starts per second: a queue of 200 clears in about 4 s, well inside 10 s.
- **"Busy" is a distinct, retryable answer.** `P2028` and `P2024` (`src/server/db-busy.ts`) become a plain "very busy, try again" message. Server actions return `retryable: true`; the exam's own routes (autosave, submit) answer **503** with `Retry-After: 2`, which the exam screen already retries with backoff (4 submit tries).
- **Start retries automatically.** The Start button repeats a busy start up to 4 times (2 s, 4 s and 8 s, jittered 0.5–1.5×) and shows "Retrying automatically…". Starting is idempotent: a repeated start resumes the attempt created by the first.
- The start and submit transactions were reviewed and already keep content loading (`buildView`) and the exam-opening status move outside the start transaction. The remaining reads happen after the candidate row lock on purpose, so the transaction sees committed state. Moving them out would weaken the one-attempt-per-learner guarantee, so they were left in place.

Sizing rule for production: `(web instances × DB_POOL_MAX) + (worker instances × worker DB_POOL_MAX) + migrate + admin headroom (≥ 10) < Cloud SQL max_connections`. Example: 4 web instances × 10 + worker 10 + 10 headroom = 60 connections.

Proof still pending:
- the 80, 100 and new **200**-learner cases in `tests/integration/exam-start-concurrency.test.ts` and `submission-reliability.test.ts` (MySQL 8.4);
- the k6 test at 200 on cloud staging with several web instances (needs WP5).

