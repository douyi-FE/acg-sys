-- Additive migration for an existing, baselined schema. Not executed by this change.
CREATE TABLE `ReviewFeedback` (
  `id` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `reviewerId` VARCHAR(191) NOT NULL,
  `taskId` VARCHAR(191) NOT NULL,
  `kind` VARCHAR(16) NOT NULL,
  `seriesId` VARCHAR(191) NULL,
  `category` VARCHAR(32) NOT NULL,
  `severity` VARCHAR(16) NOT NULL,
  `detail` TEXT NOT NULL,
  `correction` TEXT NOT NULL,
  `summary` TEXT NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'open',
  `appliedCount` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `ReviewFeedback_userId_kind_seriesId_status_idx` (`userId`, `kind`, `seriesId`, `status`),
  CONSTRAINT `ReviewFeedback_taskId_fkey` FOREIGN KEY (`taskId`) REFERENCES `Task` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
