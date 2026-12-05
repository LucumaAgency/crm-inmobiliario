import { prisma } from '../db.js';
import { leerAjustes } from '../lib/ajustes.js';
import { urlPublica } from '../lib/media.js';
import { env } from '../env.js';
import { enqueue } from '../lib/jobs.js';
import { logError, logLine } from '../lib/log.js';
import { conversacionDe, enviarPlantilla } from './whatsapp.js';
/**
 * URL que Meta descarga para la cabecera. La subida al CRM se arma con APP_URL al enviar (no
 * se guarda la URL completa: si cambia el dominio, las reglas siguen sirviendo).
 */
export function imagenDe(regla) {
    if (regla.imagen)
        return `${env.appUrl.replace(/\/$/, '')}${urlPublica(regla.imagen)}`;
    return regla.imagenUrl ?? null;
}
/** La regla más específica que aplica: formulario exacto > página > todas. */
export function elegirRegla(reglas, pageId, formId) {
    const activas = reglas.filter((r) => r.activo);
    return (activas.find((r) => r.formId && r.formId === formId && (!r.pageId || r.pageId === pageId)) ??
        activas.find((r) => !r.formId && r.pageId === pageId) ??
        activas.find((r) => !r.formId && !r.pageId) ??
        null);
}
/**
 * Lo llama procesarLeadgen después de guardar el lead. Nunca lanza: un fallo aquí no puede
 * hacer que la cola reintente la captura del lead.
 */
export async function programarWaAuto(datos) {
    try {
        const { waAuto } = await leerAjustes(datos.organizationId);
        if (!elegirRegla(waAuto, datos.pageId, datos.formId))
            return;
        await enqueue('wa.auto', { leadId: datos.leadId, pageId: datos.pageId, formId: datos.formId });
    }
    catch (err) {
        logError('wa-auto: no se pudo programar el envío', datos.leadId, err);
    }
}
/**
 * Reemplaza {nombre}, {proyecto}... dentro del texto de cada variable. Meta rechaza un
 * parámetro vacío, así que lo que falte se cambia por algo que se lea natural.
 */
