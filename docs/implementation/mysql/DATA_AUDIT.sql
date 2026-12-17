-- =============================================================================================
-- MySQL migration data audit (Task 2.1) — READ-ONLY checks against the PostgreSQL database.
--
-- Run against a COPY or read replica of PostgreSQL (never production directly), e.g.:
--   psql "$AUDIT_DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/implementation/mysql/DATA_AUDIT.sql
--
-- Every statement is a SELECT inside a READ ONLY transaction that is rolled back; nothing is
-- written. Each section returns rows that would not fit the MySQL 8.4 schema
-- (prisma/mysql/schema.prisma). A clean result is 0 in every "rows_*" / "duplicates" column and
-- no rows in the listing sections. Column-length checks are generated from the MySQL schema;
-- regenerate them if that schema changes (see SCHEMA_MAPPING.md).
-- =============================================================================================

BEGIN TRANSACTION READ ONLY;

-- ---------------------------------------------------------------------------------------------
-- 0. Encoding. Must be UTF8: PostgreSQL then guarantees valid UTF-8 and no NUL characters in
--    text, so every value converts to MySQL utf8mb4 (including 4-byte characters such as emoji).
-- ---------------------------------------------------------------------------------------------
SELECT current_setting('server_encoding') AS server_encoding;

-- ---------------------------------------------------------------------------------------------
-- 1. String lengths against the MySQL column types.
--    VARCHAR(n): characters. TEXT (65,535) / MEDIUMTEXT (16,777,215): bytes (UTF-8).
--    MySQL strict mode rejects longer values instead of truncating them.
-- ---------------------------------------------------------------------------------------------
SELECT 'users' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "users"
UNION ALL
SELECT 'users' AS table_name, 'email' AS column_name, 'VARCHAR(254)' AS mysql_type, 254 AS max_allowed, 'chars' AS unit,
       max(char_length("email")) AS max_found, count(*) FILTER (WHERE char_length("email") > 254) AS rows_over_limit
  FROM "users"
UNION ALL
SELECT 'users' AS table_name, 'name' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("name")) AS max_found, count(*) FILTER (WHERE char_length("name") > 255) AS rows_over_limit
  FROM "users"
UNION ALL
SELECT 'users' AS table_name, 'passwordHash' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("passwordHash")) AS max_found, count(*) FILTER (WHERE char_length("passwordHash") > 191) AS rows_over_limit
  FROM "users"
UNION ALL
SELECT 'sessions' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'tokenHash' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("tokenHash")) AS max_found, count(*) FILTER (WHERE char_length("tokenHash") > 191) AS rows_over_limit
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'userId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("userId")) AS max_found, count(*) FILTER (WHERE char_length("userId") > 191) AS rows_over_limit
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'ipAddress' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("ipAddress")) AS max_found, count(*) FILTER (WHERE char_length("ipAddress") > 191) AS rows_over_limit
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'userAgent' AS column_name, 'VARCHAR(512)' AS mysql_type, 512 AS max_allowed, 'chars' AS unit,
       max(char_length("userAgent")) AS max_found, count(*) FILTER (WHERE char_length("userAgent") > 512) AS rows_over_limit
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'examCredentialId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("examCredentialId")) AS max_found, count(*) FILTER (WHERE char_length("examCredentialId") > 191) AS rows_over_limit
  FROM "sessions"
UNION ALL
SELECT 'password_tokens' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "password_tokens"
UNION ALL
SELECT 'password_tokens' AS table_name, 'userId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("userId")) AS max_found, count(*) FILTER (WHERE char_length("userId") > 191) AS rows_over_limit
  FROM "password_tokens"
UNION ALL
SELECT 'password_tokens' AS table_name, 'tokenHash' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("tokenHash")) AS max_found, count(*) FILTER (WHERE char_length("tokenHash") > 191) AS rows_over_limit
  FROM "password_tokens"
UNION ALL
SELECT 'password_tokens' AS table_name, 'createdById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("createdById")) AS max_found, count(*) FILTER (WHERE char_length("createdById") > 191) AS rows_over_limit
  FROM "password_tokens"
UNION ALL
SELECT 'courses' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "courses"
UNION ALL
SELECT 'courses' AS table_name, 'code' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("code")) AS max_found, count(*) FILTER (WHERE char_length("code") > 191) AS rows_over_limit
  FROM "courses"
UNION ALL
SELECT 'courses' AS table_name, 'name' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("name")) AS max_found, count(*) FILTER (WHERE char_length("name") > 255) AS rows_over_limit
  FROM "courses"
UNION ALL
SELECT 'courses' AS table_name, 'description' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("description")) AS max_found, count(*) FILTER (WHERE octet_length("description") > 65535) AS rows_over_limit
  FROM "courses"
UNION ALL
SELECT 'batches' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "batches"
UNION ALL
SELECT 'batches' AS table_name, 'code' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("code")) AS max_found, count(*) FILTER (WHERE char_length("code") > 191) AS rows_over_limit
  FROM "batches"
UNION ALL
SELECT 'batches' AS table_name, 'name' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("name")) AS max_found, count(*) FILTER (WHERE char_length("name") > 255) AS rows_over_limit
  FROM "batches"
UNION ALL
SELECT 'batches' AS table_name, 'courseId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("courseId")) AS max_found, count(*) FILTER (WHERE char_length("courseId") > 191) AS rows_over_limit
  FROM "batches"
UNION ALL
SELECT 'batch_members' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "batch_members"
UNION ALL
SELECT 'batch_members' AS table_name, 'batchId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("batchId")) AS max_found, count(*) FILTER (WHERE char_length("batchId") > 191) AS rows_over_limit
  FROM "batch_members"
UNION ALL
SELECT 'batch_members' AS table_name, 'userId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("userId")) AS max_found, count(*) FILTER (WHERE char_length("userId") > 191) AS rows_over_limit
  FROM "batch_members"
