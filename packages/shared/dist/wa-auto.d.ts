import { z } from 'zod';
/**
 * Envío automático de una plantilla de WhatsApp a los leads de formularios instantáneos de
 * Meta (Lead Ads). Pedido de Bastión (5-dic-2026): la campaña lleva a un formulario, el
 * lead entra al CRM y le llega solo un WhatsApp con imagen desde el número de la empresa.
 *
 * Las variables de la plantilla se rellenan con estos datos del lead. Cualquier otro texto
 * se manda tal cual.
 */
export declare const VARIABLES_WA_AUTO: {
    readonly '{nombre}': "Nombre del lead";
    readonly '{nombre_completo}': "Nombre y apellido";
    readonly '{proyecto}': "Proyecto";
    readonly '{asesor}': "Asesor asignado";
    readonly '{empresa}': "Nombre de la empresa";
};
export declare const reglaWaAuto: z.ZodObject<{
    id: z.ZodString;
    activo: z.ZodBoolean;
    /** Página de Facebook (pageId de Meta). Null = todas las páginas conectadas. */
    pageId: z.ZodNullable<z.ZodString>;
    /** Formulario instantáneo (form_id de Meta). Null = todos los de la página. */
    formId: z.ZodNullable<z.ZodString>;
    /** Número que envía (WaNumber.id). Null = el del asesor asignado; si no tiene, el primero. */
    waNumberId: z.ZodNullable<z.ZodString>;
    plantilla: z.ZodString;
    idioma: z.ZodString;
    /** Una por cada {{n}} del cuerpo, en orden. */
    variables: z.ZodArray<z.ZodString, "many">;
    /** Obligatoria si la plantilla tiene cabecera de imagen. */
    imagenUrl: z.ZodNullable<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    activo: boolean;
    id: string;
    pageId: string | null;
    formId: string | null;
    waNumberId: string | null;
    plantilla: string;
    idioma: string;
    variables: string[];
    imagenUrl: string | null;
}, {
    activo: boolean;
    id: string;
    pageId: string | null;
    formId: string | null;
    waNumberId: string | null;
    plantilla: string;
    idioma: string;
    variables: string[];
    imagenUrl: string | null;
}>;
export type ReglaWaAuto = z.infer<typeof reglaWaAuto>;
export declare const reglasWaAuto: z.ZodArray<z.ZodObject<{
    id: z.ZodString;
    activo: z.ZodBoolean;
    /** Página de Facebook (pageId de Meta). Null = todas las páginas conectadas. */
    pageId: z.ZodNullable<z.ZodString>;
    /** Formulario instantáneo (form_id de Meta). Null = todos los de la página. */
    formId: z.ZodNullable<z.ZodString>;
    /** Número que envía (WaNumber.id). Null = el del asesor asignado; si no tiene, el primero. */
    waNumberId: z.ZodNullable<z.ZodString>;
    plantilla: z.ZodString;
    idioma: z.ZodString;
    /** Una por cada {{n}} del cuerpo, en orden. */
    variables: z.ZodArray<z.ZodString, "many">;
    /** Obligatoria si la plantilla tiene cabecera de imagen. */
    imagenUrl: z.ZodNullable<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    activo: boolean;
    id: string;
    pageId: string | null;
    formId: string | null;
    waNumberId: string | null;
    plantilla: string;
    idioma: string;
    variables: string[];
    imagenUrl: string | null;
}, {
    activo: boolean;
    id: string;
    pageId: string | null;
    formId: string | null;
    waNumberId: string | null;
    plantilla: string;
    idioma: string;
    variables: string[];
    imagenUrl: string | null;
}>, "many">;
