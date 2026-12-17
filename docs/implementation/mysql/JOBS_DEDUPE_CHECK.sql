-- =============================================================================================
-- jobs.dedupeKey on MySQL 8.4 (Task 3.3B): case-sensitive uniqueness, NULLs allowed.
--
-- Run ONLY against a disposable MySQL 8.4 database that the MySQL migrations
-- (prisma/mysql/migrations) have been applied to — never production. For example:
--   mysql --database=<scratch_db> < docs/implementation/mysql/JOBS_DEDUPE_CHECK.sql
-- Everything runs in one transaction that is rolled back; no row is kept.
--
-- PostgreSQL counterpart: tests/integration/job-dedupe.test.ts. Offline DDL checks:
-- tests/unit/job-dedupe-key.test.ts.
-- =============================================================================================

-- The literals below must be utf8mb4: a client defaulting to latin1 (e.g. the mysql client in the
-- official container) makes `'…' COLLATE utf8mb4_0900_bin` fail with ERROR 1253.
SET NAMES utf8mb4;

-- 1. Collations: the key is binary; the table and communication_logs.dedupeKey keep the default.
--    Expected: jobs.dedupeKey = utf8mb4_0900_bin; communication_logs.dedupeKey = utf8mb4_0900_as_ci;
--    jobs table default = utf8mb4_0900_as_ci.
SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'dedupeKey'
 ORDER BY TABLE_NAME;
SELECT TABLE_NAME, TABLE_COLLATION FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'jobs';

-- 2. Comparison semantics of the collation. Expected: 0, 0, 1.
SELECT 'Tick' = 'tick' COLLATE utf8mb4_0900_bin AS case_only_equal,
       'a' = 'a ' COLLATE utf8mb4_0900_bin AS trailing_space_equal,
       'Tick' = 'Tick' COLLATE utf8mb4_0900_bin AS identical_equal;

START TRANSACTION;

-- 3. Keys that differ only in case are distinct, and keyless jobs coexist. Expected: all succeed.
INSERT INTO `jobs` (`id`, `type`, `maxAttempts`, `dedupeKey`, `updatedAt`) VALUES
  ('dedupe-check-1', 'check.dedupe', 1, 'check:Tick', CURRENT_TIMESTAMP(3)),
  ('dedupe-check-2', 'check.dedupe', 1, 'check:tick', CURRENT_TIMESTAMP(3)),
  ('dedupe-check-3', 'check.dedupe', 1, 'check:TICK', CURRENT_TIMESTAMP(3)),
  ('dedupe-check-4', 'check.dedupe', 1, NULL, CURRENT_TIMESTAMP(3)),
  ('dedupe-check-5', 'check.dedupe', 1, NULL, CURRENT_TIMESTAMP(3));

-- 4. A lookup matches the exact key only (Prisma's findUnique runs `dedupeKey = ?`). Expected: 1 row,
--    dedupe-check-2.
SELECT `id`, `dedupeKey` FROM `jobs` WHERE `dedupeKey` = 'check:tick';

-- 5. Identical keys conflict. Expected: ERROR 1062 (23000): Duplicate entry 'check:Tick' for key
--    'jobs.jobs_dedupeKey_key'. The mysql client stops here; the open transaction is then rolled
--    back when the connection closes. With --force, the ROLLBACK below runs as well.
INSERT INTO `jobs` (`id`, `type`, `maxAttempts`, `dedupeKey`, `updatedAt`) VALUES
  ('dedupe-check-6', 'check.dedupe', 1, 'check:Tick', CURRENT_TIMESTAMP(3));

ROLLBACK;
