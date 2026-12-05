/**
 * WhatsApp Cloud API: mensajes entrantes y salientes.
 *
 * Entra por el MISMO webhook que Meta Lead Ads (`routes/meta.ts`), porque Meta manda
 * todos los avisos de una app a una sola URL. Lo que cambia es el `object` del cuerpo y
 * la llave de enrutado: `phone_number_id` en vez de `page_id`.
 *
 * Dos reglas del canal que no son detalles de implementación sino de negocio:
 *
 *  - **La ventana de 24 horas.** Desde el último mensaje del cliente se puede responder
 *    texto libre. Pasado ese plazo solo se puede escribir con una plantilla aprobada por
 *    Meta, y esa se paga. Por eso `windowExpiresAt` vive en la tabla y la pantalla lo
 *    muestra: define qué puede hacer el asesor ahora mismo.
 *  - **Un mensaje no es una actividad.** Registrar cada mensaje como actividad del lead
 *    llenaría el historial de ruido y haría inútil la ficha. La conversación es su propio
 *    hilo; al lead solo suben los hechos: entró por un anuncio, volvió a escribir.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../db.js';
import { rutaPrivada } from '../lib/privados.js';
import { env } from '../env.js';
import { normalizePhonePE } from '@lucuma-crm/shared';
import { descifrar, redactarSecretos } from '../lib/secretos.js';
import { logDir, logError, logLine } from '../lib/log.js';
import { enqueue } from '../lib/jobs.js';
import { partirNombre } from '../lib/nombres.js';
import { captureLead } from './capture.js';

const VENTANA_HORAS = 24;

/** El bloque `value` de un cambio con `field: "messages"`. */
export interface ValorMensajes {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  contacts?: Array<{ wa_id?: string; user_id?: string; profile?: { name?: string } }>;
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
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  image?: { id?: string; mime_type?: string; caption?: string };
  document?: { id?: string; mime_type?: string; filename?: string; caption?: string };
  audio?: { id?: string; mime_type?: string };
  video?: { id?: string; mime_type?: string; caption?: string };
  sticker?: { id?: string; mime_type?: string; animated?: boolean };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  /** Tarjeta de contacto compartida. */
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string; wa_id?: string }[] }[];
  /** Reacción con un emoji a un mensaje anterior. */
  reaction?: { message_id?: string; emoji?: string };
  /** Pedido desde el catálogo de WhatsApp. */
  order?: { product_items?: { product_retailer_id?: string; quantity?: number }[]; text?: string };
  /** Aviso del sistema (p. ej. el cliente cambió de número). */
  system?: { body?: string; type?: string };
  /** Meta manda `type: unsupported` con el motivo aquí (ver una vez, encuestas, eventos...). */
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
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
  errors?: Array<{ code?: number; title?: string; message?: string }>;
}

const ESTADOS: Record<string, 'enviado' | 'entregado' | 'leido' | 'fallido'> = {
  sent: 'enviado',
  delivered: 'entregado',
  read: 'leido',
  failed: 'fallido',
};

/**
 * Procesa un bloque `messages` del webhook. Se llama dentro de la petición, como el aviso
 * de leadgen: son escrituras locales, no llamadas de red, y dejar el mensaje en la base
 * antes de responder 200 es lo que garantiza que no se pierde si el proceso muere.
 */
export async function recibirMensajes(valor: ValorMensajes): Promise<void> {
  const phoneNumberId = valor.metadata?.phone_number_id;
  if (!phoneNumberId) {
    logLine('wa: aviso sin phone_number_id, ignorado');
    return;
  }

  /**
   * Se deja constancia de la LLEGADA, no solo del resultado.
   *
   * Sin esta línea, un aviso descartado y un aviso que nunca llegó se ven igual en el
   * log —vacío— y son dos problemas opuestos: uno está del lado de Meta y el otro del
   * nuestro. Diagnosticarlo costaba mirar el log de accesos de Apache.
   */
  logLine(
    `wa: aviso recibido de ${phoneNumberId} ` +
      `(${valor.messages?.length ?? 0} mensaje(s), ${valor.statuses?.length ?? 0} estado(s))`
  );

  const numero = await prisma.waNumber.findUnique({ where: { phoneNumberId } });
  if (!numero || !numero.active) {
    logLine(`wa: aviso de un número no registrado o inactivo (${phoneNumberId})`);
    return;
  }

  for (const estado of valor.statuses ?? []) {
    await aplicarEstado(estado);
  }

  for (const mensaje of valor.messages ?? []) {
    try {
      await recibirUno(numero, valor, mensaje);
    } catch (err) {
      logError('wa: no se pudo registrar el mensaje', mensaje.id, err);
      await guardarAvisoCrudo(numero, valor, err instanceof Error ? err.message : String(err));
    }
  }
}

