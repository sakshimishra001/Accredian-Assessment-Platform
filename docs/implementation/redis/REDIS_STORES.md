# Redis-backed presence, rate limiting and cache (Task 3.1c)

Status: **implemented and tested against a fake Upstash REST API only.** Not validated against a
real Upstash database. Realtime pub/sub (Task 3.1d) is in [REALTIME_PUBSUB.md](REALTIME_PUBSUB.md).

## Selection

| `REDIS_DRIVER` | Presence | Rate limiting | Exam-content cache |
|---|---|---|---|
| `memory` (default) | in-memory store, as before | in-memory per instance, as before | none: loaded from the database exactly as before (one query) |
| `upstash` | Redis | Redis, with per-instance memory fallback | Redis, with database fallback |

Each store is chosen on first use (`redisEnabled()` in `src/server/redis/resilience.ts`), so importing a
module reads no configuration. Production does not switch automatically: `upstash` must be set
explicitly. If the Redis client can't even be created, the in-memory store (presence, rate limiting)
or no cache is used, and the failure is logged.

## Failure handling

Every Redis failure (error reply, HTTP error, the 500 ms request timeout from Task 3.1b) is logged as
one JSON line, `{"evt":"redis.fallback","store":…,"op":…,"error":<error class name>,"fallback":…}`.
Logs never contain keys, values, emails, IPs, attempt ids, URLs or tokens.

| Store | On Redis failure |
|---|---|
| Rate limiting | The per-instance in-memory store answers instead; a circuit then skips Redis for 30 s (no 500 ms wait per sign-in during an outage). Sign-in is never blocked by Redis. Limits during an outage are per instance, as before Redis |
| Presence | A heartbeat isn't tracked (the request succeeds); reads report the learner as unknown (no record → shown offline, no "last seen"). Nothing is published for a failed write |
| Cache | A miss (read) or a skipped write: the database path serves the request |

## Rate limiting (`src/server/security/redis-rate-limit.ts`)

Same policy and results as the in-memory store (`nextThrottleState`); the contract and an equivalence
test over 300 random operations show identical answers.

- Keys: `rl:v1:g<generation>:<key>:n` (failure counter) and `…:lock` (present while locked; its TTL is
  the time left). `<key>` comes from `login-throttle.ts`, where **emails and IPs are SHA-256 hashed**:
  no key contains an email address or IP.
- `fail`: `INCR` the counter (atomic: concurrent failures all count; none bypass the limit), `PEXPIRE
  NX` window + 1 ms. Past the free attempts: lock with `SET NX PX`, else `PEXPIRE GT` (a lock never
  shrinks, even when a smaller lock arrives late), and `PEXPIRE GT` the counter to the lock's end
  (counting continues until the lock is over, as in memory).
- `retryAfter`: `PTTL` of the lock. `reset`: `DEL` both keys. `clear`: `INCR rl:v1:generation`: every
  earlier key becomes unreachable at once and expires by itself.
- `fail` now returns `{ failures, lockedUntil }` (the window start is an internal detail of the
  memory store); `FailureThrottle` and every caller only used these.

## Presence (`src/server/realtime/redis-presence.ts`)

Two keys per attempt, each JSON validated when read (corrupt → never seen):

| Key | Holds | TTL (renewed by every heartbeat) |
|---|---|---|
| `pr:v1:on:<attemptId>` (active presence) | assessment, learner, current connection id, last heartbeat, camera/face/screen status | **90 s** |
| `pr:v1:seen:<attemptId>` (last seen) | assessment, learner, last heartbeat, status | 60 s + **30 min** + 1 ms (as in memory: kept 30 min after going offline by timeout) |

| Rule | Value | How |
|---|---|---|
| Heartbeat interval (client) | 20 s | unchanged |
| Online | active key exists **and** last heartbeat within 60 s | computed when read; once the active key has expired nothing can show the learner online (tested even with a longer threshold) |
| Active presence TTL | 90 s | between 60 and 90 s the key still exists but the learner is already offline |
| Last-seen retention | 30 min after going offline | independent of the active key: still shown (offline, with its time and status) after the active key expired or the page left |

