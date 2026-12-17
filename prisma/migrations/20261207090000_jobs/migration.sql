-- Task 3.3: generic background jobs table (ADR-007). New objects only; no existing table changes.
-- Generated offline (prisma migrate diff --from-schema <previous schema> --to-schema prisma/mysql/schema.prisma
-- --script); the table collation was then rewritten to the approved one (SCHEMA_MAPPING.md).
-- Task 3.3B: `dedupeKey` is matched case-sensitively, as on PostgreSQL. Prisma's schema language
-- can't state a column collation, so it is set here: utf8mb4_0900_bin (exact code points, NO PAD).
-- The table keeps the approved default; the parity test allows only this one column exception.
-- CreateTable
CREATE TABLE `jobs` (
    `id` VARCHAR(191) NOT NULL,
    `type` VARCHAR(191) NOT NULL,
    `payload` JSON NULL,
    `status` ENUM('PENDING', 'RUNNING', 'SUCCEEDED', 'DEAD') NOT NULL DEFAULT 'PENDING',
    `runAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `maxAttempts` INTEGER NOT NULL,
    `leaseOwner` VARCHAR(191) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `lastError` TEXT NULL,
    `dedupeKey` VARCHAR(191) COLLATE utf8mb4_0900_bin NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `startedAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,

    UNIQUE INDEX `jobs_dedupeKey_key`(`dedupeKey`),
    INDEX `jobs_status_runAt_idx`(`status`, `runAt`),
    INDEX `jobs_status_leaseExpiresAt_idx`(`status`, `leaseExpiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

