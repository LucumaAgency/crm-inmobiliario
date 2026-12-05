/** El bloque `value` de un cambio con `field: "messages"`. */
export interface ValorMensajes {
    metadata?: {
        phone_number_id?: string;
        display_phone_number?: string;
    };
    contacts?: Array<{
        wa_id?: string;
        user_id?: string;
        profile?: {
            name?: string;
        };
    }>;
    messages?: Array<MensajeEntrante>;
    statuses?: Array<EstadoMensaje>;
}
interface MensajeEntrante {
    id?: string;
    /** Número del cliente (wa_id). Falta cuando el cliente NO comparte su número. */
    from?: string;
    /**
     * Identidad sin número, p. ej. `PE.2205745070340369`. WhatsApp la manda en vez de
     * `from` cuando el usuario escribe sin compartir su teléfono con la empresa. Se
     * responde al mismo identificador en `to`. Visto en producción el 2026-10-12: los
     * clientes nuevos llegaban así y el CRM los descartaba.
     */
    from_user_id?: string;
    timestamp?: string;
    type?: string;
    text?: {
        body?: string;
    };
    button?: {
        text?: string;
    };
    interactive?: {
        button_reply?: {
            title?: string;
        };
        list_reply?: {
            title?: string;
        };
    };
    image?: {
        id?: string;
        mime_type?: string;
        caption?: string;
    };
    document?: {
        id?: string;
        mime_type?: string;
        filename?: string;
        caption?: string;
    };
    audio?: {
        id?: string;
        mime_type?: string;
    };
    video?: {
        id?: string;
        mime_type?: string;
        caption?: string;
    };
    sticker?: {
        id?: string;
        mime_type?: string;
        animated?: boolean;
    };
    location?: {
        latitude?: number;
        longitude?: number;
        name?: string;
        address?: string;
    };
    /** Tarjeta de contacto compartida. */
    contacts?: {
        name?: {
            formatted_name?: string;
        };
        phones?: {
            phone?: string;
            wa_id?: string;
        }[];
    }[];
    /** Reacción con un emoji a un mensaje anterior. */
    reaction?: {
        message_id?: string;
        emoji?: string;
    };
    /** Pedido desde el catálogo de WhatsApp. */
    order?: {
        product_items?: {
            product_retailer_id?: string;
            quantity?: number;
        }[];
        text?: string;
    };
    /** Aviso del sistema (p. ej. el cliente cambió de número). */
    system?: {
        body?: string;
        type?: string;
    };
    /** Meta manda `type: unsupported` con el motivo aquí (ver una vez, encuestas, eventos...). */
    errors?: {
        code?: number;
        title?: string;
        message?: string;
        error_data?: {
            details?: string;
        };
    }[];
    /** Solo en los chats abiertos desde un anuncio Click-to-WhatsApp. */
    referral?: {
        source_url?: string;
        source_id?: string;
        source_type?: string;
        headline?: string;
        body?: string;
        ctwa_clid?: string;
        media_type?: string;
    };
}
interface EstadoMensaje {
    id?: string;
    status?: string;
    timestamp?: string;
    recipient_id?: string;
    errors?: Array<{
        code?: number;
        title?: string;
        message?: string;
    }>;
}
/**
 * Procesa un bloque `messages` del webhook. Se llama dentro de la petición, como el aviso
 * de leadgen: son escrituras locales, no llamadas de red, y dejar el mensaje en la base
 * antes de responder 200 es lo que garantiza que no se pierde si el proceso muere.
 */
export declare function recibirMensajes(valor: ValorMensajes): Promise<void>;
/**
 * Descarga el archivo de un mensaje entrante y lo guarda en privados/<org>/wa/.
 *
 * Meta no manda el archivo en el webhook, solo un id: hay que pedir la URL (vence a los
 * minutos) y bajarla con el token del número. Hasta ahora el CRM solo anotaba «[image] se
 * ve en el teléfono», y el asesor tenía que ir al celular a ver qué mandó el cliente.
 * Lo que no se puede bajar (muy grande, URL vencida) queda marcado con `media.error` y
 * la ficha vuelve al aviso de antes.
 */
