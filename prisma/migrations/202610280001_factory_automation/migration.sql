-- Incremental migration after 20261022000000_review_feedback.
-- Existing articles/tasks remain untouched. MySQL DDL is not transactionally rollbackable.
ALTER TABLE `ContentSeries`
    ADD COLUMN `requireHumanReview` BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE `FactoryAutomation` (
    `userId` VARCHAR(191) NOT NULL,
    `config` JSON NOT NULL,
    `state` JSON NOT NULL,
    `busy` BOOLEAN NOT NULL DEFAULT false,
    `lockToken` VARCHAR(36) NULL,
    `lockStartedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `FactoryAutomation`
    ADD CONSTRAINT `FactoryAutomation_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
