# Phase 3B.1 — Cloud SQL Connector and Prisma Results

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

**Live results: NONE.** Tests D and E were **NOT TESTED** ([BLOCKED] by the prerequisite gate). This document records the evidence carried over from Phase 3A and the exact live tests prepared for when the gate opens.

## Evidence carried over (not live)
| Item | Evidence | Label |
|---|---|---|
| Connector accepts an `ExternalAccountClient` (WIF) through `auth` | Library source `sqladmin-fetcher.js:65-96`; wiring test invoked the supplier | [CODE] [MOCK] |
| Connector socket pattern (pre-dialled TLS socket, no-op `connect()`) | `socket.js:114-118` | [CODE] |
| Prisma 7.10 + `PrismaPg(pg.Pool)` with that socket pattern | Queries succeeded against local PostgreSQL 17.5 | [LOCAL] |
| Pool `max` caps connections | 5 connections under 40 concurrent queries | [LOCAL] |
| Background certificate refresh calls the token supplier on a timer, including after `close()` | Library source + Phase 3A wiring test | [CODE] [MOCK] |

## Live tests prepared (to run once the gate opens)
| Test | Procedure | Pass criterion | Status |
|---|---|---|---|
| D1 Initialisation | `new Connector({ auth })` with the WIF client | No error | NOT TESTED |
| D2 Authentication | `getOptions({ authType: IAM, ipType: PUBLIC })` | Options returned (ephemeral certificate issued) | NOT TESTED |
| D3 Socket + connection | `pg.Pool(opts)` → `SELECT current_user` | `sa-web-stg@<P>.iam` | NOT TESTED |
| D4 Certificate refresh | Run for more than 1 h (the certificate lifetime [ASSUMPTION: 1 h]), count supplier calls in `soak-log.jsonl` | At least one background refresh succeeds | NOT TESTED |
| D5 Refresh failure | Create the `FAULT` file during a refresh window | Existing connections continue; new connections fail cleanly; no crash; **unhandled rejections counted** | NOT TESTED |
| D6 Recovery | Remove `FAULT` (and/or pull a fresh token) | New connections succeed within one refresh cycle | NOT TESTED |
| E1 Prisma query | `PrismaPg(pool)` → `$queryRaw` | Success | NOT TESTED |
| E2 Pool limit | `max=3`, 20 concurrent queries, check `pg_stat_activity` | ≤ 3 connections from `sa-web-stg` | NOT TESTED |
| E3 Cleanup | `$disconnect`, `pool.end`, `connector.close` | No connections remain; process exits | NOT TESTED |
| C-neg Password path | `psql` to the public IP without the connector | Refused | NOT TESTED |

Runner: [spikes/auth-soak.mjs](spikes/auth-soak.mjs) (prepared, **not executed**). It requires a minimal Prisma schema generated in the temporary folder: the Phase 3A `schema.prisma` with a `heartbeat` model, or raw queries only.

**No application migration and no application database configuration change** are part of these tests.
