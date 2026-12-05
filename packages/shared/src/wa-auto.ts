import { z } from 'zod';

/**
 * Envío automático de una plantilla de WhatsApp a los leads de formularios instantáneos de
 * Meta (Lead Ads). Pedido de Bastión (5-dic-2026): la campaña lleva a un formulario, el
 * lead entra al CRM y le llega solo un WhatsApp con imagen desde el número de la empresa.
 *
 * Las variables de la plantilla se rellenan con estos datos del lead. Cualquier otro texto
 * se manda tal cual.
 */
export const VARIABLES_WA_AUTO = {
  '{nombre}': 'Nombre del lead',
  '{nombre_completo}': 'Nombre y apellido',
  '{proyecto}': 'Proyecto',
  '{asesor}': 'Asesor asignado',
  '{empresa}': 'Nombre de la empresa',
} as const;

export const reglaWaAuto = z.object({
  id: z.string().min(1).max(40),
  activo: z.boolean(),
  /** Página de Facebook (pageId de Meta). Null = todas las páginas conectadas. */
  pageId: z.string().max(40).nullable(),
  /** Formulario instantáneo (form_id de Meta). Null = todos los de la página. */
  formId: z.string().max(40).nullable(),
  /** Número que envía (WaNumber.id). Null = el del asesor asignado; si no tiene, el primero. */
  waNumberId: z.string().max(40).nullable(),
  plantilla: z.string().min(1).max(512),
  idioma: z.string().min(2).max(10),
  /** Una por cada {{n}} del cuerpo, en orden. */
  variables: z.array(z.string().max(300)).max(20),
  /**
   * Imagen de la cabecera (obligatoria si la plantilla la tiene). O una subida al CRM
   * (`imagen`: ruta relativa en uploads/, servida pública en /media) o una URL externa.
   * Si están las dos, gana la subida.
   */
  imagen: z.string().max(300).regex(/^[\w-]+\/[0-9a-f]{2}\/[0-9a-f]{32}\.(jpg|png)$/).nullable().default(null),
  imagenUrl: z.string().url().max(1000).nullable(),
});

export type ReglaWaAuto = z.infer<typeof reglaWaAuto>;
/** Lo que se guarda/envía antes de pasar por el default de `imagen`. */
export type ReglaWaAutoEntrada = z.input<typeof reglaWaAuto>;
export const reglasWaAuto = z.array(reglaWaAuto).max(30);
