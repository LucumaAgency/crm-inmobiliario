/**
 * Resolución del cliente (organización) a partir del subdominio.
 *
 * Modelo: una sola instalación sirve a todos los clientes, cada uno en su subdominio
 * (`bastion.crmlucuma.com`). El multi-tenant de los datos ya existía —`organizationId`
 * está en todas las tablas desde la primera migración—; lo que faltaba era la identidad
 * por URL.
 *
 * Por qué subdominio y no ruta (`/bastion`): cada subdominio es un **origen distinto**
 * para el navegador, así que las cookies y el almacenamiento local de un cliente son
 * inalcanzables desde el de otro. Con rutas, todos los clientes compartirían origen y el
 * aislamiento dependería por completo de que el código nunca se equivoque. Para datos
 * personales bajo Ley 29733, esa diferencia no se negocia.
 *
 * Si `CRM_BASE_DOMAIN` no está definido, la aplicación funciona en **modo de un solo
 * cliente**, exactamente como antes: es lo que mantiene vivo el despliegue actual sin
 * tocar nada.
 */
import type { FastifyRequest } from 'fastify';
import { prisma } from '../db.js';
import { env } from '../env.js';

export interface Tenant {
  id: string;
  name: string;
  slug: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Organización deducida del subdominio. `null` en modo de un solo cliente. */
    tenant?: Tenant | null;
  }
}

const TTL_MS = 60_000;
const cache = new Map<string, { valor: Tenant | null; expira: number }>();

/** Deja el host sin puerto y en minúsculas. */
function limpiarHost(host: string | undefined): string {
  return (host ?? '').split(':')[0].trim().toLowerCase();
}

/**
 * Host con el que el usuario llegó.
 *
 * En Plesk no se pueden tener dos aplicaciones Node sobre la misma carpeta, así que los
 * subdominios de cada cliente (`bastion.`, `lucuma.`) son solo vhosts de nginx que
 * reenvían a la app de `crm.` con `X-Forwarded-Host`. Ese encabezado manda sobre `Host`
 * cuando existe. Un cliente que lo falsifique contra `crm.` solo consigue acotar en qué
 * organización se intenta su login: sigue necesitando la contraseña de esa organización.
 */
export function hostDePeticion(req: FastifyRequest): string {
  const reenviado = req.headers['x-forwarded-host'];
  const primero = Array.isArray(reenviado) ? reenviado[0] : reenviado;
  return limpiarHost((primero ?? '').split(',')[0] || req.headers.host);
}

/**
 * Etiqueta del subdominio, o null si el host no cuelga del dominio base.
 *
 * `bastion.crmlucuma.com` → `bastion`
 * `crmlucuma.com`         → null (es la raíz, no un cliente)
 * `www.crmlucuma.com`     → null
 * `a.b.crmlucuma.com`     → null (no se admiten niveles extra)
 */
export function slugDesdeHost(host: string | undefined, base: string): string | null {
  const h = limpiarHost(host);
  const b = base.trim().toLowerCase().replace(/^\./, '');
  if (!h || !b) return null;
  if (h === b || h === `www.${b}`) return null;
  if (!h.endsWith(`.${b}`)) return null;

  const etiqueta = h.slice(0, -(b.length + 1));
  if (!etiqueta || etiqueta.includes('.')) return null;
  if (etiqueta === 'www') return null;
  return etiqueta;
}

/** Busca la organización del subdominio, con caché corta. */
export async function resolverTenant(host: string | undefined): Promise<Tenant | null> {
  if (!env.baseDomain) return null;

  const slug = slugDesdeHost(host, env.baseDomain);
  if (!slug) return null;

  const ahora = Date.now();
  const enCache = cache.get(slug);
  if (enCache && enCache.expira > ahora) return enCache.valor;

  const org = await prisma.organization.findUnique({
    where: { slug },
    select: { id: true, name: true, slug: true },
  });

  cache.set(slug, { valor: org, expira: ahora + TTL_MS });
  return org;
}

/** Olvida la caché de un slug. Para cuando se crea o renombra una organización. */
export function olvidarTenant(slug?: string) {
  if (slug) cache.delete(slug);
  else cache.clear();
}

/**
 * ¿Es el dominio raíz de la instalación (`crm.`) u otro host que no es de ninguna empresa?
 *
 * Desde 2026-12-05 ahí no se inicia sesión: antes entraba a la primera empresa donde
 * coincidía la contraseña y la cuenta de Lucuma terminaba viendo el CRM de Bastión desde
 * `crm.`. Esa raíz queda solo para webhooks de Meta, cron, /media y la página puente del alta
 * de WhatsApp (que usa un pase, no la sesión). Sin `CRM_BASE_DOMAIN` (un solo cliente o
 * desarrollo local) no aplica.
 */
export function enRaiz(req: FastifyRequest): boolean {
  return Boolean(env.baseDomain) && !req.tenant;
}

/**
 * ¿La sesión pertenece al cliente de este subdominio?
 *
 * Es lo que impide que la cookie emitida en `bastion.` sirva en `proba.` si alguien la
 * copia a mano. Sin dominio base configurado (un solo cliente) siempre es válida.
 */
export function sesionCoincide(req: FastifyRequest, organizationId: string): boolean {
  if (enRaiz(req)) return false;
  if (!req.tenant) return true;
  return req.tenant.id === organizationId;
}

/**
 * URL base a la que debe volver el usuario, según desde dónde pidió.
 *
 * En modo de un solo cliente es `APP_URL`. Con varios, se reconstruye desde el host de la
 * petición: un enlace de acceso pedido en `bastion.` tiene que volver a `bastion.`, nunca
 * a la raíz ni al subdominio de otro cliente.
 */
export function baseUrlDePeticion(req: FastifyRequest): string {
  if (!env.baseDomain || !req.tenant) return env.appUrl.replace(/\/$/, '');
  const host = hostDePeticion(req);
  const protocolo = req.protocol === 'http' && env.isProd ? 'https' : req.protocol;
  return `${protocolo}://${host}`;
}

/** URL del CRM de una organización, para los correos que envía el worker. */
export function urlDeOrganizacion(slug: string | null | undefined): string {
  if (!env.baseDomain || !slug) return env.appUrl.replace(/\/$/, '');
  return `https://${slug}.${env.baseDomain}`;
}