async function recibirUno(
  numero: {
    id: string;
    organizationId: string;
    projectId: string | null;
    phoneNumberId: string;
    ownerUserId: string | null;
    abrirLeads: boolean;
  },
  valor: ValorMensajes,
  mensaje: MensajeEntrante
) {
  const waId = mensaje.from ?? mensaje.from_user_id;
  const conNumero = Boolean(mensaje.from);
  if (!waId || !mensaje.id) {
    /**
     * Nunca descartar en silencio. En producción hubo avisos con «1 mensaje» que no
     * dejaban ni lead ni error: la única salida muda era esta. Se guarda el payload
     * recortado para ver qué mandó Meta (sin `from` o sin `id`).
     */
    logLine(
      `wa: mensaje sin from/id, descartado. type=${mensaje.type ?? '?'} ` +
        `payload=${JSON.stringify(mensaje).slice(0, 600)}`
    );
    await guardarAvisoCrudo(numero, valor, 'sin from/id');
    return;
  }
  logLine(`wa: procesando mensaje ${mensaje.id} de +${waId} (type=${mensaje.type ?? '?'})`);

  // Idempotencia: Meta reintenta el webhook si no recibe el 200 a tiempo.
  const yaEstaba = await prisma.waMessage.findUnique({ where: { waMessageId: mensaje.id } });
  if (yaEstaba) {
    logLine(`wa: mensaje repetido, ignorado (${mensaje.id})`);
    return;
  }

  const perfil = valor.contacts?.find((c) => c.wa_id === waId || c.user_id === waId);
  const { texto, tipo, media } = interpretar(mensaje);
  const recibidoEn = mensaje.timestamp ? new Date(Number(mensaje.timestamp) * 1000) : new Date();

  /**
   * Número que no abre leads (`abrirLeads: false`): solo se guarda el chat de quien ya es
   * lead, o de quien llega por un anuncio. El resto se descarta ANTES de crear contacto o
   * conversación: en el número general de una empresa escriben clientes, proveedores y
   * conocidos, y nada de eso tiene que quedar en el CRM.
   */
  const abreLeads = numero.abrirLeads || Boolean(mensaje.referral);
  if (!abreLeads && !(await leadConocido(numero, waId, conNumero))) {
    logLine(`wa: mensaje de un contacto sin lead en un número que no abre leads, descartado (${mensaje.id})`);
    return;
  }

  const conversacion = await conversacionDe(numero, waId, conNumero, perfil?.profile?.name);

  /**
   * ¿Este mensaje abre un lead?
   *
   * Sí cuando viene de un anuncio (`referral`: es una intención nueva, con su campaña) o
   * cuando la conversación no tiene un lead activo detrás. Si ya lo tiene, el mensaje es
   * parte de la conversación y nada más: crear un lead por mensaje llenaría el embudo de
   * duplicados y repartiría a la misma persona entre varios asesores.
   */
  const leadActivo = conversacion.leadId
    ? await prisma.lead.findFirst({
        where: { id: conversacion.leadId, status: 'activo' },
        select: { id: true },
      })
    : null;

  let leadId = leadActivo?.id ?? null;
  // Si este mensaje crea un lead, el aviso de «lead nuevo» ya sale desde captureLead.
  let leadNuevo = false;

  if (!abreLeads && !leadId) {
    // Ya es lead pero ninguno activo: el chat se cuelga del último, sin abrir otro.
    leadId = (await leadConocido(numero, waId, conNumero))?.id ?? null;
  } else if (mensaje.referral || !leadId) {
    const resultado = await captureLead(
      {
        idempotencyKey: `wa-${mensaje.id}`,
        values: limpiar({
          fname: perfil?.profile?.name ?? 'Contacto de WhatsApp',
          phone: conNumero ? `+${waId}` : undefined,
          message: texto,
        }),
        ...(mensaje.referral
          ? {
              attribution: {
                last: limpiar({
                  utm_source: 'whatsapp',
                  utm_medium: 'click_to_whatsapp',
                  utm_campaign: mensaje.referral.source_id,
                  meta_ctwa_clid: mensaje.referral.ctwa_clid,
                  anuncio: mensaje.referral.headline,
                  source_url: mensaje.referral.source_url,
                }),
              },
            }
          : {}),
      },
      null,
      {
        organizationId: numero.organizationId,
        projectId: numero.projectId,
        ownerId: numero.ownerUserId,
        source: mensaje.referral ? 'whatsapp_ctwa' : 'whatsapp',
        // Sin número no hay llave de deduplicación: el lead cuelga del contacto de la
        // conversación, que ya existe. Con número, captureLead lo resuelve por teléfono.
        contactId: conNumero ? undefined : conversacion.contactId,
      }
    );
    leadId = resultado.leadId;
    leadNuevo = !resultado.duplicated;
  }

  const vence = new Date(recibidoEn.getTime() + VENTANA_HORAS * 60 * 60 * 1000);
  await prisma.$transaction([
    prisma.waMessage.create({
      data: {
        conversationId: conversacion.id,
        direction: 'entrante',
        waMessageId: mensaje.id,
        type: tipo,
        body: texto,
        media: (media ?? undefined) as never,
        status: 'entregado',
        raw: mensaje as never,
        sentAt: recibidoEn,
      },
    }),
    prisma.waConversation.update({
      where: { id: conversacion.id },
      data: {
        leadId: leadId ?? conversacion.leadId,
        lastInboundAt: recibidoEn,
        windowExpiresAt: vence,
        unread: { increment: 1 },
      },
    }),
    prisma.waNumber.update({
      where: { id: numero.id },
      data: { lastInboundAt: recibidoEn, lastError: null },
    }),
    /**
     * Un mensaje entrante ES actividad del lead, aunque no genere una entrada en el
     * historial (decisión 28).
     *
     * Sin esto, un cliente que escribe sobre un lead que ya existía no movía nada: la
     * lista ordena por actividad reciente y el lead se quedaba donde estaba, enterrado
     * entre los viejos. El mensaje llegaba y nadie lo veía.
     */
    ...(leadId
      ? [
          prisma.lead.update({
            where: { id: leadId },
            data: { lastActivityAt: recibidoEn },
          }),
        ]
      : []),
  ]);

  logLine(`wa: mensaje de ${conNumero ? '+' : 'user_id '}${waId} → lead ${leadId ?? 'sin lead'}`);

  /**
   * Aviso al asesor de que el cliente escribió sobre un lead que ya existía.
   *
   * Hasta aquí el único correo era el de lead nuevo: un cliente que respondía a las tres
   * horas no generaba nada y el mensaje se quedaba esperando a que alguien abriera el
   * CRM. Se avisa UNA vez por racha: solo cuando la conversación no tenía nada sin leer
   * antes de este mensaje. Los siguientes se acumulan en el contador hasta que el asesor
   * abre el chat, que lo pone en cero y rearma el aviso.
   */
  if (leadId && !leadNuevo && conversacion.unread === 0) {
    await enqueue('email.send', { kind: 'wa_inbound', conversationId: conversacion.id, messageId: mensaje.id });
  }

  // Asistente automático: el job decide si corresponde (org, ajuste, pausa, ventana).
  const guardadoBot = await prisma.waMessage.findUnique({ where: { waMessageId: mensaje.id }, select: { id: true } });
  if (guardadoBot && !conversacion.botPausado) {
    await enqueue('wa.bot.responder', { conversationId: conversacion.id, messageId: guardadoBot.id });
  }

  // Imagen, audio, sticker, video o documento: se descarga aparte para que el webhook
  // responda rápido (Meta reintenta si tarda) y el archivo quede en el CRM.
  if (media && typeof media.id === 'string' && media.id) {
    const guardado = await prisma.waMessage.findUnique({ where: { waMessageId: mensaje.id }, select: { id: true } });
    if (guardado) await enqueue('wa.media.fetch', { messageId: guardado.id });
  }
}

