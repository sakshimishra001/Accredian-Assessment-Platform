# Phase 2 — Upstash Redis Design

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** the recommendation of Redis Streams with per-instance polling for event fan-out. The approved direction is Redis pub/sub (ADR-005); Streams remain only the documented fallback if the pub/sub spike fails. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the facts about Upstash REST capabilities, held pub/sub subscriptions over SSE and their undocumented billing, the two-database layout and the command budget method, as input to the pub/sub spike. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL]. Upstash sources (checked 2026-11-23): https://upstash.com/docs/redis/features/globaldatabase, …/overall/pricing, …/overall/billing, …/features/restapi, …/howto/connect-client, …/features/eviction, …/features/durability, …/sdks/ratelimit-ts/{algorithms,costs,features}, …/sdks/ts/commands/pubsub/subscribe, github.com/upstash/ratelimit-js, github.com/upstash/redis-js.

**Rule: PostgreSQL is the source of truth.** Redis never holds answers, submissions, results, attempts, sessions of record or audit records. An exam must keep saving and submitting with Redis completely unavailable.

## 1. Platform facts

| Fact | Value | Label |
|---|---|---|
| Region | AWS **ap-south-1 (Mumbai)** available; GCP asia-south1 not offered | [DOC globaldatabase] |
| Topology | One primary region, optional read regions (async replication, eventual consistency) | [DOC] |
| Latency | Same region: p99 read <1 ms, write <5 ms (Upstash figures; from Vercel `bom1`, also AWS ap-south-1, [A] similar plus HTTPS overhead) | [DOC][VAL] |
| Access | REST over HTTPS (recommended for serverless) and TCP (`rediss://`), TLS always on | [DOC connect-client] |
| Not available over REST | Blocking commands (BLPOP, XREAD BLOCK, XREADGROUP BLOCK), WATCH/UNWATCH/DISCARD | [DOC restapi] |
| Pipelines / transactions | `/pipeline` non-atomic; `/multi-exec` atomic | [DOC restapi] |
| Pub/Sub over REST | SSE endpoint `/subscribe/{channel}`; the SDK's `redis.subscribe()` holds a streaming HTTP request per channel. **Billing for held subscriptions and delivered messages is not documented.** | [DOC restapi, SDK source] |
| Eviction | On/off toggle only (off by default); algorithm "optimistic-volatile" (prefers keys with a TTL); no `allkeys-lru` | [DOC eviction] |
| Durability | Writes persisted to block storage; replication async | [DOC durability] |
| Pricing (pay-as-you-go) | $0.20 per 100K commands; 1 GB storage free then $0.25/GB; 200 GB bandwidth free; 10K cmd/s; first 10 databases free | [DOC pricing, billing] |
| Fixed plans | 250 MB $10, 1 GB $20, 5 GB $100 … (no per-command charge) | [DOC pricing] |
| Max TCP connections per plan | Not documented (REST avoids the issue) | [DOC troubleshooting][VAL] |

## 2. Which features actually need Redis [CODE]

