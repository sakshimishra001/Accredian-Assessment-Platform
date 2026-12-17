# Transactions, isolation and retries (Tasks 2.5 and 2.7)

Status: **retry handling implemented (Task 2.5). READ COMMITTED and UTC are configured in the MySQL
adapter, with a startup check (Task 2.7).** Nothing here has run against a MySQL server; all tests
use mocked databases or unconnected clients.

## Why READ COMMITTED is required on MySQL

The exam code was designed and tested on PostgreSQL READ COMMITTED. There every statement sees the
latest committed data. Its main pattern is *lock the row, then read it*:

```ts
await tx.assessmentAttempt.updateMany({ where: { id, status: IN_PROGRESS }, data: { status: IN_PROGRESS } }); // lock
const attempt = await tx.assessmentAttempt.findFirst(...);                                                   // read after lock
```

MySQL/InnoDB defaults to REPEATABLE READ. There a plain read uses a snapshot fixed at the
transaction's **first** plain read, and taking a lock later doesn't refresh it. Wherever a transaction
reads before it locks, the read after the lock can be stale:

| Path | What goes wrong under REPEATABLE READ | Found in |
|---|---|---|
| Exam start (`attempts.ts` `startOnce`) | It reads candidate, user and assessment before `lockOpen`. An extension, proctor lock or pause committed in between is missed, so `autoSubmitIfDue` can auto-submit an attempt that was just extended | Task 2.2 audit |
| Bulk time extension (`attempt-extension.ts` `grantOne`, several in one transaction) | Later grants read `extensionSeconds` from the first grant's snapshot and write an absolute total, which can overwrite a concurrent single extension | Task 2.2 audit |
| End Now (`assessments.ts` `applyTransition` → `attempt-close.ts` `closeRunningAttempts`) | `loadAssessment` fixes the snapshot. An attempt whose start finishes while End Now waits on the candidate lock is locked, but the following `findMany` misses it, so it stays IN_PROGRESS after the assessment has ENDED | Task 2.4 |

Under READ COMMITTED every statement takes a fresh snapshot, exactly as on PostgreSQL, so all three
paths are correct. InnoDB under READ COMMITTED also takes no gap locks for ordinary reads and updates,
which means fewer deadlocks. **These paths must not run on MySQL under REPEATABLE READ.**

## Central configuration (implemented in Task 2.7)

All of the following applies only to MySQL. PostgreSQL's configuration is not changed.