UNION ALL
SELECT 'audit_logs' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "audit_logs"
UNION ALL
SELECT 'audit_logs' AS table_name, 'actorId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("actorId")) AS max_found, count(*) FILTER (WHERE char_length("actorId") > 191) AS rows_over_limit
  FROM "audit_logs"
UNION ALL
SELECT 'audit_logs' AS table_name, 'action' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("action")) AS max_found, count(*) FILTER (WHERE char_length("action") > 191) AS rows_over_limit
  FROM "audit_logs"
UNION ALL
SELECT 'audit_logs' AS table_name, 'entityType' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("entityType")) AS max_found, count(*) FILTER (WHERE char_length("entityType") > 191) AS rows_over_limit
  FROM "audit_logs"
UNION ALL
SELECT 'audit_logs' AS table_name, 'entityId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("entityId")) AS max_found, count(*) FILTER (WHERE char_length("entityId") > 191) AS rows_over_limit
  FROM "audit_logs"
UNION ALL
SELECT 'audit_logs' AS table_name, 'ipAddress' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("ipAddress")) AS max_found, count(*) FILTER (WHERE char_length("ipAddress") > 191) AS rows_over_limit
  FROM "audit_logs"
UNION ALL
SELECT 'questions' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'text' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("text")) AS max_found, count(*) FILTER (WHERE octet_length("text") > 65535) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'guidance' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("guidance")) AS max_found, count(*) FILTER (WHERE octet_length("guidance") > 65535) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'topic' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("topic")) AS max_found, count(*) FILTER (WHERE char_length("topic") > 191) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'courseId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("courseId")) AS max_found, count(*) FILTER (WHERE char_length("courseId") > 191) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'createdById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("createdById")) AS max_found, count(*) FILTER (WHERE char_length("createdById") > 191) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'updatedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("updatedById")) AS max_found, count(*) FILTER (WHERE char_length("updatedById") > 191) AS rows_over_limit
  FROM "questions"
UNION ALL
SELECT 'question_options' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "question_options"
UNION ALL
SELECT 'question_options' AS table_name, 'questionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("questionId")) AS max_found, count(*) FILTER (WHERE char_length("questionId") > 191) AS rows_over_limit
  FROM "question_options"
UNION ALL
SELECT 'question_options' AS table_name, 'text' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("text")) AS max_found, count(*) FILTER (WHERE octet_length("text") > 65535) AS rows_over_limit
  FROM "question_options"
UNION ALL
SELECT 'assessments' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'name' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("name")) AS max_found, count(*) FILTER (WHERE char_length("name") > 255) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'description' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("description")) AS max_found, count(*) FILTER (WHERE octet_length("description") > 65535) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'instructions' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("instructions")) AS max_found, count(*) FILTER (WHERE octet_length("instructions") > 65535) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'courseId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("courseId")) AS max_found, count(*) FILTER (WHERE char_length("courseId") > 191) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'paperId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("paperId")) AS max_found, count(*) FILTER (WHERE char_length("paperId") > 191) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'batchId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("batchId")) AS max_found, count(*) FILTER (WHERE char_length("batchId") > 191) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'createdById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("createdById")) AS max_found, count(*) FILTER (WHERE char_length("createdById") > 191) AS rows_over_limit
  FROM "assessments"
UNION ALL
SELECT 'assessment_questions' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "assessment_questions"
UNION ALL
SELECT 'assessment_questions' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "assessment_questions"
UNION ALL
SELECT 'assessment_questions' AS table_name, 'questionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("questionId")) AS max_found, count(*) FILTER (WHERE char_length("questionId") > 191) AS rows_over_limit
  FROM "assessment_questions"
UNION ALL
SELECT 'assessment_questions' AS table_name, 'paperQuestionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("paperQuestionId")) AS max_found, count(*) FILTER (WHERE char_length("paperQuestionId") > 191) AS rows_over_limit
  FROM "assessment_questions"
UNION ALL
SELECT 'assessment_candidates' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "assessment_candidates"
UNION ALL
SELECT 'assessment_candidates' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "assessment_candidates"
UNION ALL
SELECT 'assessment_candidates' AS table_name, 'learnerId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("learnerId")) AS max_found, count(*) FILTER (WHERE char_length("learnerId") > 191) AS rows_over_limit
  FROM "assessment_candidates"
UNION ALL
SELECT 'assessment_candidates' AS table_name, 'examinerId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("examinerId")) AS max_found, count(*) FILTER (WHERE char_length("examinerId") > 191) AS rows_over_limit
  FROM "assessment_candidates"
UNION ALL
SELECT 'assessment_proctors' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "assessment_proctors"
UNION ALL
SELECT 'assessment_proctors' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "assessment_proctors"
UNION ALL
SELECT 'assessment_proctors' AS table_name, 'proctorId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("proctorId")) AS max_found, count(*) FILTER (WHERE char_length("proctorId") > 191) AS rows_over_limit
  FROM "assessment_proctors"
UNION ALL
SELECT 'assessment_proctors' AS table_name, 'assignedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assignedById")) AS max_found, count(*) FILTER (WHERE char_length("assignedById") > 191) AS rows_over_limit
  FROM "assessment_proctors"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'candidateId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("candidateId")) AS max_found, count(*) FILTER (WHERE char_length("candidateId") > 191) AS rows_over_limit
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'codeHash' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("codeHash")) AS max_found, count(*) FILTER (WHERE char_length("codeHash") > 191) AS rows_over_limit
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'issuedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("issuedById")) AS max_found, count(*) FILTER (WHERE char_length("issuedById") > 191) AS rows_over_limit
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'revokedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("revokedById")) AS max_found, count(*) FILTER (WHERE char_length("revokedById") > 191) AS rows_over_limit
  FROM "exam_credentials"
