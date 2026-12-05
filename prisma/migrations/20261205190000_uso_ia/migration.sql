-- Consumo de IA (Anthropic) por empresa (lib/uso-ia.ts).
CREATE TABLE `usos_ia` (
    `id` VARCHAR(191) NOT NULL,
    `organizationId` VARCHAR(191) NOT NULL,
    `funcion` VARCHAR(30) NOT NULL,
    `modelo` VARCHAR(60) NOT NULL,
    `inputTokens` INTEGER NOT NULL DEFAULT 0,
    `outputTokens` INTEGER NOT NULL DEFAULT 0,
    `cacheRead` INTEGER NOT NULL DEFAULT 0,
    `cacheWrite` INTEGER NOT NULL DEFAULT 0,
    `costoUsd` DECIMAL(12, 6) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `usos_ia_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `usos_ia` ADD CONSTRAINT `usos_ia_organizationId_fkey` FOREIGN KEY (`organizationId`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
