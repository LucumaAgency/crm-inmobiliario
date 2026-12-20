import { Prisma } from '@prisma/client';
import {
  normalizeDocument,
  normalizeEmail,
  normalizePhonePE,
  type FormSchema,
  type SubmissionInput,
} from '@lucuma-crm/shared';
import { prisma } from '../db.js';
import { sumarIntereses } from './intereses.js';
import { enqueue } from '../lib/jobs.js';
import { assignLead, pickOwner } from './assign.js';
import { env } from '../env.js';
import { urlDeOrganizacion } from '../lib/tenant.js';

const VENTANA_DEDUP_DIAS = 30;

export interface CaptureContext {
  organizationId: string;
  siteId?: string | null;
  formId?: string | null;
  formVersion?: number;
  source?: string;
  ip?: string;
  userAgent?: string;
  notifyEmails?: string[];
  projectId?: string | null;
  /**
   * Contacto ya resuelto por quien llama. Lo usa WhatsApp cuando el cliente escribe
   * sin compartir su número (`from_user_id`): no hay teléfono ni correo con que
   * deduplicar, y el contacto de la conversación es el único ancla.
   */
  contactId?: string;
  /**
   * Asesor al que va el lead nuevo sin pasar por el reparto. Lo usa WhatsApp cuando el
   * número es de un asesor (coexistencia): el cliente le escribió a él.
   */
  ownerId?: string | null;
}

export interface CaptureResult {
  leadId: string;
  duplicated: boolean;
  isSpam: boolean;
}

/**
 * Puerta única de entrada de leads. Toda fuente (formulario web, WhatsApp, Meta Ads,
 * importación, alta manual) termina aquí.
 */
