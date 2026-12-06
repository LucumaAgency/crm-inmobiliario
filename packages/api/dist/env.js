import 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirnameEnv = path.dirname(fileURLToPath(import.meta.url));
// El cliente de Prisma lee .env por su cuenta, pero el proceso no: sin esto `APP_URL`,
// `JWT_SECRET` y las de SMTP caían a sus valores por defecto aunque el .env las definiera.
//
// La ruta es EXPLÍCITA y relativa a este archivo, no al directorio actual: `loadEnvFile()`
// sin argumento busca en el cwd, y la tarea programada que ejecuta el worker no corre
// necesariamente desde la raíz de la aplicación. Con el cwd equivocado el worker arrancaría
// sin DATABASE_URL y moriría en cada ejecución, en silencio.
//
// Las variables ya presentes en el entorno GANAN sobre el archivo (comprobado), así que en
// Plesk el panel sigue mandando y el .env solo rellena lo que falte.
const rutaEnv = path.resolve(__dirnameEnv, '../../../.env');
try {
    process.loadEnvFile?.(rutaEnv);
}
catch {
    /* sin .env: se usan las variables del entorno, que es el caso de Passenger en Plesk */
}
const enProduccion = (process.env.NODE_ENV ?? 'development') === 'production';
function req(name, fallback) {
    const v = process.env[name] ?? fallback;
    if (v === undefined)
        throw new Error(`Falta la variable de entorno ${name}`);
    return v;
}
/**
 * Como `req`, pero en producción no acepta el valor por defecto.
 *
 * Un secreto de desarrollo que sobrevive al despliegue no rompe nada visible: la app
 * arranca, las sesiones funcionan, y quien lea el repo puede firmarse una sesión de
 * administrador. Es preferible que el proceso no levante.
 */
