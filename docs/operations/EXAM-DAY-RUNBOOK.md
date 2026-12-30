# Runbook: exam day (P0 WP8)

**Status:** draft (A). Fill in names, phone numbers and the channel before the first live exam.

| Role | Who | Contact |
|---|---|---|
| Exam coordinator (learners, decisions about the exam) | _to name_ | |
| On-call engineer (platform) | _to name_ | |
| Backup engineer | _to name_ | |
| GCP / Cloud SQL admin | _to name_ | |

## T-7 days

- [ ] Assessment published with the right window, duration, proctoring settings, candidates and
      exam credentials; a test learner has taken it on staging-equivalent settings.
- [ ] Load test at the expected learner count passed on staging (WP6 pass mark: 0 failures,
      p95 < 3 s).
- [ ] Credential emails sent and spot-checked in Gmail and Outlook inboxes (WP3).
- [ ] No deployment planned within 24 h before the exam (change freeze).

## T-1 day

- [ ] On-demand Cloud SQL backup taken (`BACKUP-AND-RESTORE.md` §1).
- [ ] Cloud Run web `min-instances` raised for the exam window (proposal: 2) so the first learners
      don't wait for cold starts; worker running (1 instance).
- [ ] `ops.check` green for the last 24 h; no open alerts.
- [ ] clamd service healthy (upload a small file on staging/production test assessment).
- [ ] On-call engineer confirmed; dashboard bookmarked.

## T-30 minutes

- [ ] `/api/health/ready` 200; dashboard normal; latest `ops.check` `"ok":true`.
- [ ] Coordinator and on-call engineer in the agreed channel.

## During the exam: symptoms and first actions

| Symptom | Check | Action |
|---|---|---|
| Learners see "The exam server is very busy" | `db.busy` count, Cloud SQL CPU/connections | Retries are automatic (start: 4 tries; submit: 4). If sustained > 3 min: raise Cloud Run max instances only if Cloud SQL has spare connections; otherwise raise the Cloud SQL tier (brief restart: **only between exams**) |
| Learners can't sign in | `/api/health/ready`, 5xx rate, `auth.login_throttled` audit entries | Throttled IP (many learners behind one NAT) → check `TRUST_PROXY_HOPS` (WP2). Database down → see "Database down" |
| Uploads refused "virus scanner unavailable" | `malware_scan.unavailable` logs, clamd service | Restart clamd. Answers can still be typed; the coordinator may extend time for affected learners |
| Proctor dashboard not updating live | `redis.fallback` logs | Upstash outage: each instance falls back to its own memory. Proctors refresh the page; exam taking is unaffected |
| Timers didn't end an attempt / assessment didn't open on time | `ops.check` `worker_time_sweep_stale` | Restart the worker. Pages also apply time rules when opened, so learners aren't blocked meanwhile |
| Emails not arriving | `outbox_overdue` | Restart outbox worker; check relay (Workspace admin console) |
| Database down | Cloud SQL status | Cloud SQL fails over automatically with HA (about 1 min). Learners' answers are saved in the browser and retried; tell the coordinator. If down > 10 min: coordinator decides on pausing the assessment (admin: Pause) and extending time |
| Wrong data / mass mistake (e.g. wrong assessment published) | — | Don't fix by hand in SQL. Pause the assessment; coordinator decides; follow `BACKUP-AND-RESTORE.md` §2 if data must be restored |

Pausing an assessment and extending time are admin actions in the app (audited). Record every
action with the time in the incident log.

## After the exam

- [ ] All attempts submitted or auto-submitted (admin view); `ops.check` green.
- [ ] Snapshots deleted 24 h after attempts end (`proctoring.evidence_purged` audit entries next day).
- [ ] Web `min-instances` back to the normal value.
- [ ] Write up any incident: timeline, impact (learners affected), cause, follow-ups.