Semantics preserved from the in-memory store (shared contract suite): `LEARNER_ONLINE` once when a
learner comes (back) online, including under concurrent heartbeats (the active key is replaced with
`SET … GET`, so its previous value decides atomically); `PROCTORING_STATUS_CHANGED` for a new status
while online; `LEARNER_OFFLINE` only when the **current** connection leaves — its active key is
deleted, last seen is kept, and a stale page's leave changes nothing; a heartbeat claiming another
assessment or learner for an attempt is ignored (checked against the active key, or last seen once
that expired); `forget` (submit / auto-submit / termination) deletes both keys; batched reads are
one `MGET` of both keys of every attempt.

A heartbeat is `MGET` (both keys) + `SET … GET` (active) + `SET` (last seen). If only the last-seen
write fails, the learner is still tracked online (logged).

Differences, by design:
- **No sweeper and no server timers.** Going offline by timeout is not pushed as `LEARNER_OFFLINE`;
  dashboards see it on their next read (they already poll). Expiry is Redis TTL.
- No compare-and-delete without scripts: a `leave` racing a heartbeat from another tab can remove
  the active key the other tab just wrote; that tab's next heartbeat (≤ 20 s) restores it and
  publishes `LEARNER_ONLINE` again. Nothing is lost (last seen is untouched).
- An attempt's assessment never changes; ended attempts are never shown online
  (`services/presence.ts` checks the attempt status, as before).

## Cache (`src/server/cache.ts`, `src/server/services/exam-content-cache.ts`)

`createRedisCache` implements `AsyncCache<V>`: JSON values under `<namespace>:<key>` with the TTL as
the key's expiry, a decoder (schema) on read, a size limit, fail-open.

Exam content (`loadExamContent` in `services/attempts.ts`), only with `REDIS_DRIVER=upstash`:
- Cached: the sections and questions in **paper order** (texts, options without answers, marks,
  materials metadata). Key `cache:v1:exam-content:<assessmentId>:<assessment.updatedAt ms>:<paper.updatedAt ms | none>`,
  TTL 6 h, max 1 MB.
- Never cached: DRAFT assessments; the assessment's own settings, status, times and pause (read fresh
  on every request); anything per attempt. Question / option order and option tokens are applied to a
  private copy after reading. Answers, attempts, deadlines and results are never cached.
- A corrupt or outdated entry fails the schema and is a miss.

### Invalidation: every write path that can change cached content (review of Task 3.1c)

The cached content is read from `AssessmentQuestion` (questions, order, marks, snapshots), and through
the paper from `PaperQuestion` (group parents, response settings), `PaperSection`,
`PaperQuestionMaterial` and `StoredFile`, plus `Assessment.negativeMarking`.

| Write path | Guard (enforced in code) | Version change |
|---|---|---|
| `addQuestionsToAssessment`, `removeQuestionFromAssessment`, `moveQuestionInAssessment`, `updateAssessmentQuestionMarks`, `refreshAssessmentQuestion` | `lockManualDraft` → `lockDraft`: DRAFT only, row-locked | `lockDraft` sets `updatedAt` explicitly. Assessments without a paper can't be published at all ("Select a question paper") |
| `updateAssessment` (paper choice → `copyPaperQuestions`, `negativeMarking`, type) | `isFieldEditable`: paper and rules are DRAFT-only (SCHEDULED: cosmetic fields, window, tools; ACTIVE: end time; later: none) | `updateMany` of the row |
| Leaving DRAFT (`applyTransition`, the only path out of DRAFT) | `checkTransition` | **Fixed:** sets `updatedAt` explicitly to max(now, previous + 1 ms), so every non-DRAFT period has a new, strictly later version — independent of Prisma's `@updatedAt` handling for `updateMany` and of clock skew |
| Paper edits: `updateSection`, `addSection`, `removeSection`, `reorderSections`, `addPaperQuestion`, `addPaperGroup`, `updatePaperQuestion`, `updatePaperGroup`, `removePaperItem`, `reorderPaperItems`, `saveImportToPaper`, `addMaterial`, `removeMaterial` | `loadEditablePaper` / `loadDraftPaperItem`: refused while **any** assessment (any status) uses the paper | every one updates the paper row (`touch`, import, `addMaterial`); **fixed:** `removeMaterial` didn't, and now does |
| A paper edit racing the attach of the paper to an assessment (the in-use check is a plain read, not a lock) | — (pre-existing; not changed) | **Fixed for the cache:** the paper's `updatedAt` is part of the key, so such an edit, committed even after publishing, gives a new key |
| `createPaperRevision`, `createPaperFromImport` | new paper rows; the paper in use is never modified | — |
| Bank question edits / deletion | assessment and paper rows hold their own snapshots; `Question` deletion is `Restrict`ed while referenced | — |
| `StoredFile` | no update path; deletion only when unreferenced (`Restrict`) | — |
| Paper deletion | `Assessment.paper` is `onDelete: Restrict` | — |

