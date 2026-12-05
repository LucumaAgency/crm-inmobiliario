import { Prisma } from '@prisma/client';
import { ETAPA_DERIVADO, ORIGENES_MANUALES_CLINICA, REDES, activityInput, etiquetas, leadListQuery, normalizeDocument, normalizeEmail, normalizePhonePE, notasVozDisponibles, asistenteWaDisponible, seguimientoInput, seguimientoPatch } from '@lucuma-crm/shared';
import { prisma } from '../db.js';
import { audit, requireAuth, requirePermiso, scopeForUser, tiene } from '../lib/auth.js';
import { assignLead } from '../services/assign.js';
import { enqueue } from '../lib/jobs.js';
import { guardarAdjuntoWa, guardarAudio, rutaPrivada } from '../lib/privados.js';
import { leerAjustes } from '../lib/ajustes.js';
import { includeIntereses, reemplazarIntereses, validarIntereses, vaciarIntereses } from '../services/intereses.js';
import { ErrorProforma, emitirProforma, moneda, rutaPdf, topeDescuento } from '../services/proformas.js';
import { proformaEmail, sendMail } from '../lib/mail.js';
import { enviarAdjunto, enviarDocumento } from '../services/whatsapp.js';
import fs from 'node:fs';
import { z } from 'zod';
import { conversacionDe, enviarPlantilla, enviarTexto, interpretar, ventanaAbierta, } from '../services/whatsapp.js';
/** Tipos que son contacto real con el cliente. Una nota interna no cumple un seguimiento. */
const CONTACTO = new Set(['llamada', 'whatsapp', 'email', 'visita']);
/** Fin del día de hoy en Lima (UTC-5, sin horario de verano). */
function finDeHoyLima() {
    const offset = 5 * 60 * 60 * 1000;
    const lima = new Date(Date.now() - offset);
    lima.setUTCHours(23, 59, 59, 999);
    return new Date(lima.getTime() + offset);
}
/** La ruta en disco no sale de la API: el audio se pide por su endpoint. */
function sinRuta(nota) {
    const { audioPath: _ruta, ...resto } = nota;
    return resto;
}
export default async function leadRoutes(app) {
    app.addHook('preHandler', requireAuth);
    /**
     * Escribir exige un rol que pueda hacerlo.
     *
     * `requireAuth` solo comprueba que hay sesión. Sin esto, un usuario creado como «solo
     * lectura» podía registrar actividades, mover etapas y escribir por WhatsApp al cliente:
     * el rol existía en la interfaz y no en el servidor, que es donde cuenta. El caso real
     * no es el malicioso sino el jefe de obra al que se le da acceso «para que mire».
     */
    const escritura = requirePermiso('leads.editar');
    app.get('/', async (req, reply) => {
        const q = leadListQuery.safeParse(req.query);
        if (!q.success)
            return reply.code(400).send({ error: 'Filtros inválidos' });
        const user = req.user;
        const { page, perPage, q: texto, orden, origen, interes, ownerId, ...filtros } = q.data;
        const where = {};
        for (const [k, v] of Object.entries(filtros))
            if (v)
                where[k] = v;
        if (ownerId)
            where.ownerId = ownerId === 'sin' ? null : ownerId;
        if (interes)
            where.interestLevel = interes === 'sin' ? null : Number(interes);
        // El alcance va al final: un asesor que mande `ownerId` de otro en la URL no debe
        // poder pisar su restricción de «solo mis leads».
        Object.assign(where, scopeForUser(user));
        // La migración marca cada lead con `attribution.sperant` (services/sperant.ts).
        if (origen === 'sperant')
            where.attribution = { path: '$.sperant', not: Prisma.AnyNull };
        if (origen === 'crm') {
            where.OR = [
                { attribution: { equals: Prisma.AnyNull } },
                { attribution: { path: '$.sperant', equals: Prisma.AnyNull } },
            ];
        }
        if (!filtros.status)
            where.status = { not: 'spam' };
        if (texto) {
            where.contact = {
                OR: [
                    { fname: { contains: texto } },
                    { lname: { contains: texto } },
                    { email: { contains: texto } },
                    { phone: { contains: texto } },
                    { document: { contains: texto } },
                ],
            };
        }
        const [total, leads] = await Promise.all([
            prisma.lead.count({ where }),
            prisma.lead.findMany({
                where,
                include: {
                    contact: true,
                    project: { select: { id: true, name: true } },
                    unit: { select: { id: true, code: true } },
                    stage: { select: { id: true, name: true, slug: true, color: true } },
                    owner: { select: { id: true, name: true } },
                },
                /**
                 * Por actividad reciente, no por fecha de creación.
                 *
                 * Lo que el asesor necesita arriba es lo que se movió: quien acaba de escribir por
                 * WhatsApp, no quien entró primero. `lastActivityAt` lo tocan la captura, las
                 * actividades y los mensajes entrantes, así que un lead de hace meses que vuelve
                 * a escribir sube solo.
                 *
                 * Se puede pedir el orden anterior con `orden=creacion`: hay quien trabaja la
                 * lista de arriba abajo y una lista que se reordena sola lo desorienta.
                 */
                orderBy: orden === 'creacion'
                    ? { createdAt: 'desc' }
                    : [{ lastActivityAt: 'desc' }, { createdAt: 'desc' }],
                skip: (page - 1) * perPage,
                take: perPage,
            }),
        ]);
        /**
         * Mensajes de WhatsApp sin leer, por lead.
         *
         * Va en una consulta aparte y no en el `include` porque la conversación cuelga del
         * CONTACTO, no del lead: la misma persona puede tener un lead viejo y uno nuevo, y su
         * conversación es una sola. Se resuelve sobre la página ya cargada, así que es una
         * consulta más por página, no una por lead.
         *
         * Sin esto, un mensaje entrante no se ve en ninguna parte hasta que alguien abre la
         * ficha por casualidad. Pasó en la puesta en marcha: el mensaje entró, creó actividad
         * sobre un lead existente, y en la lista no cambió nada.
         */
        const conversaciones = leads.length
            ? await prisma.waConversation.findMany({
                where: {
                    organizationId: user.organizationId,
                    contactId: { in: leads.map((l) => l.contactId) },
                },
                select: { contactId: true, unread: true, lastInboundAt: true },
            })
            : [];
        const porContacto = new Map();
        for (const c of conversaciones) {
            const previo = porContacto.get(c.contactId);
            porContacto.set(c.contactId, {
                // Un contacto podría tener conversación con más de un número del cliente.
                unread: (previo?.unread ?? 0) + c.unread,
                lastInboundAt: !previo?.lastInboundAt || (c.lastInboundAt && c.lastInboundAt > previo.lastInboundAt)
                    ? c.lastInboundAt
                    : previo.lastInboundAt,
            });
        }
        return {
            total,
            page,
            perPage,
            leads: leads.map((l) => ({
                ...l,
                whatsapp: porContacto.get(l.contactId) ?? null,
            })),
        };
    });
    /**
     * Borrar leads para siempre (pruebas, duplicados, pedidos de baja por Ley 29733).
     *
     * Se lleva lo que cuelga del lead (actividades, seguimientos, proformas, notas de voz,
     * intereses) y sus archivos en `privados/`. Si el contacto se queda sin ningún otro lead,
     * se borra también, con su conversación de WhatsApp y los adjuntos: un contacto sin lead
     * no se ve en ninguna pantalla y sería un dato personal guardado sin propósito. Si tiene
     * otro lead, el contacto y su chat se quedan con ese.
     *
     * Envíos de formulario y leads de Meta quedan desligados (no borrados): son el registro de
     * lo que entró por cada canal y evitan que un reintento del webhook lo vuelva a crear.
     *
     * Un lead traído de Sperant que se borra vuelve a entrar si se corre otra vez la
     * importación: la marca de «ya importado» vive en el propio lead.
     *
     * La auditoría guarda qué se borró sin datos personales (fuente, etapa, fechas, id de
     * Sperant), para que el registro no conserve justo lo que se quiso eliminar.
     */
    app.post('/borrar', { preHandler: requirePermiso('leads.borrar') }, async (req, reply) => {
        const parsed = z.object({ ids: z.array(z.string().min(1)).min(1).max(200) }).safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Indica entre 1 y 200 leads' });
        const user = req.user;
        const leads = await prisma.lead.findMany({
            where: { id: { in: parsed.data.ids }, ...scopeForUser(user) },
            select: {
                id: true, contactId: true, source: true, status: true, createdAt: true, attribution: true,
                project: { select: { name: true } }, stage: { select: { name: true } },
                proformas: { select: { pdfPath: true } }, notasVoz: { select: { audioPath: true } },
            },
        });
        if (!leads.length)
            return reply.code(404).send({ error: 'Leads no encontrados' });
        const ids = leads.map((l) => l.id);
        const contactos = [...new Set(leads.map((l) => l.contactId))];
        const archivos = [];
        for (const l of leads) {
            for (const pf of l.proformas)
                if (pf.pdfPath)
                    archivos.push(pf.pdfPath);
            for (const n of l.notasVoz)
                if (n.audioPath)
                    archivos.push(n.audioPath);
        }
        const contactosBorrados = await prisma.$transaction(async (tx) => {
            await tx.lead.deleteMany({ where: { id: { in: ids }, organizationId: user.organizationId } });
            const conOtros = await tx.lead.findMany({
                where: { contactId: { in: contactos } },
                select: { contactId: true },
                distinct: ['contactId'],
            });
            const huerfanos = contactos.filter((c) => !conOtros.some((o) => o.contactId === c));
            if (huerfanos.length) {
                const mensajes = await tx.waMessage.findMany({
                    where: { conversation: { contactId: { in: huerfanos }, organizationId: user.organizationId } },
                    select: { media: true },
                });
                for (const m of mensajes) {
                    const ruta = m.media?.path;
                    if (ruta)
                        archivos.push(ruta);
                }
                await tx.contact.deleteMany({ where: { id: { in: huerfanos }, organizationId: user.organizationId } });
            }
            return huerfanos.length;
        });
        // Después de confirmar en la base: un archivo de menos se nota menos que una ficha rota.
        let archivosBorrados = 0;
        for (const rel of archivos) {
            try {
                fs.unlinkSync(rutaPrivada(rel));
                archivosBorrados++;
            }
            catch { /* ya no estaba o la ruta no es válida */ }
        }
        await audit(user.organizationId, user.id, 'lead.delete', {
            entity: 'lead',
            ip: req.ip,
            meta: {
                cantidad: leads.length,
                contactosBorrados,
                archivosBorrados,
                leads: leads.map((l) => ({
                    id: l.id,
                    fuente: l.source,
                    estado: l.status,
                    etapa: l.stage?.name ?? null,
                    proyecto: l.project?.name ?? null,
                    creado: l.createdAt,
                    sperant: l.attribution?.sperant?.client_id ?? null,
                })),
            },
        });
        return { borrados: leads.length, contactosBorrados, archivosBorrados };
    });
    /**
     * Tablero: todos los leads abiertos, agrupados por etapa.
     *
     * Es una consulta aparte de la lista porque el Kanban necesita TODAS las columnas a la vez
     * y sin paginar: una columna «Visitó caseta» con 3 leads tiene que verse completa aunque
     * «Nuevo» tenga 200. Se acota a leads activos (los perdidos y ganados ya no se trabajan;
     * están en la lista y en reportes) y a 400 por columna, que es más de lo que cabe en
     * pantalla y suficiente para una inmobiliaria mediana.
     */
    app.get('/tablero', async (req) => {
        const user = req.user;
        const where = { ...scopeForUser(user), status: 'activo' };
        if (req.query.projectId)
            where.projectId = req.query.projectId;
        if (req.query.ownerId)
            where.ownerId = req.query.ownerId === 'sin' ? null : req.query.ownerId;
        const etapas = await prisma.stage.findMany({
            where: { organizationId: user.organizationId },
            orderBy: { position: 'asc' },
            select: { id: true, name: true, slug: true, color: true, isWon: true, isLost: true },
        });
        const leads = await prisma.lead.findMany({
            where,
            select: {
                id: true,
                stageId: true,
                createdAt: true,
                lastActivityAt: true,
                firstContactAt: true,
                interestLevel: true,
                source: true,
                contactId: true,
                contact: { select: { fname: true, lname: true, phone: true } },
                project: { select: { id: true, name: true } },
                unit: { select: { code: true } },
                owner: { select: { id: true, name: true } },
            },
            orderBy: [{ lastActivityAt: 'desc' }, { createdAt: 'desc' }],
            take: 400 * Math.max(etapas.length, 1),
        });
        const sinLeer = leads.length
            ? await prisma.waConversation.groupBy({
                by: ['contactId'],
                where: { organizationId: user.organizationId, contactId: { in: leads.map((l) => l.contactId) }, unread: { gt: 0 } },
                _sum: { unread: true },
            })
            : [];
        const unreadPorContacto = new Map(sinLeer.map((c) => [c.contactId, c._sum.unread ?? 0]));
        return {
            etapas,
            leads: leads.map(({ contactId, ...l }) => ({ ...l, unread: unreadPorContacto.get(contactId) ?? 0 })),
        };
    });
    // ------------------------------------------------------------- proformas
    const selectProforma = {
        id: true, number: true, createdAt: true, validUntil: true, currency: true, listTotal: true,
        discountPct: true, discountAmount: true, finalTotal: true, items: true, emailSentAt: true, emailTo: true,
        whatsappSentAt: true, createdBy: { select: { id: true, name: true } },
    };
    app.get('/:id/proformas', async (req, reply) => {
        const user = req.user;
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, ...scopeForUser(user) }, select: { id: true } });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const [proformas, tope] = await Promise.all([
            prisma.proforma.findMany({ where: { leadId: lead.id }, orderBy: { createdAt: 'desc' }, select: selectProforma }),
            topeDescuento(user.id, user.organizationId),
        ]);
        return { proformas, descuentoMaximoPct: tope };
    });
    app.post('/:id/proformas', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = z
            .object({
            unitIds: z.array(z.string()).min(1).max(10),
            discountPct: z.number().min(0).max(100).optional(),
            discountAmount: z.number().min(0).optional(),
            note: z.string().max(1000).optional(),
            validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            agentName: z.string().max(120).optional(),
            agentPhone: z.string().max(30).optional(),
        })
            .safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, ...scopeForUser(user) }, select: { id: true } });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        try {
            const p = await emitirProforma({ organizationId: user.organizationId, leadId: lead.id, userId: user.id, ...parsed.data });
            await audit(user.organizationId, user.id, 'proforma.create', { entity: 'proforma', entityId: p.id, meta: { number: p.number, finalTotal: p.finalTotal }, ip: req.ip });
            return prisma.proforma.findUnique({ where: { id: p.id }, select: selectProforma });
        }
        catch (e) {
            if (e instanceof ErrorProforma)
                return reply.code(e.statusCode).send({ error: e.message });
            throw e;
        }
    });
    /** Busca la proforma comprobando que el usuario puede ver su lead. */
    async function proformaVisible(id, user) {
        return prisma.proforma.findFirst({
            where: { id, lead: { ...scopeForUser(user) } },
            include: { lead: { include: { contact: true, project: true } } },
        });
    }
    app.get('/proformas/:id/pdf', async (req, reply) => {
        const p = await proformaVisible(req.params.id, req.user);
        if (!p)
            return reply.code(404).send({ error: 'Proforma no encontrada' });
        const ruta = rutaPdf(p.pdfPath);
        if (!fs.existsSync(ruta))
            return reply.code(404).send({ error: 'El PDF ya no está en el servidor' });
        reply.header('Content-Type', 'application/pdf');
        const nombreDoc = etiquetas((await prisma.organization.findUnique({ where: { id: req.user.organizationId }, select: { vertical: true } }))?.vertical).documento;
        reply.header('Content-Disposition', `${req.query && req.query.descargar ? 'attachment' : 'inline'}; filename="${nombreDoc} ${p.number}.pdf"`);
        return reply.send(fs.createReadStream(ruta));
    });
    app.post('/proformas/:id/email', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = z.object({ to: z.string().email().optional() }).safeParse(req.body ?? {});
        if (!parsed.success)
            return reply.code(400).send({ error: 'Correo inválido' });
        const p = await proformaVisible(req.params.id, user);
        if (!p)
            return reply.code(404).send({ error: 'Proforma no encontrada' });
        const to = parsed.data.to ?? p.lead.contact.email;
        if (!to)
            return reply.code(400).send({ error: 'El lead no tiene correo: escríbelo o indícalo aquí' });
        const agent = p.agent;
        const org = await prisma.organization.findUnique({ where: { id: user.organizationId }, select: { vertical: true } });
        const L = etiquetas(org?.vertical);
        const correo = proformaEmail({
            docName: L.documento,
            projectLabel: L.proyecto,
            clientName: p.client.name,
            projectName: p.lead.project?.name ?? '',
            number: p.number,
            agentName: agent.name,
            agentPhone: agent.phone,
            validUntil: p.validUntil.toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Lima' }),
            finalTotal: moneda(Number(p.finalTotal), p.currency),
        });
        await sendMail({
            to,
            ...correo,
            fromName: `${agent.name} · ${p.lead.project?.legalName ?? p.lead.project?.name ?? ''}`.trim(),
            replyTo: agent.email || undefined,
            bcc: agent.email || undefined,
            attachments: [{ filename: `${L.documento} ${p.number}.pdf`, path: rutaPdf(p.pdfPath), contentType: 'application/pdf' }],
        });
        await prisma.proforma.update({ where: { id: p.id }, data: { emailSentAt: new Date(), emailTo: to } });
        await prisma.activity.create({
            data: { leadId: p.leadId, userId: user.id, type: 'email', body: `${L.documento} ${p.number} enviada por correo a ${to}`, meta: { proformaId: p.id } },
        });
        await prisma.lead.update({ where: { id: p.leadId }, data: { lastActivityAt: new Date() } });
        return { ok: true, to };
    });
    app.post('/proformas/:id/whatsapp', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const p = await proformaVisible(req.params.id, user);
        if (!p)
            return reply.code(404).send({ error: 'Proforma no encontrada' });
        const conversacion = await prisma.waConversation.findFirst({
            where: { organizationId: user.organizationId, contactId: p.lead.contactId },
            orderBy: { lastInboundAt: 'desc' },
        });
        if (!conversacion)
            return reply.code(409).send({ error: 'Este lead no tiene conversación de WhatsApp con el número del CRM' });
        const docNombre = etiquetas((await prisma.organization.findUnique({ where: { id: user.organizationId }, select: { vertical: true } }))?.vertical).documento;
        try {
            await enviarDocumento({
                conversationId: conversacion.id,
                userId: user.id,
                rutaAbsoluta: rutaPdf(p.pdfPath),
                filename: `${docNombre} ${p.number}.pdf`,
                caption: `${docNombre} ${p.number} · ${p.lead.project?.name ?? ''} · ${moneda(Number(p.finalTotal), p.currency)}`,
            });
        }
        catch (e) {
            const err = e;
            return reply.code(err.statusCode ?? 500).send({ error: err.message });
        }
        await prisma.proforma.update({ where: { id: p.id }, data: { whatsappSentAt: new Date() } });
        await prisma.activity.create({
            data: { leadId: p.leadId, userId: user.id, type: 'whatsapp', body: `${docNombre} ${p.number} enviada por WhatsApp`, meta: { proformaId: p.id } },
        });
        return { ok: true };
    });
    app.get('/:id', async (req, reply) => {
        const user = req.user;
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            include: {
                contact: true,
                project: true,
                unit: true,
                stage: true,
                procedure: { select: { id: true, code: true, extra: true, project: { select: { name: true } } } },
                owner: { select: { id: true, name: true, email: true } },
                ...includeIntereses,
                activities: {
                    include: { user: { select: { id: true, name: true } } },
                    orderBy: { createdAt: 'desc' },
                },
                submissions: { select: { id: true, rawPayload: true, createdAt: true, formVersion: true } },
            },
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        await audit(user.organizationId, user.id, 'lead.view', { entity: 'lead', entityId: lead.id, ip: req.ip });
        // Pareja o cónyuge registrado en Sperant (`couple_id` es otro cliente de Sperant): si
        // también se importó, se enlaza su lead.
        const pareja = lead.attribution?.sperant?.cliente?.couple_id;
        let sperantPareja = null;
        if (pareja) {
            const otro = await prisma.lead.findFirst({
                where: { ...scopeForUser(user), attribution: { path: '$.sperant.client_id', equals: Number(pareja) } },
                select: { id: true, contact: { select: { fname: true, lname: true } } },
            });
            if (otro)
                sperantPareja = { id: otro.id, nombre: `${otro.contact.fname} ${otro.contact.lname ?? ''}`.trim() };
        }
        /**
         * Otros leads de la misma persona. Sobre todo los perdidos: quien fue desestimado por
         * precio y vuelve a escribir crea un lead nuevo, y el asesor tiene que saber por qué se
         * perdió la vez anterior antes de ofrecerle lo mismo.
         */
        const otrosLeads = await prisma.lead.findMany({
            where: { organizationId: user.organizationId, contactId: lead.contactId, id: { not: lead.id } },
            select: {
                id: true, status: true, lostReason: true, createdAt: true, updatedAt: true,
                project: { select: { name: true } }, stage: { select: { name: true } }, owner: { select: { name: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 10,
        });
        return { ...lead, sperantPareja, otrosLeads };
    });
    // ------------------------------------------------------------- whatsapp
    /**
     * Conversación de WhatsApp del lead.
     *
     * Cuelga del lead y no de una bandeja aparte a propósito: el asesor trabaja sobre la
     * ficha, con el proyecto, la unidad y el historial a la vista. Una bandeja suelta
     * obliga a mirar dos pantallas para contestar una pregunta sobre un departamento.
     */
    app.get('/:id/whatsapp', async (req, reply) => {
        const user = req.user;
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            select: { id: true, contactId: true },
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        /**
         * Se busca por CONTACTO, no por lead: la conversación es de la persona y sobrevive a
         * los leads. Quien escribió hace ocho meses por otro proyecto tiene su historial aquí
         * y el asesor lo necesita antes de saludar.
         */
        const conversacion = await prisma.waConversation.findFirst({
            where: { organizationId: user.organizationId, contactId: lead.contactId },
            orderBy: { updatedAt: 'desc' },
            include: {
                waNumber: { select: { displayNumber: true, active: true } },
                // Los 200 MÁS RECIENTES: con el historial de coexistencia (hasta 180 días) una
                // conversación pasa de 200 fácil, y en orden ascendente se veían los más viejos.
                messages: { orderBy: { createdAt: 'desc' }, take: 200 },
            },
        });
        if (!conversacion)
            return { conversacion: null, ventanaAbierta: false };
        conversacion.messages.reverse();
        // Mensajes con archivo que aún no se bajó (anteriores a esta función o fallidos por
        // red): se vuelve a intentar al abrir la ficha, de a pocos.
        const pendientes = conversacion.messages.filter((m) => {
            const md = m.media;
            return md?.id && !md.path && !md.error;
        }).slice(-10);
        for (const m of pendientes)
            await enqueue('wa.media.fetch', { messageId: m.id });
        if (conversacion.unread > 0) {
            await prisma.waConversation.update({ where: { id: conversacion.id }, data: { unread: 0 } });
        }
        // Mensajes guardados antes de que el CRM supiera leer reacciones, contactos o los
        // «no soportados» de Meta: se reinterpretan desde el aviso original al mostrarlos.
        const mensajes = conversacion.messages.map((m) => {
            if (m.body || m.type !== 'unsupported' || !m.raw || m.direction !== 'entrante')
                return m;
            const r = interpretar(m.raw);
            return { ...m, body: r.texto ?? null, type: r.tipo };
        });
        const org = await prisma.organization.findUnique({ where: { id: user.organizationId }, select: { slug: true } });
        const asistente = asistenteWaDisponible(org?.slug) && (await leerAjustes(user.organizationId)).asistenteWa.activo;
        return {
            conversacion: { ...conversacion, messages: mensajes, unread: 0 },
            ventanaAbierta: ventanaAbierta(conversacion),
            asistente,
        };
    });
    /** Archivo de un mensaje (imagen, audio, sticker, documento), solo para quien puede ver el lead. */
    /**
     * Total de mensajes de WhatsApp sin leer en los leads que el usuario ve. Lo sondea el
     * marco de la app para el globo del menú, el título de la pestaña y la notificación
     * del navegador. Barato: una agregación sobre `unread > 0`, sin mensajes.
     */
    app.get('/whatsapp/no-leidos', async (req) => {
        const user = req.user;
        const alcance = tiene(user, 'leads.ver_todos') ? {} : { ownerId: user.id };
        const conversaciones = await prisma.waConversation.findMany({
            where: {
                organizationId: user.organizationId,
                unread: { gt: 0 },
                lead: { is: { organizationId: user.organizationId, status: 'activo', ...alcance } },
            },
            orderBy: { lastInboundAt: 'desc' },
            take: 20,
            select: {
                unread: true,
                lastInboundAt: true,
                leadId: true,
                contact: { select: { fname: true, lname: true } },
            },
        });
        return {
            total: conversaciones.reduce((n, c) => n + c.unread, 0),
            conversaciones: conversaciones.map((c) => ({
                leadId: c.leadId,
                nombre: `${c.contact.fname} ${c.contact.lname ?? ''}`.trim(),
                unread: c.unread,
                lastInboundAt: c.lastInboundAt,
            })),
        };
    });
    app.get('/whatsapp/media/:id', async (req, reply) => {
        const user = req.user;
        const m = await prisma.waMessage.findUnique({
            where: { id: req.params.id },
            include: { conversation: { select: { organizationId: true, contactId: true } } },
        });
        if (!m || m.conversation.organizationId !== user.organizationId)
            return reply.code(404).send({ error: 'No encontrado' });
        const visible = await prisma.lead.findFirst({ where: { contactId: m.conversation.contactId, ...scopeForUser(user) }, select: { id: true } });
        if (!visible)
            return reply.code(404).send({ error: 'No encontrado' });
        const media = (m.media ?? {});
        if (!media.path)
            return reply.code(404).send({ error: 'Archivo no descargado' });
        const ruta = rutaPrivada(media.path);
        if (!fs.existsSync(ruta))
            return reply.code(404).send({ error: 'Archivo no está en el servidor' });
        reply.header('Content-Type', media.mime ?? 'application/octet-stream');
        reply.header('Cache-Control', 'private, max-age=86400');
        if (media.filename)
            reply.header('Content-Disposition', `inline; filename="${media.filename.replace(/"/g, '')}"`);
        return reply.send(fs.createReadStream(ruta));
    });
    /**
     * Adjuntar un archivo (imagen, video, PDF, Office) y mandarlo al cliente.
     *
     * Multipart: el campo `caption` va ANTES del archivo, como en las notas de voz. Solo
     * dentro de la ventana de 24 h: Meta no acepta archivos fuera de ella salvo en una
     * plantilla con cabecera de documento, que es otro flujo.
     */
    app.post('/:id/whatsapp/adjunto', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            select: { id: true, contactId: true, firstContactAt: true },
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const archivo = await req.file();
        if (!archivo)
            return reply.code(400).send({ error: 'No llegó el archivo.' });
        let contenido;
        try {
            contenido = await archivo.toBuffer();
        }
        catch {
            return reply.code(413).send({ error: 'El archivo supera 8 MB.' });
        }
        const caption = String(archivo.fields.caption?.value ?? '').trim().slice(0, 1024);
        const conversacion = await prisma.waConversation.findFirst({
            where: { organizationId: user.organizationId, contactId: lead.contactId },
            orderBy: { updatedAt: 'desc' },
            select: { id: true },
        });
        if (!conversacion)
            return reply.code(409).send({ error: 'Todavía no hay conversación de WhatsApp con este contacto.' });
        const res = await guardarAdjuntoWa(user.organizationId, contenido, archivo.mimetype, archivo.filename);
        if ('error' in res)
            return reply.code(400).send({ error: res.error });
        try {
            const mensaje = await enviarAdjunto({
                conversationId: conversacion.id,
                userId: user.id,
                tipo: res.tipo,
                rutaRelativa: res.ruta,
                filename: res.filename,
                mime: res.mime,
                bytes: res.bytes,
                caption: caption || undefined,
            });
            await pausarAsistente(conversacion.id, user.name);
            await prisma.lead.update({
                where: { id: lead.id },
                data: { lastActivityAt: new Date(), ...(lead.firstContactAt ? {} : { firstContactAt: new Date() }) },
            });
            return { ok: true, id: mensaje.id };
        }
        catch (e) {
            const err = e;
            return reply.code(err.statusCode ?? 500).send({ error: err.message });
        }
    });
    /** Pausar o reactivar el asistente automático en la conversación del lead. */
    app.post('/:id/whatsapp/asistente', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = z.object({ activo: z.boolean() }).strict().safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            select: { id: true, contactId: true },
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const conversacion = await prisma.waConversation.findFirst({
            where: { organizationId: user.organizationId, contactId: lead.contactId },
            orderBy: { updatedAt: 'desc' },
            select: { id: true },
        });
        if (!conversacion)
            return reply.code(409).send({ error: 'No hay conversación de WhatsApp con este contacto.' });
        await prisma.waConversation.update({
            where: { id: conversacion.id },
            data: parsed.data.activo
                ? { botPausado: false, botMotivo: null }
                : { botPausado: true, botMotivo: `Pausado a mano por ${user.name}.` },
        });
        await prisma.activity.create({
            data: {
                leadId: lead.id,
                userId: user.id,
                type: 'sistema',
                body: parsed.data.activo ? 'Asistente de WhatsApp reactivado' : 'Asistente de WhatsApp pausado',
            },
        });
        return { ok: true };
    });
    /** Enviar. Texto dentro de la ventana de 24 h, plantilla fuera de ella. */
    app.post('/:id/whatsapp', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = z
            .union([
            z.object({ text: z.string().min(1).max(4000) }),
            z.object({
                templateName: z.string().min(1),
                language: z.string().min(2).default('es'),
                variables: z.array(z.string()).optional(),
            }),
        ])
            .safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            select: { id: true, contactId: true, firstContactAt: true, ownerId: true, contact: { select: { phone: true, fname: true, lname: true } } },
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        let conversacion = await prisma.waConversation.findFirst({
            where: { organizationId: user.organizationId, contactId: lead.contactId },
            orderBy: { updatedAt: 'desc' },
            select: { id: true },
        });
        /**
         * Lead que nunca escribió (formulario web o de Meta) pero dejó su teléfono: con una
         * plantilla sí se le puede escribir primero. Sale del número del asesor del lead o, si
         * no tiene, del primero de la empresa. Antes respondía 409 y el asesor no tenía forma
         * de abrir la conversación desde el CRM.
         */
        if (!conversacion && 'templateName' in parsed.data && lead.contact.phone) {
            const numero = (lead.ownerId
                ? await prisma.waNumber.findFirst({ where: { organizationId: user.organizationId, ownerUserId: lead.ownerId, active: true } })
                : null) ??
                (await prisma.waNumber.findFirst({ where: { organizationId: user.organizationId, active: true }, orderBy: { createdAt: 'asc' } }));
            if (numero) {
                const conv = await conversacionDe(numero, lead.contact.phone.replace(/\D/g, ''), true, `${lead.contact.fname} ${lead.contact.lname ?? ''}`.trim());
                if (!conv.leadId)
                    await prisma.waConversation.update({ where: { id: conv.id }, data: { leadId: lead.id } });
                conversacion = { id: conv.id };
            }
        }
        if (!conversacion) {
            return reply.code(409).send({
                error: 'Todavía no hay conversación con este contacto. WhatsApp no permite escribir primero salvo con una plantilla, y para eso el contacto tiene que existir en un número conectado.',
            });
        }
        const mensaje = 'text' in parsed.data
            ? await enviarTexto({ conversationId: conversacion.id, userId: user.id, text: parsed.data.text })
            : await enviarPlantilla({
                conversationId: conversacion.id,
                userId: user.id,
                templateName: parsed.data.templateName,
                language: parsed.data.language,
                variables: parsed.data.variables,
            });
        await pausarAsistente(conversacion.id, user.name);
        /**
         * Escribirle al cliente ES el primer contacto. Sin esto, el lead seguiría contando
         * como no atendido y la alerta de SLA saltaría igual sobre un asesor que ya respondió.
         */
        await prisma.lead.update({
            where: { id: lead.id },
            data: { lastActivityAt: new Date(), firstContactAt: lead.firstContactAt ?? new Date() },
        });
        return mensaje;
    });
    /**
     * Registra una actividad y, si se pide, agenda la siguiente. La usan el formulario de la
     * ficha y la confirmación de una nota de voz: las dos tienen que cerrar seguimientos y
     * marcar el primer contacto exactamente igual.
     */
    async function registrarActividad(user, lead, datos, meta) {
        const ahora = new Date();
        /**
         * Un contacto real cumple los seguimientos de hoy y los vencidos de este lead.
         *
         * Los futuros no: si el jueves hay visita agendada y hoy se manda un WhatsApp, la visita
         * sigue en pie. Sin este cierre la lista de seguimientos solo crecía y todo acababa
         * «vencido», que es lo mismo que no tener lista.
         */
        const cerrados = CONTACTO.has(datos.type)
            ? await prisma.activity.updateMany({
                where: { leadId: lead.id, doneAt: null, dueAt: { not: null, lte: finDeHoyLima() } },
                data: { doneAt: ahora },
            })
            : { count: 0 };
        const creada = await prisma.activity.create({
            data: {
                leadId: lead.id,
                userId: user.id,
                type: datos.type,
                body: datos.body,
                meta: meta,
                doneAt: ahora,
            },
        });
        if (datos.nextDueAt) {
            await prisma.activity.create({
                data: {
                    leadId: lead.id,
                    userId: user.id,
                    type: (datos.nextType ?? 'llamada'),
                    body: datos.nextBody?.trim() || 'Seguimiento agendado',
                    dueAt: new Date(datos.nextDueAt),
                },
            });
        }
        await prisma.lead.update({
            where: { id: lead.id },
            data: { lastActivityAt: ahora, firstContactAt: lead.firstContactAt ?? ahora },
        });
        return { ...creada, seguimientosCerrados: cerrados.count };
    }
    /** Registrar actividad. Si se agenda la siguiente, se crea pendiente en el mismo paso. */
    app.post('/:id/activities', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = activityInput.safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, ...scopeForUser(user) } });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        return registrarActividad(user, lead, parsed.data);
    });
    // ------------------------------------------------------------ notas de voz
    /** Notas de voz: solo en el CRM de Lucuma (`notasVozDisponibles`). En las demás orgs, 404. */
    const soloVoz = async (req, reply) => {
        const org = await prisma.organization.findUnique({ where: { id: req.user.organizationId }, select: { slug: true } });
        if (!notasVozDisponibles(org?.slug))
            return reply.code(404).send({ error: 'Las notas de voz no están disponibles.' });
    };
    /** Subir una nota de voz. Se procesa en un job; la respuesta no espera a la transcripción. */
    app.post('/:id/notas-voz', { preHandler: [soloVoz, escritura] }, async (req, reply) => {
        const user = req.user;
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, ...scopeForUser(user) } });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const archivo = await req.file();
        if (!archivo)
            return reply.code(400).send({ error: 'No llegó la grabación.' });
        let contenido;
        try {
            contenido = await archivo.toBuffer();
        }
        catch {
            return reply.code(413).send({ error: 'La grabación es demasiado larga.' });
        }
        const duracion = Number(archivo.fields.duracion?.value);
        const res = await guardarAudio(user.organizationId, contenido, archivo.mimetype);
        if ('error' in res)
            return reply.code(400).send({ error: res.error });
        const { transcribirVoz } = await leerAjustes(user.organizationId);
        const nota = await prisma.notaVoz.create({
            data: {
                organizationId: user.organizationId,
                leadId: lead.id,
                userId: user.id,
                audioPath: res.ruta,
                mime: res.mime,
                bytes: res.bytes,
                durationSec: Number.isFinite(duracion) ? Math.round(duracion) : null,
                // Con la transcripción apagada la nota es solo audio: no sale nada del servidor.
                status: transcribirVoz ? 'pendiente' : 'guardada',
            },
        });
        if (transcribirVoz)
            await enqueue('voz.procesar', { notaId: nota.id });
        return sinRuta(nota);
    });
    /** Notas de voz del lead, la más reciente primero. */
    app.get('/:id/notas-voz', { preHandler: soloVoz }, async (req, reply) => {
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, ...scopeForUser(req.user) } });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const [notas, ajustes] = await Promise.all([
            prisma.notaVoz.findMany({
                where: { leadId: lead.id },
                orderBy: { createdAt: 'desc' },
                take: 20,
                include: { user: { select: { name: true } } },
            }),
            leerAjustes(req.user.organizationId),
        ]);
        return { transcribir: ajustes.transcribirVoz, notas: notas.map(sinRuta) };
    });
    /** El audio, solo para quien puede ver el lead. Nunca por una URL pública. */
    app.get('/notas-voz/:id/audio', { preHandler: soloVoz }, async (req, reply) => {
        const nota = await buscarNota(req.params.id, req.user);
        if (!nota)
            return reply.code(404).send({ error: 'Nota no encontrada' });
        reply.header('Content-Type', nota.mime);
        reply.header('Cache-Control', 'private, no-store');
        return reply.send(fs.createReadStream(rutaPrivada(nota.audioPath)));
    });
    /**
     * Transcribir una nota: la que falló (por ejemplo, antes de configurar la clave) o una
     * guardada solo como audio cuando la transcripción estaba apagada.
     */
    app.post('/notas-voz/:id/reintentar', { preHandler: [soloVoz, escritura] }, async (req, reply) => {
        const nota = await buscarNota(req.params.id, req.user);
        if (!nota)
            return reply.code(404).send({ error: 'Nota no encontrada' });
        if (nota.status === 'lista')
            return reply.code(409).send({ error: 'La nota ya está lista.' });
        if (!(await leerAjustes(nota.organizationId)).transcribirVoz) {
            return reply.code(409).send({ error: 'La transcripción está apagada en Ajustes.' });
        }
        await prisma.notaVoz.update({ where: { id: nota.id }, data: { status: nota.transcript ? 'transcrita' : 'pendiente', error: null } });
        await enqueue('voz.procesar', { notaId: nota.id });
        return { ok: true };
    });
    /**
     * Registrar la propuesta, ya revisada por el asesor. Lo que llega es lo que el asesor
     * dejó en pantalla, no la propuesta original: puede haber corregido la fecha o el texto.
     */
    app.post('/notas-voz/:id/registrar', { preHandler: [soloVoz, escritura] }, async (req, reply) => {
        const user = req.user;
        const parsed = activityInput.safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const nota = await buscarNota(req.params.id, user);
        if (!nota)
            return reply.code(404).send({ error: 'Nota no encontrada' });
        if (nota.activityId)
            return reply.code(409).send({ error: 'Esta nota ya se registró.' });
        const lead = await prisma.lead.findUniqueOrThrow({ where: { id: nota.leadId } });
        const res = await registrarActividad(user, lead, parsed.data, { notaVozId: nota.id });
        await prisma.notaVoz.update({ where: { id: nota.id }, data: { activityId: res.id } });
        return res;
    });
    async function buscarNota(id, user) {
        return prisma.notaVoz.findFirst({ where: { id, lead: scopeForUser(user) } });
    }
    /** Agendar un seguimiento sin registrar antes una actividad. */
    app.post('/:id/seguimientos', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = seguimientoInput.safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const lead = await prisma.lead.findFirst({ where: { id: req.params.id, ...scopeForUser(user) } });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        return prisma.activity.create({
            data: {
                leadId: lead.id,
                userId: user.id,
                type: parsed.data.type,
                body: parsed.data.body || 'Seguimiento agendado',
                dueAt: new Date(parsed.data.dueAt),
            },
        });
    });
    /** Marcar hecho o reprogramar. Solo sobre seguimientos de leads que el usuario puede ver. */
    app.patch('/seguimientos/:id', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const parsed = seguimientoPatch.safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const seg = await prisma.activity.findFirst({
            where: { id: req.params.id, dueAt: { not: null }, doneAt: null, lead: scopeForUser(user) },
        });
        if (!seg)
            return reply.code(404).send({ error: 'Seguimiento no encontrado o ya cerrado' });
        const ahora = new Date();
        const actualizado = await prisma.activity.update({
            where: { id: seg.id },
            data: parsed.data.hecho ? { doneAt: ahora } : { dueAt: new Date(parsed.data.dueAt) },
        });
        if (parsed.data.hecho) {
            await prisma.lead.update({ where: { id: seg.leadId }, data: { lastActivityAt: ahora } });
        }
        return actualizado;
    });
    /**
     * Corregir los datos de la persona y del lead: nombre, teléfono, correo, documento,
     * fuente y mensaje.
     *
     * Los datos personales viven en el CONTACTO, no en el lead: si la persona tiene otro lead
     * (otro proyecto, un lead viejo), la corrección se ve en los dos, que es lo correcto porque
     * es la misma persona. Teléfono, correo y documento son únicos por organización (claves de
     * deduplicación): si el nuevo ya es de otro contacto, se rechaza con su nombre en vez de
     * fusionar a ciegas.
     *
     * Cada cambio queda como actividad con el antes y el después, para que nadie pierda el
     * teléfono con el que el cliente escribió primero.
     */
    app.put('/:id/datos', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const texto = (max) => z.string().max(max).nullable().optional();
        const parsed = z
            .object({
            fname: z.string().trim().min(1).max(100).optional(),
            lname: texto(100),
            phone: texto(30),
            email: texto(200),
            document: texto(20),
            documentType: z.enum(['DNI', 'CE', 'RUC', 'PAS']).optional(),
            source: z.enum([...new Set(['web_form', 'whatsapp', 'meta_ads', 'manual', 'import', ...ORIGENES_MANUALES_CLINICA.map((o) => o.valor)])]).optional(),
            message: texto(5000),
            ...Object.fromEntries(REDES.map((r) => [r.campo, texto(191)])),
            company: texto(191),
        })
            .safeParse(req.body);
        if (!parsed.success)
            return reply.code(400).send({ error: 'Datos inválidos' });
        const d = parsed.data;
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            include: { contact: true },
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const c = lead.contact;
        // Vacío = borrar el dato. Con algo escrito tiene que ser válido: guardar un teléfono
        // que no se puede normalizar rompería la deduplicación y el enlace a WhatsApp.
        const datosContacto = {};
        if (d.fname !== undefined)
            datosContacto.fname = d.fname;
        if (d.lname !== undefined)
            datosContacto.lname = d.lname?.trim() || null;
        if (d.documentType !== undefined)
            datosContacto.documentType = d.documentType;
        for (const r of REDES)
            if (d[r.campo] !== undefined)
                datosContacto[r.campo] = d[r.campo]?.trim() || null;
        if (d.company !== undefined)
            datosContacto.company = d.company?.trim() || null;
        const claves = [
            ['phone', 'teléfono', normalizePhonePE],
            ['email', 'correo', normalizeEmail],
            ['document', 'documento', normalizeDocument],
        ];
        for (const [campo, nombre, normalizar] of claves) {
            const crudo = d[campo];
            if (crudo === undefined)
                continue;
            if (!crudo?.trim()) {
                datosContacto[campo] = null;
                continue;
            }
            const valor = normalizar(crudo);
            if (!valor)
                return reply.code(400).send({ error: `El ${nombre} no es válido` });
            if (valor !== c[campo]) {
                const otro = await prisma.contact.findFirst({
                    where: { organizationId: user.organizationId, [campo]: valor, id: { not: c.id } },
                    select: { fname: true, lname: true },
                });
                if (otro) {
                    return reply.code(409).send({
                        error: `Ese ${nombre} ya es de otro contacto (${`${otro.fname} ${otro.lname ?? ''}`.trim()}). Si es la misma persona, hay que fusionarlos.`,
                    });
                }
            }
            datosContacto[campo] = valor;
        }
        const ETIQUETA = {
            fname: 'nombre', lname: 'apellido', phone: 'teléfono', email: 'correo', document: 'documento',
            documentType: 'tipo de documento', source: 'fuente', message: 'mensaje', company: 'empresa',
            ...Object.fromEntries(REDES.map((r) => [r.campo, r.nombre])),
        };
        const cambios = [];
        for (const [k, v] of Object.entries(datosContacto)) {
            const antes = c[k] ?? null;
            if (antes !== v)
                cambios.push({ campo: k, antes, despues: v });
        }
        const datosLead = {};
        if (d.source !== undefined && d.source !== lead.source) {
            datosLead.source = d.source;
            cambios.push({ campo: 'source', antes: lead.source, despues: d.source });
        }
        if (d.message !== undefined && (d.message?.trim() || null) !== lead.message) {
            datosLead.message = d.message?.trim() || null;
            cambios.push({ campo: 'message', antes: lead.message, despues: datosLead.message });
        }
        if (!cambios.length)
            return { ok: true, cambios: 0 };
        try {
            await prisma.$transaction(async (tx) => {
                const delContacto = cambios.filter((x) => x.campo in datosContacto);
                if (delContacto.length) {
                    await tx.contact.update({
                        where: { id: c.id },
                        data: Object.fromEntries(delContacto.map((x) => [x.campo, x.despues])),
                    });
                }
                if (Object.keys(datosLead).length)
                    await tx.lead.update({ where: { id: lead.id }, data: datosLead });
                await tx.activity.create({
                    data: {
                        leadId: lead.id,
                        userId: user.id,
                        type: 'sistema',
                        body: `Datos corregidos: ${cambios
                            .map((x) => (x.campo === 'message' ? 'mensaje' : `${ETIQUETA[x.campo]} ${x.antes ?? '—'} → ${x.despues ?? '—'}`))
                            .join(' · ')}`,
                        meta: { cambios },
                    },
                });
            });
        }
        catch (e) {
            // Carrera con otra captura que tomó el mismo teléfono/correo entre la comprobación y el guardado.
            if (e.code === 'P2002') {
                return reply.code(409).send({ error: 'Ese teléfono, correo o documento ya es de otro contacto' });
            }
            throw e;
        }
        await audit(user.organizationId, user.id, 'lead.datos', {
            entity: 'lead',
            entityId: lead.id,
            meta: { campos: cambios.map((x) => x.campo) },
        });
        return { ok: true, cambios: cambios.length };
    });
    /**
     * Edición de la ficha: etapa, estado, asesor e interés (proyecto, tipologías, unidades).
     *
     * El interés es lo que el asesor va descubriendo en la conversación: entró por el 302 y
     * resulta que compara con el 502 y le sirve cualquier 3 dormitorios. Se guarda como
     * conjuntos completos (`typologyIds`, `unitIds`): lo que viene es lo que queda. Cambiar
     * de proyecto vacía los intereses del anterior, porque sus unidades ya no aplican.
     */
    app.patch('/:id', { preHandler: escritura }, async (req, reply) => {
        const user = req.user;
        const lead = await prisma.lead.findFirst({
            where: { id: req.params.id, ...scopeForUser(user) },
            include: includeIntereses,
        });
        if (!lead)
            return reply.code(404).send({ error: 'Lead no encontrado' });
        const { stageId, status, ownerId, projectId, typologyIds, unitIds, interestLevel, reason, referredTo, procedureId } = req.body ?? {};
        if (interestLevel !== undefined && interestLevel !== null && ![1, 2, 3].includes(interestLevel)) {
            return reply.code(400).send({ error: 'Nivel de interés inválido' });
        }
        const cambiaProyecto = projectId !== undefined && (projectId || null) !== lead.projectId;
        const proyectoFinal = cambiaProyecto ? projectId || null : lead.projectId;
        if (cambiaProyecto && proyectoFinal) {
            const proyecto = await prisma.project.findFirst({
                where: { id: proyectoFinal, organizationId: user.organizationId },
            });
            if (!proyecto)
                return reply.code(400).send({ error: 'Proyecto inválido' });
        }
        const tocaInteres = cambiaProyecto || typologyIds !== undefined || unitIds !== undefined;
        let intereses = null;
        let validados = null;
        if (tocaInteres) {
            intereses = {
                // Si cambia el proyecto y no mandan listas, se vacían: eran del proyecto anterior.
                typologyIds: typologyIds ?? (cambiaProyecto ? [] : lead.typologyInterests.map((t) => t.typologyId)),
                unitIds: unitIds ?? (cambiaProyecto ? [] : lead.unitInterests.map((u) => u.unitId)),
            };
            try {
                validados = await validarIntereses(proyectoFinal, intereses);
            }
            catch (e) {
                return reply.code(400).send({ error: e.message });
            }
        }
        /**
         * Cambio de etapa. Si la etapa de destino es «perdida», el motivo es obligatorio: un
         * lead desestimado sin razón no enseña nada (¿precio? ¿zona? ¿no calificó?), y es lo
         * que gerencia quiere leer en el reporte. El estado del lead sigue a la etapa: perdida
         * → perdido, ganada → ganado, cualquier otra → activo (reabrir un lead es moverlo).
         */
        let estadoPorEtapa;
        let motivoPerdida;
        let sedeDerivada;
        let procedimiento;
        if (stageId && stageId !== lead.stageId) {
            const etapa = await prisma.stage.findFirst({
                where: { id: stageId, organizationId: user.organizationId },
            });
            if (!etapa)
                return reply.code(400).send({ error: 'Etapa inválida' });
            const motivo = (reason ?? '').trim();
            if (etapa.isLost && !motivo) {
                return reply.code(400).send({ error: 'Indica el motivo por el que se perdió el lead' });
            }
            /**
             * Clínica (docs/29): derivar exige la sede (sale del reporte y del seguimiento
             * «¿Se atendió?»), y atendido exige el procedimiento: es lo que decide si la
             * atención fue cirugía y, con el origen, si se cobra.
             */
            const org = await prisma.organization.findUnique({ where: { id: user.organizationId }, select: { vertical: true } });
            const clinica = org?.vertical === 'clinica';
            let detalle = '';
            if (clinica && etapa.slug === ETAPA_DERIVADO) {
                const { sedes } = await leerAjustes(user.organizationId);
                const sede = sedes.find((x) => x.nombre === (referredTo ?? '').trim());
                if (!sede) {
                    return reply.code(400).send({ error: sedes.length ? 'Elige la sede a la que se derivó' : 'Primero registra tus sedes en Ajustes → Sedes' });
                }
                sedeDerivada = sede.nombre;
                detalle = ` · ${sede.nombre}`;
            }
            if (clinica && etapa.isWon) {
                const proc = procedureId
                    ? await prisma.unit.findFirst({ where: { id: procedureId, project: { organizationId: user.organizationId } } })
                    : null;
                if (!proc)
                    return reply.code(400).send({ error: 'Indica qué procedimiento se le hizo' });
                procedimiento = proc.id;
                detalle = ` · ${proc.code}${proc.extra?.cirugia ? ' (cirugía)' : ''}`;
            }
            estadoPorEtapa = etapa.isLost ? 'perdido' : etapa.isWon ? 'ganado' : 'activo';
            motivoPerdida = etapa.isLost ? motivo.slice(0, 500) : null;
            await prisma.activity.create({
                data: {
                    leadId: lead.id,
                    userId: user.id,
                    type: 'cambio_etapa',
                    body: `Etapa → ${etapa.name}${detalle}${etapa.isLost ? ` · motivo: ${motivo}` : motivo ? ` · ${motivo}` : ''}`,
                    meta: { fromStageId: lead.stageId, toStageId: etapa.id, reason: motivo || null, referredTo: sedeDerivada ?? null, procedureId: procedimiento ?? null },
                },
            });
            if (clinica && (etapa.isWon || etapa.isLost)) {
                // El paciente ya se resolvió: el «¿Se atendió?» pendiente de la derivación sobra.
                await prisma.activity.updateMany({
                    where: { leadId: lead.id, doneAt: null, dueAt: { not: null }, meta: { path: '$.derivacion', equals: true } },
                    data: { doneAt: new Date() },
                });
            }
            if (sedeDerivada) {
                // Recordatorio para cerrar el ciclo: la atención pasa en la clínica, fuera del CRM.
                await prisma.activity.create({
                    data: {
                        leadId: lead.id,
                        userId: user.id,
                        type: 'llamada',
                        body: `¿Se atendió en ${sedeDerivada}? Si se atendió, pásalo a la etapa de atendidos con el procedimiento.`,
                        dueAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                        meta: { derivacion: true },
                    },
                });
            }
        }
        const cambiaInteres = interestLevel !== undefined && interestLevel !== lead.interestLevel;
        if (cambiaInteres) {
            const { nivelesInteres } = await leerAjustes(user.organizationId);
            await prisma.activity.create({
                data: {
                    leadId: lead.id,
                    userId: user.id,
                    type: 'sistema',
                    body: `Interés → ${interestLevel ? nivelesInteres[interestLevel - 1] : 'sin calificar'}`,
                },
            });
        }
        if (ownerId && ownerId !== lead.ownerId) {
            if (!tiene(user, 'leads.reasignar'))
                return reply.code(403).send({ error: 'Sin permisos para reasignar' });
            await assignLead(lead.id, ownerId, 'manual');
        }
        if (tocaInteres && intereses && validados) {
            const antes = new Set([
                ...lead.typologyInterests.map((t) => `t:${t.typologyId}`),
                ...lead.unitInterests.map((u) => `u:${u.unitId}`),
            ]);
            const despues = new Set([
                ...intereses.typologyIds.map((t) => `t:${t}`),
                ...intereses.unitIds.map((u) => `u:${u}`),
            ]);
            const hayCambio = cambiaProyecto || antes.size !== despues.size || [...antes].some((k) => !despues.has(k));
            await prisma.$transaction(async (tx) => {
                if (cambiaProyecto)
                    await vaciarIntereses(tx, lead.id);
                await reemplazarIntereses(tx, lead.id, intereses);
                if (hayCambio) {
                    const partes = [
                        ...validados.tipologias.map((t) => t.name),
                        ...validados.unidades.map((u) => `unidad ${u.code}`),
                    ];
                    await tx.activity.create({
                        data: {
                            leadId: lead.id,
                            userId: user.id,
                            type: 'sistema',
                            body: cambiaProyecto
                                ? `Proyecto → ${proyectoFinal ? 'otro proyecto' : 'sin proyecto'}${partes.length ? ` · interés: ${partes.join(', ')}` : ''}`
                                : `Interés → ${partes.length ? partes.join(', ') : 'sin tipologías ni unidades marcadas'}`,
                            meta: { projectId: proyectoFinal, ...intereses },
                        },
                    });
                }
            });
        }
        return prisma.lead.update({
            where: { id: lead.id },
            data: {
                stageId: stageId ?? undefined,
                status: (status ?? estadoPorEtapa) ?? undefined,
                lostReason: motivoPerdida,
                referredTo: sedeDerivada,
                // Ganado: guarda cuándo y (clínica) qué se hizo. Salir de ganado lo limpia: un lead
                // reabierto no cuenta como cierre del mes.
                wonAt: estadoPorEtapa === 'ganado' ? new Date() : estadoPorEtapa ? null : undefined,
                procedureId: estadoPorEtapa === 'ganado' ? procedimiento : estadoPorEtapa ? null : undefined,
                interestLevel: cambiaInteres ? interestLevel : undefined,
                projectId: cambiaProyecto ? proyectoFinal : undefined,
                // La «última unidad consultada» deja de tener sentido si el proyecto cambia.
                unitId: cambiaProyecto ? null : undefined,
                lastActivityAt: tocaInteres || cambiaInteres || estadoPorEtapa ? new Date() : undefined,
            },
            include: { stage: true, owner: { select: { id: true, name: true } }, project: true, ...includeIntereses },
        });
    });
    /**
     * Seguimientos pendientes.
     *
     * Pertenecen al asesor ACTUAL del lead, no a quien los agendó: si un lead se reasigna, sus
     * seguimientos se van con él. Por eso se filtra por `lead.ownerId` y no por `userId`.
     *
     * El asesor ve siempre los suyos. Gerencia elige: los suyos, los de todo el equipo o los
     * de un asesor (`asesor=sin` para leads sin asignar).
     */
    app.get('/seguimientos', async (req) => {
        const user = req.user;
        const gestiona = tiene(user, 'leads.ver_todos');
        const equipo = gestiona && req.query.vista === 'equipo';
        let dueno = { ownerId: user.id };
        if (equipo) {
            const a = req.query.asesor;
            dueno = !a ? {} : a === 'sin' ? { ownerId: null } : { ownerId: a };
        }
        return prisma.activity.findMany({
            where: {
                doneAt: null,
                dueAt: { not: null },
                lead: { organizationId: user.organizationId, status: 'activo', ...dueno },
            },
            include: {
                lead: {
                    include: {
                        contact: true,
                        project: { select: { name: true } },
                        owner: { select: { id: true, name: true } },
                    },
                },
            },
            orderBy: { dueAt: 'asc' },
            take: 300,
        });
    });
}
/**
 * Un asesor escribió a mano: el asistente automático deja la conversación. Dos voces
 * contestando a la vez confunden al cliente. Se reactiva desde el chat.
 */
async function pausarAsistente(conversationId, quien) {
    await prisma.waConversation.updateMany({
        where: { id: conversationId, botPausado: false },
        data: { botPausado: true, botMotivo: `Respondió ${quien}.` },
    });
}