export declare function descargarMedia(messageId: string): Promise<void>;
export interface EnvioTexto {
    conversationId: string;
    userId: string;
    text: string;
}
export interface EnvioPlantilla {
    conversationId: string;
    /** Null = lo mandó el CRM solo (envío automático a leads de formularios, services/wa-auto.ts). */
    userId: string | null;
    templateName: string;
    language: string;
    variables?: string[];
    /**
     * Imagen de la cabecera, si la plantilla tiene encabezado de imagen. Meta exige mandarla
     * en cada envío (la del ejemplo con que se aprobó no sirve): URL pública que Meta descarga.
     */
    headerImageUrl?: string | null;
    /** Marca del envío automático, para no repetirlo si la cola reintenta. */
    auto?: boolean;
}
/** ¿Se puede escribir texto libre ahora mismo? */
export declare function ventanaAbierta(conv: {
    windowExpiresAt: Date | null;
}): boolean;
/**
 * Deja el mensaje en la base y encola el envío.
 *
 * El orden importa: primero la fila, después la llamada a Meta. Al revés, un fallo del
 * proceso entre el envío y el guardado dejaría al cliente con un mensaje que el CRM no
 * sabe que mandó, y el asesor lo repetiría.
 */
export declare function enviarTexto(datos: EnvioTexto): Promise<{
    error: string | null;
    id: string;
    createdAt: Date;
    status: import(".prisma/client").$Enums.WaMessageStatus;
    raw: import("@prisma/client/runtime/library").JsonValue | null;
    waMessageId: string | null;
    conversationId: string;
    direction: import(".prisma/client").$Enums.WaDirection;
    type: string;
    body: string | null;
    media: import("@prisma/client/runtime/library").JsonValue | null;
    templateName: string | null;
    userId: string | null;
    via: string | null;
    porBot: boolean;
    sentAt: Date | null;
}>;
/**
 * Envía un PDF como documento. Solo dentro de la ventana de 24 h: fuera de ella haría
 * falta una plantilla con encabezado de documento, que es otra aprobación en Meta.
 * El archivo se sube a Meta primero (media id) y el mensaje lo referencia.
 */
export declare function enviarDocumento(datos: {
    conversationId: string;
    userId: string;
    rutaAbsoluta: string;
    filename: string;
    caption?: string;
}): Promise<{
    error: string | null;
    id: string;
    createdAt: Date;
    status: import(".prisma/client").$Enums.WaMessageStatus;
    raw: import("@prisma/client/runtime/library").JsonValue | null;
    waMessageId: string | null;
    conversationId: string;
    direction: import(".prisma/client").$Enums.WaDirection;
    type: string;
    body: string | null;
    media: import("@prisma/client/runtime/library").JsonValue | null;
    templateName: string | null;
    userId: string | null;
    via: string | null;
    porBot: boolean;
    sentAt: Date | null;
}>;
/**
 * Adjunto subido por el asesor desde la ficha (imagen, video o documento).
 *
 * A diferencia de la proforma, el archivo ya vive en `privados/` y se referencia por
 * ruta relativa; `media` queda lleno desde el inicio para que el chat lo muestre igual
 * que uno entrante (misma ruta `/leads/whatsapp/media/:id`).
 */
