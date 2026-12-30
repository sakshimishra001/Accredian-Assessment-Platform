# Realtime fan-out over Redis pub/sub (Task 3.1d)

Status: **implemented, off by default** (`REDIS_DRIVER=memory` keeps the in-process bus, exactly as
before). Tested only against a fake Upstash REST API. **Not validated against a real Upstash
database or on Vercel** — see "Deployment validation still required".

## 1. Feasibility review

### What exists (inspected)

| Part | Behaviour |
|---|---|
| SSE routes (`/api/proctor/assessments/[id]/stream`, `/api/attempts/[attemptId]/notifications/stream`) | Authorize, check the per-server subscriber limit, then stream. `maxDuration = 300` |
| `createMonitoringStream` (`src/server/realtime/sse.ts`) | Subscribes first, then sends `SNAPSHOT` (client reloads authoritative state); ping every 25 s; access recheck every 60 s (`REVOKED`); ends itself after 270 s (EventSource reconnects, re-authorizing); releases the subscription and timers on any end |
| Transport (`src/server/realtime/transport.ts`) | Async `RealtimeTransport` over the in-process bus (Task 3.1a); per-server limits (200 per assessment, 3 per attempt) |
| Publishing (`src/server/realtime/publish.ts`) | Events held during a transaction and published only after it commits; best-effort |
| Clients (`src/app/proctor/live-updates.tsx`, learner `proctor-notifications.tsx`) | Reload on every `SNAPSHOT`; keep polling (dashboard 60 s while live, 20 s otherwise; notifications likewise) |
| Earlier decisions | ADR-005 (docs/ARCHITECTURE_DESIGN.md): pub/sub is the approved direction; **how** the subscription is held inside Vercel SSE needs a spike (latency, held-subscription cost, behaviour at lifetime limits, §9 #6). Redis Streams polling is the documented fallback and adopting it needs a recorded decision |

### Upstash subscription: actual package behaviour (`@upstash/redis` 1.41.0, read from the installed code)

- `redis.subscribe([channel])` creates a `Subscriber` that makes **one long-lived HTTP POST** to
  `<url>/subscribe/<channel>` with `Accept: text/event-stream`, body `[]`. The server answers with an
  event stream: `data: subscribe,<channel>,<count>` to confirm, then `data: message,<channel>,<payload>`.
- **When that stream ends (server closes it, network drops), the SDK's read loop simply stops: no
  event, no error to listeners, no reconnect.** A broken read only goes to `console.error`. Only a
  failure of the initial request is reported (`error` listeners). So with the SDK class a
  subscription can die silently.
- A 1 MB unterminated-line limit ends the stream (also silently).
- `PUBLISH` is an ordinary REST command returning the number of receiving subscriptions.

Conclusion: a REST subscription is **not** a reliable long-lived channel by itself. It is usable only
if (a) its end is detected, (b) it is re-established with backoff, (c) anything missed in a gap is
recovered from the database, and (d) it is bounded in time.

### Vercel execution lifetime

- An SSE response keeps its function invocation running; the routes already end streams at 270 s
  (under `maxDuration = 300`; Vercel Pro allows up to 800 s). The Upstash subscription is an
  outbound request made **from inside** those invocations; it needs no extra invocation.
- A subscription is held only while at least one SSE stream of that topic is open on the instance
  (reference counting), and is renewed every 240 s at most, so it never depends on an instance
  living longer than the requests it serves. No timer runs when no stream is open.
- Instances (Fluid compute) may serve many concurrent streams: one subscription per topic per
  instance is shared by all of them.
- An instance can be stopped at any time; the Upstash side then sees a dropped connection. Nothing
  is lost that matters: events are signals, the database is the record.

### Message loss and duplicates

| Case | Effect | Recovery |
|---|---|---|
| Event published while an instance has no subscription (gap, outage, renewal failure without a current subscription) | Not delivered to that instance (pub/sub has no history) | On re-subscribing, every stream of the topic gets a fresh `SNAPSHOT` → clients reload state; dashboards also poll |
| Stream reconnecting (270 s lifetime, network) | Client reconnects; first message is `SNAPSHOT` | as today |
| `PUBLISH` fails | Other instances miss it; local subscribers already got it | polling, next snapshot |
| Duplicate delivery (renewal overlap, own echo) | Dropped: each message has a random id; each instance remembers the last 10,000 | — |
| Silent half-open connection (no end detected) | Events missed until the 240 s renewal | renewal replaces it (no snapshot, since the gap isn't known); polling covers it (≤ 60 s on dashboards) |

### Expected request volume and cost drivers [assumptions marked]

Pricing reference (from earlier docs, not re-checked): pay-as-you-go $0.20 per 100K commands.
Upstash's billing for **held subscriptions and delivered messages is not documented** (also noted in
docs/implementation/phase-2/UPSTASH_REDIS_DESIGN.md) — the largest open cost question.

| Driver | Volume |
|---|---|
| `PUBLISH` | 1 per event (≈ 25 per learner per exam hour [A, earlier estimate]) |
| `SUBSCRIBE` (monitoring) | per open assessment per instance holding a dashboard stream: ≤ 15/hour (240 s renewal), plus 1 per reconnect |
| `SUBSCRIBE` (learner notifications) | **per attempt** with an open exam page: ≈ 13–15/hour per learner (each exam page's stream ends every 270 s, and the subscription is released and re-made with it) |
| Held connections | one outbound HTTP stream per (instance, topic): ≈ number of learners with an exam page open + dashboards. **Upstash connection limits per plan must be checked** |

At 1,000 concurrent learners: ≈ 15,000 subscribe + 25,000 publish ≈ 40,000 commands per exam hour
(≈ $0.08/hour) **if** a subscribe counts as one command and held time / deliveries are free. If
delivered messages are billed, multiply publishes by the number of subscribing instances.

Cost/connection reduction, if needed (not implemented): one notification channel per *assessment*
filtered locally by attempt (held connections = assessments × instances instead of learners).

### Polling or Redis Streams instead?

| Option | Pros | Cons |
|---|---|---|
| **Pub/sub as implemented** (approved, ADR-005) | Lowest latency; commands ≈ events + renewals; nothing held without streams | Undocumented held-subscription billing/limits; silent gaps up to 240 s (covered by polling) |
| Redis Streams + per-instance polling (`XRANGE` every 1 s per topic) | History: replay by id, no silent gaps; plain commands only | 3,600 commands/hour per topic per instance (learner topics make this large); ≤ 1 s latency; needs a recorded decision (ADR-005) |
| Database polling only (today's fallback) | No Redis | Load on the system of record; 20–60 s latency |

Decision: **pub/sub, made safe by design** (local-first delivery, ref-counted subscriptions, end
detection, backoff reconnect, snapshot resync, bounded renewal, de-duplication), keeping polling as
the safety net. Not "forced": with Redis unavailable it behaves exactly like today's single-server
bus. Streams remain the documented fallback if the staging spike fails its acceptance criteria.

## 2. Implementation

| File | What |
|---|---|
| `src/server/redis/types.ts` | `RedisClient.publish`, `RedisClient.subscribe` → `RedisSubscription { ended, close }`; channel name pattern |
| `src/server/redis/upstash.ts` | `publish` via the SDK; `subscribe` as the SDK's own request (same URL/method/headers/body — tested), made directly so its end is reported; establishing (including confirmation) bounded by 2 s; errors never carry URL or token |
| `src/server/redis/memory.ts`, `prefix.ts` | In-process pub/sub (asynchronous delivery); prefixed channels |
| `src/server/realtime/redis-transport.ts` | The Redis `RealtimeTransport` (below) |
| `src/server/realtime/transport.ts` | `subscribe(…, { onResync })`; `monitoringTransport` / `learnerNotificationTransport` choose in-process (default) or Redis on first use |
| `src/server/realtime/sse.ts` | `onResync` → another `SNAPSHOT`. Snapshot, ping, recheck, lifetime unchanged |
| `src/server/realtime/bus.ts` | The two topic mappings exported (unchanged behaviour) |

Redis transport:
- Channels `rt:v1:mon:<assessmentId>` and `rt:v1:note:<attemptId>` (under `REDIS_KEY_PREFIX`).
- Message `{"v":1,"id":<uuid>,"e":<event>}`; `e` has only the contract's fields (`type`,
  `assessmentId`, `attemptId`, `at`, and `evidenceId` / `evidenceType` / `notificationId` /
  `eventId`). Received messages are validated and rebuilt from those fields; anything else, or a
  message for another topic, is dropped. Payload contract for subscribers unchanged.
- `publish`: local bus first (synchronous, as before), then `PUBLISH`; failure logged, never thrown.
- `subscribe`: local bus (limits unchanged), then ensure the topic's Redis subscription, waiting at
  most the subscribe timeout so the stream's first snapshot follows it. Redis down: resolves anyway
  (local delivery), retries in the background (0.5 s doubling to 30 s), resyncs on success.
- Last release closes the Redis subscription and clears its timers.

Failure logging: `{"evt":"redis.fallback","store":"realtime","op":"subscribe"|"subscription-ended"|"renew"|"publish"|"connect",…}` — no ids, URLs or tokens.

## 3. Tests (fake Upstash REST API; no account, network or Vercel)

`tests/unit/redis-realtime.test.ts` (36): pub/sub contract on memory and the Upstash adapter, each
with and without a key prefix; the adapter's request equals the SDK's; end detection (server end,
broken connection, close); refused / hanging / unconfirmed subscriptions time out; transport:
cross-instance delivery exactly once, one subscription per topic per instance, reference counting and
release, subscriber limit, duplicate drop, gap → reconnect → resync, server end, outage (local
delivery continues, publish never throws, resync on recovery), timeout, renewal without gap or
resync, failed renewal keeps the current subscription, malformed / foreign / other-topic messages,
payload allow-list both ways, learner notification channel; SSE: snapshot after subscribing,
cross-instance event, resync snapshot, client disconnect, lifetime end, revocation, leaving while
subscribing, Redis down; publish.ts: nothing published before commit, nothing on rollback, outage
doesn't fail the work. Mutation checks: removing de-duplication, resync, release, renewal handling,
the allow-list, the topic check, local-first delivery or the SSE resync each fails a test.

## 4. Deployment validation still required (staging spike, ADR-005 §9 #6)

- Real Upstash: subscribe confirmation line and message format, behaviour of idle streams (does
  Upstash close them? how often → resync reloads), connection limits per plan, billing of held
  subscriptions and delivered messages.
- Vercel: delivery latency between instances; behaviour at `maxDuration`; that held outbound streams
  don't keep instances alive or billed beyond the SSE requests; number of concurrent streams per
  instance under Fluid compute.
- Load: subscribe/publish volume at 100 and 1,000 learners vs the estimate above.