| Feature | Today | Needs shared state? | Redis use | Without Redis |
|---|---|---|---|---|
| Login throttle | In-memory `FailureThrottle` per IP, account+IP, account (`src/server/security/login-throttle.ts:20-24`) | **Yes**: per-instance counters are bypassable | Counters behind the existing `RateLimitStore` interface (`src/server/security/rate-limit.ts:21`) | Falls back to in-memory (today's behaviour) |
| API rate limits (exam, uploads) | None | Yes, for abuse protection | `@upstash/ratelimit` | **Fail open** for exam APIs |
| Presence | In-memory store + sweeper (`src/server/realtime/presence.ts:66,93`); heartbeat 20 s, offline after 60 s (`src/lib/proctoring/presence.ts:7,9`) | **Yes**: proctors see the wrong status across instances | Hash per assessment | Proctor sees "status unavailable", never "offline" |
| Live event fan-out (proctor dashboard, learner notifications) | In-memory bus (`src/server/realtime/bus.ts:33,77`); fallback polls 20–60 s and 15–30 s | **Yes** | Stream per assessment | Existing polling |
| Exam-content cache | None; content loaded per start/resume (`attempts.ts` `loadExamContent`) | No (an optimisation) | Learner-facing projection | Load from PostgreSQL |
| Audit de-duplication | In-memory `recentlyRecorded` (`src/server/security/recent.ts:10`; used `files.ts:284`, `results.ts:282`) | Nice to have | `SET NX PX` | Duplicate audit rows (harmless) |
| Session validation | PostgreSQL on every request (`src/server/auth/session.ts`) | **Not required initially** | — (deferred; decision D-12) | — |

## 3. Databases and key design [REC]

Two Upstash databases, because eviction is a per-database switch:

| Database | Eviction | Contents | Keys |
|---|---|---|---|
| `aap-rt-{env}` | **OFF** (writes rejected when full; must never evict limits or presence) | Rate limits, presence, event streams, audit de-dup | `rl:*`, `pres:*`, `ev:*`, `dedup:*` |
| `aap-cache-{env}` | **ON** | Exam-content projection | `exam:*` |

Every key carries a TTL. The prefix scheme `{feature}:{org}:{…}` uses `org=default` until multi-tenancy.

### 3.1 Rate limiting
- **Library:** `@upstash/ratelimit`, sliding window for login (5 commands first call, then 4) and fixed window for API limits (3, then 2) [DOC costs].
- **Failure behaviour of the library** [DOC features; source `ratelimit-js src/ratelimit.ts`]:
  - On **timeout** (default 5000 ms) it allows the request (`reason: "timeout"`).
  - On a fast **error** it **throws**.
- **Wrapper [REC]:** `timeout: 150 ms` plus try/catch:
  - Login: a Redis failure → fall back to the in-memory throttle (today's behaviour), log `ratelimit_degraded`.
  - Exam APIs (save, submit, clock, events, evidence): **fail open**, never block a learner.
  - Signed-URL issuance and admin bulk actions: fail open with an alert.
- Vercel Firewall rules on login paths add an edge layer that doesn't depend on Redis [REC][VAL plan availability].

### 3.2 Presence
- **Write:** on each heartbeat (every 20 s), pipeline `HSET pres:{org}:{assessmentId} {attemptId} {epochMs}` + `EXPIRE pres:… 300` (2 commands).
- **Read (proctor view):** `HGETALL pres:{org}:{assessmentId}` (1 command). Online if `now − ts < 60 s` (same rule as `PRESENCE_OFFLINE_AFTER_MS`).
- Leaving: `HDEL`. Stale entries are ignored by timestamp; the key expires when the exam ends.
- **Redis down:** status "unknown". Presence is operational only, never a violation (consistent with [CODE] `src/server/realtime/presence.ts` header).

### 3.3 Event delivery (SSE fan-out)

Options evaluated:

| Option | How | REST-compatible | Cost model | Verdict |
|---|---|---|---|---|
| Pub/Sub via SDK `subscribe()` inside each SSE request | Streaming HTTP subscription per channel per open SSE request | Yes (SSE endpoint) | **Undocumented billing**; one upstream stream per learner connection | Not chosen: unknown cost; no history (missed messages lost) |
| **Redis Stream + short polling per Vercel instance** [REC] | Writers `XADD ev:{org}:{assessmentId} MAXLEN ~ 1000 * id <eventId>`. Each Vercel instance runs **one** poller per active topic (`XRANGE` from the last ID every 1 s, shared by all SSE clients on that instance under Fluid concurrency) | Yes (non-blocking) | Predictable: ~1 command/s per instance per active topic | **Chosen** |
| PostgreSQL polling | SSE routes query new events | Yes | DB load grows with instances × topics | Fallback only |
| Dedicated gateway (Cloud Run, TCP subscribe or WebSockets) | Long-lived connections in one place | — | Extra service | Revisit at 500–1,000 learners if measured cost or latency requires it |

**Delivery contract [REC]:**
1. The event is **written to PostgreSQL first** (existing tables: proctoring events, notifications, attempt status; [CODE] events are already emitted only after commit, `src/server/realtime/publish.ts`).
2. Then `XADD` carries only the event type and IDs, never answers or evidence.
3. SSE sends `id:` = stream ID. On reconnect the browser sends `Last-Event-ID`; the server replays from the stream if the ID is still retained, otherwise from PostgreSQL (state re-read).
4. Delivery is at-most-once through Redis; the PostgreSQL re-read is the guarantee.
5. **Redis down:** SSE sends a `mode: polling` hint and clients use the existing polling intervals ([CODE] `src/lib/proctoring/monitoring-events.ts:61-63`, `src/lib/proctoring/notifications.ts:59`).
6. SSE lifetime: Vercel streams count toward max duration (Pro: 300 s default, 800 s max [DOC https://vercel.com/docs/functions/limitations]). The existing 270 s self-close + reconnect ([CODE] `src/server/realtime/sse.ts:28`) stays.
7. WebSockets are in public beta on Vercel [DOC Vercel KB] and are **not** chosen for exams. [REC]

### 3.4 Exam-content cache (correctness-safe)
- **Cached value:** only the **learner-facing projection** built by `loadExamContent` (options as `{id,text}`; [CODE] `src/server/services/attempts.ts` around L353), **never** raw snapshots, `isCorrect`, guidance or marking keys.
- **Guard [REC]:** a unit test serialises the cached object and fails if `isCorrect`, `guidance` or `correct` keys appear.
- **Key:** `exam:{org}:{assessmentId}:{contentVersion}`. `contentVersion` changes whenever content changes; content is locked once the assessment leaves DRAFT ([CODE] `src/lib/assessments/lifecycle.ts` `canEditQuestions`). That makes the version the invalidation; TTL 6 h.
- **Per-learner randomisation** (planned) is applied **after** reading the shared projection, so no per-learner data is cached.
- **Stampede:** per-instance single-flight loader; on Redis error or timeout (150 ms), load from PostgreSQL.
- **Not a single point of failure:** a cache miss or outage only costs a database read.

### 3.5 Commands required
`INCR`, `PEXPIRE`/`EXPIRE`, `SET … NX PX`, `EVAL`/`EVALSHA` (ratelimit scripts), `HSET`, `HGETALL`, `HDEL`, `XADD … MAXLEN ~`, `XRANGE`, `XTRIM`, `GET`, `DEL`, pipelines. All are documented as supported over REST; blocking variants are not needed [DOC restapi, command pages].

## 4. Command volume estimate [A]

Per learner per exam hour:
- presence: 180 heartbeats × 2 = 360
- exam API limits: ~120 saves × 2 = 240 (the read-only clock is not limited)
- events: XADD ~25
- cache: ~2

That is ≈ **630**.

Per active assessment per Vercel instance: XRANGE poll 3,600 per hour. Assume 5 instances → ≈ 18,000 per exam hour.

| Scenario (8 one-hour exams/month) | Commands/month | Pay-as-you-go cost |
|---|---|---|
| 100 concurrent | 100×630×8 + 18,000×8 ≈ **0.65 M** (+ non-exam traffic) → assume ≈1 M | ≈ **$2** |
| 500 concurrent | ≈ 2.7 M (+ more instances) → assume ≈3–4 M | ≈ **$6–8** |
| 1,000 concurrent | ≈ 5.2 M → assume ≈6–8 M | ≈ **$12–16** |

Storage is well under 1 GB, so storage is free. **Requires measurement** in load tests [VAL].

## 5. Failure behaviour summary

| Redis state | Exams | Proctoring | Security |
|---|---|---|---|
| Healthy | Normal | Live, under 5 s | Shared throttle |
| Slow (>150 ms) | Normal (timeouts → fallbacks) | Polling mode | Login per-instance throttle |
| Down | **Normal: saves and submits use PostgreSQL only** | Polling; presence "unknown" | Per-instance throttle + Vercel Firewall |
| Full (eviction off on `rt`) | Normal | Writes rejected → polling | Same as down; alert |

**Monitoring:** Upstash console metrics, plus app counters (`redis_timeout`, `redis_error`, `ratelimit_degraded`, `sse_mode=polling`) with an alert when degraded for more than 2 min.