UNION ALL
SELECT 'question_papers' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'name' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("name")) AS max_found, count(*) FILTER (WHERE char_length("name") > 255) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'description' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("description")) AS max_found, count(*) FILTER (WHERE octet_length("description") > 65535) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'instructions' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("instructions")) AS max_found, count(*) FILTER (WHERE octet_length("instructions") > 65535) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'courseId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("courseId")) AS max_found, count(*) FILTER (WHERE char_length("courseId") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'subject' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("subject")) AS max_found, count(*) FILTER (WHERE char_length("subject") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'basedOnId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("basedOnId")) AS max_found, count(*) FILTER (WHERE char_length("basedOnId") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'sourceFileName' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("sourceFileName")) AS max_found, count(*) FILTER (WHERE char_length("sourceFileName") > 255) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'createdById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("createdById")) AS max_found, count(*) FILTER (WHERE char_length("createdById") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'updatedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("updatedById")) AS max_found, count(*) FILTER (WHERE char_length("updatedById") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'reviewedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("reviewedById")) AS max_found, count(*) FILTER (WHERE char_length("reviewedById") > 191) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'reviewNote' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("reviewNote")) AS max_found, count(*) FILTER (WHERE octet_length("reviewNote") > 65535) AS rows_over_limit
  FROM "question_papers"
UNION ALL
SELECT 'paper_sections' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "paper_sections"
UNION ALL
SELECT 'paper_sections' AS table_name, 'paperId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("paperId")) AS max_found, count(*) FILTER (WHERE char_length("paperId") > 191) AS rows_over_limit
  FROM "paper_sections"
UNION ALL
SELECT 'paper_sections' AS table_name, 'title' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("title")) AS max_found, count(*) FILTER (WHERE char_length("title") > 255) AS rows_over_limit
  FROM "paper_sections"
UNION ALL
SELECT 'paper_sections' AS table_name, 'instructions' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("instructions")) AS max_found, count(*) FILTER (WHERE octet_length("instructions") > 65535) AS rows_over_limit
  FROM "paper_sections"
UNION ALL
SELECT 'paper_questions' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "paper_questions"
UNION ALL
SELECT 'paper_questions' AS table_name, 'paperId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("paperId")) AS max_found, count(*) FILTER (WHERE char_length("paperId") > 191) AS rows_over_limit
  FROM "paper_questions"
UNION ALL
SELECT 'paper_questions' AS table_name, 'sectionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("sectionId")) AS max_found, count(*) FILTER (WHERE char_length("sectionId") > 191) AS rows_over_limit
  FROM "paper_questions"
UNION ALL
SELECT 'paper_questions' AS table_name, 'parentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("parentId")) AS max_found, count(*) FILTER (WHERE char_length("parentId") > 191) AS rows_over_limit
  FROM "paper_questions"
UNION ALL
SELECT 'paper_questions' AS table_name, 'questionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("questionId")) AS max_found, count(*) FILTER (WHERE char_length("questionId") > 191) AS rows_over_limit
  FROM "paper_questions"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'learnerId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("learnerId")) AS max_found, count(*) FILTER (WHERE char_length("learnerId") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'candidateId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("candidateId")) AS max_found, count(*) FILTER (WHERE char_length("candidateId") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'focusLastIncidentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("focusLastIncidentId")) AS max_found, count(*) FILTER (WHERE char_length("focusLastIncidentId") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'startedSessionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("startedSessionId")) AS max_found, count(*) FILTER (WHERE char_length("startedSessionId") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'examCredentialId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("examCredentialId")) AS max_found, count(*) FILTER (WHERE char_length("examCredentialId") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'evaluationFinalizedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("evaluationFinalizedById")) AS max_found, count(*) FILTER (WHERE char_length("evaluationFinalizedById") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'terminatedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("terminatedById")) AS max_found, count(*) FILTER (WHERE char_length("terminatedById") > 191) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'terminationReason' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("terminationReason")) AS max_found, count(*) FILTER (WHERE octet_length("terminationReason") > 65535) AS rows_over_limit
  FROM "assessment_attempts"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'attemptId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("attemptId")) AS max_found, count(*) FILTER (WHERE char_length("attemptId") > 191) AS rows_over_limit
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'reason' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("reason")) AS max_found, count(*) FILTER (WHERE octet_length("reason") > 65535) AS rows_over_limit
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'grantedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("grantedById")) AS max_found, count(*) FILTER (WHERE char_length("grantedById") > 191) AS rows_over_limit
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'bulkOperationId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("bulkOperationId")) AS max_found, count(*) FILTER (WHERE char_length("bulkOperationId") > 191) AS rows_over_limit
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'attemptId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("attemptId")) AS max_found, count(*) FILTER (WHERE char_length("attemptId") > 191) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'assessmentQuestionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentQuestionId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentQuestionId") > 191) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'textAnswer' AS column_name, 'MEDIUMTEXT' AS mysql_type, 16777215 AS max_allowed, 'bytes' AS unit,
       max(octet_length("textAnswer")) AS max_found, count(*) FILTER (WHERE octet_length("textAnswer") > 16777215) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'examinerComment' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("examinerComment")) AS max_found, count(*) FILTER (WHERE octet_length("examinerComment") > 65535) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'evaluatedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("evaluatedById")) AS max_found, count(*) FILTER (WHERE char_length("evaluatedById") > 191) AS rows_over_limit
  FROM "attempt_responses"
