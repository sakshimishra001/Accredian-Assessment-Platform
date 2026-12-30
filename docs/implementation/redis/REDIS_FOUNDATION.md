# Redis client foundation (Task 3.1b)

Status: **foundation.** There is a Redis client interface, two drivers, configuration and
tests. Since Task 3.1c, presence, rate limiting and the exam-content cache use it when
`REDIS_DRIVER=upstash` (see [REDIS_STORES.md](REDIS_STORES.md)), and since Task 3.1d realtime
fan-out uses pub/sub (see [REALTIME_PUBSUB.md](REALTIME_PUBSUB.md)). Also:
- no Upstash database or credentials exist;
- nothing has been tested against a real Upstash server.

## What Redis may hold, and what it may not

Redis is **ephemeral infrastructure**. Losing all of it must lose nothing that matters: the
application falls back to MySQL or to per-instance behaviour.

| May live in Redis (later tasks) | Must stay in MySQL (the system of record) |
|---|---|
| Learner presence (operational status, with a TTL) | Attempts, answers, timings, deadlines, extensions |
| Realtime fan-out signals ("something changed": ids only) | Locks, terminations, proctoring events and evidence metadata |
| Rate-limit counters and locks | Notifications and their read state, audit records |
| Derived caches (e.g. frozen exam content), always rebuildable from MySQL | Sessions, credentials, results, the email outbox |

Rules for later tasks:
- never write anything to Redis that isn't also recoverable from MySQL or safe to lose;
- treat every Redis failure as "fall back", never as "fail the request", unless a task decides
  otherwise explicitly (for example, rate limiting falls back to per-instance memory).

## Configuration

| Variable | Values | Default | Notes |
|---|---|---|---|
| `REDIS_DRIVER` | `memory`, `upstash` | `memory` | `memory`: in-process, per server instance, no credentials (local development, tests, and today's behaviour) |
| `UPSTASH_REDIS_REST_URL` | `https://…upstash.io` | — | Required when `REDIS_DRIVER=upstash`; must be https. Copy it from the Upstash console |
| `UPSTASH_REDIS_REST_TOKEN` | the REST token | — | Required when `REDIS_DRIVER=upstash`. **A secret:** never logged, echoed or committed |
| `REDIS_KEY_PREFIX` | 1–64 letters, digits, `:`, `_`, `-`, not ending with `:` | none | Prepended as `<prefix>:` to every key, so environments can share one database (e.g. `aap:staging`) |

Validation is part of `env.ts`, so a misconfiguration stops the server at startup (the instrumentation
hook) with a message naming the setting and what to do. For example:
`UPSTASH_REDIS_REST_TOKEN: required when REDIS_DRIVER is "upstash": copy the REST token from the
Upstash console (or set REDIS_DRIVER=memory)`. Values are never included in errors. With
`REDIS_DRIVER=memory`, any Upstash settings present are ignored.

## Code

| File | Purpose |
|---|---|
| `src/server/redis/types.ts` | `RedisClient`: `get`, `set` (PX, NX), `setReturningPrevious` (SET … GET), `del`, `incr`, `pexpire` (NX/XX/GT/LT), `pttl`, `mget`, `ping`, and since Task 3.1d `publish` / `subscribe` (pub/sub). Values are strings; callers serialize |
| `src/server/redis/memory.ts` | In-memory driver with Redis semantics (millisecond expiry, NX, SET … GET, PEXPIRE modes, PTTL −1 / −2). Bounded |
| `src/server/redis/upstash.ts` | Upstash adapter over `@upstash/redis` 1.41.0 (REST/HTTP: no connections to manage) |
| `src/server/redis/prefix.ts` | `REDIS_KEY_PREFIX` wrapper and its pattern |
| `src/server/redis/index.ts` | `getRedis()`: one client per process, **created on first use**, so importing it needs no settings and makes no request. Also `redisDriver()` and `resetRedisForTests()` |
| `tests/support/fake-redis.ts` | Test-only fake: memory semantics plus a command log, injectable failures and a controllable clock |

### Upstash client settings

Option names come from the installed package's types.

| Setting | Value | Why |
|---|---|---|
| `automaticDeserialization` | `false` | Values come back exactly as stored (strings); the SDK doesn't JSON-parse them |
| `enableTelemetry` | `false` | The SDK sends no platform/runtime information to Upstash |
| `enableAutoPipelining` | `false` | 1.41 batches concurrent commands into one `/pipeline` request by default. Off, each command is its own request with its own timeout and error. Later tasks use explicit pipelines where batching matters |
| `signal` | `() => AbortSignal.timeout(500)` | A fresh 500 ms timeout per request, so a slow Redis can't hold a request |
| `retry` | `{ retries: 1, backoff: () => 50 }` | At most one retry |

## Package

`@upstash/redis` **1.41.0** (released 2026-11-02; 1.41.1 was only 10 days old and was skipped), with
one dependency, `uncrypto` 0.1.3.
- Installed with `--ignore-scripts`, so the project's `postinstall` wouldn't regenerate the PostgreSQL
  Prisma client.
- `package.json`: `"@upstash/redis": "^1.41.0"`. `package-lock.json`: these two packages only.

## Tests (no account, credentials or network)

`tests/unit/redis-foundation.test.ts`:
- **One contract suite** (Redis semantics of every command) runs against the memory driver, and
  against the **real `@upstash/redis` client**, talking to a stubbed `fetch` that answers like
  Upstash's REST API. Both run with and without a key prefix. The REST wire format was captured
  from the SDK itself, offline.
- **Adapter checks:** nothing is sent when the client is created; requests carry the token; there
  are no telemetry headers and no automatic pipelining; values are returned as strings; error
  replies are raised; a request that never answers is aborted at the timeout; a failure is retried
  at most once.
- **Configuration and factory checks:** the default driver, missing or non-https Upstash settings,
  prefix rules, that secrets are never echoed, that importing needs no settings, and singleton and
  reset behaviour.

## Still to verify against a real Upstash database (staging)

- Behaviour of the real REST endpoint: replies, errors, and how a mid-request timeout behaves.
- Latency from Vercel `bom1` to the chosen Upstash region, and whether 500 ms is the right timeout.
- Command volume and cost under the exam workload (estimate in
  `docs/implementation/phase-3a/UPSTASH_REDIS_FEASIBILITY.md`).
