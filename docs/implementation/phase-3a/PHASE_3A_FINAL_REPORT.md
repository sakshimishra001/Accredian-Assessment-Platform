# Phase 3A — Technical Feasibility Validation: Final Report

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** the adapter-pg, pg-boss and Redis Streams results were obtained on PostgreSQL or against a mock and do not apply to the approved MySQL / jobs-table / pub/sub design. **Still applicable:** the Node.js 24.x recommendation (adopted as ADR-009), the Vercel OIDC → WIF → connector token analysis (to be re-validated on MySQL, ADR-010) and the environment blockers. The results below are unchanged.

| | |
|---|---|
| **Date** | 2026-11-23 |
| **Branch** | `arch/production-architecture` (local, no upstream). `main` = `origin/main` = `eedafa7`, untouched |
| **Mode** | Local only. No commit, push, merge, PR or deployment. No cloud resources. No production database access. `.env` not loaded |

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

**Documents in this phase:**
- [Node & dependencies](NODE_AND_DEPENDENCY_COMPATIBILITY.md)
- [Vercel → Cloud SQL auth](VERCEL_CLOUD_SQL_AUTH_SPIKE.md)
- [Upstash](UPSTASH_REDIS_FEASIBILITY.md)
- [Connection capacity](DATABASE_CONNECTION_CAPACITY.md)
- [pg-boss & Prisma](PGBOSS_PRISMA_COMPATIBILITY.md)
- [Environment security](ENVIRONMENT_SECURITY_REVIEW.md)
- [Cost & capacity](REVISED_COST_AND_CAPACITY_MODEL.md)
- [Spike sources](spikes/README.md)

## 1. Pre-flight state (recorded)
- **Branch:** `arch/production-architecture`, HEAD `eedafa79ddc442b60c8186dae22b2cb8a122d2e4`, 0 commits beyond `main`, no upstream.
- **Uncommitted work from earlier phases:** 8 modified tracked files and 54 untracked files (listed in the Phase 1 audit). All preserved; the Phase 1 backup is intact.
- **Prior documents:** the Phase 2 documents (11) are present.

## 2. What was actually tested [TEST]
All tests ran on Node 24.13.0 against a **throwaway local PostgreSQL 17.5**, in an isolated folder.

| Test | Result |
|---|---|
| Prisma 7.10 + `@prisma/adapter-pg` over a `pg.Pool` whose sockets come from a connector-style `stream` factory | Pass |
| Pool `max=5` caps connections under 40 concurrent queries | Pass |
| pg-boss `send(..., { db: fromPrisma(tx) })` commits with the business row | Pass |
| …and rolls back with it | Pass |
| De-duplication requires a queue policy (`exclusive` + `singletonKey`) | Fail on a standard queue; pass with the policy |
| Retry after failure | Pass |
| `localConcurrency` bound | Pass |
| Schema auto-creation | Pass |
| Abandoned job returned to `retry` by supervision | Observed with a short supervise interval; not observed within 40 s at defaults |

The existing project baseline on Node 24.13: typecheck, 686/686 unit tests and lint (Phase 1).

## 3. What was only researched [DOC][CODE]
- **Vercel:**
  - OIDC token delivery, issuer, audience and subject; the official GCP WIF guide.
  - Node versions available: 26 (default), 24, 22; Node 20 deprecated 2026-10-01.
  - `engines` overrides the project setting.
  - Static IPs are not private networking ($100/month); Secure Compute is Enterprise-only, with GCP via VPN.
  - Function limits; database pooling guidance.
- **Cloud SQL:** IAM DB auth; connector options (`pg`, `authType: 'IAM'`, custom `auth`); `max_connections` table; HA behaviour; managed pooling is Enterprise Plus and not usable via connectors; Mumbai prices.
- **Connector library source** (1.13.0): accepts any `AuthClient`; schedules background certificate refresh; socket with a no-op `connect()`.
- **@vercel/oidc source:** the token is read from the request context, falling back to environment variables.
- **Upstash:** stream commands over REST (no blocking reads); pricing; eviction toggle; `@upstash/ratelimit` timeout/error behaviour (source).
- **Graphile Worker** comparison.

## 4. What was mocked [MOCK]
- **Redis Streams fan-out design** (8/8): broadcast through independent cursors; why consumer groups are wrong; reconnect replay; instance restart; trim → resync; Redis down → polling; memory full → write rejected; no polling without clients.
- **Connector + `ExternalAccountClient` wiring:** the WIF subject-token supplier is invoked by the connector. No network calls, no tokens.

## 5. What remains unverified [UNVERIFIED]
1. **End-to-end Vercel OIDC → WIF → connector → IAM DB login → Prisma** against real GCP. **NOT TESTED.**
2. Behaviour of the connector's background refresh with request-scoped Vercel tokens over more than 2 h.
3. Connection set-up latency `bom1` → asia-south1; Cloud SQL Admin API calls per cold start.
4. Upstash streams and latency against a real database; whether holding pub/sub is billed (not used).
5. PostgreSQL **16** specifically (tests used 17.5).
6. Node **22** and **26** (only 24 tested); which Node version production currently runs.
7. Peak Vercel instance count; DB size adequacy for 100 learners (no load test).
8. Vercel Static IPs availability in `bom1`.
9. Vercel environment scoping (whether Preview has production secrets).

