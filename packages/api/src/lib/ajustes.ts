/**
 * Preferencias de la organización, en `Organization.settings` (JSON).
 *
 * Cada clave tiene su valor por defecto aquí: una organización creada antes de que la clave
 * existiera no tiene nada guardado y tiene que comportarse de forma razonable igual.
 */
import { prisma } from '../db.js';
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
  sperant: { tokenCifrado: string | null; sperantProjectId: number | null };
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
  asistenteWa: { activo: boolean; instrucciones: string };
}

export const PROFORMA_NOTA_DEFECTO =
  'La presente proforma tiene una validez de tres (03) días calendario desde la fecha de su emisión, no pudiendo el cliente efectuar reclamo alguno fuera del tiempo previamente estipulado, estando los precios de venta sujetos a variación sin previo aviso.';

export const MOTIVOS_PERDIDA_DEFECTO = [
  'Precio fuera de su presupuesto',
  'No calificó al crédito',
  'Compró en otro proyecto',
  'Buscaba otra zona',
  'Buscaba otra tipología o metraje',
  'Dejó de responder',
  'Solo estaba consultando',
];

/** Motivos de pérdida con los que nace una organización clínica (docs/29 §3). */
export const MOTIVOS_PERDIDA_CLINICA = [
  'Precio fuera de su presupuesto',
  'Se atendió con otro médico',
  'Su seguro no lo cubría',
  'No corresponde a la especialidad',
  'Dejó de responder',
  'Solo estaba consultando',
];

const POR_DEFECTO: AjustesOrg = {
  transcribirVoz: false,
  motivosPerdida: MOTIVOS_PERDIDA_DEFECTO,
  descuentoMaximoPct: null,
  nivelesInteres: ['Frío', 'Tibio', 'Caliente'],
  proformaValidezDias: 3,
  proformaNota: PROFORMA_NOTA_DEFECTO,
  sperant: { tokenCifrado: null, sperantProjectId: null },
  asesorPorDefecto: null,
  sedes: [],
  waAuto: [],
  asistenteWa: { activo: false, instrucciones: '' },
};

export async function leerAjustes(organizationId: string): Promise<AjustesOrg> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  const guardado = (org?.settings ?? {}) as Partial<AjustesOrg>;
  return { ...POR_DEFECTO, ...guardado };
}

export async function guardarAjustes(organizationId: string, cambios: Partial<AjustesOrg>) {
  const actual = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  // Se mezcla con lo que haya: `settings` puede tener otras claves que esto no conoce.
  const settings = { ...((actual?.settings ?? {}) as object), ...cambios };
  await prisma.organization.update({ where: { id: organizationId }, data: { settings } });
  return leerAjustes(organizationId);
}