/** Tamaño máximo que se descarga de Meta. Un video de WhatsApp puede pasar de 16 MB; se deja fuera. */
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

const EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/amr': '.amr', 'audio/opus': '.opus',
  'video/mp4': '.mp4', 'video/3gpp': '.3gp',
  'application/pdf': '.pdf',
};

/**
 * Descarga el archivo de un mensaje entrante y lo guarda en privados/<org>/wa/.
 *
 * Meta no manda el archivo en el webhook, solo un id: hay que pedir la URL (vence a los
 * minutos) y bajarla con el token del número. Hasta ahora el CRM solo anotaba «[image] se
 * ve en el teléfono», y el asesor tenía que ir al celular a ver qué mandó el cliente.
 * Lo que no se puede bajar (muy grande, URL vencida) queda marcado con `media.error` y
 * la ficha vuelve al aviso de antes.
 */
export async function descargarMedia(messageId: string): Promise<void> {
  const m = await prisma.waMessage.findUnique({
    where: { id: messageId },
    include: { conversation: { include: { waNumber: true } } },
  });
  if (!m) return;
  const media = (m.media ?? {}) as { id?: string; mime?: string; path?: string; error?: string; filename?: string };
  if (!media.id || media.path) return;
  const token = descifrar(m.conversation.waNumber.accessTokenEnc);
  const organizationId = m.conversation.organizationId;
  try {
    const info = (await llamarCloud(`${media.id}`, token)) as { url?: string; mime_type?: string; file_size?: number };
    if (!info.url) throw new Error('Meta no devolvió la URL del archivo');
    if (info.file_size && info.file_size > MAX_MEDIA_BYTES) throw new Error('Archivo demasiado grande para guardarlo');
    const res = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Descarga ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_MEDIA_BYTES) throw new Error('Archivo demasiado grande para guardarlo');
    const mime = (info.mime_type ?? media.mime ?? 'application/octet-stream').split(';')[0]!.trim();
    const ext = EXT[mime] ?? (media.filename ? path.extname(media.filename) : '') ?? '';
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
    const relativa = path.posix.join(organizationId, 'wa', hash.slice(0, 2), hash + ext);
    const destino = rutaPrivada(relativa);
    await fs.promises.mkdir(path.dirname(destino), { recursive: true });
    await fs.promises.writeFile(destino, buf);
    await prisma.waMessage.update({
      where: { id: m.id },
      data: { media: { ...media, mime, path: relativa, bytes: buf.length, error: null } as never },
    });
    logLine(`wa: media guardado ${m.id} (${mime}, ${buf.length} bytes)`);
  } catch (err) {
    const detalle = redactarSecretos(err instanceof Error ? err.message : String(err));
    await prisma.waMessage.update({ where: { id: m.id }, data: { media: { ...media, error: detalle.slice(0, 300) } as never } });
    logError('wa: no se pudo descargar media', m.id, detalle);
  }
}

