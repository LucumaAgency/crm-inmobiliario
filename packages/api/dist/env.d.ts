import 'node:process';
export declare const env: {
    nodeEnv: string;
    port: number;
    appUrl: string;
    jwtSecret: string;
    cookieName: string;
    /**
     * Dominio base del CRM (`crmlucuma.com`). Cada cliente vive en su subdominio.
     * Sin definir, la aplicación funciona en modo de un solo cliente, como hasta ahora.
     */
    baseDomain: string;
    workerInline: boolean;
    smtp: {
        host: string | undefined;
        port: number;
        user: string | undefined;
        pass: string | undefined;
        from: string;
    };
    workerBatch: number;
    /**
     * Token del latido externo de la cola (`/api/v1/cron/tick`). Sin definir, la ruta
     * responde 503: una cola que cualquiera puede disparar es una forma gratis de hacer
     * trabajar al servidor.
     */
    cronToken: string;
    /**
     * Meta Lead Ads. Sin `appSecret` el webhook queda apagado: sin firma no hay forma de
     * distinguir un aviso de Meta de uno inventado, y este canal crea leads sin sesión.
     */
    meta: {
        appSecret: string;
        /** Cadena que Meta devuelve en el alta del webhook (hub.verify_token). */
        verifyToken: string;
        graphVersion: string;
        /**
         * Botón «Conectar con Facebook» (Facebook Login for Business). Sin las dos, el botón
         * no aparece y queda el alta a mano con el token pegado. `appId` es público; el
         * secreto es el mismo `appSecret` del webhook. `loginConfigId` es el «ID del ajuste»
         * creado en Inicio de sesión con Facebook para empresas → Configuraciones.
         */
        appId: string;
        loginConfigId: string;
        /**
         * Botón «Conectar WhatsApp» (Embedded Signup). Es OTRA configuración de Facebook Login
         * for Business, variante «WhatsApp Embedded Signup», producto WhatsApp Cloud API
         * (en la app de Lucuma: 1008677625070396). Sin ella el botón no aparece y queda el alta
         * a mano. El SDK solo abre el registro desde los dominios autorizados en Meta, que es
         * solo `APP_URL` (crm.…): por eso el alta pasa siempre por ahí. Ver `services/whatsapp-alta.ts`.
         */
        waConfigId: string;
    };
    /**
     * Notas de voz: OpenAI transcribe, Claude resume. Las dos son opcionales: sin la de
     * OpenAI la nota se guarda y avisa de que no se pudo transcribir; sin la de Anthropic
     * queda la transcripción sin propuesta. El SDK de Anthropic lee `ANTHROPIC_API_KEY`
     * por su cuenta; aquí solo se mira si existe.
     */
    voz: {
        openaiKey: string;
        modeloTranscripcion: string;
        claudeActivo: boolean;
        modeloResumen: string;
    };
    /** Asistente automático de WhatsApp. Usa la misma ANTHROPIC_API_KEY que las notas de voz. */
    /**
     * Asistente de WhatsApp (services/asistente-wa.ts). Proveedor: `WA_BOT_PROVEEDOR`
     * (openai | anthropic); si no se fija, Anthropic cuando está su clave y si no OpenAI.
     * Vacío = el asistente no contesta.
     */
    asistenteWa: {
        proveedor: "" | "openai" | "anthropic";
        modelo: string;
        modeloOpenai: string;
    };
    /**
     * Respaldos diarios (services/respaldos.ts). Sin las tres de Google, el respaldo se
     * genera igual en el servidor pero no sale a Drive, y Ajustes → Respaldos lo avisa.
     * Cómo sacar el token: `scripts/drive-token.mjs` y docs/26-RESPALDOS.md.
     */
    drive: {
        clientId: string;
        clientSecret: string;
        refreshToken: string;
        carpeta: string;
    };
    /** RESPALDOS=0 apaga el respaldo automático (p. ej. en una copia de desarrollo). */
    respaldosActivos: boolean;
    isProd: boolean;
};
