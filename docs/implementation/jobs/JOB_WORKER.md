# Background job worker

The job worker is a separate process from the web server. It runs durable jobs from the `jobs` table.
Today it has one job, `assessment.time_sweep`, recorded every 30 seconds.

Each sweep does what the request paths already do when someone opens a page:
- It opens and ends assessments on time (SCHEDULED → ACTIVE → ENDED). An assessment that ends while paused has the pause credited to its running attempts first.
- It closes attempts whose effective deadline has passed. They become `AUTO_SUBMITTED` at that deadline, with their answers kept.

So exams close within about 30 seconds (plus a few seconds' scheduling check), whether or not anyone visits a page. The request-time checks stay in place as a backstop.

## Commands

| Purpose | Command |
|---|---|
| Compile (at image build time, with the same `DB_PROVIDER` as `npm run build`) | `npm run build:scripts` |
| Run, production (plain `node`; no tsx, Prisma CLI or other dev dependency) | `npm run jobs:start`, i.e. `node --conditions=react-server --enable-source-maps dist/scripts/job-worker.mjs` |
| One controlled run: schedule this slot, run what is due, exit | `npm run jobs:start -- --until-idle` |
| Development, from source | `npm run jobs:work` (optionally `-- --until-idle`) |

Migrations are a separate deployment step (`npm run db:deploy:mysql`). The worker never applies them.

You can run several worker copies; each job is claimed by exactly one of them. One worker is enough for the time sweep.

## Environment

The worker validates the same environment as the web server when it starts, and exits with a message if anything is wrong. Give it the web server's environment. The variables that matter to the worker are:

| Variable | Required | Notes |
|---|---|---|
| `DB_PROVIDER` | yes (`mysql`) | Must match the database the scripts were compiled for. Otherwise the worker refuses to start. |
| `DATABASE_URL` | yes | `mysql://user:password@host:3306/database`. The database name must not contain "test" in production. |
| `DB_POOL_MAX` | no (default 5) | The worker needs only a few connections. 2–5 is enough. |
| `NODE_ENV` | `production` | Turns on the production configuration checks. |
| `APP_URL`, `STORAGE_DRIVER` (+ its settings), `EMAIL_PROVIDER`, `MALWARE_SCANNER`, `TRUST_PROXY`, `EXAM_OPTION_TOKEN_SECRET` | yes in production | Validated exactly as for the web server (see `src/server/env.ts`). |
| `REDIS_DRIVER=upstash`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | recommended | Without them, the worker's live "attempt auto-submitted" updates don't reach dashboards on the web servers. The dashboards still show the change when they next poll. |

At startup on MySQL the worker also checks that its database sessions run READ COMMITTED in UTC, as the web server does.

## Logs

The worker logs one JSON line per event. Logs contain no payloads, SQL, values or credentials. Error entries name the error class only.

| Event | Meaning |
|---|---|
| `worker.config` | Which database, which job types, which mode |
| `worker.started` | Continuous mode began |
| `job_scheduled` | This 30 s slot's sweep was recorded (with its dedupe key) |
| `job.claimed` | A worker took a job |
| `assessment.time_sweep` | The sweep ran: `assessmentsDue` (status moves found) and `attemptsClosed` |
| `job.succeeded` | The job finished |
| `job.retry`, `job.dead` | A failed sweep is retried within its 30 s slot, at most 3 attempts. The next slot's sweep runs regardless. |
| `job.recovered` | A job whose worker crashed was taken back |
| `worker.stopping`, `worker.stopped` | Shutdown, with `settled` and `abandoned` counts |

## Shutdown and recovery

**First SIGTERM or SIGINT.**
1. Scheduling and claiming stop at once.
2. A running sweep gets up to 8 seconds to finish. Set the orchestrator's stop timeout above that, e.g. Docker's default of 10 s.
3. A sweep that reaches its safe point (between the status step and the attempt step) is released, and its attempt is given back. A finished sweep is recorded normally.
4. The process exits 0.

**Second signal.** The worker exits at once.

**Crash, kill, or grace period exceeded.**
- Nothing is written.
- The job's lease (60 s, renewed every 20 s while it runs) expires by database time.
- The next worker pass of any copy recovers the job and retries it, counting the attempt.
- Every write after a claim must match that exact claim and an unexpired lease. A worker that lost its lease therefore can't overwrite a newer claim's result.

**Database unreachable.** The worker keeps running and backs off between passes, up to 30 s, then resumes by itself.

## Where it lives

- `scripts/job-worker.ts`: the entry point.
- `src/server/jobs/worker.ts`: registered handlers and recurring jobs.
- `src/server/jobs/handlers/assessment-time-sweep.ts`: the handler. It reuses `syncTimeBasedStatuses` and `closeExpiredAttempts`, adding no rules of its own.
- `src/server/jobs/runner.ts`, `scheduler.ts`, `store-*.ts`: claiming, leases, retries, scheduling and SQL.

Tests:
- `tests/unit/job-worker.test.ts`: in-memory.
- `tests/integration-mysql/job-worker.test.ts`: real MySQL.
- `tests/integration-mysql/job-store.test.ts`, `tests/integration/job-store.test.ts`: the store on each database.