function reqEnProduccion(name, fallbackDev) {
    const v = process.env[name];
    if (v)
        return v;
    if (enProduccion) {
        throw new Error(`Falta la variable de entorno ${name}. Es obligatoria con NODE_ENV=production: ` +
            `el valor por defecto es público y solo sirve para desarrollo.`);
    }
    return fallbackDev;
}
export const env = {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    port: Number(process.env.PORT ?? 3000),
    appUrl: reqEnProduccion('APP_URL', 'http://localhost:5173'),
    jwtSecret: reqEnProduccion('JWT_SECRET', 'dev-secret-no-usar-en-produccion'),
    cookieName: process.env.COOKIE_NAME ?? 'lcrm_session',
    /**
     * Dominio base del CRM (`crmlucuma.com`). Cada cliente vive en su subdominio.
     * Sin definir, la aplicación funciona en modo de un solo cliente, como hasta ahora.
     */
    baseDomain: process.env.CRM_BASE_DOMAIN?.trim().toLowerCase() || '',
    // Procesado de la cola dentro del proceso de la API al encolar algo vencido.
    // Se apaga con WORKER_INLINE=0 en servidores donde la tarea programada sí funciona
    // por minuto y se prefiere que el proceso web solo atienda peticiones.
    workerInline: (process.env.WORKER_INLINE ?? '1') !== '0',
    smtp: {
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT ?? 587),
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
        from: process.env.MAIL_FROM ?? 'Lucuma CRM <no-reply@localhost>',
    },
    workerBatch: Number(process.env.WORKER_BATCH ?? 25),
    /**
     * Token del latido externo de la cola (`/api/v1/cron/tick`). Sin definir, la ruta
     * responde 503: una cola que cualquiera puede disparar es una forma gratis de hacer
     * trabajar al servidor.
     */
    cronToken: process.env.CRON_TOKEN?.trim() || '',
    /**
     * Meta Lead Ads. Sin `appSecret` el webhook queda apagado: sin firma no hay forma de
     * distinguir un aviso de Meta de uno inventado, y este canal crea leads sin sesión.
     */
    meta: {
        appSecret: process.env.META_APP_SECRET?.trim() || '',
        /** Cadena que Meta devuelve en el alta del webhook (hub.verify_token). */
        verifyToken: process.env.META_VERIFY_TOKEN?.trim() || '',
        graphVersion: process.env.META_GRAPH_VERSION?.trim() || 'v21.0',
        /**
         * Botón «Conectar con Facebook» (Facebook Login for Business). Sin las dos, el botón
         * no aparece y queda el alta a mano con el token pegado. `appId` es público; el
         * secreto es el mismo `appSecret` del webhook. `loginConfigId` es el «ID del ajuste»
         * creado en Inicio de sesión con Facebook para empresas → Configuraciones.
         */
        appId: process.env.META_APP_ID?.trim() || '',
        loginConfigId: process.env.META_LOGIN_CONFIG_ID?.trim() || '',
        /**
         * Botón «Conectar WhatsApp» (Embedded Signup). Es OTRA configuración de Facebook Login
         * for Business, variante «WhatsApp Embedded Signup», producto WhatsApp Cloud API
         * (en la app de Lucuma: 1008677625070396). Sin ella el botón no aparece y queda el alta
         * a mano. El SDK solo abre el registro desde los dominios autorizados en Meta, que es
         * solo `APP_URL` (crm.…): por eso el alta pasa siempre por ahí. Ver `services/whatsapp-alta.ts`.
         */
        waConfigId: process.env.META_WA_CONFIG_ID?.trim() || '',
    },
    /**
     * Notas de voz: OpenAI transcribe, Claude resume. Las dos son opcionales: sin la de
     * OpenAI la nota se guarda y avisa de que no se pudo transcribir; sin la de Anthropic
     * queda la transcripción sin propuesta. El SDK de Anthropic lee `ANTHROPIC_API_KEY`
     * por su cuenta; aquí solo se mira si existe.
     */
    voz: {
        openaiKey: process.env.OPENAI_API_KEY?.trim() || '',
        modeloTranscripcion: process.env.OPENAI_TRANSCRIBE_MODEL?.trim() || 'gpt-4o-mini-transcribe',
        claudeActivo: !!process.env.ANTHROPIC_API_KEY?.trim(),
        modeloResumen: process.env.CLAUDE_MODEL?.trim() || 'claude-opus-5',
    },
    /** Asistente automático de WhatsApp. Usa la misma ANTHROPIC_API_KEY que las notas de voz. */
    /**
     * Asistente de WhatsApp (services/asistente-wa.ts). Proveedor: `WA_BOT_PROVEEDOR`
     * (openai | anthropic); si no se fija, Anthropic cuando está su clave y si no OpenAI.
     * Vacío = el asistente no contesta.
     */
    asistenteWa: {
        proveedor: (() => {
            const fijo = process.env.WA_BOT_PROVEEDOR?.trim().toLowerCase();
            if (fijo === 'openai' && process.env.OPENAI_API_KEY?.trim())
                return 'openai';
            if (fijo === 'anthropic' && process.env.ANTHROPIC_API_KEY?.trim())
                return 'anthropic';
            if (process.env.ANTHROPIC_API_KEY?.trim())
                return 'anthropic';
            if (process.env.OPENAI_API_KEY?.trim())
                return 'openai';
            return '';
        })(),
        modelo: process.env.WA_BOT_MODEL?.trim() || 'claude-opus-5-5',
        modeloOpenai: process.env.WA_BOT_MODEL_OPENAI?.trim() || 'gpt-4.1-mini',
    },
    /**
     * Respaldos diarios (services/respaldos.ts). Sin las tres de Google, el respaldo se
     * genera igual en el servidor pero no sale a Drive, y Ajustes → Respaldos lo avisa.
     * Cómo sacar el token: `scripts/drive-token.mjs` y docs/26-RESPALDOS.md.
     */
    drive: {
        clientId: process.env.GDRIVE_CLIENT_ID?.trim() || '',
        clientSecret: process.env.GDRIVE_CLIENT_SECRET?.trim() || '',
        refreshToken: process.env.GDRIVE_REFRESH_TOKEN?.trim() || '',
        carpeta: process.env.GDRIVE_CARPETA?.trim() || 'Respaldos CRM Lucuma',
    },
    /** RESPALDOS=0 apaga el respaldo automático (p. ej. en una copia de desarrollo). */
    respaldosActivos: (process.env.RESPALDOS ?? '1') !== '0',
    isProd: (process.env.NODE_ENV ?? 'development') === 'production',
};
