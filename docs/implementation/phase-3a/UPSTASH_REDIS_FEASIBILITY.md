# Phase 3A — Upstash Redis Feasibility

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** the Redis Streams fan-out design was demonstrated only against an in-memory mock and is now the documented fallback, not the approved direction (pub/sub, ADR-005). **Still applicable:** the Upstash command-limit facts and the reconnect/replay reasoning, as input to the pub/sub spike. The results below are unchanged.

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified (repository or library source)
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

No Upstash account was used. No local Redis-compatible server was available, so the fan-out design was demonstrated against an **in-memory mock** of Redis stream semantics (`spikes/stream-fanout.test.mjs`, 8/8 passed [MOCK]).

## 1. Current code (what Redis would replace) [CODE]
| Concern | Today | Producers | Consumers |
|---|---|---|---|
| Live monitoring events | In-memory `monitoringBus` (`src/server/realtime/bus.ts:33`, singleton on `globalThis` `:77-78`). Events are published only after commit (`src/server/realtime/publish.ts`), and carry only IDs (`type, assessmentId, attemptId, at, evidenceId/notificationId/eventId`) | `emitMonitoringEvent` calls: ATTEMPT_TERMINATED ×3, ATTEMPT_LOCKED ×2; once each for STARTED, RESUMED, SUBMITTED, AUTO_SUBMITTED, PAUSED, TIME_EXTENDED, PROCTORING_VIOLATION, PROCTORING_EVIDENCE_AVAILABLE, PROCTOR_NOTIFICATION; plus LEARNER_ONLINE/OFFLINE from presence | SSE `src/app/api/proctor/assessments/[id]/stream/route.ts` (≤200 subscribers per assessment per instance, `bus.ts:21`) |
| Learner notifications | In-memory `learnerNotificationBus` | PROCTOR_NOTIFICATION | SSE `src/app/api/attempts/[attemptId]/notifications/stream/route.ts` |
| Presence | In-memory store + sweeper (`src/server/realtime/presence.ts:66,93`); used by `src/server/services/presence.ts:46,55` | Heartbeat route every 20 s (`src/lib/proctoring/presence.ts:7`) | Proctor monitoring (`proctor-monitoring.ts`) |
| Rate limiting | `MemoryRateLimitStore` (`src/server/security/rate-limit.ts:29`), `login-throttle.ts:20-24` | Login actions | — |
| Cache | None | — | — |

## 2. Questions answered

