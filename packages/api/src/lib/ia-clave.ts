/**
 * Clave de IA propia de una empresa para el asistente de WhatsApp.
 *
 * Por defecto el asistente usa la clave de Lucuma del servidor (env.asistenteWa) y el costo
 * lo paga Lucuma. Una empresa puede poner la suya desde Ajustes: entonces paga ella y su
 * consumo se marca `clavePropia` en usos_ia. Se guarda cifrada en `organizations.iaClaveEnc`
 * y nunca vuelve al navegador: solo los últimos 4 caracteres.
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { cifrar, descifrar } from './secretos.js';
import { logError } from './log.js';

export type ProveedorIa = 'openai' | 'anthropic';

export interface CredencialIa {
  proveedor: ProveedorIa;
  /** null = la del servidor (de Lucuma). */
  clave: string | null;
  propia: boolean;
}

/** Con qué y con qué clave contesta el asistente de esta empresa. null = no hay ninguna. */
export async function credencialIa(organizationId: string): Promise<CredencialIa | null> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { iaProveedor: true, iaClaveEnc: true },
  });
  if (org?.iaClaveEnc && (org.iaProveedor === 'openai' || org.iaProveedor === 'anthropic')) {
    try {
      return { proveedor: org.iaProveedor, clave: descifrar(org.iaClaveEnc), propia: true };
    } catch (err) {
      logError('ia-clave: no se pudo descifrar la clave de la empresa', organizationId, err);
    }
  }
  return env.asistenteWa.proveedor ? { proveedor: env.asistenteWa.proveedor, clave: null, propia: false } : null;
}

/** Lo que se muestra en Ajustes. */
export async function estadoClaveIa(organizationId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { iaProveedor: true, iaClaveEnc: true },
  });
  let propia: { proveedor: string; ultimos4: string } | null = null;
  if (org?.iaClaveEnc && org.iaProveedor) {
    try {
      propia = { proveedor: org.iaProveedor, ultimos4: descifrar(org.iaClaveEnc).slice(-4) };
    } catch {
      propia = { proveedor: org.iaProveedor, ultimos4: '????' };
    }
  }
  return { propia, servidor: env.asistenteWa.proveedor || null };
}

/**
 * Prueba la clave con una llamada que no cuesta (listar modelos). Devuelve el error para
 * mostrarlo, o null si sirve. Sin saldo la lista de modelos igual responde: eso se ve al
 * primer mensaje (queda en la nota del lead).
 */
export async function probarClaveIa(proveedor: ProveedorIa, clave: string): Promise<string | null> {
  try {
    if (proveedor === 'openai') await new OpenAI({ apiKey: clave }).models.list();
    else await new Anthropic({ apiKey: clave }).models.list({ limit: 1 });
    return null;
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 401 || status === 403) return 'La clave no es válida o no tiene permiso. Revísala y vuelve a pegarla.';
    return `No se pudo comprobar la clave (${status ?? 'sin conexión'}). Intenta de nuevo en un momento.`;
  }
}

export async function guardarClaveIa(organizationId: string, proveedor: ProveedorIa | null, clave: string | null) {
  await prisma.organization.update({
    where: { id: organizationId },
    data: proveedor && clave ? { iaProveedor: proveedor, iaClaveEnc: cifrar(clave) } : { iaProveedor: null, iaClaveEnc: null },
  });
}
