-- MySQL 8.4 baseline for the Accredian Assessment Platform (Task 2.1).
--
-- Generated offline from prisma/mysql/schema.prisma with the repository's Prisma CLI (7.10.0):
--   prisma migrate diff --config prisma/mysql/prisma.config.ts --from-empty \
--     --to-schema prisma/mysql/schema.prisma --script
--
-- One deliberate edit after generation: Prisma ends every CREATE TABLE with
-- "DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci". Every table here uses the approved
-- utf8mb4_0900_as_ci instead (case-insensitive, accent-sensitive, no trailing-space padding).
-- All tables must share one collation: MySQL rejects foreign keys between string columns whose
-- collations differ. tests/unit/mysql-schema-parity.test.ts fails if any MySQL migration uses
-- another collation, and checks that this file matches a fresh generation apart from this edit.
--
-- Not applied to any database yet. Independent of the PostgreSQL history in prisma/migrations.

-- CreateTable
CREATE TABLE `users` (
    `id` VARCHAR(191) NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `passwordHash` VARCHAR(191) NULL,
    `role` ENUM('ADMIN', 'LEARNER', 'EXAMINER', 'REVIEWER') NOT NULL,
    `status` ENUM('ACTIVE', 'DISABLED') NOT NULL DEFAULT 'ACTIVE',
    `lastLoginAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `users_email_key`(`email`),
    INDEX `users_role_idx`(`role`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `sessions` (
    `id` VARCHAR(191) NOT NULL,
    `tokenHash` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `lastSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `ipAddress` VARCHAR(191) NULL,
    `userAgent` VARCHAR(512) NULL,
    `examCredentialId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `sessions_tokenHash_key`(`tokenHash`),
    INDEX `sessions_userId_idx`(`userId`),
    INDEX `sessions_examCredentialId_idx`(`examCredentialId`),
    INDEX `sessions_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `password_tokens` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `tokenHash` VARCHAR(191) NOT NULL,
    `purpose` ENUM('INVITE', 'RESET') NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `createdById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `password_tokens_tokenHash_key`(`tokenHash`),
    INDEX `password_tokens_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `courses` (
    `id` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `description` TEXT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `courses_code_key`(`code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `batches` (
    `id` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NULL,
    `name` VARCHAR(255) NOT NULL,
    `courseId` VARCHAR(191) NOT NULL,
    `startDate` DATETIME(3) NULL,
    `endDate` DATETIME(3) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `batches_code_key`(`code`),
    INDEX `batches_courseId_idx`(`courseId`),
    UNIQUE INDEX `batches_courseId_name_key`(`courseId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `batch_members` (
    `id` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `batch_members_userId_idx`(`userId`),
    UNIQUE INDEX `batch_members_batchId_userId_key`(`batchId`, `userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `audit_logs` (
    `id` VARCHAR(191) NOT NULL,
    `actorId` VARCHAR(191) NULL,
    `action` VARCHAR(191) NOT NULL,
    `entityType` VARCHAR(191) NULL,
    `entityId` VARCHAR(191) NULL,
    `metadata` JSON NULL,
    `ipAddress` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `audit_logs_createdAt_idx`(`createdAt`),
    INDEX `audit_logs_actorId_idx`(`actorId`),
    INDEX `audit_logs_entityType_entityId_idx`(`entityType`, `entityId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `questions` (
    `id` VARCHAR(191) NOT NULL,
    `type` ENUM('MCQ_SINGLE', 'MCQ_MULTI', 'TRUE_FALSE', 'SHORT_ANSWER', 'LONG_ANSWER') NOT NULL,
    `text` TEXT NOT NULL,
    `guidance` TEXT NULL,
    `marks` DECIMAL(7, 2) NOT NULL,
    `negativeMarks` DECIMAL(7, 2) NOT NULL DEFAULT 0,
    `topic` VARCHAR(191) NULL,
    `difficulty` ENUM('EASY', 'MEDIUM', 'HARD') NOT NULL DEFAULT 'MEDIUM',
    `courseId` VARCHAR(191) NULL,
    `isArchived` BOOLEAN NOT NULL DEFAULT false,
    `version` INTEGER NOT NULL DEFAULT 1,
    `createdById` VARCHAR(191) NOT NULL,
    `updatedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `questions_type_idx`(`type`),
    INDEX `questions_courseId_idx`(`courseId`),
    INDEX `questions_isArchived_idx`(`isArchived`),
    INDEX `questions_topic_idx`(`topic`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `question_options` (
    `id` VARCHAR(191) NOT NULL,
    `questionId` VARCHAR(191) NOT NULL,
    `text` TEXT NOT NULL,
    `isCorrect` BOOLEAN NOT NULL DEFAULT false,
    `position` INTEGER NOT NULL,

    UNIQUE INDEX `question_options_questionId_position_key`(`questionId`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `assessments` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `description` TEXT NULL,
    `instructions` TEXT NULL,
    `courseId` VARCHAR(191) NOT NULL,
    `paperId` VARCHAR(191) NULL,
    `batchId` VARCHAR(191) NULL,
    `type` ENUM('OBJECTIVE', 'SUBJECTIVE', 'MIXED') NOT NULL,
    `status` ENUM('DRAFT', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'ENDED', 'EVALUATION', 'RESULT_READY', 'PUBLISHED', 'ARCHIVED') NOT NULL DEFAULT 'DRAFT',
    `durationMinutes` INTEGER NOT NULL,
    `startAt` DATETIME(3) NOT NULL,
    `endAt` DATETIME(3) NOT NULL,
    `maxAttempts` INTEGER NOT NULL DEFAULT 1,
    `passingMarks` DECIMAL(7, 2) NOT NULL,
    `resultVisibility` ENUM('ON_PUBLISH', 'IMMEDIATE') NOT NULL DEFAULT 'ON_PUBLISH',
    `resultDetail` ENUM('SCORE', 'SCORE_AND_ANSWERS', 'FULL_FEEDBACK') NOT NULL DEFAULT 'SCORE',
    `proctoringEnabled` BOOLEAN NOT NULL DEFAULT false,
    `timingMode` ENUM('WINDOW', 'FULL_DURATION') NOT NULL DEFAULT 'WINDOW',
    `randomizeQuestions` BOOLEAN NOT NULL DEFAULT false,
    `randomizeOptions` BOOLEAN NOT NULL DEFAULT false,
    `allowResume` BOOLEAN NOT NULL DEFAULT true,
    `showQuestionPalette` BOOLEAN NOT NULL DEFAULT true,
    `allowMarkForReview` BOOLEAN NOT NULL DEFAULT true,
    `negativeMarking` BOOLEAN NOT NULL DEFAULT true,
    `calculatorEnabled` BOOLEAN NOT NULL DEFAULT false,
    `calculatorType` ENUM('BASIC', 'SCIENTIFIC') NOT NULL DEFAULT 'BASIC',
    `spellCheckEnabled` BOOLEAN NOT NULL DEFAULT false,
    `focusMonitoringEnabled` BOOLEAN NOT NULL DEFAULT false,
    `focusMaxViolations` INTEGER NOT NULL DEFAULT 3,
    `focusViolationAction` ENUM('LOCK', 'TERMINATE', 'WARN') NOT NULL DEFAULT 'TERMINATE',
    `fullscreenEnabled` BOOLEAN NOT NULL DEFAULT false,
    `clipboardMonitoringEnabled` BOOLEAN NOT NULL DEFAULT false,
    `cameraRequired` BOOLEAN NOT NULL DEFAULT false,
    `faceDetectionEnabled` BOOLEAN NOT NULL DEFAULT false,
    `multipleFaceDetectionEnabled` BOOLEAN NOT NULL DEFAULT false,
    `faceMissingDetectionEnabled` BOOLEAN NOT NULL DEFAULT false,
    `cameraSnapshotsEnabled` BOOLEAN NOT NULL DEFAULT false,
    `screenMonitoringEnabled` BOOLEAN NOT NULL DEFAULT false,
    `batchExtensionSeconds` INTEGER NOT NULL DEFAULT 0,
    `createdById` VARCHAR(191) NOT NULL,
    `scheduledAt` DATETIME(3) NULL,
    `pausedAt` DATETIME(3) NULL,
    `publishedAt` DATETIME(3) NULL,
    `archivedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `assessments_status_idx`(`status`),
    INDEX `assessments_paperId_idx`(`paperId`),
    INDEX `assessments_batchId_idx`(`batchId`),
    INDEX `assessments_courseId_idx`(`courseId`),
    INDEX `assessments_startAt_idx`(`startAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `assessment_questions` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `questionId` VARCHAR(191) NOT NULL,
    `position` INTEGER NOT NULL,
    `marks` DECIMAL(7, 2) NOT NULL,
    `negativeMarks` DECIMAL(7, 2) NOT NULL DEFAULT 0,
    `snapshot` JSON NOT NULL,
    `questionVersion` INTEGER NOT NULL DEFAULT 1,
    `paperQuestionId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `assessment_questions_assessmentId_position_idx`(`assessmentId`, `position`),
    UNIQUE INDEX `assessment_questions_assessmentId_questionId_key`(`assessmentId`, `questionId`),
    UNIQUE INDEX `assessment_questions_id_assessmentId_key`(`id`, `assessmentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `assessment_candidates` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `learnerId` VARCHAR(191) NOT NULL,
    `examinerId` VARCHAR(191) NULL,
    `examinerAssignedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `assessment_candidates_learnerId_idx`(`learnerId`),
    INDEX `assessment_candidates_assessmentId_examinerId_idx`(`assessmentId`, `examinerId`),
    UNIQUE INDEX `assessment_candidates_assessmentId_learnerId_key`(`assessmentId`, `learnerId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `assessment_proctors` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `proctorId` VARCHAR(191) NOT NULL,
    `assignedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `assessment_proctors_proctorId_idx`(`proctorId`),
    UNIQUE INDEX `assessment_proctors_assessmentId_proctorId_key`(`assessmentId`, `proctorId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `exam_credentials` (
    `id` VARCHAR(191) NOT NULL,
    `candidateId` VARCHAR(191) NOT NULL,
    `codeHash` VARCHAR(191) NOT NULL,
    `status` ENUM('ACTIVE', 'REVOKED') NOT NULL DEFAULT 'ACTIVE',
    `validFrom` DATETIME(3) NOT NULL,
    `validUntil` DATETIME(3) NOT NULL,
    `issuedById` VARCHAR(191) NOT NULL,
    `revokedAt` DATETIME(3) NULL,
    `revokedById` VARCHAR(191) NULL,
    `lastUsedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `exam_credentials_candidateId_status_idx`(`candidateId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `question_papers` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `description` TEXT NULL,
    `instructions` TEXT NULL,
    `courseId` VARCHAR(191) NOT NULL,
    `subject` VARCHAR(191) NULL,
    `durationMinutes` INTEGER NULL,
    `status` ENUM('DRAFT', 'IN_REVIEW', 'APPROVED') NOT NULL DEFAULT 'DRAFT',
    `version` INTEGER NOT NULL DEFAULT 1,
    `basedOnId` VARCHAR(191) NULL,
    `sourceFileName` VARCHAR(255) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `updatedById` VARCHAR(191) NULL,
    `submittedAt` DATETIME(3) NULL,
    `reviewedById` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `reviewNote` TEXT NULL,
    `approvedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `question_papers_status_idx`(`status`),
    INDEX `question_papers_courseId_idx`(`courseId`),
    INDEX `question_papers_basedOnId_idx`(`basedOnId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `paper_sections` (
    `id` VARCHAR(191) NOT NULL,
    `paperId` VARCHAR(191) NOT NULL,
    `title` VARCHAR(255) NOT NULL,
    `instructions` TEXT NULL,
    `position` INTEGER NOT NULL,
    `isRequired` BOOLEAN NOT NULL DEFAULT true,
    `attemptRule` ENUM('ALL', 'ANY_N', 'EXACTLY_N', 'UP_TO_N', 'BEST_N') NOT NULL DEFAULT 'ALL',
    `attemptCount` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `paper_sections_paperId_position_idx`(`paperId`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `paper_questions` (
    `id` VARCHAR(191) NOT NULL,
    `paperId` VARCHAR(191) NOT NULL,
    `sectionId` VARCHAR(191) NOT NULL,
    `parentId` VARCHAR(191) NULL,
    `position` INTEGER NOT NULL,
    `questionId` VARCHAR(191) NULL,
    `groupType` ENUM('CASE_STUDY', 'COMPREHENSION') NULL,
    `marks` DECIMAL(7, 2) NULL,
    `negativeMarks` DECIMAL(7, 2) NOT NULL DEFAULT 0,
    `snapshot` JSON NOT NULL,
    `questionVersion` INTEGER NULL,
    `responseType` ENUM('TEXT', 'FILE', 'TEXT_FILE') NOT NULL DEFAULT 'TEXT',
    `allowedFileTypes` JSON NOT NULL,
    `maxFileSizeMb` INTEGER NOT NULL DEFAULT 20,
    `maxFiles` INTEGER NOT NULL DEFAULT 1,
    `fileRequired` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `paper_questions_sectionId_parentId_position_idx`(`sectionId`, `parentId`, `position`),
    INDEX `paper_questions_questionId_idx`(`questionId`),
    UNIQUE INDEX `paper_questions_paperId_questionId_key`(`paperId`, `questionId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `assessment_attempts` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `learnerId` VARCHAR(191) NOT NULL,
    `candidateId` VARCHAR(191) NOT NULL,
    `attemptNumber` INTEGER NOT NULL,
    `status` ENUM('IN_PROGRESS', 'SUBMITTED', 'AUTO_SUBMITTED', 'TERMINATED') NOT NULL DEFAULT 'IN_PROGRESS',
    `startedAt` DATETIME(3) NOT NULL,
    `deadlineAt` DATETIME(3) NOT NULL,
    `pausedSeconds` INTEGER NOT NULL DEFAULT 0,
    `extensionSeconds` INTEGER NOT NULL DEFAULT 0,
    `focusViolations` INTEGER NOT NULL DEFAULT 0,
    `focusLastIncidentId` VARCHAR(191) NULL,
    `lockedAt` DATETIME(3) NULL,
    `lastActivityAt` DATETIME(3) NOT NULL,
    `submittedAt` DATETIME(3) NULL,
    `startedSessionId` VARCHAR(191) NULL,
    `examCredentialId` VARCHAR(191) NULL,
    `evaluationStatus` ENUM('PENDING', 'IN_PROGRESS', 'COMPLETED') NOT NULL DEFAULT 'PENDING',
    `evaluationFinalizedAt` DATETIME(3) NULL,
    `evaluationFinalizedById` VARCHAR(191) NULL,
    `terminatedAt` DATETIME(3) NULL,
    `terminatedById` VARCHAR(191) NULL,
    `terminationReason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `assessment_attempts_assessmentId_status_idx`(`assessmentId`, `status`),
    INDEX `assessment_attempts_learnerId_idx`(`learnerId`),
    UNIQUE INDEX `assessment_attempts_candidateId_attemptNumber_key`(`candidateId`, `attemptNumber`),
    UNIQUE INDEX `assessment_attempts_id_assessmentId_key`(`id`, `assessmentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `attempt_time_extensions` (
    `id` VARCHAR(191) NOT NULL,
    `attemptId` VARCHAR(191) NOT NULL,
    `minutes` INTEGER NOT NULL,
    `reason` TEXT NOT NULL,
    `grantedById` VARCHAR(191) NULL,
    `previousEndAt` DATETIME(3) NOT NULL,
    `newEndAt` DATETIME(3) NOT NULL,
    `bulkOperationId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `attempt_time_extensions_attemptId_idx`(`attemptId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `attempt_responses` (
    `id` VARCHAR(191) NOT NULL,
    `attemptId` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `assessmentQuestionId` VARCHAR(191) NOT NULL,
    `selectedOptionIds` JSON NOT NULL,
    `textAnswer` MEDIUMTEXT NULL,
    `markedForReview` BOOLEAN NOT NULL DEFAULT false,
    `clientSeq` INTEGER NOT NULL DEFAULT 0,
    `awardedMarks` DECIMAL(7, 2) NULL,
    `examinerComment` TEXT NULL,
    `evaluatedById` VARCHAR(191) NULL,
    `evaluatedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `attempt_responses_assessmentQuestionId_idx`(`assessmentQuestionId`),
    UNIQUE INDEX `attempt_responses_attemptId_assessmentQuestionId_key`(`attemptId`, `assessmentQuestionId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `stored_files` (
    `id` VARCHAR(191) NOT NULL,
    `storageKey` VARCHAR(255) NOT NULL,
    `storageDriver` VARCHAR(191) NOT NULL,
    `fileName` VARCHAR(255) NOT NULL,
    `extension` VARCHAR(191) NOT NULL,
    `mimeType` VARCHAR(191) NOT NULL,
    `sizeBytes` INTEGER NOT NULL,
    `sha256` VARCHAR(191) NOT NULL,
    `purpose` ENUM('MATERIAL', 'ANSWER') NOT NULL,
    `scanStatus` ENUM('NOT_SCANNED', 'CLEAN') NOT NULL DEFAULT 'NOT_SCANNED',
    `scannedBy` VARCHAR(191) NULL,
    `uploadedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `stored_files_storageKey_key`(`storageKey`),
    INDEX `stored_files_uploadedById_idx`(`uploadedById`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `paper_question_materials` (
    `id` VARCHAR(191) NOT NULL,
    `paperQuestionId` VARCHAR(191) NOT NULL,
    `fileId` VARCHAR(191) NOT NULL,
    `description` TEXT NULL,
    `position` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `paper_question_materials_paperQuestionId_position_idx`(`paperQuestionId`, `position`),
    INDEX `paper_question_materials_fileId_idx`(`fileId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `answer_attachments` (
    `id` VARCHAR(191) NOT NULL,
    `responseId` VARCHAR(191) NOT NULL,
    `fileId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `answer_attachments_fileId_key`(`fileId`),
    INDEX `answer_attachments_responseId_idx`(`responseId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `communication_templates` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `type` ENUM('ASSESSMENT', 'REMINDER', 'ASSESSMENT_UPDATE', 'RESULTS') NOT NULL,
    `trigger` VARCHAR(255) NOT NULL,
    `subject` VARCHAR(255) NOT NULL,
    `body` MEDIUMTEXT NOT NULL,
    `status` ENUM('ACTIVE', 'DRAFT', 'DISABLED') NOT NULL DEFAULT 'DRAFT',
    `fromName` VARCHAR(255) NOT NULL,
    `fromEmail` VARCHAR(254) NOT NULL,
    `replyTo` VARCHAR(254) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `updatedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `communication_templates_name_key`(`name`),
    INDEX `communication_templates_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `assessment_communication_settings` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `event` ENUM('ASSIGNMENT', 'REMINDER', 'STARTING_SOON', 'RESCHEDULED', 'CANCELLED', 'RESULT_PUBLISHED') NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `templateId` VARCHAR(191) NULL,
    `overrideSubject` VARCHAR(255) NULL,
    `overrideBody` MEDIUMTEXT NULL,
    `reminderTiming` ENUM('H24', 'H12', 'H2', 'CUSTOM') NULL,
    `reminderAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `assessment_communication_settings_templateId_idx`(`templateId`),
    UNIQUE INDEX `assessment_communication_settings_assessmentId_event_key`(`assessmentId`, `event`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `communication_logs` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NULL,
    `event` ENUM('ASSIGNMENT', 'REMINDER', 'STARTING_SOON', 'RESCHEDULED', 'CANCELLED', 'RESULT_PUBLISHED') NULL,
    `templateId` VARCHAR(191) NULL,
    `recipientUserId` VARCHAR(191) NULL,
    `recipientEmail` VARCHAR(254) NOT NULL,
    `subject` VARCHAR(512) NOT NULL,
    `status` ENUM('SENT', 'FAILED', 'NOT_DELIVERED', 'PENDING', 'SENDING') NOT NULL,
    `provider` VARCHAR(191) NULL,
    `providerMessageId` VARCHAR(191) NULL,
    `error` TEXT NULL,
    `fromName` VARCHAR(255) NULL,
    `fromEmail` VARCHAR(254) NULL,
    `replyTo` VARCHAR(254) NULL,
    `textBody` MEDIUMTEXT NULL,
    `htmlBody` MEDIUMTEXT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `nextAttemptAt` DATETIME(3) NULL,
    `lockedUntil` DATETIME(3) NULL,
    `lastAttemptAt` DATETIME(3) NULL,
    `deliveredAt` DATETIME(3) NULL,
    `dedupeKey` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `communication_logs_dedupeKey_key`(`dedupeKey`),
    INDEX `communication_logs_assessmentId_idx`(`assessmentId`),
    INDEX `communication_logs_createdAt_idx`(`createdAt`),
    INDEX `communication_logs_status_nextAttemptAt_idx`(`status`, `nextAttemptAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `proctoring_events` (
    `id` VARCHAR(191) NOT NULL,
    `attemptId` VARCHAR(191) NOT NULL,
    `eventType` ENUM('FOCUS_LOST', 'FULLSCREEN_EXIT', 'CLIPBOARD_COPY', 'CLIPBOARD_CUT', 'CLIPBOARD_PASTE', 'FACE_NOT_DETECTED', 'MULTIPLE_FACES', 'CAMERA_DISABLED', 'CAMERA_PERMISSION_REVOKED', 'PROCTORING_STARTED', 'PROCTORING_STOPPED', 'CAMERA_CONNECTED', 'SCREEN_SHARE_STARTED', 'SCREEN_SHARE_STOPPED', 'SCREEN_SHARE_PERMISSION_DENIED') NOT NULL,
    `severity` ENUM('LOW', 'MEDIUM', 'HIGH') NOT NULL,
    `timestamp` DATETIME(3) NOT NULL,
    `durationMs` INTEGER NULL,
    `violationNumber` INTEGER NULL,
    `actionTaken` ENUM('WARNING', 'LOCK', 'TERMINATE') NULL,
    `metadata` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `proctoring_events_attemptId_timestamp_idx`(`attemptId`, `timestamp`),
    UNIQUE INDEX `proctoring_events_attemptId_violationNumber_key`(`attemptId`, `violationNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `proctoring_evidence` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `attemptId` VARCHAR(191) NOT NULL,
    `type` ENUM('CAMERA', 'SCREEN') NOT NULL,
    `storagePath` VARCHAR(255) NOT NULL,
    `storageDriver` VARCHAR(191) NOT NULL,
    `mimeType` VARCHAR(191) NOT NULL,
    `fileSize` INTEGER NULL,
    `capturedAt` DATETIME(3) NOT NULL,
    `relatedEventId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `proctoring_evidence_storagePath_key`(`storagePath`),
    INDEX `proctoring_evidence_attemptId_capturedAt_idx`(`attemptId`, `capturedAt`),
    INDEX `proctoring_evidence_assessmentId_capturedAt_idx`(`assessmentId`, `capturedAt`),
    INDEX `proctoring_evidence_type_capturedAt_idx`(`type`, `capturedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- CreateTable
CREATE TABLE `proctor_notifications` (
    `id` VARCHAR(191) NOT NULL,
    `assessmentId` VARCHAR(191) NOT NULL,
    `attemptId` VARCHAR(191) NOT NULL,
    `senderUserId` VARCHAR(191) NOT NULL,
    `message` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `readAt` DATETIME(3) NULL,

    INDEX `proctor_notifications_attemptId_createdAt_idx`(`attemptId`, `createdAt`),
    INDEX `proctor_notifications_assessmentId_createdAt_idx`(`assessmentId`, `createdAt`),
    INDEX `proctor_notifications_senderUserId_createdAt_idx`(`senderUserId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

-- AddForeignKey
ALTER TABLE `sessions` ADD CONSTRAINT `sessions_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `sessions` ADD CONSTRAINT `sessions_examCredentialId_fkey` FOREIGN KEY (`examCredentialId`) REFERENCES `exam_credentials`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `password_tokens` ADD CONSTRAINT `password_tokens_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `password_tokens` ADD CONSTRAINT `password_tokens_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `batches` ADD CONSTRAINT `batches_courseId_fkey` FOREIGN KEY (`courseId`) REFERENCES `courses`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `batch_members` ADD CONSTRAINT `batch_members_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `batches`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `batch_members` ADD CONSTRAINT `batch_members_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `audit_logs` ADD CONSTRAINT `audit_logs_actorId_fkey` FOREIGN KEY (`actorId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `questions` ADD CONSTRAINT `questions_courseId_fkey` FOREIGN KEY (`courseId`) REFERENCES `courses`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `questions` ADD CONSTRAINT `questions_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `question_options` ADD CONSTRAINT `question_options_questionId_fkey` FOREIGN KEY (`questionId`) REFERENCES `questions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessments` ADD CONSTRAINT `assessments_courseId_fkey` FOREIGN KEY (`courseId`) REFERENCES `courses`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessments` ADD CONSTRAINT `assessments_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessments` ADD CONSTRAINT `assessments_paperId_fkey` FOREIGN KEY (`paperId`) REFERENCES `question_papers`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessments` ADD CONSTRAINT `assessments_batchId_fkey` FOREIGN KEY (`batchId`) REFERENCES `batches`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_questions` ADD CONSTRAINT `assessment_questions_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_questions` ADD CONSTRAINT `assessment_questions_questionId_fkey` FOREIGN KEY (`questionId`) REFERENCES `questions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_questions` ADD CONSTRAINT `assessment_questions_paperQuestionId_fkey` FOREIGN KEY (`paperQuestionId`) REFERENCES `paper_questions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_candidates` ADD CONSTRAINT `assessment_candidates_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_candidates` ADD CONSTRAINT `assessment_candidates_learnerId_fkey` FOREIGN KEY (`learnerId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_candidates` ADD CONSTRAINT `assessment_candidates_examinerId_fkey` FOREIGN KEY (`examinerId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_proctors` ADD CONSTRAINT `assessment_proctors_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_proctors` ADD CONSTRAINT `assessment_proctors_proctorId_fkey` FOREIGN KEY (`proctorId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_proctors` ADD CONSTRAINT `assessment_proctors_assignedById_fkey` FOREIGN KEY (`assignedById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `exam_credentials` ADD CONSTRAINT `exam_credentials_candidateId_fkey` FOREIGN KEY (`candidateId`) REFERENCES `assessment_candidates`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `exam_credentials` ADD CONSTRAINT `exam_credentials_issuedById_fkey` FOREIGN KEY (`issuedById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `exam_credentials` ADD CONSTRAINT `exam_credentials_revokedById_fkey` FOREIGN KEY (`revokedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `question_papers` ADD CONSTRAINT `question_papers_courseId_fkey` FOREIGN KEY (`courseId`) REFERENCES `courses`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `question_papers` ADD CONSTRAINT `question_papers_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `question_papers` ADD CONSTRAINT `question_papers_reviewedById_fkey` FOREIGN KEY (`reviewedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `question_papers` ADD CONSTRAINT `question_papers_basedOnId_fkey` FOREIGN KEY (`basedOnId`) REFERENCES `question_papers`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_sections` ADD CONSTRAINT `paper_sections_paperId_fkey` FOREIGN KEY (`paperId`) REFERENCES `question_papers`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_questions` ADD CONSTRAINT `paper_questions_paperId_fkey` FOREIGN KEY (`paperId`) REFERENCES `question_papers`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_questions` ADD CONSTRAINT `paper_questions_sectionId_fkey` FOREIGN KEY (`sectionId`) REFERENCES `paper_sections`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_questions` ADD CONSTRAINT `paper_questions_parentId_fkey` FOREIGN KEY (`parentId`) REFERENCES `paper_questions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_questions` ADD CONSTRAINT `paper_questions_questionId_fkey` FOREIGN KEY (`questionId`) REFERENCES `questions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_attempts` ADD CONSTRAINT `assessment_attempts_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_attempts` ADD CONSTRAINT `assessment_attempts_evaluationFinalizedById_fkey` FOREIGN KEY (`evaluationFinalizedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_attempts` ADD CONSTRAINT `assessment_attempts_terminatedById_fkey` FOREIGN KEY (`terminatedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_attempts` ADD CONSTRAINT `assessment_attempts_learnerId_fkey` FOREIGN KEY (`learnerId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_attempts` ADD CONSTRAINT `assessment_attempts_candidateId_fkey` FOREIGN KEY (`candidateId`) REFERENCES `assessment_candidates`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_attempts` ADD CONSTRAINT `assessment_attempts_examCredentialId_fkey` FOREIGN KEY (`examCredentialId`) REFERENCES `exam_credentials`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attempt_time_extensions` ADD CONSTRAINT `attempt_time_extensions_attemptId_fkey` FOREIGN KEY (`attemptId`) REFERENCES `assessment_attempts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attempt_time_extensions` ADD CONSTRAINT `attempt_time_extensions_grantedById_fkey` FOREIGN KEY (`grantedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attempt_responses` ADD CONSTRAINT `attempt_responses_attemptId_assessmentId_fkey` FOREIGN KEY (`attemptId`, `assessmentId`) REFERENCES `assessment_attempts`(`id`, `assessmentId`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attempt_responses` ADD CONSTRAINT `attempt_responses_evaluatedById_fkey` FOREIGN KEY (`evaluatedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `attempt_responses` ADD CONSTRAINT `attempt_responses_assessmentQuestionId_assessmentId_fkey` FOREIGN KEY (`assessmentQuestionId`, `assessmentId`) REFERENCES `assessment_questions`(`id`, `assessmentId`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `stored_files` ADD CONSTRAINT `stored_files_uploadedById_fkey` FOREIGN KEY (`uploadedById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_question_materials` ADD CONSTRAINT `paper_question_materials_paperQuestionId_fkey` FOREIGN KEY (`paperQuestionId`) REFERENCES `paper_questions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `paper_question_materials` ADD CONSTRAINT `paper_question_materials_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `stored_files`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `answer_attachments` ADD CONSTRAINT `answer_attachments_responseId_fkey` FOREIGN KEY (`responseId`) REFERENCES `attempt_responses`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `answer_attachments` ADD CONSTRAINT `answer_attachments_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `stored_files`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_communication_settings` ADD CONSTRAINT `assessment_communication_settings_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `assessment_communication_settings` ADD CONSTRAINT `assessment_communication_settings_templateId_fkey` FOREIGN KEY (`templateId`) REFERENCES `communication_templates`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `communication_logs` ADD CONSTRAINT `communication_logs_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `communication_logs` ADD CONSTRAINT `communication_logs_templateId_fkey` FOREIGN KEY (`templateId`) REFERENCES `communication_templates`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `proctoring_events` ADD CONSTRAINT `proctoring_events_attemptId_fkey` FOREIGN KEY (`attemptId`) REFERENCES `assessment_attempts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `proctoring_evidence` ADD CONSTRAINT `proctoring_evidence_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `proctoring_evidence` ADD CONSTRAINT `proctoring_evidence_attemptId_fkey` FOREIGN KEY (`attemptId`) REFERENCES `assessment_attempts`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `proctor_notifications` ADD CONSTRAINT `proctor_notifications_assessmentId_fkey` FOREIGN KEY (`assessmentId`) REFERENCES `assessments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `proctor_notifications` ADD CONSTRAINT `proctor_notifications_attemptId_fkey` FOREIGN KEY (`attemptId`) REFERENCES `assessment_attempts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `proctor_notifications` ADD CONSTRAINT `proctor_notifications_senderUserId_fkey` FOREIGN KEY (`senderUserId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