export async function captureLead(
  input: SubmissionInput,
  schema: FormSchema | null,
  ctx: CaptureContext
): Promise<CaptureResult> {
  // 1) Idempotencia. El reintento de la cola del plugin trae la misma clave.
  if (ctx.formId) {
    const previa = await prisma.formSubmission.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      select: { leadId: true, isSpam: true },
    });
    if (previa) {
      return { leadId: previa.leadId ?? '', duplicated: true, isSpam: previa.isSpam };
    }
  }

  // 2) Interpretar los valores usando el "semantic" de cada campo. Aquí no hay mapeo
  //    manual: el CRM definió el formulario, así que sabe qué es cada cosa.
  const campos = interpretar(input.values, schema);
  const spam = detectarSpam(input, schema);

  const email = normalizeEmail(campos.email);
  const phone = normalizePhonePE(campos.phone);
  const document = normalizeDocument(campos.document);
  // Un campo con clave `company` (formularios B2B como los de Heavy Listing) llena la Empresa del
  // contacto. Sigue apareciendo también en el mensaje, como cualquier campo propio.
  const company = String(input.values.company ?? '').trim().slice(0, 191) || undefined;

  // 3) Contacto: identidad por documento → email → teléfono.
  const contacto = ctx.contactId
    ? await prisma.contact.findUniqueOrThrow({ where: { id: ctx.contactId } })
    : await upsertContacto(ctx.organizationId, {
        fname: campos.fname || 'Sin nombre',
        lname: campos.lname,
        email,
        phone,
        document,
        company,
      });
  if (contacto.organizationId !== ctx.organizationId) {
    throw new Error('captureLead: el contacto no pertenece a esta organización');
  }

  // 4) Lead: ¿ya existe uno abierto del mismo contacto en el mismo proyecto?
  const projectId = ctx.projectId ?? campos.projectId ?? null;
  const unidad = await resolverUnidad(campos.unitInterest, projectId);
  const unitId = unidad?.id ?? null;
  const ahora = new Date();
  const desde = new Date(Date.now() - VENTANA_DEDUP_DIAS * 24 * 60 * 60 * 1000);

  /**
   * Buscar-o-crear el lead, serializado por contacto.
   *
   * El `findFirst` seguido de `create` es una condición de carrera: con tres envíos
   * simultáneos de la misma persona (un doble clic en el botón), los tres buscan a la
   * vez, ninguno encuentra nada y los tres crean. Comprobado antes de este cambio: un
   * contacto y **tres** leads del mismo proyecto, repartidos entre asesores distintos por
   * el round robin. Tres personas llamando al mismo cliente por el mismo departamento.
   *
   * Aquí no sirve un índice único como el de `Contact`: la regla de deduplicación no es
   * estática sino «activo y dentro de 30 días», y un lead legítimamente nuevo a los 40
   * días chocaría contra la restricción.
   *
   * La salida es un bloqueo de fila sobre el contacto (`FOR UPDATE`): dos capturas de la
   * misma persona se ordenan en vez de pisarse, y las de personas distintas no se
   * estorban. El bloqueo lo suelta el commit.
   */
  const { leadId, duplicado, esNuevo } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM contacts WHERE id = ${contacto.id} FOR UPDATE`;

    const existente = await tx.lead.findFirst({
      where: {
        organizationId: ctx.organizationId,
        contactId: contacto.id,
        projectId,
        status: 'activo',
        createdAt: { gte: desde },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existente) {
      // Mismo contacto + mismo proyecto dentro de la ventana: es una actividad nueva
      // sobre el lead existente, no un lead nuevo. No se pisa el historial.
      //
      // `lead.unitId` guarda la última unidad consultada, así que la anterior se pierde
      // de la ficha. Quien pregunta por dos unidades del mismo proyecto está comparando,
      // y cuáles son es justamente el insumo de la llamada del asesor: queda en el
      // historial.
      const cambioDeUnidad = Boolean(unidad && existente.unitId && unidad.id !== existente.unitId);
      const detalle = [
        unidad ? `unidad ${unidad.code}` : null,
        campos.message ? `«${campos.message}»` : null,
      ].filter(Boolean).join(' · ');

      await tx.lead.update({
        where: { id: existente.id },
        data: {
          lastActivityAt: ahora,
          unitId: unitId ?? existente.unitId,
          message: campos.message ?? existente.message,
        },
      });
      // La unidad anterior ya no se pierde: las dos quedan en la lista de interés.
      if (unidad) {
        await sumarIntereses(tx, existente.id, {
          unitIds: [unidad.id],
          typologyIds: unidad.typologyId ? [unidad.typologyId] : [],
        });
      }
      await tx.activity.create({
        data: {
          leadId: existente.id,
          type: 'sistema',
          body: `Volvió a escribir desde el formulario${detalle ? `: ${detalle}` : ''}`,
          meta: {
            source: ctx.source ?? 'web_form',
            unitId: unidad?.id ?? null,
            unitCode: unidad?.code ?? null,
            // Marca para la ficha: consultó por una unidad distinta a la que ya tenía.
            unitChangedFrom: cambioDeUnidad ? existente.unitId : null,
          } as never,
        },
      });
      return { leadId: existente.id, duplicado: true, esNuevo: false };
    }

    const etapaInicial = await tx.stage.findFirst({
      where: { organizationId: ctx.organizationId },
      orderBy: { position: 'asc' },
    });
    const lead = await tx.lead.create({
      data: {
        organizationId: ctx.organizationId,
        contactId: contacto.id,
        projectId,
        unitId,
        stageId: etapaInicial?.id,
        status: spam ? 'spam' : 'activo',
        source: ctx.source ?? 'web_form',
        message: campos.message,
        attribution: (input.attribution ?? {}) as never,
        consent: (input.consent ?? {}) as never,
        lastActivityAt: ahora,
      },
    });
    if (unidad) {
      await sumarIntereses(tx, lead.id, {
        unitIds: [unidad.id],
        typologyIds: unidad.typologyId ? [unidad.typologyId] : [],
      });
    }
    return { leadId: lead.id, duplicado: false, esNuevo: true };
  });

  // Asignación y SLA fuera de la transacción: encolar dispara el procesado de la cola
  // (services/cola.ts), y no debe ocurrir con el bloqueo del contacto tomado.
  if (esNuevo && !spam) {
    const fijo = ctx.ownerId
      ? await prisma.user.findFirst({
          where: { id: ctx.ownerId, organizationId: ctx.organizationId, active: true },
          select: { id: true },
        })
      : null;
    const owner = fijo ? { userId: fijo.id, reason: 'numero_whatsapp' } : await pickOwner(ctx.organizationId);
    if (owner) await assignLead(leadId, owner.userId, owner.reason);
    // SLA de primer contacto: se revisa a los 15 minutos.
    await enqueue('sla.check', { leadId }, new Date(Date.now() + 15 * 60 * 1000));
  }

  // 5) Guardar el envío crudo. Si el mapeo cambia o falla, el original sobrevive.
  if (ctx.formId) {
    await prisma.formSubmission.create({
      data: {
        formId: ctx.formId,
        siteId: ctx.siteId ?? undefined,
        leadId,
        idempotencyKey: input.idempotencyKey,
        formVersion: ctx.formVersion ?? 1,
        rawPayload: input as never,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        isSpam: Boolean(spam),
        spamReason: spam || undefined,
      },
    });
  }

  // 6) Notificar. El email va siempre; el plugin además manda el suyo de respaldo.
  if (!spam) {
    await enqueue('email.send', {
      kind: 'new_lead',
      leadId,
      to: ctx.notifyEmails ?? [],
    });
  }

  return { leadId, duplicated: duplicado, isSpam: Boolean(spam) };
}

// ---------------------------------------------------------------------------

interface CamposInterpretados {
  fname?: string;
  lname?: string;
  email?: string;
  phone?: string;
  document?: string;
  message?: string;
  unitInterest?: string;
  projectId?: string;
  custom: Record<string, string>;
}

function interpretar(values: SubmissionInput['values'], schema: FormSchema | null): CamposInterpretados {
  const out: CamposInterpretados = { custom: {} };
  const texto = (v: unknown) => (v === null || v === undefined ? undefined : String(v).trim() || undefined);

  if (!schema) {
    // Alta manual o importación: las claves ya vienen con nombre semántico.
    out.fname = texto(values.fname);
    out.lname = texto(values.lname);
    out.email = texto(values.email);
    out.phone = texto(values.phone);
    out.document = texto(values.document);
    out.message = texto(values.message);
    out.unitInterest = texto(values.unit_interest);
    return out;
  }

  for (const field of schema.fields) {
    const valor = texto(values[field.key]);
    if (valor === undefined) continue;
    switch (field.semantic) {
      case 'fname': out.fname = valor; break;
      case 'lname': out.lname = valor; break;
      case 'email': out.email = valor; break;
      case 'phone': out.phone = valor; break;
      case 'document': out.document = valor; break;
      case 'message': out.message = valor; break;
      case 'unit_interest': out.unitInterest = valor; break;
      case 'project_interest': out.projectId = valor; break;
      default: out.custom[field.key] = valor;
    }
  }

  // Los campos personalizados se anexan al mensaje para que el asesor los vea sin
  // tener que abrir el payload crudo.
  const extras = Object.entries(out.custom);
  if (extras.length) {
    const linea = extras.map(([k, v]) => `${etiqueta(schema, k)}: ${v}`).join(' | ');
    out.message = out.message ? `${out.message}\n\n${linea}` : linea;
  }
  return out;
}

function etiqueta(schema: FormSchema, key: string) {
  return schema.fields.find((f) => f.key === key)?.label ?? key;
}

/** Devuelve el motivo del spam, o null si parece legítimo. Se marca, no se descarta. */
function detectarSpam(input: SubmissionInput, schema: FormSchema | null): string | null {
  const a = input.antispam;
  if (a?.honeypot) return 'honeypot';
  const min = schema?.antispam?.minSeconds ?? 3;
  if (a?.elapsedSeconds !== undefined && a.elapsedSeconds < min) return 'time_trap';
  return null;
}

export type DatosContacto = {
  fname: string;
  lname?: string;
  email: string | null;
  phone: string | null;
  document: string | null;
  company?: string;
};

/** Busca por documento → email → teléfono. Null nunca identifica a nadie. */
export async function buscarContacto(organizationId: string, d: DatosContacto) {
  const claves: Prisma.ContactWhereInput[] = [];
  if (d.document) claves.push({ document: d.document });
  if (d.email) claves.push({ email: d.email });
  if (d.phone) claves.push({ phone: d.phone });
  if (!claves.length) return null;
  return prisma.contact.findFirst({ where: { organizationId, OR: claves } });
}

/**
 * Identidad del contacto.
 *
 * El `findFirst` seguido de `create` es una condición de carrera: dos envíos simultáneos
 * de la misma persona (doble clic con conexión lenta) buscan a la vez, ninguno encuentra
 * nada y ambos crean. Los índices únicos de `Contact` hacen que MariaDB rechace el segundo
 * con P2002; aquí se traduce esa colisión en "otro proceso ya lo creó" y se reintenta la
 * búsqueda, que es el resultado correcto. La idempotencia no cubre este caso: son dos
 * envíos distintos, con claves distintas.
 */
export async function upsertContacto(organizationId: string, d: DatosContacto) {
  const existente = await buscarContacto(organizationId, d);

  if (existente) {
    // Completa lo que falte, sin pisar lo que ya había.
    return prisma.contact.update({
      where: { id: existente.id },
      data: {
        fname: existente.fname === 'Sin nombre' ? d.fname : existente.fname,
        lname: existente.lname ?? d.lname,
        email: existente.email ?? d.email,
        phone: existente.phone ?? d.phone,
        document: existente.document ?? d.document,
        company: existente.company ?? d.company,
      },
    });
  }

  try {
    return await prisma.contact.create({
      data: {
        organizationId,
        fname: d.fname,
        lname: d.lname,
        email: d.email,
        phone: d.phone,
        document: d.document,
        company: d.company,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const ganador = await buscarContacto(organizationId, d);
      if (ganador) return ganador;
    }
    throw err;
  }
}

/**
 * El value del select puede ser el id de la unidad o su código ("601"). Los formularios de
 * Bricks ya hechos mandan la etiqueta entera ("702 - 1 Ambiente"): si no encaja tal cual, se
 * prueba con lo que va antes del primer " - ".
 */
async function resolverUnidad(valor: string | undefined, projectId: string | null) {
  if (!valor || !projectId) return null;
  const select = { id: true, code: true, typologyId: true } as const;
  const exacta = await prisma.unit.findFirst({
    where: { projectId, OR: [{ id: valor }, { code: valor }] },
    select,
  });
  if (exacta) return exacta;
  const codigo = valor.split(/\s+[-–]\s+/)[0]?.trim();
  if (!codigo || codigo === valor.trim()) return null;
  return prisma.unit.findFirst({ where: { projectId, code: codigo }, select });
}

/**
 * Enlace a la ficha del lead.
 *
 * El worker manda correos fuera de cualquier petición HTTP, así que no puede deducir el
 * subdominio del host: se lo dice el slug de la organización del lead. Sin dominio base
 * configurado cae en `APP_URL`, que es el modo de un solo cliente.
 */
export function leadUrl(leadId: string, orgSlug?: string | null) {
  return `${urlDeOrganizacion(orgSlug)}/leads/${leadId}`;
}
