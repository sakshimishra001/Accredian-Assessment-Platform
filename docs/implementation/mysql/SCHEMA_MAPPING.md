# MySQL 8.4 schema mapping (Task 2.1)

Status (2026-12-17): **MySQL 8.4 is the application's only database.** `prisma/schema.prisma` and
`prisma/migrations` are canonical (Stage 1); the former PostgreSQL schema and its 27 migrations were
removed in Stage 2, and the old demo data is discarded (no data migration). See
[CLIENT_TOOLING.md](CLIENT_TOOLING.md).

This document records how the schema was mapped from the former PostgreSQL schema; the "PostgreSQL"
columns below explain where each MySQL choice came from. Items under
[Still to verify](#still-to-verify-on-a-real-mysql-84-server) predate the MySQL integration suites.

## Files

| File | Purpose |
|---|---|
| `prisma/schema.prisma` | MySQL schema (the application's only schema): the former PostgreSQL schema with the mappings below |
| `prisma.config.ts` | Prisma CLI config for it. It reads only `MYSQL_DIRECT_URL` |
| `prisma/migrations/migration_lock.toml` | `provider = "mysql"`. A new history, separate from the former PostgreSQL one (removed in Stage 2) |
| `prisma/migrations/20261130112815_baseline/migration.sql` | Baseline: 29 tables, their indexes, 62 foreign keys |
| `prisma/migrations/20261207090000_jobs/migration.sql` | Task 3.3: the `jobs` table and its 3 indexes (no foreign keys). See [Jobs table](#jobs-table-task-33) |
| `tests/unit/mysql-schema-parity.test.ts` | Type-mapping, column-size, index-limit, collation and migration-drift checks (the PostgreSQL parity checks were removed with that schema) |
| `tests/unit/job-dedupe-key.test.ts` | Offline DDL checks for the case-sensitive `jobs.dedupeKey` |
| `docs/implementation/mysql/JOBS_DEDUPE_CHECK.sql` | Behaviour check for `jobs.dedupeKey` on a disposable MySQL 8.4 database (rolled back) |
| `docs/implementation/mysql/DATA_AUDIT.sql` | Historical: read-only PostgreSQL queries that found data which wouldn't fit. Not needed now that no data is migrated |

## Global decisions

| Topic | PostgreSQL | MySQL 8.4 |
|---|---|---|
| Character set / collation | UTF8 database; deterministic comparisons | `utf8mb4` / `utf8mb4_0900_as_ci` on **every table**: case-insensitive, accent-sensitive, NO PAD |
| IDs (`cuid()`), foreign-key columns, other short strings | `TEXT` | `VARCHAR(191)` (Prisma's MySQL default, stated explicitly on every field) |
| Longer text | `TEXT` | `VARCHAR(255/254/512)`, `TEXT` or `MEDIUMTEXT`, sized from validation limits (table below) |
| `String[]` | `TEXT[]` with `DEFAULT '{}'` | `JSON` array of strings, **no database default** |
| `DateTime` | `TIMESTAMP(3)` (no time zone), UTC | `DATETIME(3)`, UTC (see [Time zone](#time-zone-utc)) |
| `Json` | `JSONB` | `JSON`; no JSON column has a database default |
| `Decimal` | `DECIMAL(7,2)` | `DECIMAL(7,2)`, unchanged |
| `Int` / `Boolean` | `INTEGER` / `BOOLEAN` | `INT` / `TINYINT(1)` |
| Enums | `CREATE TYPE … AS ENUM` | Inline `ENUM(...)` per column; same values in the same order |
| Relations | 62 foreign keys | The same 62: 24 `CASCADE`, 23 `RESTRICT`, 15 `SET NULL` on delete; all `ON UPDATE CASCADE` (Prisma's default, as on PostgreSQL) |
| Unique constraints, indexes, table names | — | Identical `@unique`, `@@unique`, `@@index` and `@@map` |

### Collation is set per table in the migration SQL

Prisma's MySQL migration generator ends every `CREATE TABLE` with
`DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`. That overrides the database default.
`utf8mb4_unicode_ci` is accent-insensitive and pads trailing spaces, so it's **not** the approved
behaviour.

The baseline was generated offline and then edited in one way only: those 29 clauses now read
`utf8mb4_0900_as_ci`. The `jobs` migration (Task 3.3) received the same one-clause rewrite. The
parity test checks this in three ways:
- it **fails if any MySQL migration contains another collation or character set**, or a
  `CREATE TABLE` without the approved clause. The single exception is the column collation of
  `jobs.dedupeKey` ([Case-sensitive `dedupeKey`](#case-sensitive-dedupekey-task-33b)), listed by
  name in the test;
- it **fails if a migration after the baseline alters, drops, renames or indexes an earlier
  table**. Later migrations may only add tables (with their indexes and foreign keys);
- it re-runs the generator on the whole schema and **fails if the statements of the baseline and the
  later migrations, taken together, differ from fresh output in anything else**. Each statement must
  appear exactly once. They are compared as a sorted list, because fresh output puts every foreign
  key after every table.

The same rewrite will be needed for every future MySQL migration that creates a table. The test
enforces that. All tables must share one collation in any case: MySQL refuses foreign keys between
string columns with different collations.

A future migration that changes an existing table can't be checked this way without a database.
The second check fails first, so the drift check must be redesigned then (for example a
`--from-migrations` diff against a disposable MySQL shadow database).

## String column sizes

Every `String` field not listed here is `VARCHAR(191)`. Limits are from `src/lib/validation/*`
unless noted. `TEXT` holds 65,535 bytes, which is at least 16,383 characters even if every
character takes 4 bytes. `MEDIUMTEXT` holds 16 MB.

| Field | MySQL | Limit that sized it |
|---|---|---|
| `User.email` | `VARCHAR(254)` | `.max(254)`; stored lower-cased |
| `User.name` | `VARCHAR(255)` | 120 |
| `Session.userAgent` | `VARCHAR(512)` | truncated to 500 (`auth/session.ts`) |
| `ProctoringConsent.userAgent` | `VARCHAR(512)` | truncated to 512 (`services/attempts.ts`, WP7) |
| `Course.name`, `Batch.name` | `VARCHAR(255)` | 120 |
| `Course.description` | `TEXT` | 2,000 |
| `Question.text`, `Question.guidance` | `TEXT` | 5,000 |
| `QuestionOption.text` | `TEXT` | 1,000 |
| `Assessment.name`, `QuestionPaper.name` | `VARCHAR(255)` | 200 |
| `Assessment.description`, `QuestionPaper.description` | `TEXT` | 5,000 |
| `Assessment.instructions`, `QuestionPaper.instructions` | `TEXT` | 10,000 |
| `QuestionPaper.sourceFileName` | `VARCHAR(255)` | 255 |
| `QuestionPaper.reviewNote` | `TEXT` | no limit found (no current writer) |
| `PaperSection.title` | `VARCHAR(255)` | 200 |
| `PaperSection.instructions` | `TEXT` | 5,000 |
| `AssessmentAttempt.terminationReason`, `AttemptTimeExtension.reason` | `TEXT` | 500 |
| `AttemptResponse.textAnswer` | `MEDIUMTEXT` | 20,000 (`MAX_TEXT_ANSWER`) |
| `AttemptResponse.examinerComment` | `TEXT` | 5,000 |
| `StoredFile.storageKey`, `ProctoringEvidence.storagePath` | `VARCHAR(255)` | server-generated keys |
| `StoredFile.fileName` | `VARCHAR(255)` | sanitised original name |
| `PaperQuestionMaterial.description` | `TEXT` | 500 |
| `CommunicationTemplate.name` | `VARCHAR(255)` | 120; **unique, now case-insensitive** |
| `CommunicationTemplate.trigger`, `.subject` | `VARCHAR(255)` | 200 |
| `CommunicationTemplate.body` | `MEDIUMTEXT` | 20,000 |
| `CommunicationTemplate.fromName`, `CommunicationLog.fromName` | `VARCHAR(255)` | 120 |
| `CommunicationTemplate.fromEmail`, `.replyTo` | `VARCHAR(254)` | email |
| `AssessmentCommunicationSetting.overrideSubject` | `VARCHAR(255)` | 200 |
| `AssessmentCommunicationSetting.overrideBody` | `MEDIUMTEXT` | 20,000 |
| `CommunicationLog.recipientEmail`, `.fromEmail`, `.replyTo` | `VARCHAR(254)` | email |
| `CommunicationLog.subject` | `VARCHAR(512)` | rendered subject: template (200) plus variables |
| `CommunicationLog.error` | `TEXT` | truncated to 1,000 (`email/outbox.ts`) |
| `CommunicationLog.textBody`, `.htmlBody` | `MEDIUMTEXT` | rendered from a 20,000-character body |
| `ProctorNotification.message` | `TEXT` | 300 |
| `Job.lastError` | `TEXT` | shortened by the application before writing (the job runner, a later task) |

Notable fields left at `VARCHAR(191)`:
- `Question.topic` (100), `QuestionPaper.subject` (100);
- `Course.code` (20), `Batch.code` (30);
- `ExamCredential.codeHash` and `User.passwordHash` (bcrypt, 60);
- token hashes and `StoredFile.sha256` (64);
- `AssessmentAttempt.focusLastIncidentId` (64);
- `AuditLog.action` / `entityType` / `entityId`, `ipAddress`, `mimeType`, `extension`,
  `storageDriver`, `provider`, `providerMessageId`, `scannedBy`, `dedupeKey`;
- `Job.type`, `Job.leaseOwner`, `Job.dedupeKey` (application-generated identifiers).

### Index key sizes

Under `utf8mb4` a `VARCHAR(n)` key takes up to 4n bytes. The InnoDB limit is 3,072 bytes.

| Key | Size |
|---|---|
| Widest composite of two IDs, or `entityType` + `entityId` | 1,528 bytes |
| `Batch (courseId, name)` | 1,784 bytes |
| `User.email` | 1,016 bytes |
| `storageKey`, `storagePath`, `CommunicationTemplate.name` | 1,020 bytes |
| `Job.dedupeKey` | 764 bytes |
| `Job (status, runAt)`, `Job (status, leaseExpiresAt)` | Under 20 bytes (ENUM and DATETIME(3)) |

The test checks every key and fails if a `TEXT` column is ever indexed.

## JSON array columns

`PaperQuestion.allowedFileTypes` and `AttemptResponse.selectedOptionIds` are `String[]` with
`@default([])` on PostgreSQL. On MySQL they are `Json` (`JSON NOT NULL`) with **no** default. That
avoids relying on MySQL expression defaults and on Prisma's support for JSON defaults.

Consequence for the application (a later task, not done here): every create must supply `[]`
explicitly. Known create sites:

| File | Line | Note |
|---|---|---|
| `src/server/services/files.ts` | 183 | Relies on the default today |
| `src/server/services/attempts.ts` | 1017 | |
| `src/server/services/question-import.ts` | 202–203 | |
| `src/server/services/question-papers.ts` | 499, 517, 691 | |

Reads also change: Prisma returns `JsonValue` instead of `string[]`, so the MySQL client will need
narrowing or validation where these columns are read.

## Collation consequences

`utf8mb4_0900_as_ci` matches the application's PostgreSQL behaviour, where case-insensitive filters
use `mode: "insensitive"`. Equality and `LIKE` are case-insensitive, accent-sensitive and NO PAD
(`'a'` ≠ `'a '`).

**Effects on unique keys:**
- `User.email`, `Course.code` and `Batch.code` are normalised on write, so nothing changes.
- `Batch (courseId, name)`: the database now enforces the case-insensitive rule the application
  already checks.
- `CommunicationTemplate.name`: approved to become case-insensitively unique.

**Follow-up for a later task:** `duplicateTemplate` (`src/server/services/communication.ts`, around
line 101) compares names case-sensitively in JavaScript. On MySQL it can pick a name that already
exists apart from case, and then fail with "name already exists". Lower-case the names before
comparing.

`ORDER BY` on names follows the collation, so alphabetical order can differ slightly from
PostgreSQL's.

## Jobs table (Task 3.3)

The generic background-jobs table (ADR-007) has the same model on both databases: `Job` with the
`JobStatus` enum (`PENDING`, `RUNNING`, `SUCCEEDED`, `DEAD`), mapped to the `jobs` table. Only the
schema exists. Nothing writes, claims or runs jobs yet, and the migrations haven't been applied
anywhere.

| Column | PostgreSQL | MySQL 8.4 | Notes |
|---|---|---|---|
| `id` | `TEXT` | `VARCHAR(191)` | `cuid()` |
| `type` | `TEXT` | `VARCHAR(191)` | A string, not an enum, so new job types need no migration |
| `payload` | `JSONB`, nullable | `JSON NULL` | No database default (as for every JSON column); identifiers only |
| `status` | `"JobStatus"` enum, default `PENDING` | Inline `ENUM(...)`, default `'PENDING'` | |
| `runAt` | `TIMESTAMP(3)`, default now | `DATETIME(3)`, default `CURRENT_TIMESTAMP(3)` | |
| `attempts` | `INTEGER`, default 0 | `INT`, default 0 | |
| `maxAttempts` | `INTEGER`, **no default** | `INT`, **no default** | Every insert must set it from the job type's retry policy |
| `leaseOwner` | `TEXT` | `VARCHAR(191)` | |
| `leaseExpiresAt` | `TIMESTAMP(3)` | `DATETIME(3)` | |
| `lastError` | `TEXT` | `TEXT` | |
| `dedupeKey` | `TEXT`, unique (default collation: case-sensitive) | `VARCHAR(191) COLLATE utf8mb4_0900_bin`, unique | **Case-sensitive on both** (Task 3.3B). Several `NULL`s are allowed on both. See [Case-sensitive `dedupeKey`](#case-sensitive-dedupekey-task-33b) |
| `createdAt`, `updatedAt` | `TIMESTAMP(3)` | `DATETIME(3)` | `updatedAt` is set by Prisma (`@updatedAt`), with no database default |
| `startedAt`, `completedAt` | `TIMESTAMP(3)` | `DATETIME(3)` | |

**Indexes:**
- `jobs_status_runAt_idx` (`status`, `runAt`): polling and scheduled execution;
- `jobs_status_leaseExpiresAt_idx` (`status`, `leaseExpiresAt`): finding expired leases;
- `jobs_dedupeKey_key` (unique).

**Design notes:**
- **No foreign keys.** A job never blocks deleting what it refers to; its handler must cope with
  a target that's gone. No existing table changed.
- **`dedupeKey` is unique forever**, including after the job finishes (as with
  `communication_logs.dedupeKey`). A key that should be reusable after completion (for example a
  recurring tick) must include its period. Both engines lack portable partial unique indexes.
- **No priority column.** Nothing in the approved requirements needs one. It can be added later
  with a default, with no data migration.
- **Claim statement (later task):** the MySQL form will follow `src/server/sql-dialect/mysql.ts`
  (`SELECT … FOR UPDATE SKIP LOCKED`, then a guarded `UPDATE`), because MySQL has no
  `UPDATE … RETURNING`. Its plan and locking with these two indexes must be verified on a real
  MySQL 8.4 server.

### Case-sensitive `dedupeKey` (Task 3.3B)

**Decision:** `Job.dedupeKey` matches exactly on both databases. Identical keys conflict, keys that
differ only in case are distinct, and any number of jobs may have no key. `communication_logs.dedupeKey`
is unchanged: on MySQL it stays case-insensitive under the table default.

| | PostgreSQL | MySQL 8.4 |
|---|---|---|
| How | Nothing extra. A `TEXT` column uses the database's default collation, and default collations are always deterministic (equal only if byte-for-byte equal) | Column collation `utf8mb4_0900_bin`: exact code points, case- and accent-sensitive, NO PAD. Same character set, so the table default stays `utf8mb4_0900_as_ci` |
| `NULL` | Several allowed (the index isn't `NULLS NOT DISTINCT`) | Several allowed (always, for a unique index) |
| Lookups | `dedupeKey = $1` | `dedupeKey = ?` compares with the column's collation, which outranks the parameter's |

**Why `utf8mb4_0900_bin` rather than `utf8mb4_0900_as_cs`:** `_as_cs` is a linguistic collation. It
can still treat different code-point sequences as equal (for example characters that sort as
ignorable). `_bin` compares exactly what was stored, as PostgreSQL does. `utf8mb4_bin` was not
chosen because it is PAD SPACE (`'a'` equals `'a '`).

**Limitation: Prisma can't state a column collation.** The schema language has no attribute for
it: a second `@db` attribute is rejected (`Attribute "@db" can only be defined once`). So:
- the MySQL schema carries only a comment, and the collation is in the migration
  (`20261207090000_jobs`): Prisma's generated column line with `COLLATE utf8mb4_0900_bin` added;
- the parity test lists this one column in `COLUMN_COLLATIONS`. Any other column collation fails.
  The listed one must appear exactly once, on Prisma's generated line in its own `CREATE TABLE`,
  and the drift check applies exactly that rewrite to fresh output before comparing.
  `tests/unit/job-dedupe-key.test.ts` checks the DDL on both databases;
- **to verify on a real MySQL server:** Prisma's MySQL schema engine is not known to compare
  column collations. A `migrate diff --from-config-datasource --to-schema …` against a database
  built from these migrations must be checked for drift. More importantly, a future
  Prisma-generated `ALTER` of this column (`MODIFY`) would omit the collation and silently make the
  key case-insensitive. The parity test refuses any later migration that touches an earlier table,
  so such a change can't pass unnoticed. `prisma db pull` can't represent the collation either, so
  never pull over this schema.

**Behaviour tests:**
- `tests/integration/job-dedupe.test.ts`, run with `npm run test:integration` (MySQL `assessment_test`).
- `JOBS_DEDUPE_CHECK.sql` (this folder), run against a disposable database the MySQL migrations
  were applied to.

## Time zone (UTC)

All `DATETIME(3)` values are UTC. This configuration is required but **not implemented yet**; it
belongs to the client and adapter task:

1. **Application adapter** (`@prisma/adapter-mariadb`): pass `timezone: "+00:00"`.
   - The adapter already writes `Date`s as UTC strings and reads them back as UTC, so values that
     go through Prisma never shift.
   - Without this option the driver's default (`'local'`) never sets the session time zone, so
     SQL-side time (`CURRENT_TIMESTAMP(3)` column defaults, `NOW()` in raw SQL) would follow the
     server's zone.
2. **Cloud SQL flags:**
   - `default_time_zone=+00:00`;
   - a strict `sql_mode` (the 8.4 default, including `STRICT_TRANS_TABLES`), so over-long values
     fail loudly instead of being truncated.
3. **Startup check:** `SELECT @@session.time_zone` must return `+00:00`.

## Provisioning (for the later database task)

```sql
CREATE DATABASE <name> CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;
```

The baseline also sets the collation per table, so tables are correct even if the database default
isn't.

## Commands (all offline; none connects to a database)

```sh
npx prisma validate
npx prisma format
npx prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script
npx vitest run --project unit tests/unit/mysql-schema-parity.test.ts
```

**When the schema changes** (`prisma/schema.prisma`):
1. Change the schema, following the mapping rules in this document.
2. Add a MySQL migration and rewrite its table collation.
3. Update the mapping table in `tests/unit/mysql-schema-parity.test.ts` if a new `String` field needs
   a size other than `VARCHAR(191)`.
4. Update this document.

`npm run db:generate` writes only `src/generated/prisma`. `npm run db:migrate` (`migrate dev`) needs
a local development MySQL database and produces a migration whose collation must then be rewritten
(step 2); `db push` is never used. Migrations reach a real database only through `npm run db:deploy`
or the `migrate` image (`MYSQL_DIRECT_URL`).

## Needs manual review

1. **`Session.ipAddress` / `AuditLog.ipAddress` (`VARCHAR(191)`).** The value comes from the first
   `X-Forwarded-For` entry or `X-Real-IP` (`src/server/auth/current-user.ts:38`) with no length cap.
   - A real IP address is at most 45 characters.
   - With `TRUST_PROXY` on, a malformed header longer than 191 characters would make the insert fail
     under strict mode. On PostgreSQL it's stored.
   - Recommendation: cap or validate the value in the application (later task), rather than widen the
     column.
2. **`CommunicationLog.providerMessageId` (`VARCHAR(191)`).** It's whatever the email provider
   returns (`src/server/email/outbox.ts:110`). Common providers return IDs well under 191
   characters, but confirm for the provider in use.
3. **`CommunicationLog.subject` (`VARCHAR(512)`).** A rendered subject can exceed 512 characters
   (template subject plus variables such as a 200-character assessment name). Truncate before
   writing (later task).
4. **`QuestionPaper.reviewNote` (`TEXT`).** No validation limit exists because nothing writes it
   yet. Add one when a writer appears.
5. **`AuditLog.action` / `entityType` / `entityId` (`VARCHAR(191)`).** These are set by application
   code as short identifiers, not user input. Confirm with the data audit.
6. **Data audit: not needed.** The old demo data is discarded and no PostgreSQL data is transferred (decision of 2026-12-17).

## Still to verify on a real MySQL 8.4 server

Offline validation proves the schema is valid Prisma and that the SQL is what Prisma generates for
it. It does **not** prove MySQL accepts or behaves as intended. To verify:

- [ ] The baseline applies cleanly to an empty MySQL 8.4 database: all 29 tables, indexes and
      62 foreign keys. Then `20261207090000_jobs` applies on top (the 30th table, 3 indexes).
- [ ] `JOBS_DEDUPE_CHECK.sql`: `jobs.dedupeKey` is `utf8mb4_0900_bin` and case-sensitive, `NULL`s
      coexist, identical keys fail with 1062, and `communication_logs.dedupeKey` keeps the default.
- [ ] No drift is reported for the `jobs.dedupeKey` column collation (see the limitation above).
- [ ] `information_schema` shows `utf8mb4_0900_as_ci` on every table and string column, and the
      expected column types.
- [ ] `prisma migrate diff --from-config-datasource --to-schema …` against that database is empty
      (no drift).
- [ ] Referential actions, including the composite foreign keys on `attempt_responses`, the
      `paper_questions` self-cascade, and `SET NULL` on delete.
- [ ] Enum, `DECIMAL(7,2)` and `JSON` round-trips through the MariaDB adapter, including JSON arrays
      read back as arrays.
- [ ] UTC: `@@session.time_zone` is `+00:00` and `CURRENT_TIMESTAMP(3)` defaults store UTC.
- [ ] Unique behaviour under the collation: case-only duplicates are rejected, accent-only
      variants are allowed, and trailing spaces are significant.
- [ ] Strict mode rejects over-long values (rather than truncating them).
- [ ] The Batch error-message mapping (`batches.ts`) still recognises MySQL unique-violation
      metadata.
- [ ] The integration test suite runs against MySQL (after the client and adapter task).
