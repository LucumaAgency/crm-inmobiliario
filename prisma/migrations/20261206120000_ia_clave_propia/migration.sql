-- Clave de IA propia por empresa (asistente de WhatsApp) y marca en el consumo.
ALTER TABLE `organizations` ADD COLUMN `iaProveedor` VARCHAR(20) NULL,
    ADD COLUMN `iaClaveEnc` TEXT NULL;
ALTER TABLE `usos_ia` ADD COLUMN `clavePropia` BOOLEAN NOT NULL DEFAULT false;
