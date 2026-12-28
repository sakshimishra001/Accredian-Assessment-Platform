# Monitoring and alerts (P0 WP8)

**Status:** signals implemented in the app (A); alert policies must be created in Cloud Monitoring
(B). Thresholds are proposals; tune them after the staging load test.

## Signals the app provides

| Signal | Where | Meaning |
|---|---|---|
| `GET /api/health/live` | web | Process is up (no dependencies checked) |
| `GET /api/health/ready` | web | Database answers in time; 503 otherwise |
| `ops.check` log line + exit code | `node dist/scripts/ops-check.mjs` (worker image), Cloud Run Job every 5 min | Worker, outbox and retention health. Exit 1 = critical problem, 2 = check couldn't run |
| `server.error` | web logs (ERROR, Error Reporting format) | An unexpected server error; grouped in Cloud Error Reporting |
| `request.rate_limited` | web logs (WARN) | A user hit a per-user request limit (P1 item 14) |
| `db.busy` | web logs (WARN) | A request got "server busy" (pool or transaction wait exhausted, WP6) |
| `malware_scan.unavailable` | web logs | clamd unreachable; uploads refused (WP4) |
| `redis.fallback` | web logs | Upstash failing; this instance fell back to memory (WP5) |
| `job.dead`, `job.lease_lost` | worker logs | A background job gave up or lost its lease |
| `proctoring.evidence_purge_failed` | worker logs | A snapshot couldn't be deleted (WP7) |
| Outbox `communication_logs` status | DB (counted by `ops.check`) | Emails pending, sent, failed |

`ops.check` problem codes: `worker_time_sweep_stale`, `worker_evidence_purge_stale`, `jobs_stuck`,
`outbox_overdue`, `evidence_retention_overdue` (critical); `jobs_dead`, `emails_failed` (warning).

## Setting up the ops check

```sh
gcloud run jobs create ops-check --image <worker-image> --region <region> --project <project> \
  --command node --args=--conditions=react-server,dist/scripts/ops-check.mjs \
  --set-secrets DATABASE_URL=<secret>:latest --set-env-vars NODE_ENV=production,<same non-secret settings as the worker> \
  --max-retries 0 --task-timeout 60s
gcloud scheduler jobs create http ops-check-every-5-min --schedule "*/5 * * * *" --location <region> \
  --uri "https://<region>-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/<project>/jobs/ops-check:run" \
  --http-method POST --oauth-service-account-email <scheduler-sa>
```

The job needs the same production settings as the worker (production validation runs at start).

## Alert policies (create in Cloud Monitoring; notify the on-call channel)

| # | Alert | Condition | Severity |
|---|---|---|---|
| 1 | Web down | Uptime check on `/api/health/ready` fails from 2 regions for 2 min | Page |
| 2 | Ops check critical | Log-based metric on `jsonPayload.evt="ops.check" AND jsonPayload.ok=false`, ≥ 1 in 10 min; **or** ops-check job execution failed | Page |
| 3 | Ops check missing | No `ops.check` log line for 15 min (scheduler or job broken) | Page |
| 4 | Server busy | Log-based metric `db.busy` > 20 per minute for 3 min | Page during exams |
| 5 | 5xx rate | Cloud Run request count with 5xx > 2 % for 5 min | Page |
| 6 | Latency | Cloud Run p95 latency > 3 s for 5 min (WP6 pass mark) | Warn |
| 7 | Cloud SQL | CPU > 80 % for 10 min; connections > 80 % of `max_connections`; storage > 85 % | Warn |
| 8 | Scanner | Any `malware_scan.unavailable` for 5 min | Page during exams |
| 9 | Redis | `redis.fallback` > 10 in 5 min | Warn |
| 10 | Worker restarts | Worker service restarts > 3 in 15 min | Page |
| 11 | Backups | Cloud SQL backup failed (Cloud SQL activity log) | Warn |
| 12 | Email | `ops.check` warning `emails_failed` 3 runs in a row | Warn |
| 13 | New error type | Cloud Error Reporting: notify on a new error group or a spike | Page during exams |
| 14 | Rate limiting | `request.rate_limited` > 20 in 5 min (a client looping, or limits too tight) | Warn |

## Dashboard (one page, for exam day)

Cloud Run: requests, 5xx, p95 latency, instance count (web, worker). Cloud SQL: CPU, connections,
active transactions. Log-based counts: `db.busy`, `malware_scan.unavailable`, `redis.fallback`.
Latest `ops.check` metrics: emails overdue/failed, stuck jobs, time-sweep age.
