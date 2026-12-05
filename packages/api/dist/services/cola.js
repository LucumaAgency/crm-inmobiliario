/**
 * Procesado de la cola de trabajos.
 *
 * Se ejecuta desde dos sitios, con la misma lógica:
 *
 *  1. `worker.ts`, invocado por una tarea programada. Es el mecanismo completo:
 *     también despacha lo que vence más tarde (alertas de SLA, reintentos con espera).
 *  2. **En línea**, dentro del proceso de la API, disparado al encolar un trabajo que
 *     ya está vencido (ver `lib/jobs.ts`).
 *
 * El punto 2 no contradice la decisión #17 («jobs por worker, no setInterval»): lo que
 * aquella rechazaba es un temporizador interno, que no sirve porque Passenger duerme la
 * aplicación cuando no hay tráfico. Esto no es un temporizador, es un disparo atado a un
 * evento real, y el evento garantiza que el proceso está vivo justo en ese instante: si
 * está entrando un lead, hay tráfico por definición.
 *
 * Lo que el disparo en línea NO cubre, y por lo que la tarea programada sigue siendo el
 * mecanismo preferente: los trabajos con espera. Una alerta de SLA a los 15 minutos
 * necesita que alguien despierte a la aplicación entonces, y nadie garantiza que haya
 * tráfico en ese momento.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { logError, logLine } from '../lib/log.js';
import { backoffMinutes } from '../lib/jobs.js';
import { newLeadEmail, sendMail, waInboundEmail, waTraspasoEmail } from '../lib/mail.js';
import { leadUrl } from './capture.js';
import { urlDeOrganizacion } from '../lib/tenant.js';
const EJECUTOR_ID = randomUUID();
const LOCK_VENCIDO_MIN = 10;
async function tomarLote() {
    const ahora = new Date();
    // Bloqueo optimista: dos ejecuciones solapadas no toman el mismo job. Importa más
    // que nunca ahora que puede haber una tarea programada y un disparo en línea a la vez.
    const candidatos = await prisma.job.findMany({
        where: {
            status: { in: ['pending', 'running'] },
            runAt: { lte: ahora },
            OR: [
                { lockedAt: null },
                { lockedAt: { lt: new Date(Date.now() - LOCK_VENCIDO_MIN * 60 * 1000) } },
            ],
        },
        orderBy: { runAt: 'asc' },
        take: env.workerBatch,
        select: { id: true },
    });
    const tomados = [];
    for (const c of candidatos) {
        const res = await prisma.job.updateMany({
            where: {
                id: c.id,
                OR: [
                    { lockedAt: null },
                    { lockedAt: { lt: new Date(Date.now() - LOCK_VENCIDO_MIN * 60 * 1000) } },
                ],
            },
            data: { status: 'running', lockedAt: ahora, lockedBy: EJECUTOR_ID },
        });
        if (res.count === 1)
            tomados.push(c.id);
    }
    return prisma.job.findMany({ where: { id: { in: tomados } } });
}
async function procesar(job) {
    switch (job.type) {
        case 'email.send':
            return enviarEmail(job.payload);
        case 'sla.check':
            return revisarSla(job.payload);
        case 'meta.lead.fetch': {
            // El aviso de Meta solo trae un identificador; los datos hay que ir a buscarlos.
            const { procesarLeadgen } = await import('./meta.js');
            return procesarLeadgen(String(job.payload.leadgenId));
        }
        case 'wa.send': {
            const { despacharMensaje } = await import('./whatsapp.js');
            return despacharMensaje(String(job.payload.messageId));
        }
        case 'wa.auto': {
            // Plantilla automática a un lead de formulario instantáneo (services/wa-auto.ts).
            const { ejecutarWaAuto } = await import('./wa-auto.js');
            return ejecutarWaAuto(job.payload);
        }
        case 'wa.media.fetch': {
            const { descargarMedia } = await import('./whatsapp.js');
            return descargarMedia(String(job.payload.messageId));
        }
        case 'wa.coex.sync': {
            // Contactos e historial de un número en coexistencia: 24 h de plazo desde el alta.
            const { sincronizarCoexistencia } = await import('./whatsapp-alta.js');
            return sincronizarCoexistencia(String(job.payload.waNumberId));
        }
        case 'voz.procesar': {
            const { procesarNotaVoz } = await import('./notas-voz.js');
            return procesarNotaVoz(String(job.payload.notaId));
        }
        case 'wa.bot.responder': {
            const { responderConAsistente } = await import('./asistente-wa.js');
            const p = job.payload;
            // Tarea desprendida: la cola va de a un job y el asistente espera y llama a Claude
            // (10-20 s). Encolado aquí no frenaría los envíos de los asesores.
            void responderConAsistente(String(p.conversationId), String(p.messageId)).catch((err) => logError('[cola] asistente de WhatsApp:', err));
            return;
        }
        case 'retention.purge':
            return; // Fase 2: purga según política de retención
        case 'webhook.deliver':
            return; // Fase 2
        case 'conversion.push':
            return; // Fase 3: GA4 Measurement Protocol y Meta CAPI
        default:
            throw new Error(`Tipo de job desconocido: ${job.type}`);
    }
}
async function enviarEmail(payload) {
    if (payload.kind === 'wa_inbound')
        return avisarMensajeEntrante(String(payload.conversationId));
    if (payload.kind === 'wa_desconectado') {
        return avisarNumeroDesconectado(String(payload.waNumberId), String(payload.detalle ?? ''));
    }
    if (payload.kind === 'wa_traspaso')
        return avisarTraspaso(String(payload.conversationId));
    if (payload.kind !== 'new_lead')
        return;
    const lead = await prisma.lead.findUnique({
        where: { id: String(payload.leadId) },
        include: {
            contact: true,
            project: { select: { name: true } },
            unit: { select: { code: true } },
            owner: { select: { email: true, name: true } },
            organization: { select: { slug: true } },
        },
    });
    if (!lead)
        return;
    const destinatarios = new Set(Array.isArray(payload.to) ? payload.to : []);
    if (lead.owner?.email)
        destinatarios.add(lead.owner.email);
    if (destinatarios.size === 0)
        return;
    const mail = newLeadEmail({
        contactName: `${lead.contact.fname} ${lead.contact.lname ?? ''}`.trim(),
        phone: lead.contact.phone,
        email: lead.contact.email,
        project: lead.project?.name,
        unit: lead.unit?.code,
        message: lead.message,
        url: leadUrl(lead.id, lead.organization?.slug),
    });
    /**
     * Un envío por destinatario, no uno solo con todos.
     *
     * Con un único envío, basta que el servidor de correo rechace UNA dirección para que
     * se caiga la transacción entera y no reciba nadie. Pasó en la puesta en marcha: el
     * asesor de ejemplo del seed tenía un dominio inexistente y eso dejaba sin aviso
     * también a los destinatarios buenos del formulario. Un aviso de lead es lo último que
     * puede depender de que todas las direcciones estén bien.
     *
     * Efecto secundario deseable: los destinatarios no se ven entre sí.
     */
    const fallos = [];
    for (const destinatario of destinatarios) {
        try {
            await sendMail({ to: destinatario, ...mail });
        }
        catch (err) {
            fallos.push(`${destinatario}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (fallos.length === destinatarios.size) {
        // Ninguno salió: probablemente el servidor de correo está caído, no las direcciones.
        // Se lanza para que el job se reintente con backoff.
        throw new Error(`No se pudo avisar a ningún destinatario. ${fallos.join(' | ')}`);
    }
    if (fallos.length) {
        logError(`[cola] aviso del lead ${lead.id} no llegó a ${fallos.length} destinatario(s):`, fallos.join(' | '));
    }
}
/**
 * Correo al asesor cuando el cliente escribe sobre un lead existente.
 *
 * Se manda desde la cola, no desde el webhook, así que puede haber pasado un minuto:
 * si en ese rato alguien ya abrió el chat (`unread` en cero), no se avisa nada.
 */
async function avisarMensajeEntrante(conversationId) {
    const c = await prisma.waConversation.findUnique({
        where: { id: conversationId },
        include: {
            contact: { select: { fname: true, lname: true, phone: true } },
            lead: {
                select: {
                    id: true,
                    owner: { select: { email: true, name: true } },
                    project: { select: { name: true } },
                    organization: { select: { slug: true } },
                },
            },
            messages: { where: { direction: 'entrante' }, orderBy: { createdAt: 'desc' }, take: 3 },
        },
    });
    if (!c || c.unread === 0 || !c.lead)
        return;
    if (!c.lead.owner?.email) {
        logLine(`[cola] mensaje entrante del lead ${c.lead.id} sin asesor asignado: no hay a quién avisar`);
        return;
    }
    const mail = waInboundEmail({
        contactName: `${c.contact.fname} ${c.contact.lname ?? ''}`.trim(),
        phone: c.contact.phone,
        project: c.lead.project?.name,
        unread: c.unread,
        messages: c.messages.reverse().map((m) => m.body ?? `[${m.type}]`),
        url: leadUrl(c.lead.id, c.lead.organization?.slug),
    });
    await sendMail({ to: c.lead.owner.email, ...mail });
}
/**
 * Un número de WhatsApp dejó de entregar chats al CRM (el asesor lo desconectó en la app,
 * o Meta lo hizo por inactividad). Sin este correo nadie se entera hasta que un cliente
 * reclama que no le contestaron.
 */
async function avisarNumeroDesconectado(waNumberId, detalle) {
    const n = await prisma.waNumber.findUnique({
        where: { id: waNumberId },
        include: {
            owner: { select: { email: true, active: true } },
            organization: {
                select: {
                    slug: true,
                    users: { where: { active: true, role: { in: ['gerente', 'admin_lucuma'] } }, select: { email: true } },
                },
            },
        },
    });
    if (!n)
        return;
    const destinos = new Set(n.organization.users.map((u) => u.email));
    if (n.owner?.active && n.owner.email)
        destinos.add(n.owner.email);
    if (!destinos.size)
        return;
    const url = `${urlDeOrganizacion(n.organization.slug)}/ajustes?seccion=whatsapp`;
    for (const to of destinos) {
        await sendMail({
            to,
            subject: `WhatsApp ${n.displayNumber} se desconectó del CRM`,
            html: `<p>El número <strong>${n.displayNumber}</strong> dejó de enviar sus chats al CRM.</p>` +
                `<p>${detalle}</p>` +
                `<p>Los chats que ya estaban se quedan. Para volver a recibir los nuevos, entra a ` +
                `<a href="${url}">Ajustes → WhatsApp</a> y pulsa «Conectar WhatsApp».</p>`,
        });
    }
}
/** El asistente de WhatsApp dejó la conversación: el asesor tiene que seguir él. */
async function avisarTraspaso(conversationId) {
    const c = await prisma.waConversation.findUnique({
        where: { id: conversationId },
        include: {
            contact: { select: { fname: true, lname: true, phone: true } },
            lead: {
                select: {
                    id: true,
                    owner: { select: { email: true } },
                    project: { select: { name: true } },
                    organization: { select: { slug: true } },
                },
            },
            messages: { orderBy: { createdAt: 'desc' }, take: 4 },
        },
    });
    if (!c?.lead)
        return;
    if (!c.lead.owner?.email) {
        logLine(`[cola] traspaso del asistente en el lead ${c.lead.id} sin asesor asignado: no hay a quién avisar`);
        return;
    }
    const mail = waTraspasoEmail({
        contactName: `${c.contact.fname} ${c.contact.lname ?? ''}`.trim(),
        phone: c.contact.phone,
        project: c.lead.project?.name,
        motivo: c.botMotivo ?? 'El asistente pidió que siga una persona.',
        messages: c.messages.reverse().map((m) => `${m.direction === 'entrante' ? 'Cliente' : m.porBot ? 'Asistente' : 'Asesor'}: ${m.body ?? `[${m.type}]`}`),
        url: leadUrl(c.lead.id, c.lead.organization?.slug),
    });
    await sendMail({ to: c.lead.owner.email, ...mail });
}
/** SLA de primer contacto: la conversión cae en picada después de la primera hora. */
async function revisarSla(payload) {
    const lead = await prisma.lead.findUnique({
        where: { id: payload.leadId },
        include: {
            owner: { select: { email: true, name: true } },
            organization: { select: { slug: true } },
        },
    });
    if (!lead || lead.firstContactAt || lead.status !== 'activo')
        return;
    const minutos = Math.round((Date.now() - lead.createdAt.getTime()) / 60000);
    if (lead.owner?.email) {
        await sendMail({
            to: lead.owner.email,
            subject: `Lead sin contactar hace ${minutos} minutos`,
            html: `<p>Este lead sigue sin primer contacto.</p><p><a href="${leadUrl(lead.id, lead.organization?.slug)}">Abrirlo ahora</a></p>`,
        });
    }
    await prisma.activity.create({
        data: { leadId: lead.id, type: 'sistema', body: `Alerta de SLA: ${minutos} min sin contacto` },
    });
}
/** Procesa un lote. Devuelve cuántos trabajos tomó. */
export async function procesarCola() {
    const jobs = await tomarLote();
    if (jobs.length === 0)
        return 0;
    logLine(`[cola ${EJECUTOR_ID.slice(0, 8)}] procesando ${jobs.length} job(s)`);
    for (const job of jobs) {
        try {
            await procesar(job);
            await prisma.job.update({
                where: { id: job.id },
                data: { status: 'done', lockedAt: null, lockedBy: null },
            });
        }
        catch (err) {
            const intentos = job.attempts + 1;
            const agotado = intentos >= job.maxAttempts;
            await prisma.job.update({
                where: { id: job.id },
                data: {
                    status: agotado ? 'failed' : 'pending',
                    attempts: intentos,
                    lastError: err instanceof Error ? err.message : String(err),
                    runAt: new Date(Date.now() + backoffMinutes(intentos) * 60 * 1000),
                    lockedAt: null,
                    lockedBy: null,
                },
            });
            logError(`[cola] job ${job.id} (${job.type}) falló, intento ${intentos}:`, err);
        }
    }
    return jobs.length;
}
// --------------------------------------------------------- disparo en línea
const MAX_VUELTAS = 5;
let enLinea = true;
let enMarcha = false;
let repetir = false;
/** El proceso del worker no debe redisparar en línea: ya está procesando. */
export function desactivarEnLinea() {
    enLinea = false;
}
/**
 * Pide procesar la cola sin bloquear a quien llama.
 *
 * No se espera el resultado a propósito: quien dispara esto es una petición HTTP que
 * está respondiendo a un visitante, y el envío del correo no puede retrasar la respuesta
 * del formulario. Si falla, se registra y el trabajo se queda encolado para el siguiente
 * intento; nunca hace fracasar la captura del lead.
 */
export function dispararCola() {
    if (!enLinea || !env.workerInline)
        return;
    if (enMarcha) {
        // Ya hay una vuelta en curso: se marca para que dé otra al terminar, en vez de
        // lanzar procesados en paralelo que competirían por los mismos trabajos.
        repetir = true;
        return;
    }
    enMarcha = true;
    setImmediate(() => {
        void bucle();
    });
}
async function bucle() {
    try {
        do {
            repetir = false;
            let vueltas = 0;
            let tomados = 0;
            do {
                tomados = await procesarCola();
                vueltas += 1;
            } while (tomados > 0 && vueltas < MAX_VUELTAS);
        } while (repetir);
    }
    catch (err) {
        logError('[cola] fallo del disparo en línea:', err);
    }
    finally {
        enMarcha = false;
    }
}