/** Estados de entrega de lo que enviamos nosotros. */
async function aplicarEstado(estado: EstadoMensaje) {
  if (!estado.id || !estado.status) return;
  const nuevo = ESTADOS[estado.status];
  if (!nuevo) return;

  const mensaje = await prisma.waMessage.findUnique({ where: { waMessageId: estado.id } });
  if (!mensaje) return;

  /**
   * Los estados llegan fuera de orden: `read` puede adelantar a `delivered`. Sin este
   * orden, un mensaje ya leído volvería a aparecer como entregado.
   */
  const orden = ['pendiente', 'enviado', 'entregado', 'leido'];
  if (nuevo !== 'fallido' && orden.indexOf(nuevo) <= orden.indexOf(mensaje.status)) return;

  const error = estado.errors?.[0];
  await prisma.waMessage.update({
    where: { id: mensaje.id },
    data: {
      status: nuevo,
      error: error ? `${error.code ?? ''} ${error.title ?? ''} ${error.message ?? ''}`.trim() : null,
    },
  });
}

// ---------------------------------------------------------------- salientes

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
export function ventanaAbierta(conv: { windowExpiresAt: Date | null }): boolean {
  return Boolean(conv.windowExpiresAt && conv.windowExpiresAt.getTime() > Date.now());
}

/**
 * Deja el mensaje en la base y encola el envío.
 *
 * El orden importa: primero la fila, después la llamada a Meta. Al revés, un fallo del
 * proceso entre el envío y el guardado dejaría al cliente con un mensaje que el CRM no
 * sabe que mandó, y el asesor lo repetiría.
 */
export async function enviarTexto(datos: EnvioTexto) {
  const conv = await cargarConversacion(datos.conversationId);
  if (!ventanaAbierta(conv)) {
    throw Object.assign(
      new Error(
        'La ventana de 24 horas se cerró: solo se puede escribir con una plantilla aprobada.'
      ),
      { statusCode: 409 }
    );
  }
  return crearYEncolar(conv, {
    userId: datos.userId,
    type: 'text',
    body: datos.text,
  });
}

/**
 * Envía un PDF como documento. Solo dentro de la ventana de 24 h: fuera de ella haría
 * falta una plantilla con encabezado de documento, que es otra aprobación en Meta.
 * El archivo se sube a Meta primero (media id) y el mensaje lo referencia.
 */
export async function enviarDocumento(datos: {
  conversationId: string;
  userId: string;
  rutaAbsoluta: string;
  filename: string;
  caption?: string;
}) {
  const conv = await cargarConversacion(datos.conversationId);
  if (!ventanaAbierta(conv)) {
    throw Object.assign(
      new Error('La ventana de 24 horas se cerró: pide al cliente que te escriba o usa una plantilla.'),
      { statusCode: 409 }
    );
  }
  return crearYEncolar(conv, {
    userId: datos.userId,
    type: 'document',
    body: datos.caption ?? datos.filename,
    payload: { rutaAbsoluta: datos.rutaAbsoluta, filename: datos.filename, caption: datos.caption ?? null },
  });
}

/**
 * Adjunto subido por el asesor desde la ficha (imagen, video o documento).
 *
 * A diferencia de la proforma, el archivo ya vive en `privados/` y se referencia por
 * ruta relativa; `media` queda lleno desde el inicio para que el chat lo muestre igual
 * que uno entrante (misma ruta `/leads/whatsapp/media/:id`).
 */
export async function enviarAdjunto(datos: {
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
}) {
  const conv = await cargarConversacion(datos.conversationId);
  if (!ventanaAbierta(conv)) {
    throw Object.assign(
      new Error('La ventana de 24 horas se cerró: pide al cliente que te escriba o usa una plantilla.'),
      { statusCode: 409 }
    );
  }
  const mensaje = await prisma.waMessage.create({
    data: {
      conversationId: conv.id,
      direction: 'saliente',
      type: datos.tipo,
      body: datos.caption ?? (datos.tipo === 'document' ? datos.filename : null),
      userId: datos.userId,
      porBot: datos.porBot ?? false,
      status: 'pendiente',
      media: { mime: datos.mime, path: datos.rutaRelativa, filename: datos.filename, bytes: datos.bytes } as never,
      raw: {
        rutaAbsoluta: rutaPrivada(datos.rutaRelativa),
        filename: datos.filename,
        mime: datos.mime,
        caption: datos.caption ?? null,
      } as never,
    },
  });
  await enqueue('wa.send', { messageId: mensaje.id });
  return mensaje;
}

