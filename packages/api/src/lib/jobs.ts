import { prisma } from '../db.js';

export type JobType =
  | 'email.send'
  | 'webhook.deliver'
  | 'sla.check'
  | 'meta.lead.fetch'
  | 'wa.send'
  | 'wa.auto'
  | 'wa.media.fetch'
  | 'wa.coex.sync'
  | 'voz.procesar'
  | 'wa.bot.responder'
  | 'conversion.push'
  | 'retention.purge';

/**
 * Encola un trabajo.
 *
 * Lo procesa la tarea programada (`bin/worker.sh`). Además, si el trabajo ya está
 * vencido, se pide un procesado **en línea** sin esperarlo: así el aviso al asesor sale
 * en segundos en vez de esperar al siguiente minuto, y sigue saliendo en servidores
 * donde no se puede configurar un cron por minuto. Ver `services/cola.ts`.
 *
 * Los trabajos con espera (una alerta de SLA a los 15 minutos) no disparan nada: para
 * esos hace falta que alguien despierte la aplicación entonces, y de eso solo puede
 * encargarse la tarea programada.
 */
export async function enqueue(type: JobType, payload: unknown, runAt = new Date()) {
  const job = await prisma.job.create({
    data: { type, payload: payload as never, runAt },
  });
  if (runAt.getTime() <= Date.now()) {
    const { dispararCola } = await import('../services/cola.js');
    dispararCola();
  }
  return job;
}

/** Backoff exponencial: 1m, 5m, 15m, 1h, 6h, 24h. */
export function backoffMinutes(attempt: number): number {
  const table = [1, 5, 15, 60, 360, 1440];
  return table[Math.min(attempt, table.length - 1)];
}