1. **Primary: the adapter's session settings** (`src/server/db-mysql-config.ts`, used by the factory
   in `db.ts`), so they apply to every pooled connection whatever the server default is. The option
   names and units were checked against the installed `mariadb` 3.4.5 types and, since Task 3.3F, on a
   real MySQL 8.4.13 server (`tests/integration-mysql/job-store.test.ts`):

   ```ts
   new PrismaMariaDb({
     host, port, user, password, database,                 // from DATABASE_URL (mysql://)
     timezone: "+00:00",                                   // driver: Dates sent and read as UTC
     initSql: [                                            // MYSQL_SESSION_INIT_SQL, built from MYSQL_SESSION_VARIABLES
       "SET SESSION transaction_isolation = 'READ-COMMITTED'",
       "SET SESSION time_zone = '+00:00'",
     ],
     foundRows: true,                                      // affected rows = rows matched (driver default; stated explicitly)
     connectionLimit: 5,                                   // DB_POOL_MAX; 10 for the worker (capacity analysis)
     minimumIdle: 1,                                       // 0 never opens a connection (see below); the default (= connectionLimit) keeps all open
     idleTimeout: 5,                                       // seconds; closes idle connections above minimumIdle
     connectTimeout: 10_000,                               // ms; driver default is 1 s
     acquireTimeout: 10_000,                               // ms
   })
   ```

   The adapter also sets `prepareCacheLength: 0` on pools it creates.

   - **`initSql` sets both session values on every new connection, and again after a connection
     reset** (the driver re-runs `initSql` when it resets a connection). The statements are generated
     from `MYSQL_SESSION_VARIABLES`, the same constant the startup check below expects, so the two
     can't drift apart. Their values are fixed constants, never input.
   - **Not the driver's `sessionVariables` option.** That was the original Task 2.7 setting. On MySQL
     8.4.13 with `mariadb` 3.4.5, sessions configured with it stayed at the server default,
     `REPEATABLE-READ`, and the driver's reset path skips it anyway. A real-server test keeps this
     covered as a regression check.
   - **`minimumIdle` is 1, not 0.** `mariadb` 3.4.5 only opens connections while the idle count is
     below `minimumIdle`, so with 0 the pool never opened a connection and every query failed with a
     pool timeout (`ER_GET_CONNECTION_TIMEOUT`). As a result **each application or worker process
     keeps at least one idle MySQL connection open**, and connection-capacity calculations must include
     it ([DATABASE_CONNECTION_CAPACITY.md](../phase-3a/DATABASE_CONNECTION_CAPACITY.md), "MySQL 8.4
     pool").
   - `time_zone` covers database-side time: `CURRENT_TIMESTAMP(3)` defaults, `NOW()`.
     `UTC_TIMESTAMP(3)`, which the job store uses, is UTC whatever the session time zone.
   - The adapter already writes and reads `Date` values as UTC.

2. **Defence in depth: the Cloud SQL instance flags** (engineering handover):

   | Flag | Value | Why |
   |---|---|---|
   | `transaction_isolation` | `READ-COMMITTED` | The server default, in case a connection skips the session settings (scripts, consoles, tools). Check the exact flag name in the Cloud SQL for MySQL 8.4 supported-flags list |
   | `default_time_zone` | `+00:00` | UTC for every session |
   | `sql_mode` | MySQL 8.4 default (includes `STRICT_TRANS_TABLES`) | Over-long values fail instead of being silently truncated |
   | `innodb_lock_wait_timeout` | 50 (default), or lower if exam latency requires | See "Lock wait timeouts" below |

   READ COMMITTED needs row-based binary logging, which is the MySQL 8.4 and Cloud SQL default
   (`binlog_format=ROW`). PITR uses the binary logs.

3. **Startup check** (`src/server/db-session-check.ts`):
   - **When:** only when `DB_PROVIDER=mysql`, from the Next.js instrumentation hook
     (`src/instrumentation.ts` → `instrumentation-db.ts`) and at the start of the outbox worker.
   - **How:** it opens one connection with the same settings, reads
     `@@session.transaction_isolation` and `@@session.time_zone`, and stops the process unless they
     are `READ-COMMITTED` and `+00:00`. The connection is always closed.
   - **Messages** name settings and values only, never credentials or the connection string.
   - **PostgreSQL startup is unchanged** (no check).

4. **Not chosen as the primary mechanism:** a per-transaction isolation option such as
   `$transaction(fn, { isolationLevel })` or the client's `transactionOptions`. It covers only
   interactive transactions and adds a `SET TRANSACTION` round trip each time. The session settings
   cover everything at no per-transaction cost.

## Retrying transient failures

**Owner:** `retryableTransaction(label, fn)` in `src/server/realtime/publish.ts`, using the policy in
`src/server/transaction-retry.ts`.

- **Opt-in only.** The plain `transaction(fn)` and every direct `db.$transaction` are unchanged and
  never retry.
- **Each attempt is a whole `transaction`:** the failed one was rolled back, and the retry runs the
  callback again from the start with fresh reads.

### Classification

| Failure | How it arrives | Treated as |
|---|---|---|
| Deadlock / write conflict | Prisma `P2034` (MySQL 1213; PostgreSQL 40001, 40P01) | Transient: `WRITE_CONFLICT_OR_DEADLOCK` |
| MySQL lock wait timeout | Prisma `P2039`, `meta.driverAdapterError.cause = { kind: "mysql", code: 1205 }` | Transient: `LOCK_WAIT_TIMEOUT` |
| Everything else: validation, authorization, business conflicts, `P2002` unique, `P2003` foreign key, `P2028` transaction timeout, other database errors | — | Permanent, never retried |

### Policy

| Database | Attempts | Retries | Backoff |
|---|---|---|---|
| PostgreSQL | 1 | none | — |
| MySQL | up to 3 | deadlock / write conflict only | full jitter, random in [0, min(200, 20·2ⁿ⁻¹)) ms |

- **PostgreSQL gets no retries, so its behaviour is exactly as before.** Enabling them there is a
  separate decision: it would mean changing `TRANSACTION_RETRY_POLICIES.postgresql`.
- **Lock wait timeouts are classified but not retried.** The request has already waited
  `innodb_lock_wait_timeout`, and a second wait would outlast any request budget. The error surfaces,
  and the exam client's own retries (autosave) take over. A long lock wait points at a blocking
  transaction that should be fixed, not hidden.

Retries are logged as JSON on `console.warn`: `db.transaction_retry` and
`db.transaction_retry_exhausted`, with the label, kind, attempt and delay. Logs contain no data.

### Why a retry can't duplicate side effects

1. **Database writes:** the failed attempt was rolled back. The retry writes once, atomically.
2. **Monitoring events:** each attempt has its own event queue (`withMonitoringEvents`), published only
   when that attempt commits. A failed attempt's events are dropped, never published. The retry loop
   sits *outside* the event scope; a test fails if it is moved inside.
3. **Everything else:** an operation is opted in only after its callback has been checked to have no
   effect outside the transaction:
   - no writes through the root `db` client;
   - no storage, email or network calls;
   - no `try/catch` that continues after a failed statement (MySQL rolls back the whole transaction on
     a deadlock);
   - no non-idempotent in-memory state;
   - IDs such as `operationId` are generated before the transaction, so a retry reuses them;
   - the in-process `limitsCache` holds immutable data, so writing it again is harmless.

### Opted-in operations (18)

`tests/unit/retryable-transaction.test.ts` pins this list.

| Service | Operations |
|---|---|
| `attempts.ts` | start, start view, clock, view, overview (and its close-if-due), save, submit, proctoring event, close expired |
| `attempt-extension.ts` | single and bulk extension |
| `assessment-pause.ts` | pause, resume |
| `attempt-termination.ts` | single and bulk termination |
| `attempt-lock.ts` | lock |
| `assessments.ts` | status transitions, including End Now |

**Deliberately not opted in:**
- File uploads and removals (`withOpenAttempt`): they interact with stored objects that are written
  before the transaction and deleted on failure. They need their own review.
- Admin create, update and delete operations, question papers and imports: these aren't concurrency
  hot spots, and a failure is shown to the admin, who can retry.

## Remaining risks

- **READ COMMITTED is configured (Task 2.7) but not yet observed on a real server.** The three
  stale-snapshot paths above depend on it. Retries don't replace it: under REPEATABLE READ a retry
  would still read a stale snapshot. The startup check refuses to run if the session isn't
  READ COMMITTED.
- **Nothing has been checked against a real server:** the MySQL error shapes (1213 → P2034,
  1205 → P2039), deadlock frequency, and the setting names all need verifying (Task 2.9).
- **Retries add latency:** up to about 2 × 200 ms backoff plus re-running the work, only after
  deadlocks.