| # | Question | Answer | Label |
|---|---|---|---|
| 1 | Does Upstash REST support the required stream commands? | Yes: `XADD` with `trim: { type: 'MAXLEN' \| 'MINID', … }`, `XRANGE key start end [count]`, `XREVRANGE`, `XLEN`, `XTRIM`, plus consumer-group commands. **Blocking** `XREAD BLOCK` / `XREADGROUP BLOCK` are not available over REST | [DOC https://upstash.com/docs/redis/features/restapi ; SDK docs bundled in `@upstash/redis` 1.41.0 `docs/commands/stream/*.mdx`] |
| 2 | Can it support 1 s polling? | Yes, as non-blocking `XRANGE` calls. Upstash limits are 10K commands/s on pay-as-you-go and fixed plans below 100 GB, and 50 instances × 2 topics = 100 commands/s, far below that | [DOC pricing] + calculation |
| 3 | How does every instance receive every event? | Each instance keeps its **own in-memory cursor** per topic and reads the stream with `XRANGE` from that cursor. Streams are append-only logs, so any number of independent readers see every entry | [MOCK] test 1 |
| 4 | Consumer groups? | **No.** A group distributes each entry to **one** consumer. Instances sharing a group would each miss events. A group per instance would work but adds pending-entry bookkeeping and cleanup of dead consumers for no benefit | [MOCK] test 2 |
| 5 | Per-instance cursors | On first subscriber for a topic: cursor = last stream ID (`XREVRANGE key + - COUNT 1`). Each poll: `XRANGE key <cursor> + COUNT 200`, drop the entry equal to the cursor, advance. Poll **only while the instance has SSE clients for that topic** | [MOCK] tests 1, 8 |
| 6 | Trimming | `XADD … MAXLEN ~ 1000` per topic (≈15–30 min of events at exam rates) or `MINID ~ <now − 30 min>`. Topic = one stream per assessment (monitoring) + one per assessment for learner notifications (filtered by `attemptId` server-side) | [REC] [MOCK] test 5 |
| 7 | Event IDs | Use **Redis-generated** stream IDs (`*`; monotonic per stream) as the SSE `id:`. The entry carries the PostgreSQL row ID (e.g. proctoring event ID, notification ID) for idempotent client handling | [REC] |
| 8 | Reconnect and replay | The browser sends `Last-Event-ID` (EventSource does this automatically). If it is ≥ the stream's first ID → `XRANGE` from it; otherwise (trimmed or unknown) → send `resync`, and the client re-reads state from PostgreSQL (existing `router.refresh()` / notification fetch) | [MOCK] tests 3, 5 |
| 9 | Duplicates | Clients ignore IDs ≤ the last seen ID (replay overlap, reconnect races) | [MOCK] test 3 |
| 10 | Instance restart | The cursor is lost; it is re-initialised on the next subscriber, and reconnecting clients replay from their own `Last-Event-ID`. Nothing is lost while the entry is still in the stream | [MOCK] test 4 |
| 11 | Redis unavailable | `XADD` fails → the event is still in PostgreSQL (written first). Pollers switch to `polling` mode and tell clients to resync and use the existing polling intervals. When Redis returns, live mode resumes | [MOCK] test 6 |
| 12 | Stream exceeds memory | In the `rt` database (eviction **off**) writes are rejected when full; PostgreSQL is unaffected; clients resync. With `MAXLEN ~ 1000` per topic and ~150 bytes per entry, a topic is ≈150 KB, so even 1,000 active topics ≈150 MB [ASSUMPTION sizes] | [MOCK] test 7 |
| 13 | Volume and cost by instance count | §3 | calculation |

## 3. Command volume and cost (calculations) [ASSUMPTION workload]
**Assumptions:**
- Polling 1/s per instance per active topic, 2 topics per active exam, all instances hold SSE clients during exams.
- 8 one-hour exams/month, not overlapping.
- Per-learner commands ≈ 630 per exam hour: presence 360 + exam API limits 240 + XADD 25 + cache 2.
- Price $0.20 per 100K commands (pay-as-you-go) [DOC https://upstash.com/docs/redis/overall/pricing].

| Vercel instances | Polling commands / exam hour (N × 2 × 3,600) | Polling / month (× 8) | Polling cost | + 100 learners (0.5 M/month) | + 1,000 learners (5 M/month) |
|---:|---:|---:|---:|---:|---:|
| 10 | 72,000 | 0.58 M | $1.15 | **≈ $2.2** | ≈ $11.2 |
| 25 | 180,000 | 1.44 M | $2.88 | **≈ $3.9** | ≈ $12.9 |
| 50 | 360,000 | 2.88 M | $5.76 | **≈ $6.8** | ≈ $15.8 |

- Peak rate at 50 instances ≈ 100 polling commands/s plus learner traffic (1,000 learners ≈ 175/s) — within 10K/s.
- Storage is well under the 1 GB free allowance; bandwidth is well under 200 GB.
- A Fixed 250 MB plan ($10/month, no per-command charge) becomes cheaper above ≈5 M commands/month [DOC pricing].

## 4. Rate limiting, presence, cache: compatibility
| Use | Commands | REST OK? | Failure behaviour (design) |
|---|---|---|---|
| Rate limiting (`@upstash/ratelimit` 2.2.1) | `EVAL`/`EVALSHA` scripts; fixed window 2–3 commands, sliding 4–5 [DOC costs] | Yes | Library **allows** on timeout (`reason: "timeout"`) but **throws** on errors [CODE ratelimit-js `src/ratelimit.ts`]. Wrap with try/catch: login falls back to the in-memory limiter; exam APIs fail open |
| Presence | `HSET` + `EXPIRE` (pipeline), `HGETALL`, `HDEL` | Yes | Proctor sees "unknown" |
| Cache | `GET`/`SET EX` | Yes | Load from PostgreSQL |

## 5. Alternatives compared
| Option | Broadcast | History / replay | Cost / load | Verdict |
|---|---|---|---|---|
| **Upstash Redis Streams + per-instance polling** | Yes (independent cursors) | Yes (bounded) | ≈ $2–7/month at 100 learners | **Recommended** [REC] |
| Upstash Pub/Sub via REST SSE `subscribe()` | Yes | **No** (no history; missed while disconnected) | Billing of held subscriptions **undocumented** [DOC billing page silent] | Not chosen |
| PostgreSQL event polling (SSE routes query an events table) | Yes | Yes | DB load = instances × topics × 1/s; ~100 queries/s at 50 instances on the system of record | **Fallback** (already partly how clients poll) |
| Dedicated Cloud Run real-time gateway (holds SSE/WebSocket connections and a TCP Redis subscription) | Yes | Via Redis or DB | +1 service (~$20–60/month) and operations; separate auth | Only if Vercel SSE cost or limits are measured as a problem at 500–1,000 |

## 6. Conclusion
- **Feasible.** Redis Streams with independent per-instance cursors (**not** consumer groups) give correct broadcast. Bounded trimming plus PostgreSQL resync covers restarts, trims and outages.
- **Mocked only.** Phase 3B must repeat these tests against a **staging Upstash database** in AWS ap-south-1, plus latency from Vercel `bom1`. [REC]
- **Redis is never the source of truth** for answers, submissions, results or audit records.
