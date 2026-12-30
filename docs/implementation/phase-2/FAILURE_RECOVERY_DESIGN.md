# Phase 2 — Failure and Recovery Design

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** pg-boss delivery semantics and replay from a Redis stream. Under the approved design, jobs come from the application-owned jobs table and fan-out uses pub/sub, with clients re-reading missed state from the database. Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the failure catalogue and recovery principles, re-evaluated for the approved components. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL].

**Critical rule:** an examination never depends on Redis to preserve answers or submissions. PostgreSQL commits are the only acknowledgement of persistence.

**Existing safeguards in the code:**
- **Committed `main`:** per-answer `clientSeq` (newer always wins); attempt row lock on every write; idempotent submit (`alreadySubmitted`); server-authoritative deadline with `autoSubmitIfDue` on every write ([CODE] `src/server/services/attempts.ts:171-188`, `submitAttempt`).
- **Uncommitted working tree on this branch, to be reviewed:** route-based save/submit/clock with client timeouts, retry with backoff, local recovery of unsaved answers, single-flight submit with retries ([CODE] `src/lib/learner/answer-sync.ts`, `src/app/api/attempts/[attemptId]/{responses,submit,clock}`).

## Scenarios

### 1. Cloud SQL unavailable (failover ~60 s, or outage)
| | |
|---|---|
| User impact | Saves, submits, starts and page loads fail during the window; exams pause in effect |
| Data-loss risk | **None for acknowledged answers** (HA writes are synchronous to both zones [DOC https://docs.cloud.google.com/sql/docs/postgres/high-availability]). Unacknowledged edits stay in the client's local queue (working tree) |
| Recovery | Clients retry with backoff; connections re-establish to the same IP after failover. For a longer outage, PITR restore to a new instance and switch the connection name (RTO target ≤1 h) |
| Monitoring signal | Cloud SQL failover/uptime metrics; DB error rate; Vercel 5xx on exam routes |
| Safeguards | Client retry and local queue; **exam-day recovery procedure: extend the affected learners' time** (existing extension feature, [CODE] `src/server/services/attempt-extension.ts`); deadline auto-submit must not penalise outage time → runbook decision (pause the assessment during the incident: [CODE] `assessment-pause.ts`) |

### 2. Redis (Upstash) unavailable
| | |
|---|---|
| User impact | Learners: **none** for answering or submitting. Proctors: live view switches to polling (20–60 s delay); presence shows "unknown" |
| Data-loss risk | None (Redis holds no records) |
| Recovery | Automatic when Redis returns; streams resume; missed events are re-read from PostgreSQL |
| Monitoring signal | `redis_error` / `redis_timeout` counters; `sse_mode=polling`; Upstash status |
| Safeguards | 150 ms timeouts, circuit breaker, try/catch around `@upstash/ratelimit` (it throws on errors [DOC github.com/upstash/ratelimit-js]); login falls back to the per-instance throttle; cache misses fall back to the DB |

### 3. Cloud Storage upload fails
| | |
|---|---|
| User impact | **Evidence:** a snapshot is lost (the exam continues; existing upload retries once after 20 s [CODE] `src/lib/proctoring/evidence-upload.ts`). **Answer file:** the learner sees an upload error and can retry; the answer isn't attached until finalised |
| Data-loss risk | Evidence gaps (acceptable, logged); answer files: none if the learner retries; the pending object is cleaned up |
| Recovery | Client retry; the signed URL can be re-requested; the pending upload expires after 1 day |
| Monitoring signal | Upload error rate; finalise failures; evidence count per attempt vs expected |
| Safeguards | Submit must not succeed while a **required** file is missing (existing rule [CODE] `fileAnswerIssues` in `attempts.ts`); in the new flow, "uploaded but not yet finalised" must block the required-file check with a clear message [REC][VAL] |

### 4. Cloud Run worker restarts
| | |
|---|---|
| User impact | Jobs delayed (emails, sweeps); exams unaffected |
| Data-loss risk | None. Jobs persist in PostgreSQL; leases expire and jobs retry |
| Recovery | New instance resumes polling; SIGTERM → `boss.stop({timeout: 8000})` within the 10 s grace [DOC https://cloud.google.com/run/docs/container-contract] |
| Monitoring signal | Worker heartbeat job missing > 2 min; queue age |
| Safeguards | Request-time deadline enforcement remains, so auto-submit is still correct when the sweep is late |

### 5. A background job runs twice
| | |
|---|---|
| User impact | None if tasks are idempotent |
| Data-loss risk | None |
| Recovery | Not needed |
| Monitoring signal | Duplicate-execution counter (`singletonKey` collisions, task "no-op" logs) |
| Safeguards | At-least-once is documented for pg-boss [DOC docs/introduction.md]; every task is a conditional update or uses a dedupe key ([BACKGROUND_WORKER_AND_QUEUE.md](BACKGROUND_WORKER_AND_QUEUE.md) §4); auto-submit `WHERE status='IN_PROGRESS'`; emails `dedupeKey` ([CODE] `email/outbox.ts`) |

### 6. SSE disconnects
| | |
|---|---|
| User impact | Short gap in live updates |
| Data-loss risk | None (events are in PostgreSQL) |
| Recovery | Browser reconnects (`retry: 5000` [CODE] `src/server/realtime/sse.ts:28`) with `Last-Event-ID`; the server replays from the Redis stream or re-reads state from PostgreSQL; streams also end every 270 s by design |
| Monitoring signal | SSE reconnect rate; delivery lag (p95 < 5 s target) |
| Safeguards | Existing polling fallback stays |

### 7. Vercel functions restart / redeploy
| | |
|---|---|
| User impact | In-flight requests may fail; open SSE streams drop |
| Data-loss risk | A request in flight is either committed (acknowledged) or rolled back (not acknowledged → client retries). Idempotency makes retries safe |
| Recovery | Client retry; SSE reconnect; DB pools recreated (`attachDatabasePool` [DOC Vercel functions package]) |
| Monitoring signal | 5xx spike at deploy; connection spike |
| Safeguards | **No deployments during exam windows** (runbook); rolling releases to avoid connection bursts [DOC Vercel connection-pooling guide] |

### 8. Learner refreshes during the exam
| | |
|---|---|
| User impact | Page reloads; the same attempt resumes with the server's remaining time |
| Data-loss risk | **Committed `main`:** unsaved edits made in the last ~2 s are lost. **Working tree:** unsaved edits restored from local storage if newer than the server copy |
| Recovery | `startOrResumeAttempt` returns the existing attempt and saved answers ([CODE] `attempts.ts:479+`) |
| Monitoring signal | Resume count per attempt; restored-answer count |
| Safeguards | `beforeunload` warning when unsaved; local recovery (working tree) must ship before high-stakes use |

### 9. Learner submits with unstable connectivity
| | |
|---|---|
| User impact | "Submitting…" for up to the retry window; then success, or a clear failure with answers kept |
| Data-loss risk | None. Submit is atomic and idempotent; a lost response is resolved by retry (`alreadySubmitted`) |
| Recovery | Single-flight submit with retries and a status check (working tree); if the deadline passes meanwhile, the server auto-submits with the saved answers |
| Monitoring signal | Submit retries; `alreadySubmitted` count; submit latency p99 |
| Safeguards | Never show "submitted" without server confirmation; exam-day support can verify status in the admin attempt view |

## Additional cases
| Case | Handling |
|---|---|
| WIF/OIDC auth failure on Vercel | Existing pooled connections continue; alert; fallback networking runbook (Static IPs). See [NETWORKING_AND_CONNECTIVITY.md](NETWORKING_AND_CONNECTIVITY.md) §5 |
| Connection exhaustion | Budgeted pools; alert at 70%; scale DB tier |
| Data corruption / bad deploy | PITR to a point before the incident (7-day window) |
| Region-wide outage (asia-south1) | Not covered initially (single-region). Documented risk; cross-region backups are decision D-6 |