async function subirMedia(phoneNumberId: string, token: string, rutaAbsoluta: string, filename: string, mime: string): Promise<string> {
  const fs = await import('node:fs');
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([await fs.promises.readFile(rutaAbsoluta)], { type: mime }), filename);
  const url = `https://graph.facebook.com/${env.meta.graphVersion}/${phoneNumberId}/media`;
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(60_000) });
  const datos = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!res.ok || !datos.id) {
    throw Object.assign(new Error(`Cloud API ${res.status}: ${datos.error?.message ?? 'no se pudo subir el archivo'}`), { statusCode: res.status });
  }
  return datos.id;
}

export async function enviarPlantilla(datos: EnvioPlantilla) {
  const conv = await cargarConversacion(datos.conversationId);
  return crearYEncolar(conv, {
    userId: datos.userId,
    type: 'template',
    templateName: datos.templateName,
    body: resumenPlantilla(datos.templateName, datos.variables),
    payload: {
      name: datos.templateName,
      language: datos.language,
      variables: datos.variables ?? [],
      ...(datos.headerImageUrl ? { headerImageUrl: datos.headerImageUrl } : {}),
      ...(datos.auto ? { auto: true } : {}),
    },
  });
}

async function crearYEncolar(
  conv: { id: string },
  datos: {
    userId: string | null;
    type: string;
    body?: string;
    templateName?: string;
    payload?: Record<string, unknown>;
  }
) {
  const mensaje = await prisma.waMessage.create({
    data: {
      conversationId: conv.id,
      direction: 'saliente',
      type: datos.type,
      body: datos.body,
      templateName: datos.templateName,
      userId: datos.userId,
      status: 'pendiente',
      raw: (datos.payload ?? undefined) as never,
    },
  });
  await enqueue('wa.send', { messageId: mensaje.id });
  return mensaje;
}

/**
 * Envía de verdad. Lo llama la cola.
 *
 * Un 4xx de Meta no se reintenta: el mensaje está mal formado o la plantilla no existe, y
 * repetirlo seis veces solo retrasa que alguien se entere. Los 5xx y los cortes de red sí
 * se propagan para que la cola vuelva a intentarlo.
 */
export async function despacharMensaje(messageId: string): Promise<void> {
  const mensaje = await prisma.waMessage.findUnique({
    where: { id: messageId },
    include: { conversation: { include: { waNumber: true } } },
  });
  if (!mensaje) throw new Error(`wa: no existe el mensaje ${messageId}`);
  if (mensaje.status !== 'pendiente') return; // ya salió: la cola reintentó de más

  const numero = mensaje.conversation.waNumber;
  let cuerpo: Record<string, unknown>;
  try {
    if (mensaje.type === 'template') {
      cuerpo = cuerpoPlantilla(mensaje.conversation.waId, mensaje.raw as Record<string, unknown>);
    } else if (mensaje.type === 'document' || mensaje.type === 'image' || mensaje.type === 'video') {
      // Proformas (solo rutaAbsoluta, PDF) y adjuntos del asesor (con mime) pasan por aquí.
      const raw = (mensaje.raw ?? {}) as { rutaAbsoluta?: string; filename?: string; mime?: string; caption?: string | null };
      const mime = raw.mime ?? 'application/pdf';
      const filename = raw.filename ?? 'documento.pdf';
      const mediaId = await subirMedia(numero.phoneNumberId, descifrar(numero.accessTokenEnc), raw.rutaAbsoluta ?? '', filename, mime);
      const contenido: Record<string, unknown> = { id: mediaId, ...(raw.caption ? { caption: raw.caption } : {}) };
      if (mensaje.type === 'document') contenido.filename = filename;
      cuerpo = {
        messaging_product: 'whatsapp',
        ...destinatario(mensaje.conversation.waId),
        type: mensaje.type,
        [mensaje.type]: contenido,
      };
    } else {
      cuerpo = {
        messaging_product: 'whatsapp',
        ...destinatario(mensaje.conversation.waId),
        type: 'text',
        text: { preview_url: true, body: mensaje.body ?? '' },
      };
    }
  } catch (err) {
    const e = err as Error & { statusCode?: number };
    await prisma.waMessage.update({ where: { id: mensaje.id }, data: { status: 'fallido', error: redactarSecretos(e.message).slice(0, 1000) } });
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) return;
    throw err;
  }

  try {
    const res = await llamarCloud(
      `${numero.phoneNumberId}/messages`,
      descifrar(numero.accessTokenEnc),
      cuerpo
    );
    const waMessageId = (res as { messages?: Array<{ id?: string }> }).messages?.[0]?.id;

    /**
     * A partir de aquí el mensaje YA salió: el cliente lo tiene en el teléfono.
     *
     * Por eso ningún fallo al anotarlo puede propagarse. Si se propagara, la cola
     * reintentaría el job y el cliente recibiría el mismo mensaje dos veces, que es un
     * error mucho peor que perder el identificador de Meta. En el peor caso queda como
     * enviado sin `waMessageId` —sin estados de entrega— y eso se ve en el log.
     */
    try {
      await prisma.$transaction([
        prisma.waMessage.update({
          where: { id: mensaje.id },
          data: { status: 'enviado', waMessageId, sentAt: new Date(), error: null },
        }),
        prisma.waConversation.update({
          where: { id: mensaje.conversationId },
          data: { lastOutboundAt: new Date() },
        }),
      ]);
    } catch (errAnotar) {
      logError('wa: el mensaje salió pero no se pudo anotar entero', mensaje.id, errAnotar);
      await prisma.waMessage
        .update({ where: { id: mensaje.id }, data: { status: 'enviado', sentAt: new Date() } })
        .catch(() => undefined);
    }
    logLine(`wa: enviado ${mensaje.id} → ${waMessageId ?? 'sin id'}`);
  } catch (err) {
    const e = err as Error & { statusCode?: number };
    const detalle = redactarSecretos(e.message);
    await prisma.waMessage.update({
      where: { id: mensaje.id },
      data: { status: 'fallido', error: detalle.slice(0, 1000) },
    });
    await prisma.waNumber.update({
      where: { id: numero.id },
      data: { lastError: detalle.slice(0, 1000) },
    });
    // Un error del propio mensaje no mejora repitiéndolo.
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      logError('wa: envío rechazado por Meta, sin reintento', mensaje.id, e.message);
      return;
    }
    throw err;
  }
}

