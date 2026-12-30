# Runbook: learner data requests (access, correction, deletion)

**Status:** draft (WP7). Agreed approach: data requests are handled **manually** with this runbook; there
is no self-service screen. **Owner: _to be named_** (open decision in the remediation plan). Legal should
confirm the response deadline and what must be kept as an academic record.

## 1. Receive and log the request

1. Requests arrive through the exam coordinator or the programme office (as the privacy notice says).
2. Record in the data-request register (a restricted spreadsheet or ticket queue, **not** in this
   repository): date received, requester, kind (access / correction / deletion), assessments named,
   due date, owner.
3. **Verify identity** before giving out or changing anything: the request must come from the learner's
   registered email address (the one they sign in with), or be confirmed from it. Never send data to
   a different address.

## 2. Find the learner

Run read-only queries against a **read replica or a fresh backup restore**, not the production primary
during an exam window. Use the Cloud SQL proxy or Cloud SQL Studio with a read-only user. Never paste
connection strings or results into chat tools or tickets; export results to the restricted register
location.

```sql
SELECT id, email, name, role, status, createdAt, lastLoginAt FROM users WHERE email = LOWER(TRIM(?));
```

Note the user `id` (`:learner` below).

## 3. Access request: what is held

| Data | Table(s) | Query (read-only) |
|---|---|---|
| Account | `users` | row above (never export `passwordHash`) |
| Batches | `batch_members`, `batches` | `SELECT b.name FROM batch_members m JOIN batches b ON b.id = m.batchId WHERE m.userId = :learner` |
| Assessments assigned | `assessment_candidates` | `SELECT assessmentId, createdAt FROM assessment_candidates WHERE learnerId = :learner` |
| Attempts, scores | `assessment_attempts` | `SELECT id, assessmentId, attemptNumber, status, startedAt, submittedAt, terminatedAt, terminationReason FROM assessment_attempts WHERE learnerId = :learner`; marks are in `attempt_responses` and on the results screens |
| Answers | `attempt_responses` | by `attemptId IN (…)` |
| Uploaded answer files | `answer_attachments`, `stored_files` | file names and sizes; the files themselves through the admin UI |
| Proctoring events | `proctoring_events` | by `attemptId IN (…)`: event type, time, severity (no images) |
| Proctoring snapshots | `proctoring_evidence` | normally **none**: deleted 24 h after the attempt ended. Any still present are listed by `attemptId` |
| Proctoring consent | `proctoring_consents` | `SELECT assessmentId, attemptId, noticeVersion, consentedAt, ipAddress FROM proctoring_consents WHERE learnerId = :learner` |
| Proctor messages | `proctor_notifications` | by `attemptId IN (…)` |
| Emails sent | `communication_logs` | `WHERE recipientUserId = :learner OR recipientEmail = :email` (subject, status, time) |
| Sign-ins, audit | `audit_logs`, `sessions` | `audit_logs WHERE actorId = :learner` (action, time, IP); active `sessions` |

Send the learner a summary (and, where asked, a copy) through the verified address. Do not include
other learners' data, proctor identities beyond what the learner already saw, or internal notes that
legal says are exempt.

## 4. Correction request

Name or email corrections: an administrator edits the learner in the admin UI (audited). Exam answers
and scores are **not** corrected through a data request; route disputes to the examiner/re-evaluation
process.

## 5. Deletion request

1. **Check what must be kept.** Attempts, answers, scores, proctoring events and consent records form
   the academic record. Legal decides whether a deletion request overrides that; record the decision
   in the register.
2. **Snapshots:** already deleted automatically 24 h after each attempt. If any are still present
   (worker down, deletion failing), fix the worker and let it delete them; check
   `proctoring.evidence_purge_failed` logs.
3. **Account:** if the learner has no attempts that must be kept, an administrator disables the
   account (UI). Full row deletion is not available in the app (foreign keys are `Restrict` to protect
   exam records). It needs a reviewed, tested script run by the platform owner against a backup-first
   production change; **do not run ad-hoc `DELETE` statements.**
4. Confirm completion to the learner from the verified address and close the register entry.

## 6. Deadlines and escalation

- Acknowledge within 3 working days; complete within the period legal sets (placeholder: 30 days).
- Anything unclear (third-party data, disputes, law-enforcement requests): escalate to legal before
  replying.