UNION ALL
SELECT 'stored_files' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'storageKey' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("storageKey")) AS max_found, count(*) FILTER (WHERE char_length("storageKey") > 255) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'storageDriver' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("storageDriver")) AS max_found, count(*) FILTER (WHERE char_length("storageDriver") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'fileName' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("fileName")) AS max_found, count(*) FILTER (WHERE char_length("fileName") > 255) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'extension' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("extension")) AS max_found, count(*) FILTER (WHERE char_length("extension") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'mimeType' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("mimeType")) AS max_found, count(*) FILTER (WHERE char_length("mimeType") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'sha256' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("sha256")) AS max_found, count(*) FILTER (WHERE char_length("sha256") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'scannedBy' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("scannedBy")) AS max_found, count(*) FILTER (WHERE char_length("scannedBy") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'stored_files' AS table_name, 'uploadedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("uploadedById")) AS max_found, count(*) FILTER (WHERE char_length("uploadedById") > 191) AS rows_over_limit
  FROM "stored_files"
UNION ALL
SELECT 'paper_question_materials' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "paper_question_materials"
UNION ALL
SELECT 'paper_question_materials' AS table_name, 'paperQuestionId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("paperQuestionId")) AS max_found, count(*) FILTER (WHERE char_length("paperQuestionId") > 191) AS rows_over_limit
  FROM "paper_question_materials"
UNION ALL
SELECT 'paper_question_materials' AS table_name, 'fileId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("fileId")) AS max_found, count(*) FILTER (WHERE char_length("fileId") > 191) AS rows_over_limit
  FROM "paper_question_materials"
UNION ALL
SELECT 'paper_question_materials' AS table_name, 'description' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("description")) AS max_found, count(*) FILTER (WHERE octet_length("description") > 65535) AS rows_over_limit
  FROM "paper_question_materials"
UNION ALL
SELECT 'answer_attachments' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "answer_attachments"
UNION ALL
SELECT 'answer_attachments' AS table_name, 'responseId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("responseId")) AS max_found, count(*) FILTER (WHERE char_length("responseId") > 191) AS rows_over_limit
  FROM "answer_attachments"
UNION ALL
SELECT 'answer_attachments' AS table_name, 'fileId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("fileId")) AS max_found, count(*) FILTER (WHERE char_length("fileId") > 191) AS rows_over_limit
  FROM "answer_attachments"
UNION ALL
SELECT 'communication_templates' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'name' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("name")) AS max_found, count(*) FILTER (WHERE char_length("name") > 255) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'trigger' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("trigger")) AS max_found, count(*) FILTER (WHERE char_length("trigger") > 255) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'subject' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("subject")) AS max_found, count(*) FILTER (WHERE char_length("subject") > 255) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'body' AS column_name, 'MEDIUMTEXT' AS mysql_type, 16777215 AS max_allowed, 'bytes' AS unit,
       max(octet_length("body")) AS max_found, count(*) FILTER (WHERE octet_length("body") > 16777215) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'fromName' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("fromName")) AS max_found, count(*) FILTER (WHERE char_length("fromName") > 255) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'fromEmail' AS column_name, 'VARCHAR(254)' AS mysql_type, 254 AS max_allowed, 'chars' AS unit,
       max(char_length("fromEmail")) AS max_found, count(*) FILTER (WHERE char_length("fromEmail") > 254) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'replyTo' AS column_name, 'VARCHAR(254)' AS mysql_type, 254 AS max_allowed, 'chars' AS unit,
       max(char_length("replyTo")) AS max_found, count(*) FILTER (WHERE char_length("replyTo") > 254) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'createdById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("createdById")) AS max_found, count(*) FILTER (WHERE char_length("createdById") > 191) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'updatedById' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("updatedById")) AS max_found, count(*) FILTER (WHERE char_length("updatedById") > 191) AS rows_over_limit
  FROM "communication_templates"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'templateId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("templateId")) AS max_found, count(*) FILTER (WHERE char_length("templateId") > 191) AS rows_over_limit
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'overrideSubject' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("overrideSubject")) AS max_found, count(*) FILTER (WHERE char_length("overrideSubject") > 255) AS rows_over_limit
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'overrideBody' AS column_name, 'MEDIUMTEXT' AS mysql_type, 16777215 AS max_allowed, 'bytes' AS unit,
       max(octet_length("overrideBody")) AS max_found, count(*) FILTER (WHERE octet_length("overrideBody") > 16777215) AS rows_over_limit
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'communication_logs' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'templateId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("templateId")) AS max_found, count(*) FILTER (WHERE char_length("templateId") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'recipientUserId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("recipientUserId")) AS max_found, count(*) FILTER (WHERE char_length("recipientUserId") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'recipientEmail' AS column_name, 'VARCHAR(254)' AS mysql_type, 254 AS max_allowed, 'chars' AS unit,
       max(char_length("recipientEmail")) AS max_found, count(*) FILTER (WHERE char_length("recipientEmail") > 254) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'subject' AS column_name, 'VARCHAR(512)' AS mysql_type, 512 AS max_allowed, 'chars' AS unit,
       max(char_length("subject")) AS max_found, count(*) FILTER (WHERE char_length("subject") > 512) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'provider' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("provider")) AS max_found, count(*) FILTER (WHERE char_length("provider") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'providerMessageId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("providerMessageId")) AS max_found, count(*) FILTER (WHERE char_length("providerMessageId") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'error' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("error")) AS max_found, count(*) FILTER (WHERE octet_length("error") > 65535) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'fromName' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("fromName")) AS max_found, count(*) FILTER (WHERE char_length("fromName") > 255) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'fromEmail' AS column_name, 'VARCHAR(254)' AS mysql_type, 254 AS max_allowed, 'chars' AS unit,
       max(char_length("fromEmail")) AS max_found, count(*) FILTER (WHERE char_length("fromEmail") > 254) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'replyTo' AS column_name, 'VARCHAR(254)' AS mysql_type, 254 AS max_allowed, 'chars' AS unit,
       max(char_length("replyTo")) AS max_found, count(*) FILTER (WHERE char_length("replyTo") > 254) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'textBody' AS column_name, 'MEDIUMTEXT' AS mysql_type, 16777215 AS max_allowed, 'bytes' AS unit,
       max(octet_length("textBody")) AS max_found, count(*) FILTER (WHERE octet_length("textBody") > 16777215) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'htmlBody' AS column_name, 'MEDIUMTEXT' AS mysql_type, 16777215 AS max_allowed, 'bytes' AS unit,
       max(octet_length("htmlBody")) AS max_found, count(*) FILTER (WHERE octet_length("htmlBody") > 16777215) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'dedupeKey' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("dedupeKey")) AS max_found, count(*) FILTER (WHERE char_length("dedupeKey") > 191) AS rows_over_limit
  FROM "communication_logs"
