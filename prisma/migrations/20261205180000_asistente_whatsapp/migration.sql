-- Asistente automático de WhatsApp (services/asistente-wa.ts).
ALTER TABLE `wa_conversations` ADD COLUMN `botPausado` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `botMotivo` TEXT NULL;
ALTER TABLE `wa_messages` ADD COLUMN `porBot` BOOLEAN NOT NULL DEFAULT false;