export declare function enviarAdjunto(datos: {
    conversationId: string;
    /** null = lo mandó el asistente automático (porBot). */
    userId: string | null;
    porBot?: boolean;
    tipo: 'image' | 'video' | 'document';
    rutaRelativa: string;
    filename: string;
    mime: string;
    bytes: number;
    caption?: string;
}): Promise<{
    error: string | null;
    id: string;
    createdAt: Date;
    status: import(".prisma/client").$Enums.WaMessageStatus;
    raw: import("@prisma/client/runtime/library").JsonValue | null;
    waMessageId: string | null;
    conversationId: string;
    direction: import(".prisma/client").$Enums.WaDirection;
    type: string;
    body: string | null;
    media: import("@prisma/client/runtime/library").JsonValue | null;
    templateName: string | null;
    userId: string | null;
    via: string | null;
    porBot: boolean;
    sentAt: Date | null;
}>;
export declare function enviarPlantilla(datos: EnvioPlantilla): Promise<{
    error: string | null;
    id: string;
    createdAt: Date;
    status: import(".prisma/client").$Enums.WaMessageStatus;
    raw: import("@prisma/client/runtime/library").JsonValue | null;
    waMessageId: string | null;
    conversationId: string;
    direction: import(".prisma/client").$Enums.WaDirection;
    type: string;
    body: string | null;
    media: import("@prisma/client/runtime/library").JsonValue | null;
    templateName: string | null;
    userId: string | null;
    via: string | null;
    porBot: boolean;
    sentAt: Date | null;
}>;
/**
 * Envía de verdad. Lo llama la cola.
 *
 * Un 4xx de Meta no se reintenta: el mensaje está mal formado o la plantilla no existe, y
 * repetirlo seis veces solo retrasa que alguien se entere. Los 5xx y los cortes de red sí
 * se propagan para que la cola vuelva a intentarlo.
 */
export declare function despacharMensaje(messageId: string): Promise<void>;
/** Plantillas aprobadas de la cuenta, para poder escribir fuera de la ventana. */
/**
 * Suscribe la app a la WABA: sin esto Meta no entrega los webhooks de ese número aunque la
 * URL esté configurada. Con el número de prueba costó horas descubrirlo, y con el primer
 * número real volvió a pasar porque el CRM solo lo hacía para páginas de Facebook. Ahora
 * se hace al conectar y en cada «Probar conexión». Devuelve el error, o null si fue bien.
 */
export declare function suscribirAppAWaba(wabaId: string, token: string): Promise<string | null>;
export declare function plantillasDe(phoneNumberId: string): Promise<{
    ok: false;
    error: string;
    templates?: undefined;
} | {
    ok: true;
    templates: unknown[];
    error?: undefined;
}>;
/**
 * Lead más reciente (activo primero) de quien escribe, si ya existe en la organización.
 * No crea nada. Lo usan los números que no abren leads y los ecos del teléfono.
 */
export declare function leadConocido(numero: {
    id: string;
    organizationId: string;
}, waId: string, conNumero: boolean): Promise<{
    id: string;
    firstContactAt: Date | null;
} | null>;
/**
 * Conversación del contacto con este número, creándola si hace falta.
 *
 * El contacto se busca por teléfono normalizado, la misma llave que usa `captureLead`:
 * quien escribió por el formulario web y después por WhatsApp tiene que ser una sola
 * persona en el CRM, no dos.
 */
export declare function conversacionDe(numero: {
    id: string;
    organizationId: string;
}, waId: string, conNumero: boolean, nombre?: string): Promise<{
    id: string;
    createdAt: Date;
    updatedAt: Date;
    leadId: string | null;
    waNumberId: string;
    organizationId: string;
    lastInboundAt: Date | null;
    contactId: string;
    waId: string;
    windowExpiresAt: Date | null;
    lastOutboundAt: Date | null;
    unread: number;
    botPausado: boolean;
    botMotivo: string | null;
}>;
/** Texto y tipo de un mensaje entrante. Lo que no es texto se anota, no se descarga. */
export declare function interpretar(m: MensajeEntrante): {
    texto: string | undefined;
    tipo: string;
    media: Record<string, unknown> | null;
};
/**
 * Destinatario de un envío según la llave de la conversación.
 *
 * Con número, `to`. Con BSUID (identidad sin número, `PE.2205…`), Meta exige el campo
 * `recipient`; si se manda en `to`, lo lee como teléfono y responde con el estado
 * `failed` 131026 «Message undeliverable». Visto en producción el 2026-10-12.
 * Doc: developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/
 */
export declare function esBsuid(waId: string): boolean;
export declare function llamarCloud(ruta: string, token: string, cuerpo?: unknown): Promise<unknown>;
export {};
