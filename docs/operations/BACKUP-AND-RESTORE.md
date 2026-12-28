# Runbook: database and file backups, restore drill (P0 WP8)

**Status:** procedure written (A). Running it is engineering work on GCP (B). None of these commands
have been run against a real project yet. Replace `<project>`, `<instance>`, `<region>` and
the bucket names; never paste real connection strings or passwords into tickets or chat.

## What must be recoverable

| Data | Where | Backup |
|---|---|---|
| Everything in MySQL (users, assessments, attempts, answers, results, audit) | Cloud SQL for MySQL 8.4 | Automated daily backups + **point-in-time recovery (PITR)** |
| Uploaded files (question materials, answer files) | GCS bucket `GCS_BUCKET` | **Object versioning** + soft delete |
| Proctoring snapshots | GCS bucket `GCS_EVIDENCE_BUCKET` | **Not backed up on purpose**: deleted 24 h after the attempt (WP7) |
| Redis (Upstash) | Upstash | Not needed: presence, caches and throttles only (rebuilt automatically) |

Targets (proposed; confirm with the owner): **RPO ≤ 5 minutes** (PITR), **RTO ≤ 1 hour**.

## 1. One-time setup

```sh
# Daily automated backups at 21:30 UTC (03:00 IST, outside exam windows), kept 30 days, with PITR
# (binary logs kept 7 days).
gcloud sql instances patch <instance> --project <project> \
  --backup-start-time 21:30 --retained-backups-count 30 \
  --enable-bin-log --retained-transaction-log-days 7

# Deletion protection on the instance.
gcloud sql instances patch <instance> --project <project> --deletion-protection

# File bucket: keep old versions of overwritten or deleted objects for 30 days.
gcloud storage buckets update gs://<files-bucket> --versioning
gcloud storage buckets update gs://<files-bucket> --soft-delete-duration=30d
```

Add a lifecycle rule on the files bucket that deletes **non-current** versions after 30 days. On
the evidence bucket, use the WP7 backstop rule only (delete `proctoring/` objects older than 3 days).
**No versioning** there: it would keep the images WP7 deletes.

Before a large exam (or a migration), take an on-demand backup:

```sh
gcloud sql backups create --instance <instance> --project <project> --description "before <exam or change>"
```

## 2. Restore: point in time (wrong data written, bad migration)

Always restore into a **new** instance first; never over the live one.

```sh
# Clone the instance as it was at a moment (UTC, just before the incident).
gcloud sql instances clone <instance> <instance>-restore-YYYYMMDD \
  --project <project> --point-in-time "2027-01-15T09:41:00Z"
```

Then:
1. Connect read-only to the clone and check the data you need (row counts, the attempts or
   assessments affected).
2. Choose one of:
   - **Repair the live database** from the clone: export the affected rows and import them through a
     reviewed script. Preferred: it keeps everything written after the incident.
   - **Switch the app to the clone:** stop the web and worker services, point `DATABASE_URL` (Secret
     Manager) at the clone, start the worker, then the web service. Everything written after the
     chosen time is lost.
3. Record what was done in the incident log.

## 3. Restore: whole instance lost

```sh
gcloud sql backups list --instance <instance> --project <project>
gcloud sql instances create <instance>-new --project <project> --database-version MYSQL_8_4 --region <region> --tier <same tier>
gcloud sql backups restore <backup-id> --restore-instance <instance>-new --backup-instance <instance> --project <project>
```

Recreate the app user (same name, a new password in Secret Manager), point `DATABASE_URL` at the new
instance, run `npx prisma migrate status` (it should report no pending migrations), then start the
worker and the web service.

## 4. Restore a deleted or overwritten file

```sh
gcloud storage ls --all-versions gs://<files-bucket>/<key>
gcloud storage cp gs://<files-bucket>/<key>#<generation> gs://<files-bucket>/<key>
# Soft-deleted (versioning off at the time):
gcloud storage restore gs://<files-bucket>/<key>#<generation>
```

## 5. Restore drill: before go-live and then quarterly

1. Pick a time 10 minutes ago; clone with PITR (section 2) into `<instance>-drill`.
2. Time it. Compare row counts of `users`, `assessments`, `assessment_attempts`, `attempt_responses`
   and `audit_logs` with production at that moment (expect production ≥ clone, with small
   differences only for the last 10 minutes).
3. Run the app's readiness check against the clone (a local container with `DATABASE_URL` pointing at
   it through the Cloud SQL proxy): `GET /api/health/ready` must answer 200.
4. Restore one file version (section 4) in the staging bucket.
5. Delete the drill instance. Record date, duration (the RTO actually achieved) and problems in the
   drill log. **Pass:** clone usable within 1 hour and data within 5 minutes of the chosen time.
