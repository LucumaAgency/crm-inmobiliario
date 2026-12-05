import nodemailer from 'nodemailer';
import { env } from '../env.js';
import { logLine } from './log.js';

let transport: nodemailer.Transporter | null = null;

function getTransport() {
  if (transport) return transport;
  if (!env.smtp.host) {
    // Sin SMTP configurado (desarrollo): se registra en consola en vez de enviar.
    transport = nodemailer.createTransport({ jsonTransport: true });
  } else {
    transport = nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.port === 465,
      auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
      // Los valores por defecto de nodemailer llegan a 10 minutos: un SMTP lento dejaba la
      // cola (y el latido) esperando. Si falla, el job se reintenta.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }
  return transport;
}

export async function sendMail(opts: {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  /** Nombre visible del remitente («Alonso · Bastión»); la dirección sigue siendo la del SMTP. */
  fromName?: string;
  replyTo?: string;
  bcc?: string | string[];
  attachments?: { filename: string; path: string; contentType?: string }[];
}) {
  const info = await getTransport().sendMail({
    from: opts.fromName ? { name: opts.fromName, address: direccionDe(env.smtp.from) } : env.smtp.from,
    to: Array.isArray(opts.to) ? opts.to.join(',') : opts.to,
    subject: opts.subject,
    html: opts.html,
    text: opts.text,
    replyTo: opts.replyTo,
    bcc: opts.bcc,
    attachments: opts.attachments,
  });
  if (!env.smtp.host) {
    // Sin SMTP no hay forma de recibir el correo, así que el cuerpo se vuelca en consola:
    // de otro modo el magic link es inalcanzable y no se puede entrar al CRM en local.
    const enlaces = [...opts.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    logLine('[mail:dev]', opts.subject, '→', String(opts.to));
    for (const enlace of enlaces) logLine('[mail:dev] enlace:', enlace);
    if (opts.text) logLine('[mail:dev] texto:', opts.text);
  }
  return info;
}

/** `"Lucuma CRM" <crm@x.com>` → `crm@x.com`. */
function direccionDe(from: string) {
  const m = from.match(/<([^>]+)>/);
  return m ? m[1]! : from;
}

export function proformaEmail(d: { clientName: string; projectName: string; number: string; agentName: string; agentPhone: string | null; validUntil: string; finalTotal: string; docName?: string; projectLabel?: string }) {
  const doc = (d.docName ?? 'Proforma');
  const docMin = doc.toLowerCase();
  const proyecto = (d.projectLabel ?? 'proyecto').toLowerCase();
  return {
    subject: `${doc} ${d.number} · ${d.projectName}`,
    html: `<p>Hola ${escapeHtml(d.clientName)},</p>
<p>Te comparto la ${docMin} <strong>${escapeHtml(d.number)}</strong> del ${proyecto} <strong>${escapeHtml(d.projectName)}</strong>, por un precio final de <strong>${escapeHtml(d.finalTotal)}</strong>. Va adjunta en PDF.</p>
<p>Tiene validez hasta el ${escapeHtml(d.validUntil)}. Si tienes dudas o quieres coordinar una visita, respóndeme por este correo${d.agentPhone ? ` o escríbeme al ${escapeHtml(d.agentPhone)}` : ''}.</p>
<p>Saludos,<br>${escapeHtml(d.agentName)}</p>`,
    text: `Hola ${d.clientName}, te comparto la ${docMin} ${d.number} del ${proyecto} ${d.projectName} (precio final ${d.finalTotal}), adjunta en PDF. Validez hasta el ${d.validUntil}. Saludos, ${d.agentName}${d.agentPhone ? ` · ${d.agentPhone}` : ''}`,
  };
}

export function magicLinkEmail(url: string, name: string) {
  return {
    subject: 'Tu acceso al CRM',
    html: `<p>Hola ${escapeHtml(name)},</p>
<p>Entra al CRM con este enlace. Vence en 20 minutos y sirve una sola vez.</p>
<p><a href="${url}" style="background:#174FCA;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block">Entrar al CRM</a></p>
<p style="color:#666;font-size:13px">Si no pediste este acceso, ignora este correo.</p>`,
    text: `Entra al CRM: ${url}`,
  };
}

export function newLeadEmail(lead: {
  contactName: string;
  phone?: string | null;
  email?: string | null;
  project?: string | null;
  unit?: string | null;
  message?: string | null;
  url: string;
}) {
  const row = (k: string, v?: string | null) =>
    v ? `<tr><td style="padding:4px 12px 4px 0;color:#666">${k}</td><td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>` : '';
  return {
    subject: `Nuevo lead: ${lead.contactName}`,
    html: `<p>Entró un lead nuevo.</p>
<table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
${row('Nombre', lead.contactName)}${row('Teléfono', lead.phone)}${row('Correo', lead.email)}
${row('Proyecto', lead.project)}${row('Unidad de interés', lead.unit)}${row('Mensaje', lead.message)}
</table>
<p><a href="${lead.url}">Abrir en el CRM</a></p>`,
  };
}

export function waInboundEmail(d: {
  contactName: string;
  phone?: string | null;
  project?: string | null;
  unread: number;
  messages: string[];
  url: string;
}) {
  const quien = d.phone ? `${d.contactName} (${d.phone})` : d.contactName;
  const lista = d.messages.map((m) => `<li style="margin:4px 0">${escapeHtml(m.slice(0, 300))}</li>`).join('');
  return {
    subject: `WhatsApp de ${d.contactName}${d.project ? ` · ${d.project}` : ''}`,
    html: `<p><strong>${escapeHtml(quien)}</strong> te escribió por WhatsApp${d.project ? ` sobre ${escapeHtml(d.project)}` : ''}.</p>
<ul style="font-family:sans-serif;font-size:14px;padding-left:18px">${lista}</ul>
<p>${d.unread > 1 ? `${d.unread} mensajes sin leer. ` : ''}<a href="${d.url}">Responder desde el CRM</a></p>
<p style="color:#888;font-size:12px">Se avisa una vez por conversación; los mensajes siguientes se acumulan hasta que abras el chat.</p>`,
  };
}

export function waTraspasoEmail(d: {
  contactName: string;
  phone?: string | null;
  project?: string | null;
  motivo: string;
  messages: string[];
  url: string;
}) {
  const quien = d.phone ? `${d.contactName} (${d.phone})` : d.contactName;
  const lista = d.messages.map((m) => `<li style="margin:4px 0">${escapeHtml(m.slice(0, 300))}</li>`).join('');
  return {
    subject: `Te toca: ${d.contactName} en WhatsApp${d.project ? ` · ${d.project}` : ''}`,
    html: `<p>El asistente automático atendió a <strong>${escapeHtml(quien)}</strong> y te pasa la conversación.</p>
<p><strong>Por qué:</strong> ${escapeHtml(d.motivo)}</p>
<ul style="font-family:sans-serif;font-size:14px;padding-left:18px">${lista}</ul>
<p><a href="${d.url}">Seguir la conversación en el CRM</a></p>
<p style="color:#888;font-size:12px">El asistente ya no le contesta a este cliente. Puedes reactivarlo desde el chat de la ficha.</p>`,
  };
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
