import type { ReglaWaAuto, Sede } from '@lucuma-crm/shared';
export interface AjustesOrg {
    /**
     * Transcribir las notas de voz con OpenAI y proponer la actividad con Claude.
     * Apagado por defecto: sin cuentas externas, sin costo y sin enviar audio fuera del país.
     */
    transcribirVoz: boolean;
    /**
     * Motivos de pérdida que se ofrecen al mover un lead a una etapa perdida. El asesor elige
     * uno o escribe otro. Son por organización porque cada inmobiliaria pierde por razones
     * distintas (precio, financiamiento, zona, compró a la competencia...).
     */
    motivosPerdida: string[];
    /**
     * Descuento máximo (%) que puede ofrecer un asesor que no tenga uno propio. Null = sin
     * tope. Lo define el gerente; se aplica en la proforma.
     */
    descuentoMaximoPct: number | null;
    /**
     * Nombres de los tres niveles de interés (1, 2, 3). Cada inmobiliaria les llama distinto
     * (frío/tibio/caliente, bajo/medio/alto, C/B/A); el número es lo que se guarda.
     */
    nivelesInteres: [string, string, string];
    /** Días de validez de una proforma y la nota legal al pie. Texto de Bastión como base. */
    proformaValidezDias: number;
    proformaNota: string;
    /**
     * Conexión con Sperant para migrar (Ajustes → Migración Sperant). El token va cifrado
     * con lib/secretos.ts; `sperantProjectId` es el id del proyecto EN SPERANT cuyos
     * tipologías y unidades se traen (Bastión: 2 = Domus).
     */
    sperant: {
        tokenCifrado: string | null;
        sperantProjectId: number | null;
    };
    /**
     * Usuario que recibe todos los leads nuevos (formulario, WhatsApp, Meta, alta manual).
     * Null = reparto automático entre los asesores activos. Si ese usuario se desactiva, se
     * vuelve solo al reparto (services/assign.ts).
     */
    asesorPorDefecto: string | null;
    /**
     * Vertical clínica: sedes a las que se deriva pacientes. Al mover un lead a «Derivado a
     * clínica» se elige una; sus datos se pueden mandar por WhatsApp desde la ficha.
     */
    sedes: Sede[];
    /**
     * Plantilla de WhatsApp que se manda sola a cada lead nuevo de un formulario instantáneo
     * de Meta (Ajustes → WhatsApp → Mensaje automático). Ver services/wa-auto.ts.
     */
    waAuto: ReglaWaAuto[];
    /**
     * Asistente automático de WhatsApp (services/asistente-wa.ts): Claude contesta al
     * cliente y traspasa al asesor cuando hace falta una persona. `instrucciones` es lo que
     * el gerente quiere que sepa (horario, dirección, cómo agendar, preguntas frecuentes).
     */
    asistenteWa: {
        activo: boolean;
        instrucciones: string;
    };
}
export declare const PROFORMA_NOTA_DEFECTO = "La presente proforma tiene una validez de tres (03) d\u00EDas calendario desde la fecha de su emisi\u00F3n, no pudiendo el cliente efectuar reclamo alguno fuera del tiempo previamente estipulado, estando los precios de venta sujetos a variaci\u00F3n sin previo aviso.";
export declare const MOTIVOS_PERDIDA_DEFECTO: string[];
/** Motivos de pérdida con los que nace una organización clínica (docs/29 §3). */
export declare const MOTIVOS_PERDIDA_CLINICA: string[];
export declare function leerAjustes(organizationId: string): Promise<AjustesOrg>;
export declare function guardarAjustes(organizationId: string, cambios: Partial<AjustesOrg>): Promise<AjustesOrg>;
