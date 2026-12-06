/**
 * Consumo de IA (Anthropic u OpenAI) por empresa.
 *
 * La IA del CRM (asistente de WhatsApp, notas de voz) corre con UNA clave de Lucuma para
 * todas las organizaciones: el costo lo paga Lucuma y se le cobra a cada cliente. Por eso se
 * guarda una fila por llamada con tokens y costo estimado en USD. Solo lo ve la cuenta de
 * Lucuma (routes/admin.ts → GET /uso-ia).
 *
 * El costo es estimado con la tarifa de lista; la factura real está en la consola de
 * Anthropic. Si un modelo no está en la tabla se usa la tarifa de Opus 5.5 (la más alta de
 * las que se usan aquí), para no subestimar.
 */
import { prisma } from '../db.js';
import { logError } from './log.js';

/** USD por millón de tokens: entrada, salida, lectura de caché. La escritura de caché es 1,25× la entrada. */
const PRECIOS: Record<string, { entrada: number; salida: number; cacheLectura: number }> = {
  'claude-opus-5-5': { entrada: 4, salida: 20, cacheLectura: 0.2 },
  'claude-opus-5': { entrada: 5, salida: 25, cacheLectura: 0.5 },
  'claude-sonnet-5-5': { entrada: 2, salida: 10, cacheLectura: 0.1 },
  'claude-sonnet-5': { entrada: 2, salida: 10, cacheLectura: 0.2 },
  'claude-haiku-5-5': { entrada: 0.1, salida: 0.5, cacheLectura: 0.01 },
  'claude-opus-4-8': { entrada: 5, salida: 25, cacheLectura: 0.5 },
  // OpenAI (asistente con WA_BOT_PROVEEDOR=openai). Devuelve el modelo con fecha
  // (gpt-4.1-mini-2025-04-14): se busca por prefijo, el más largo.
  'gpt-4.1-mini': { entrada: 0.4, salida: 1.6, cacheLectura: 0.1 },
  'gpt-4.1-nano': { entrada: 0.1, salida: 0.4, cacheLectura: 0.025 },
  'gpt-4.1': { entrada: 2, salida: 8, cacheLectura: 0.5 },
  'gpt-4o-mini': { entrada: 0.15, salida: 0.6, cacheLectura: 0.075 },
  'gpt-4o': { entrada: 2.5, salida: 10, cacheLectura: 1.25 },
  'gpt-5-mini': { entrada: 0.25, salida: 2, cacheLectura: 0.025 },
  'gpt-5': { entrada: 1.25, salida: 10, cacheLectura: 0.125 },
};

function precioDe(modelo: string) {
  if (PRECIOS[modelo]) return PRECIOS[modelo]!;
  const clave = Object.keys(PRECIOS)
    .filter((k) => modelo.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return clave ? PRECIOS[clave]! : PRECIO_DEFECTO;
}
const PRECIO_DEFECTO = PRECIOS['claude-opus-5-5']!;

export type FuncionIa = 'asistente_wa' | 'nota_voz';

interface Uso {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costoUsd(modelo: string, u: Uso): number {
  const p = precioDe(modelo);
  const m = 1_000_000;
  return (
    ((u.input_tokens ?? 0) * p.entrada +
      (u.output_tokens ?? 0) * p.salida +
      (u.cache_read_input_tokens ?? 0) * p.cacheLectura +
      (u.cache_creation_input_tokens ?? 0) * p.entrada * 1.25) /
    m
  );
}

/** Nunca lanza: medir no puede romper la respuesta al cliente. */
export async function registrarUsoIa(
  organizationId: string,
  funcion: FuncionIa,
  res: { model?: string; usage?: Uso | null },
  clavePropia = false
) {
  if (!res.usage) return;
  const modelo = res.model ?? 'desconocido';
  try {
    await prisma.usoIa.create({
      data: {
        organizationId,
        funcion,
        modelo: modelo.slice(0, 60),
        inputTokens: res.usage.input_tokens ?? 0,
        outputTokens: res.usage.output_tokens ?? 0,
        cacheRead: res.usage.cache_read_input_tokens ?? 0,
        cacheWrite: res.usage.cache_creation_input_tokens ?? 0,
        costoUsd: costoUsd(modelo, res.usage).toFixed(6),
        clavePropia,
      },
    });
  } catch (err) {
    logError('uso-ia: no se pudo registrar', organizationId, err);
  }
}