/** Plantillas aprobadas de la cuenta, para poder escribir fuera de la ventana. */
/**
 * Suscribe la app a la WABA: sin esto Meta no entrega los webhooks de ese número aunque la
 * URL esté configurada. Con el número de prueba costó horas descubrirlo, y con el primer
 * número real volvió a pasar porque el CRM solo lo hacía para páginas de Facebook. Ahora
 * se hace al conectar y en cada «Probar conexión». Devuelve el error, o null si fue bien.
 */
export async function suscribirAppAWaba(wabaId: string, token: string): Promise<string | null> {
  try {
    await llamarCloud(`${wabaId}/subscribed_apps`, token, {});
    return null;
  } catch (err) {
    return redactarSecretos(err instanceof Error ? err.message : String(err));
  }
}

export async function plantillasDe(phoneNumberId: string) {
  const numero = await prisma.waNumber.findUnique({ where: { phoneNumberId } });
  if (!numero) return { ok: false as const, error: 'El número no está conectado' };
  const errorSuscripcion = await suscribirAppAWaba(numero.wabaId, descifrar(numero.accessTokenEnc));
  if (errorSuscripcion) {
    await prisma.waNumber.update({ where: { id: numero.id }, data: { lastError: `No se pudo suscribir la app a la cuenta de WhatsApp: ${errorSuscripcion}` } });
    return { ok: false as const, error: `No se pudo suscribir la app a la cuenta de WhatsApp: ${errorSuscripcion}` };
  }
  try {
    const res = (await llamarCloud(
      `${numero.wabaId}/message_templates?fields=name,status,language,category,components,rejected_reason&limit=100`,
      descifrar(numero.accessTokenEnc)
    )) as { data?: unknown[] };
    await prisma.waNumber.update({ where: { id: numero.id }, data: { lastError: null } });
    return { ok: true as const, templates: res.data ?? [] };
  } catch (err) {
    const mensaje = redactarSecretos(err instanceof Error ? err.message : String(err));
    await prisma.waNumber.update({
      where: { id: numero.id },
      data: { lastError: mensaje.slice(0, 1000) },
    });
    return { ok: false as const, error: mensaje };
  }
}

// ---------------------------------------------------------------------------

async function cargarConversacion(id: string) {
  const conv = await prisma.waConversation.findUnique({ where: { id } });
  if (!conv) throw Object.assign(new Error('Conversación no encontrada'), { statusCode: 404 });
  return conv;
}

/**
 * Lead más reciente (activo primero) de quien escribe, si ya existe en la organización.
 * No crea nada. Lo usan los números que no abren leads y los ecos del teléfono.
 */
export async function leadConocido(
  numero: { id: string; organizationId: string },
  waId: string,
  conNumero: boolean
): Promise<{ id: string; firstContactAt: Date | null } | null> {
  const conv = await prisma.waConversation.findUnique({
    where: { waNumberId_waId: { waNumberId: numero.id, waId } },
    select: { contactId: true },
  });
  let contactId = conv?.contactId ?? null;
  if (!contactId && conNumero) {
    const telefono = normalizePhonePE(`+${waId}`) ?? `+${waId}`;
    contactId =
      (await prisma.contact.findFirst({
        where: { organizationId: numero.organizationId, phone: telefono },
        select: { id: true },
      }))?.id ?? null;
  }
  if (!contactId) return null;
  const sel = { id: true, firstContactAt: true } as const;
  return (
    (await prisma.lead.findFirst({
      where: { organizationId: numero.organizationId, contactId, status: 'activo' },
      orderBy: { createdAt: 'desc' },
      select: sel,
    })) ??
    (await prisma.lead.findFirst({
      where: { organizationId: numero.organizationId, contactId },
      orderBy: { createdAt: 'desc' },
      select: sel,
    }))
  );
}