## 6. Exact blockers
| # | Blocker | Blocks | Owner |
|---|---|---|---|
| B-1 | No non-production GCP project / billing / approval to create staging resources | End-to-end auth spike, Cloud SQL staging | Project owner |
| B-2 | `gcloud` and Terraform not installed (approval needed to install; user-level installs) | Provisioning staging | Project owner / engineer |
| B-3 | Vercel team slug and OIDC issuer mode; access for `vercel link` + `vercel env pull` (Development only) | Local OIDC token for the spike | Project owner |
| B-4 | Local `.env` points at the live database; live password exposure | Any DB-touching local work | Project owner |
| B-5 | Staging Upstash database (free tier is enough) | Real stream tests | Project owner |
| B-6 | Staging data source decision | Migration rehearsal | Data owner |
| B-7 | (Later) approval for a staging-only Vercel deployment | Testing the request-context token path, the load test | Project owner |

## 7. Recommended architecture after validation [REC]
The Phase 2 architecture stands, with these adjustments:

| Area | Phase 2 | After 3A |
|---|---|---|
| Node | "Node ≥ 22" | **Pin Node 24.x** (`engines: "24.x"`, Vercel setting, `node:24` worker image). The current `>=20.9` is already wrong for the dependency set and floats to Node 26 on Vercel |
| Vercel → Cloud SQL | Connector + IAM + WIF | **Unchanged, plus mitigations:** (a) a subject-token supplier backed by the **latest token seen on any request**; (b) explicit handling of connector refresh errors; (c) a staging soak of more than 2 h. **Fallback A (Static IPs + password + TLS)** pre-approved as plan B |
| Event fan-out | Streams + per-instance polling | **Confirmed design detail:** independent cursors, **no consumer groups**, Redis IDs as SSE IDs, `MAXLEN ~ 1000`, `Last-Event-ID` replay with PostgreSQL resync |
| Queue | pg-boss | **Confirmed by test.** Must set the queue `policy` for de-duplication, explicit retry/backoff/expiry/dead-letter settings, and a tuned `superviseIntervalSeconds` |
| Pooling | Pool 5/instance; 2 vCPU/8 GB | **Confirmed model.** No external pooler at 100 learners; managed pooling isn't usable with connectors, so scale by tier, smaller pools and fewer instances |
| Environment | — | Guard `db:deploy`; rotate the live password; template for local and staging env |

## 8. Changes required to Phase 2 decisions
| Phase 2 item | Change |
|---|---|
| AD-17 (Node ≥ 22) | → **Node 24.x pinned** |
| AD-5 (connector + WIF) | + token-supplier and refresh-error mitigations; staging soak required before approval |
| AD-9 (event fan-out) | + "no consumer groups; independent cursors" made explicit |
| AD-11 (pg-boss) | + required queue policies and supervision tuning |
| Pooling (networking doc §2.4) | + note: external or managed poolers are not compatible with the connector path |

## 9. Staging prerequisites for Phase 3B
1. Approvals B-1, B-3, B-5 (and B-6 for any data load).
2. User-level installs of `gcloud` and Terraform (B-2), authenticated **only** to the non-production project.
3. Local `.env` replaced with placeholders (template in [ENVIRONMENT_SECURITY_REVIEW.md](ENVIRONMENT_SECURITY_REVIEW.md) §6) and the live password rotated (B-4).
4. Local PostgreSQL route for integration tests (WSL + Docker, a native install, or the embedded approach used here, if approved for regular use).
5. Decision on pinning Node 24.x (a code change).

## 10. Estimated effort for Phase 3B [ASSUMPTION]
| Work | Engineer-days |
|---|---|
| Staging GCP project setup via Terraform (Cloud SQL zonal, SA, WIF, IAM DB users) | 2–3 |
| End-to-end auth spike (local OIDC token) + 3 h soak + mitigation prototype | 2–3 |
| Static IPs fallback evaluation (only if needed) | 1 |
| `db.ts` / `env.ts` / credentials behind a flag + tests | 2–3 |
| Upstash staging stream tests + latency | 1–2 |
| Staging migration rehearsal (synthetic data) + verification script | 2–3 |
| **Total** | **≈ 9–14** (+1 if the fallback is needed) |

## 11. Final checks
| Check | Result |
|---|---|
| Documents reviewed; cross-references resolved | Yes (all links point to existing files) |
| Secrets in documents | None (searched for connection strings, tokens, keys) |
| Production database accessed | **No** |
| Cloud resources created | **No** |
| Source code or dependency files changed | **No** (only new files under `docs/implementation/phase-3a/`) |
| Commits / pushes / merges / deployments | **None** |
| Local experiments | Isolated job temp folder; throwaway PostgreSQL stopped, no process or port left |

## 12. Git status at completion
Recorded in the terminal summary for this phase. It is the same 8 modified and untracked set as before, plus the new folder `docs/implementation/phase-3a/`.