UNION ALL
SELECT 'proctoring_events' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "proctoring_events"
UNION ALL
SELECT 'proctoring_events' AS table_name, 'attemptId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("attemptId")) AS max_found, count(*) FILTER (WHERE char_length("attemptId") > 191) AS rows_over_limit
  FROM "proctoring_events"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'attemptId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("attemptId")) AS max_found, count(*) FILTER (WHERE char_length("attemptId") > 191) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'storagePath' AS column_name, 'VARCHAR(255)' AS mysql_type, 255 AS max_allowed, 'chars' AS unit,
       max(char_length("storagePath")) AS max_found, count(*) FILTER (WHERE char_length("storagePath") > 255) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'storageDriver' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("storageDriver")) AS max_found, count(*) FILTER (WHERE char_length("storageDriver") > 191) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'mimeType' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("mimeType")) AS max_found, count(*) FILTER (WHERE char_length("mimeType") > 191) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'relatedEventId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("relatedEventId")) AS max_found, count(*) FILTER (WHERE char_length("relatedEventId") > 191) AS rows_over_limit
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "proctor_notifications"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'assessmentId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("assessmentId")) AS max_found, count(*) FILTER (WHERE char_length("assessmentId") > 191) AS rows_over_limit
  FROM "proctor_notifications"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'attemptId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("attemptId")) AS max_found, count(*) FILTER (WHERE char_length("attemptId") > 191) AS rows_over_limit
  FROM "proctor_notifications"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'senderUserId' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("senderUserId")) AS max_found, count(*) FILTER (WHERE char_length("senderUserId") > 191) AS rows_over_limit
  FROM "proctor_notifications"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'message' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("message")) AS max_found, count(*) FILTER (WHERE octet_length("message") > 65535) AS rows_over_limit
  FROM "proctor_notifications"
UNION ALL
SELECT 'jobs' AS table_name, 'id' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("id")) AS max_found, count(*) FILTER (WHERE char_length("id") > 191) AS rows_over_limit
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'type' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("type")) AS max_found, count(*) FILTER (WHERE char_length("type") > 191) AS rows_over_limit
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'leaseOwner' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("leaseOwner")) AS max_found, count(*) FILTER (WHERE char_length("leaseOwner") > 191) AS rows_over_limit
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'lastError' AS column_name, 'TEXT' AS mysql_type, 65535 AS max_allowed, 'bytes' AS unit,
       max(octet_length("lastError")) AS max_found, count(*) FILTER (WHERE octet_length("lastError") > 65535) AS rows_over_limit
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'dedupeKey' AS column_name, 'VARCHAR(191)' AS mysql_type, 191 AS max_allowed, 'chars' AS unit,
       max(char_length("dedupeKey")) AS max_found, count(*) FILTER (WHERE char_length("dedupeKey") > 191) AS rows_over_limit
  FROM "jobs"
ORDER BY rows_over_limit DESC, table_name, column_name;