/**
 * Conversación del contacto con este número, creándola si hace falta.
 *
 * El contacto se busca por teléfono normalizado, la misma llave que usa `captureLead`:
 * quien escribió por el formulario web y después por WhatsApp tiene que ser una sola
 * persona en el CRM, no dos.
 */
export async function conversacionDe(
  numero: { id: string; organizationId: string },
  waId: string,
  conNumero: boolean,
  nombre?: string
) {
  const existente = await prisma.waConversation.findUnique({
    where: { waNumberId_waId: { waNumberId: numero.id, waId } },
  });
  if (existente) return existente;

  // Con `from_user_id` no hay teléfono: el contacto nace sin número y la conversación
  // es su única llave. Si después comparte el número, se puede fusionar a mano.
  const telefono = conNumero ? normalizePhonePE(`+${waId}`) ?? `+${waId}` : null;
  let contacto = telefono
    ? await prisma.contact.findFirst({
        where: { organizationId: numero.organizationId, phone: telefono },
      })
    : null;
  if (!contacto) {
    const { fname, lname } = partirNombre(nombre ?? '');
    contacto = await prisma.contact.create({
      data: {
        organizationId: numero.organizationId,
        fname: fname || 'Contacto de WhatsApp',
        lname: lname ?? null,
        phone: telefono,
      },
    });
  }

  try {
    return await prisma.waConversation.create({
      data: {
        organizationId: numero.organizationId,
        waNumberId: numero.id,
        contactId: contacto.id,
        waId,
      },
    });
  } catch (err) {
    // Dos mensajes seguidos del mismo desconocido llegan casi a la vez.
    if ((err as { code?: string }).code === 'P2002') {
      const ganadora = await prisma.waConversation.findUnique({
        where: { waNumberId_waId: { waNumberId: numero.id, waId } },
      });
      if (ganadora) return ganadora;
    }
    throw err;
  }
}

/**
 * Red de seguridad: el aviso completo de Meta, tal cual llegó, en `logs/wa-crudos.txt`.
 *
 * Meta no reintenta un webhook respondido con 200 y la Cloud API no permite pedir el
 * historial: un mensaje que el CRM descarta o no logra registrar se pierde para siempre.
 * Con el aviso crudo guardado, al menos queda el número del cliente (`contacts[].wa_id`)
 * y el texto, y se puede contactar a mano o reprocesar.
 */
async function guardarAvisoCrudo(
  numero: { phoneNumberId: string },
  valor: ValorMensajes,
  motivo: string
): Promise<void> {
  try {
    const linea = JSON.stringify({
      at: new Date().toISOString(),
      phoneNumberId: numero.phoneNumberId,
      motivo,
      contacts: valor.contacts ?? [],
      messages: valor.messages ?? [],
    });
    await fs.promises.appendFile(path.join(logDir, 'wa-crudos.txt'), linea + '\n');
  } catch (err) {
    logError('wa: no se pudo guardar el aviso crudo', err);
  }
}