export function resolverVariables(variables, c) {
    return variables.map((v) => {
        const texto = v
            .replaceAll('{nombre_completo}', c.nombreCompleto || c.nombre || 'cliente')
            .replaceAll('{nombre}', c.nombre || 'cliente')
            .replaceAll('{proyecto}', c.proyecto || 'nuestro proyecto')
            .replaceAll('{asesor}', c.asesor || c.empresa)
            .replaceAll('{empresa}', c.empresa)
            .trim();
        return texto || '-';
    });
}
async function anotar(leadId, body) {
    await prisma.activity
        .create({ data: { leadId, type: 'sistema', body, meta: { waAuto: true } } })
        .catch((err) => logError('wa-auto: no se pudo anotar en el lead', leadId, err));
}
/** Número que envía: el de la regla; si no fija uno, el del asesor; si no, el primero activo. */
async function numeroPara(organizationId, regla, ownerId) {
    if (regla.waNumberId) {
        return prisma.waNumber.findFirst({ where: { id: regla.waNumberId, organizationId, active: true } });
    }
    return ((ownerId
        ? await prisma.waNumber.findFirst({ where: { organizationId, ownerUserId: ownerId, active: true } })
        : null) ??
        (await prisma.waNumber.findFirst({ where: { organizationId, active: true }, orderBy: { createdAt: 'asc' } })));
}
export async function ejecutarWaAuto(payload) {
    const lead = await prisma.lead.findUnique({
        where: { id: payload.leadId },
        include: {
            contact: true,
            project: { select: { name: true } },
            owner: { select: { name: true } },
            organization: { select: { name: true } },
        },
    });
    if (!lead)
        return;
    const { waAuto } = await leerAjustes(lead.organizationId);
    const regla = elegirRegla(waAuto, payload.pageId, payload.formId ?? null);
    if (!regla)
        return; // la apagaron entre que entró el lead y ahora
    const telefono = lead.contact.phone;
    if (!telefono) {
        await anotar(lead.id, 'WhatsApp automático no enviado: el formulario no trajo teléfono.');
        return;
    }
    const numero = await numeroPara(lead.organizationId, regla, lead.ownerId);
    if (!numero) {
        await anotar(lead.id, 'WhatsApp automático no enviado: no hay un número de WhatsApp conectado y activo.');
        return;
    }
    const waId = telefono.replace(/\D/g, '');
    const conv = await conversacionDe(numero, waId, true, `${lead.contact.fname} ${lead.contact.lname ?? ''}`.trim());
    if (!conv.leadId || conv.leadId !== lead.id) {
        await prisma.waConversation.update({ where: { id: conv.id }, data: { leadId: lead.id } });
    }
    // Si ya escribió por WhatsApp (el formulario también ofrece ese botón), la conversación
    // ya está en marcha: una plantilla encima se leería como un bot. El asesor contesta.
    const ventanaAbierta = conv.windowExpiresAt && conv.windowExpiresAt.getTime() > Date.now();
    if (ventanaAbierta) {
        await anotar(lead.id, 'WhatsApp automático no enviado: la persona ya escribió por WhatsApp; contesta desde el chat.');
        return;
    }
    // La cola puede reintentar: si este lead ya tiene su mensaje automático, no se repite.
    const previos = await prisma.waMessage.findMany({
        where: { conversationId: conv.id, direction: 'saliente', type: 'template', createdAt: { gte: lead.createdAt } },
        select: { raw: true },
    });
    if (previos.some((m) => m.raw?.auto))
        return;
    const nombreCompleto = `${lead.contact.fname ?? ''} ${lead.contact.lname ?? ''}`.trim();
    const variables = resolverVariables(regla.variables, {
        nombre: (lead.contact.fname ?? '').split(' ')[0] ?? '',
        nombreCompleto,
        proyecto: lead.project?.name ?? '',
        asesor: (lead.owner?.name ?? '').split(' ')[0] ?? '',
        empresa: lead.organization.name,
    });
    await enviarPlantilla({
        conversationId: conv.id,
        userId: null,
        templateName: regla.plantilla,
        language: regla.idioma,
        variables,
        headerImageUrl: imagenDe(regla),
        auto: true,
    });
    await anotar(lead.id, `WhatsApp automático enviado con la plantilla «${regla.plantilla}» desde ${numero.displayNumber}.`);
    logLine(`wa-auto: plantilla ${regla.plantilla} → lead ${lead.id}`);
}
/**
 * «Enviar prueba» de Ajustes: la misma regla, a un teléfono que escribe quien configura,
 * con datos de ejemplo. Sirve para ver la imagen y el texto antes de prender la regla.
 */
export async function enviarPruebaWaAuto(datos) {
    const [org, usuario] = await Promise.all([
        prisma.organization.findUniqueOrThrow({ where: { id: datos.organizationId }, select: { name: true } }),
        prisma.user.findUnique({ where: { id: datos.userId }, select: { name: true } }),
    ]);
    const numero = await numeroPara(datos.organizationId, datos.regla, datos.userId);
    if (!numero)
        throw Object.assign(new Error('No hay un número de WhatsApp conectado y activo.'), { statusCode: 409 });
    const conv = await conversacionDe(numero, datos.telefonoE164.replace(/\D/g, ''), true, 'Prueba de WhatsApp automático');
    return enviarPlantilla({
        conversationId: conv.id,
        userId: datos.userId,
        templateName: datos.regla.plantilla,
        language: datos.regla.idioma,
        variables: resolverVariables(datos.regla.variables, {
            nombre: 'Ana',
            nombreCompleto: 'Ana Torres',
            proyecto: 'Proyecto de prueba',
            asesor: (usuario?.name ?? '').split(' ')[0] ?? '',
            empresa: org.name,
        }),
        headerImageUrl: imagenDe(datos.regla),
    });
}