-- ---------------------------------------------------------------------------------------------
-- 2. DateTime ranges. MySQL DATETIME(3) holds 1000-01-01 .. 9999-12-31; PostgreSQL holds more.
--    Values are stored in UTC on both sides (PostgreSQL timestamp(3) without time zone).
-- ---------------------------------------------------------------------------------------------
SELECT 'users' AS table_name, 'lastLoginAt' AS column_name, min("lastLoginAt") AS earliest, max("lastLoginAt") AS latest,
       count(*) FILTER (WHERE "lastLoginAt" < TIMESTAMP '1000-01-01' OR "lastLoginAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "users"
UNION ALL
SELECT 'users' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "users"
UNION ALL
SELECT 'users' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "users"
UNION ALL
SELECT 'sessions' AS table_name, 'expiresAt' AS column_name, min("expiresAt") AS earliest, max("expiresAt") AS latest,
       count(*) FILTER (WHERE "expiresAt" < TIMESTAMP '1000-01-01' OR "expiresAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'lastSeenAt' AS column_name, min("lastSeenAt") AS earliest, max("lastSeenAt") AS latest,
       count(*) FILTER (WHERE "lastSeenAt" < TIMESTAMP '1000-01-01' OR "lastSeenAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "sessions"
UNION ALL
SELECT 'sessions' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "sessions"
UNION ALL
SELECT 'password_tokens' AS table_name, 'expiresAt' AS column_name, min("expiresAt") AS earliest, max("expiresAt") AS latest,
       count(*) FILTER (WHERE "expiresAt" < TIMESTAMP '1000-01-01' OR "expiresAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "password_tokens"
UNION ALL
SELECT 'password_tokens' AS table_name, 'usedAt' AS column_name, min("usedAt") AS earliest, max("usedAt") AS latest,
       count(*) FILTER (WHERE "usedAt" < TIMESTAMP '1000-01-01' OR "usedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "password_tokens"
UNION ALL
SELECT 'password_tokens' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "password_tokens"
UNION ALL
SELECT 'courses' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "courses"
UNION ALL
SELECT 'courses' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "courses"
UNION ALL
SELECT 'batches' AS table_name, 'startDate' AS column_name, min("startDate") AS earliest, max("startDate") AS latest,
       count(*) FILTER (WHERE "startDate" < TIMESTAMP '1000-01-01' OR "startDate" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "batches"
UNION ALL
SELECT 'batches' AS table_name, 'endDate' AS column_name, min("endDate") AS earliest, max("endDate") AS latest,
       count(*) FILTER (WHERE "endDate" < TIMESTAMP '1000-01-01' OR "endDate" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "batches"
UNION ALL
SELECT 'batches' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "batches"
UNION ALL
SELECT 'batches' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "batches"
UNION ALL
SELECT 'batch_members' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "batch_members"
UNION ALL
SELECT 'audit_logs' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "audit_logs"
UNION ALL
SELECT 'questions' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "questions"
UNION ALL
SELECT 'questions' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "questions"
UNION ALL
SELECT 'assessments' AS table_name, 'startAt' AS column_name, min("startAt") AS earliest, max("startAt") AS latest,
       count(*) FILTER (WHERE "startAt" < TIMESTAMP '1000-01-01' OR "startAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'endAt' AS column_name, min("endAt") AS earliest, max("endAt") AS latest,
       count(*) FILTER (WHERE "endAt" < TIMESTAMP '1000-01-01' OR "endAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'scheduledAt' AS column_name, min("scheduledAt") AS earliest, max("scheduledAt") AS latest,
       count(*) FILTER (WHERE "scheduledAt" < TIMESTAMP '1000-01-01' OR "scheduledAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'pausedAt' AS column_name, min("pausedAt") AS earliest, max("pausedAt") AS latest,
       count(*) FILTER (WHERE "pausedAt" < TIMESTAMP '1000-01-01' OR "pausedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'publishedAt' AS column_name, min("publishedAt") AS earliest, max("publishedAt") AS latest,
       count(*) FILTER (WHERE "publishedAt" < TIMESTAMP '1000-01-01' OR "publishedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'archivedAt' AS column_name, min("archivedAt") AS earliest, max("archivedAt") AS latest,
       count(*) FILTER (WHERE "archivedAt" < TIMESTAMP '1000-01-01' OR "archivedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessments' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessments"
UNION ALL
SELECT 'assessment_questions' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_questions"
UNION ALL
SELECT 'assessment_candidates' AS table_name, 'examinerAssignedAt' AS column_name, min("examinerAssignedAt") AS earliest, max("examinerAssignedAt") AS latest,
       count(*) FILTER (WHERE "examinerAssignedAt" < TIMESTAMP '1000-01-01' OR "examinerAssignedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_candidates"
UNION ALL
SELECT 'assessment_candidates' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_candidates"
UNION ALL
SELECT 'assessment_proctors' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_proctors"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'validFrom' AS column_name, min("validFrom") AS earliest, max("validFrom") AS latest,
       count(*) FILTER (WHERE "validFrom" < TIMESTAMP '1000-01-01' OR "validFrom" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'validUntil' AS column_name, min("validUntil") AS earliest, max("validUntil") AS latest,
       count(*) FILTER (WHERE "validUntil" < TIMESTAMP '1000-01-01' OR "validUntil" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'revokedAt' AS column_name, min("revokedAt") AS earliest, max("revokedAt") AS latest,
       count(*) FILTER (WHERE "revokedAt" < TIMESTAMP '1000-01-01' OR "revokedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'lastUsedAt' AS column_name, min("lastUsedAt") AS earliest, max("lastUsedAt") AS latest,
       count(*) FILTER (WHERE "lastUsedAt" < TIMESTAMP '1000-01-01' OR "lastUsedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "exam_credentials"
UNION ALL
SELECT 'exam_credentials' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "exam_credentials"
UNION ALL
SELECT 'question_papers' AS table_name, 'submittedAt' AS column_name, min("submittedAt") AS earliest, max("submittedAt") AS latest,
       count(*) FILTER (WHERE "submittedAt" < TIMESTAMP '1000-01-01' OR "submittedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'reviewedAt' AS column_name, min("reviewedAt") AS earliest, max("reviewedAt") AS latest,
       count(*) FILTER (WHERE "reviewedAt" < TIMESTAMP '1000-01-01' OR "reviewedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'approvedAt' AS column_name, min("approvedAt") AS earliest, max("approvedAt") AS latest,
       count(*) FILTER (WHERE "approvedAt" < TIMESTAMP '1000-01-01' OR "approvedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "question_papers"
UNION ALL
SELECT 'question_papers' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "question_papers"
UNION ALL
SELECT 'paper_sections' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "paper_sections"
UNION ALL
SELECT 'paper_sections' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "paper_sections"
UNION ALL
SELECT 'paper_questions' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "paper_questions"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'startedAt' AS column_name, min("startedAt") AS earliest, max("startedAt") AS latest,
       count(*) FILTER (WHERE "startedAt" < TIMESTAMP '1000-01-01' OR "startedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'deadlineAt' AS column_name, min("deadlineAt") AS earliest, max("deadlineAt") AS latest,
       count(*) FILTER (WHERE "deadlineAt" < TIMESTAMP '1000-01-01' OR "deadlineAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'lockedAt' AS column_name, min("lockedAt") AS earliest, max("lockedAt") AS latest,
       count(*) FILTER (WHERE "lockedAt" < TIMESTAMP '1000-01-01' OR "lockedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'lastActivityAt' AS column_name, min("lastActivityAt") AS earliest, max("lastActivityAt") AS latest,
       count(*) FILTER (WHERE "lastActivityAt" < TIMESTAMP '1000-01-01' OR "lastActivityAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'submittedAt' AS column_name, min("submittedAt") AS earliest, max("submittedAt") AS latest,
       count(*) FILTER (WHERE "submittedAt" < TIMESTAMP '1000-01-01' OR "submittedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'evaluationFinalizedAt' AS column_name, min("evaluationFinalizedAt") AS earliest, max("evaluationFinalizedAt") AS latest,
       count(*) FILTER (WHERE "evaluationFinalizedAt" < TIMESTAMP '1000-01-01' OR "evaluationFinalizedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'terminatedAt' AS column_name, min("terminatedAt") AS earliest, max("terminatedAt") AS latest,
       count(*) FILTER (WHERE "terminatedAt" < TIMESTAMP '1000-01-01' OR "terminatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'assessment_attempts' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_attempts"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'previousEndAt' AS column_name, min("previousEndAt") AS earliest, max("previousEndAt") AS latest,
       count(*) FILTER (WHERE "previousEndAt" < TIMESTAMP '1000-01-01' OR "previousEndAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'newEndAt' AS column_name, min("newEndAt") AS earliest, max("newEndAt") AS latest,
       count(*) FILTER (WHERE "newEndAt" < TIMESTAMP '1000-01-01' OR "newEndAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_time_extensions' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "attempt_time_extensions"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'evaluatedAt' AS column_name, min("evaluatedAt") AS earliest, max("evaluatedAt") AS latest,
       count(*) FILTER (WHERE "evaluatedAt" < TIMESTAMP '1000-01-01' OR "evaluatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "attempt_responses"
UNION ALL
SELECT 'attempt_responses' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "attempt_responses"
UNION ALL
SELECT 'stored_files' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "stored_files"
UNION ALL
SELECT 'paper_question_materials' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "paper_question_materials"
UNION ALL
SELECT 'answer_attachments' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "answer_attachments"
UNION ALL
SELECT 'communication_templates' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_templates"
UNION ALL
SELECT 'communication_templates' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_templates"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'reminderAt' AS column_name, min("reminderAt") AS earliest, max("reminderAt") AS latest,
       count(*) FILTER (WHERE "reminderAt" < TIMESTAMP '1000-01-01' OR "reminderAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'assessment_communication_settings' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "assessment_communication_settings"
UNION ALL
SELECT 'communication_logs' AS table_name, 'nextAttemptAt' AS column_name, min("nextAttemptAt") AS earliest, max("nextAttemptAt") AS latest,
       count(*) FILTER (WHERE "nextAttemptAt" < TIMESTAMP '1000-01-01' OR "nextAttemptAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'lockedUntil' AS column_name, min("lockedUntil") AS earliest, max("lockedUntil") AS latest,
       count(*) FILTER (WHERE "lockedUntil" < TIMESTAMP '1000-01-01' OR "lockedUntil" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'lastAttemptAt' AS column_name, min("lastAttemptAt") AS earliest, max("lastAttemptAt") AS latest,
       count(*) FILTER (WHERE "lastAttemptAt" < TIMESTAMP '1000-01-01' OR "lastAttemptAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'deliveredAt' AS column_name, min("deliveredAt") AS earliest, max("deliveredAt") AS latest,
       count(*) FILTER (WHERE "deliveredAt" < TIMESTAMP '1000-01-01' OR "deliveredAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_logs"
UNION ALL
SELECT 'communication_logs' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "communication_logs"
UNION ALL
SELECT 'proctoring_events' AS table_name, 'timestamp' AS column_name, min("timestamp") AS earliest, max("timestamp") AS latest,
       count(*) FILTER (WHERE "timestamp" < TIMESTAMP '1000-01-01' OR "timestamp" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "proctoring_events"
UNION ALL
SELECT 'proctoring_events' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "proctoring_events"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'capturedAt' AS column_name, min("capturedAt") AS earliest, max("capturedAt") AS latest,
       count(*) FILTER (WHERE "capturedAt" < TIMESTAMP '1000-01-01' OR "capturedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctoring_evidence' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "proctoring_evidence"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "proctor_notifications"
UNION ALL
SELECT 'proctor_notifications' AS table_name, 'readAt' AS column_name, min("readAt") AS earliest, max("readAt") AS latest,
       count(*) FILTER (WHERE "readAt" < TIMESTAMP '1000-01-01' OR "readAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "proctor_notifications"
UNION ALL
SELECT 'jobs' AS table_name, 'runAt' AS column_name, min("runAt") AS earliest, max("runAt") AS latest,
       count(*) FILTER (WHERE "runAt" < TIMESTAMP '1000-01-01' OR "runAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'leaseExpiresAt' AS column_name, min("leaseExpiresAt") AS earliest, max("leaseExpiresAt") AS latest,
       count(*) FILTER (WHERE "leaseExpiresAt" < TIMESTAMP '1000-01-01' OR "leaseExpiresAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'createdAt' AS column_name, min("createdAt") AS earliest, max("createdAt") AS latest,
       count(*) FILTER (WHERE "createdAt" < TIMESTAMP '1000-01-01' OR "createdAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'updatedAt' AS column_name, min("updatedAt") AS earliest, max("updatedAt") AS latest,
       count(*) FILTER (WHERE "updatedAt" < TIMESTAMP '1000-01-01' OR "updatedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'startedAt' AS column_name, min("startedAt") AS earliest, max("startedAt") AS latest,
       count(*) FILTER (WHERE "startedAt" < TIMESTAMP '1000-01-01' OR "startedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "jobs"
UNION ALL
SELECT 'jobs' AS table_name, 'completedAt' AS column_name, min("completedAt") AS earliest, max("completedAt") AS latest,
       count(*) FILTER (WHERE "completedAt" < TIMESTAMP '1000-01-01' OR "completedAt" >= TIMESTAMP '10000-01-01') AS rows_out_of_range
  FROM "jobs"
ORDER BY rows_out_of_range DESC, table_name, column_name;

-- ---------------------------------------------------------------------------------------------
-- 3. Values that become duplicates under utf8mb4_0900_as_ci (case-insensitive, accent-sensitive,
--    NO PAD). lower() approximates the collation's case folding; any group listed here would make
--    the MySQL unique index fail. Expected: no rows (emails and codes are normalised on write).
-- ---------------------------------------------------------------------------------------------
SELECT 'users.email' AS unique_key, lower("email") AS folded_value, count(*) AS duplicates, array_agg("id") AS ids
  FROM "users" GROUP BY lower("email") HAVING count(*) > 1
UNION ALL
SELECT 'courses.code', lower("code"), count(*), array_agg("id")
  FROM "courses" GROUP BY lower("code") HAVING count(*) > 1
UNION ALL
SELECT 'batches.code', lower("code"), count(*), array_agg("id")
  FROM "batches" WHERE "code" IS NOT NULL GROUP BY lower("code") HAVING count(*) > 1
UNION ALL
SELECT 'batches.(courseId, name)', "courseId" || ' / ' || lower("name"), count(*), array_agg("id")
  FROM "batches" GROUP BY "courseId", lower("name") HAVING count(*) > 1
UNION ALL
SELECT 'communication_templates.name', lower("name"), count(*), array_agg("id")
  FROM "communication_templates" GROUP BY lower("name") HAVING count(*) > 1;

-- The other string unique keys (token hashes, storage keys/paths, dedupe keys, cuid composites)
-- are server-generated; confirm they don't collide when case is ignored either.
SELECT 'sessions.tokenHash' AS unique_key, count(*) - count(DISTINCT lower("tokenHash")) AS duplicates FROM "sessions"
UNION ALL SELECT 'password_tokens.tokenHash', count(*) - count(DISTINCT lower("tokenHash")) FROM "password_tokens"
UNION ALL SELECT 'stored_files.storageKey', count(*) - count(DISTINCT lower("storageKey")) FROM "stored_files"
UNION ALL SELECT 'proctoring_evidence.storagePath', count(*) - count(DISTINCT lower("storagePath")) FROM "proctoring_evidence"
UNION ALL SELECT 'communication_logs.dedupeKey', count("dedupeKey") - count(DISTINCT lower("dedupeKey")) FROM "communication_logs"
UNION ALL SELECT 'jobs.dedupeKey', count("dedupeKey") - count(DISTINCT lower("dedupeKey")) FROM "jobs";

-- ---------------------------------------------------------------------------------------------
-- 4. String[] columns that become JSON arrays. NULL elements have no agreed JSON meaning; the
--    application never writes them. Expected: 0 rows with NULL elements.
-- ---------------------------------------------------------------------------------------------
SELECT 'attempt_responses.selectedOptionIds' AS column_name,
       count(*) FILTER (WHERE array_position("selectedOptionIds", NULL) IS NOT NULL) AS rows_with_null_elements,
       max(cardinality("selectedOptionIds")) AS max_elements,
       max(octet_length(array_to_json("selectedOptionIds")::text)) AS max_json_bytes
  FROM "attempt_responses"
UNION ALL
SELECT 'paper_questions.allowedFileTypes',
       count(*) FILTER (WHERE array_position("allowedFileTypes", NULL) IS NOT NULL),
       max(cardinality("allowedFileTypes")),
       max(octet_length(array_to_json("allowedFileTypes")::text))
  FROM "paper_questions";

-- ---------------------------------------------------------------------------------------------
-- 5. Row counts, to compare with MySQL after a transfer.
-- ---------------------------------------------------------------------------------------------
SELECT 'users' AS table_name, count(*) AS row_count FROM "users"
UNION ALL SELECT 'sessions' AS table_name, count(*) AS row_count FROM "sessions"
UNION ALL SELECT 'password_tokens' AS table_name, count(*) AS row_count FROM "password_tokens"
UNION ALL SELECT 'courses' AS table_name, count(*) AS row_count FROM "courses"
UNION ALL SELECT 'batches' AS table_name, count(*) AS row_count FROM "batches"
UNION ALL SELECT 'batch_members' AS table_name, count(*) AS row_count FROM "batch_members"
UNION ALL SELECT 'audit_logs' AS table_name, count(*) AS row_count FROM "audit_logs"
UNION ALL SELECT 'questions' AS table_name, count(*) AS row_count FROM "questions"
UNION ALL SELECT 'question_options' AS table_name, count(*) AS row_count FROM "question_options"
UNION ALL SELECT 'assessments' AS table_name, count(*) AS row_count FROM "assessments"
UNION ALL SELECT 'assessment_questions' AS table_name, count(*) AS row_count FROM "assessment_questions"
UNION ALL SELECT 'assessment_candidates' AS table_name, count(*) AS row_count FROM "assessment_candidates"
UNION ALL SELECT 'assessment_proctors' AS table_name, count(*) AS row_count FROM "assessment_proctors"
UNION ALL SELECT 'exam_credentials' AS table_name, count(*) AS row_count FROM "exam_credentials"
UNION ALL SELECT 'question_papers' AS table_name, count(*) AS row_count FROM "question_papers"
UNION ALL SELECT 'paper_sections' AS table_name, count(*) AS row_count FROM "paper_sections"
UNION ALL SELECT 'paper_questions' AS table_name, count(*) AS row_count FROM "paper_questions"
UNION ALL SELECT 'assessment_attempts' AS table_name, count(*) AS row_count FROM "assessment_attempts"
UNION ALL SELECT 'attempt_time_extensions' AS table_name, count(*) AS row_count FROM "attempt_time_extensions"
UNION ALL SELECT 'attempt_responses' AS table_name, count(*) AS row_count FROM "attempt_responses"
UNION ALL SELECT 'stored_files' AS table_name, count(*) AS row_count FROM "stored_files"
UNION ALL SELECT 'paper_question_materials' AS table_name, count(*) AS row_count FROM "paper_question_materials"
UNION ALL SELECT 'answer_attachments' AS table_name, count(*) AS row_count FROM "answer_attachments"
UNION ALL SELECT 'communication_templates' AS table_name, count(*) AS row_count FROM "communication_templates"
UNION ALL SELECT 'assessment_communication_settings' AS table_name, count(*) AS row_count FROM "assessment_communication_settings"
UNION ALL SELECT 'communication_logs' AS table_name, count(*) AS row_count FROM "communication_logs"
UNION ALL SELECT 'proctoring_events' AS table_name, count(*) AS row_count FROM "proctoring_events"
UNION ALL SELECT 'proctoring_evidence' AS table_name, count(*) AS row_count FROM "proctoring_evidence"
UNION ALL SELECT 'proctor_notifications' AS table_name, count(*) AS row_count FROM "proctor_notifications"
UNION ALL SELECT 'jobs' AS table_name, count(*) AS row_count FROM "jobs"
ORDER BY table_name;

ROLLBACK;