/** Texto y tipo de un mensaje entrante. Lo que no es texto se anota, no se descarga. */
export function interpretar(m: MensajeEntrante): {
  texto: string | undefined;
  tipo: string;
  media: Record<string, unknown> | null;
} {
  const tipo = m.type ?? 'text';
  switch (tipo) {
    case 'text':
      return { texto: m.text?.body, tipo, media: null };
    case 'button':
      return { texto: m.button?.text, tipo, media: null };
    case 'interactive':
      return {
        texto: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title,
        tipo,
        media: null,
      };
    case 'image':
      return { texto: m.image?.caption, tipo, media: { id: m.image?.id, mime: m.image?.mime_type } };
    case 'video':
      return { texto: m.video?.caption, tipo, media: { id: m.video?.id, mime: m.video?.mime_type } };
    case 'document':
      return {
        texto: m.document?.caption ?? m.document?.filename,
        tipo,
        media: { id: m.document?.id, mime: m.document?.mime_type, filename: m.document?.filename },
      };
    case 'audio':
      return { texto: undefined, tipo, media: { id: m.audio?.id, mime: m.audio?.mime_type } };
    case 'sticker':
      return { texto: undefined, tipo, media: { id: m.sticker?.id, mime: m.sticker?.mime_type ?? 'image/webp', animated: m.sticker?.animated ?? false } };
    case 'location':
      return {
        texto: m.location?.name ?? m.location?.address,
        tipo,
        media: { lat: m.location?.latitude, lng: m.location?.longitude },
      };
    case 'contacts': {
      const c = m.contacts?.[0];
      const tel = c?.phones?.[0]?.phone ?? c?.phones?.[0]?.wa_id;
      const otros = (m.contacts?.length ?? 0) > 1 ? ` y ${m.contacts!.length - 1} más` : '';
      return { texto: `👤 Contacto compartido: ${c?.name?.formatted_name ?? 'sin nombre'}${tel ? ` · ${tel}` : ''}${otros}`, tipo: 'text', media: { original: 'contacts' } };
    }
    case 'reaction':
      // Una reacción vacía es «quitó la reacción».
      return { texto: m.reaction?.emoji ? `Reaccionó ${m.reaction.emoji} a un mensaje` : 'Quitó su reacción a un mensaje', tipo: 'text', media: { original: 'reaction' } };
    case 'order':
      return {
        texto: `🛒 Pedido del catálogo: ${(m.order?.product_items ?? []).map((x) => `${x.quantity ?? 1} × ${x.product_retailer_id ?? '?'}`).join(', ') || 'sin productos'}${m.order?.text ? ` · ${m.order.text}` : ''}`,
        tipo: 'text',
        media: { original: 'order' },
      };
    case 'system':
      return { texto: `ℹ️ ${m.system?.body ?? 'Aviso de WhatsApp'}`, tipo: 'text', media: { original: 'system' } };
    case 'unsupported': {
      /**
       * Meta no entrega a la API algunos tipos: fotos o videos de «ver una vez», encuestas,
       * eventos, mensajes editados o borrados, publicaciones de canales. Llega solo el aviso
       * con un código (131051, «Message type unknown»). El contenido no existe del lado del
       * CRM: solo se ve en el teléfono del cliente o en la app de WhatsApp Business.
       */
      const e = m.errors?.[0];
      const detalle = e?.error_data?.details ?? e?.message ?? e?.title;
      return {
        texto: `Mensaje que WhatsApp no entrega a sistemas externos (por ejemplo, una foto de «ver una vez», una encuesta, un evento o un mensaje editado).${detalle ? ` Motivo de Meta: ${detalle}` : ''}`,
        tipo: 'unsupported',
        media: { original: 'unsupported', codigo: e?.code ?? null },
      };
    }
    default:
      return { texto: `Llegó un mensaje de tipo «${tipo}» que el CRM todavía no muestra.`, tipo: 'unsupported', media: { original: tipo } };
  }
}

/**
 * Destinatario de un envío según la llave de la conversación.
 *
 * Con número, `to`. Con BSUID (identidad sin número, `PE.2205…`), Meta exige el campo
 * `recipient`; si se manda en `to`, lo lee como teléfono y responde con el estado
 * `failed` 131026 «Message undeliverable». Visto en producción el 2026-10-12.
 * Doc: developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/
 */
export function esBsuid(waId: string): boolean {
  return /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]+$/.test(waId);
}

function destinatario(waId: string): Record<string, string> {
  return esBsuid(waId)
    ? { recipient_type: 'individual', recipient: waId }
    : { to: waId };
}

function cuerpoPlantilla(waId: string, payload: Record<string, unknown> | null) {
  const nombre = String(payload?.name ?? '');
  const idioma = String(payload?.language ?? 'es');
  const variables = Array.isArray(payload?.variables) ? (payload!.variables as string[]) : [];
  const imagen = typeof payload?.headerImageUrl === 'string' ? payload.headerImageUrl : null;
  const components: Array<Record<string, unknown>> = [];
  if (imagen) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: imagen } }] });
  if (variables.length) {
    components.push({ type: 'body', parameters: variables.map((v) => ({ type: 'text', text: v })) });
  }
  return {
    messaging_product: 'whatsapp',
    ...destinatario(waId),
    type: 'template',
    template: {
      name: nombre,
      language: { code: idioma },
      ...(components.length ? { components } : {}),
    },
  };
}

/** Lo que se guarda como cuerpo de una plantilla, para que la ficha no salga vacía. */
function resumenPlantilla(nombre: string, variables?: string[]) {
  const v = (variables ?? []).filter(Boolean);
  return v.length ? `[plantilla ${nombre}] ${v.join(' · ')}` : `[plantilla ${nombre}]`;
}

export async function llamarCloud(ruta: string, token: string, cuerpo?: unknown): Promise<unknown> {
  const url = `https://graph.facebook.com/${env.meta.graphVersion}/${ruta}`;
  const control = new AbortController();
  const corte = setTimeout(() => control.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: cuerpo ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(cuerpo ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
      signal: control.signal,
    });
    const datos = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number; error_data?: { details?: string } };
    };
    if (!res.ok || datos.error) {
      const e = datos.error;
      throw Object.assign(
        new Error(
          `Cloud API ${res.status}: ${e?.message ?? 'sin detalle'}${
            e?.error_data?.details ? ` — ${e.error_data.details}` : ''
          }`
        ),
        { statusCode: res.status }
      );
    }
    return datos;
  } finally {
    clearTimeout(corte);
  }
}

function limpiar(o: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => typeof v === 'string' && v !== '')
  ) as Record<string, string>;
}
