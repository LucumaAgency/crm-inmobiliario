/**
 * WhatsApp automático a los leads de formularios instantáneos de Meta.
 *
 * Pedido de Bastión (reunión del 2026-12-05): la campaña lleva a un formulario instantáneo
 * en vez de a WhatsApp; el lead entra al CRM y le tiene que llegar solo un mensaje (imagen +
 * texto) desde el número de la empresa, para que el asesor siga la conversación ahí.
 *
 * Por qué una plantilla: la persona no escribió primero, así que no hay ventana de 24 h y
 * la Cloud API solo deja escribirle con una plantilla aprobada por Meta. Por la API no
 * aplica el tope mensual de chats sin respuesta de la app WhatsApp Business; aplica el
 * límite de clientes únicos por 24 h del portafolio (250 al empezar). Cada envío lo cobra
 * Meta a la empresa (marketing, ~USD 0,07 en Perú). Ver docs/WHATSAPP.md.
 *
 * Es un mensaje uno a uno a alguien que acaba de dejar su teléfono para que lo contacten,
 * nunca un envío masivo: es lo que declaramos en la App Review (docs/28).
 *
 * Flujo: procesarLeadgen (meta.ts) → programarWaAuto → cola `wa.auto` → ejecutarWaAuto →
 * enviarPlantilla → cola `wa.send` → despacharMensaje. Si Meta rechaza el envío, el mensaje
 * queda «fallido» con el motivo en el chat de la ficha, como cualquier otro.
 */
import type { ReglaWaAuto } from '@lucuma-crm/shared';
/**
 * URL que Meta descarga para la cabecera. La subida al CRM se arma con APP_URL al enviar (no
 * se guarda la URL completa: si cambia el dominio, las reglas siguen sirviendo).
 */
export declare function imagenDe(regla: ReglaWaAuto): string | null;
/** La regla más específica que aplica: formulario exacto > página > todas. */
export declare function elegirRegla(reglas: ReglaWaAuto[], pageId: string, formId: string | null): ReglaWaAuto | null;
/**
 * Lo llama procesarLeadgen después de guardar el lead. Nunca lanza: un fallo aquí no puede
 * hacer que la cola reintente la captura del lead.
 */
export declare function programarWaAuto(datos: {
    organizationId: string;
    leadId: string;
    pageId: string;
    formId: string | null;
}): Promise<void>;
/** Datos del lead que pueden ir en las variables de la plantilla. */
interface Contexto {
    nombre: string;
    nombreCompleto: string;
    proyecto: string;
    asesor: string;
    empresa: string;
}
/**
 * Reemplaza {nombre}, {proyecto}... dentro del texto de cada variable. Meta rechaza un
 * parámetro vacío, así que lo que falte se cambia por algo que se lea natural.
 */
export declare function resolverVariables(variables: string[], c: Contexto): string[];
export declare function ejecutarWaAuto(payload: {
    leadId: string;
    pageId: string;
    formId: string | null;
}): Promise<void>;
/**
 * «Enviar prueba» de Ajustes: la misma regla, a un teléfono que escribe quien configura,
 * con datos de ejemplo. Sirve para ver la imagen y el texto antes de prender la regla.
 */
export declare function enviarPruebaWaAuto(datos: {
    organizationId: string;
    userId: string;
    regla: ReglaWaAuto;
    telefonoE164: string;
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
export {};