Not covered (outside the application): direct database edits, seed and load-test scripts. Old
entries also expire after 6 h.

Evidence: `tests/integration/exam-content-versioning.test.ts` (real services, test PostgreSQL):
leaving DRAFT gives a strictly later version even from a future-dated draft; unpublish → another
paper → republish gives new content under a new key; manual question edits move `updatedAt` and such
an assessment can't be published; outside DRAFT, question and paper changes are refused and the key
and content stay the same; a paper in use refuses section, item, order and material edits; every edit
of a paper not in use (including removing a material) moves the paper's `updatedAt`. Mutation
checks: removing the explicit bump, or the `removeMaterial` paper update, fails a test. Observed: on
PostgreSQL, Prisma's `updateMany` does update `@updatedAt` (the republish test passes without the
explicit bump); the explicit bump is kept for strict ordering and provider independence. Not run on
MySQL.

## Tests (fake Upstash REST API; no account, credentials or network)

`tests/support/fake-upstash-rest.ts` is the shared fake (also used by `redis-foundation.test.ts`).
- `tests/unit/redis-backed-stores.test.ts` (61): contract suites run against memory **and** Redis
  (real `@upstash/redis` SDK) for rate limiting, presence and cache; memory/Redis equivalence;
  expiry and boundaries; concurrent failures and heartbeats; duplicate heartbeats; multiple
  connections; cleanup (`forget`, `reset`, `clear`, retention); error replies, hanging requests
  (timeout) and fallback; hashed keys; no personal data or tokens in logs; exam-content rules and
  key versions; active-presence expiry while last seen remains (boundaries at 60 s, 90 s and
  60 s + 30 min; multiple connections; leave; membership after expiry; partial write failure).
- `tests/unit/exam-content-loading.test.ts` (6): `loadExamContent` in memory mode (unchanged single
  query, no Redis) and Redis mode (settings fresh, content from Redis, per-attempt order identical to
  the uncached path and never stored, paper version in the key, DRAFT never cached, Redis failure →
  database).
- `tests/integration/exam-content-versioning.test.ts` (6): the write paths above (see Invalidation).
- Mutation checks: removing the lock-extends-counter rule, the `GT` lock guard, the atomic `SET … GET`,
  the connection-id check, the DRAFT exclusion, the private copy or the email hashing each fails a
  test; so do online-from-last-seen, a 31-min active key, any-connection leave, leave or forget
  keeping the wrong key, and membership checked only against the active key.

## Still to verify (real Upstash, staging)

- All of the above against the real REST endpoint, including behaviour under the 500 ms timeout.
- Command volume: presence is 3 commands per heartbeat (MGET + SET … GET + SET) every 20 s per learner;
  rate limiting, per throttle key (up to 3 per sign-in: IP, account+IP, account), 2 commands per
  check and 3–6 per failure; exam content 1 GET per exam page load (plus 1 SET on a miss).
- The circuit breaker's 30 s is per instance; it is not shared.
