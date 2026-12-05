/**
 * Consumo de IA por empresa y mes (GET /uso-ia). Solo para la cuenta de Lucuma: la clave de
 * Anthropic es de Lucuma y este dato sirve para cobrarle a cada cliente. Costo estimado con
 * tarifa de lista; la factura real está en la consola de Anthropic.
 */
import { useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { CuentaLucumaContext } from '../lib/permisos.js';

interface Fila {
  organizacion: string;
  slug: string | null;
  mes: string;
  funcion: string;
  llamadas: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  costoUsd: number;
}

const FUNCION: Record<string, string> = { asistente_wa: 'Asistente WhatsApp', nota_voz: 'Notas de voz' };
const usd = (n: number) => `US$ ${n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const miles = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} M` : n >= 1000 ? `${Math.round(n / 1000)} mil` : String(n));

export default function ConsumoIa() {
  const cuentaLucuma = useContext(CuentaLucumaContext);
  const q = useQuery({
    queryKey: ['uso-ia'],
    enabled: cuentaLucuma,
    queryFn: () => api.get<{ todas: boolean; filas: Fila[] }>('/uso-ia'),
  });
  if (!cuentaLucuma) return null;

  const filas = q.data?.filas ?? [];
  const porMes = new Map<string, number>();
  for (const f of filas) porMes.set(f.mes, (porMes.get(f.mes) ?? 0) + f.costoUsd);

  return (
    <div className="card">
      <strong>Consumo de IA {q.data?.todas ? '(todas las empresas)' : ''}</strong>
      <p className="meta" style={{ marginTop: 6 }}>
        Solo lo ve la cuenta de Lucuma. Costo estimado con tarifa de lista de Anthropic; la factura
        real está en console.anthropic.com. Últimos 6 meses, hora de Lima.
      </p>
      {q.isLoading && <p className="meta">Cargando…</p>}
      {q.isError && <p className="error">{(q.error as Error).message}</p>}
      {q.data && filas.length === 0 && <p className="meta">Todavía no hay consumo registrado.</p>}
      {filas.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, marginTop: 8 }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th>Mes</th>
                {q.data?.todas && <th>Empresa</th>}
                <th>Función</th>
                <th style={{ textAlign: 'right' }}>Llamadas</th>
                <th style={{ textAlign: 'right' }}>Tokens entrada</th>
                <th style={{ textAlign: 'right' }}>De caché</th>
                <th style={{ textAlign: 'right' }}>Tokens salida</th>
                <th style={{ textAlign: 'right' }}>Costo</th>
              </tr>
            </thead>
            <tbody>
              {filas.map((f) => (
                <tr key={`${f.mes}-${f.slug}-${f.funcion}`} style={{ borderTop: '1px solid var(--borde, #e5e7eb)' }}>
                  <td>{f.mes}</td>
                  {q.data?.todas && <td>{f.organizacion}</td>}
                  <td>{FUNCION[f.funcion] ?? f.funcion}</td>
                  <td style={{ textAlign: 'right' }}>{f.llamadas}</td>
                  <td style={{ textAlign: 'right' }}>{miles(f.inputTokens)}</td>
                  <td style={{ textAlign: 'right' }}>{miles(f.cacheRead)}</td>
                  <td style={{ textAlign: 'right' }}>{miles(f.outputTokens)}</td>
                  <td style={{ textAlign: 'right' }}>{usd(f.costoUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="meta" style={{ marginTop: 8 }}>
            Total por mes: {[...porMes.entries()].map(([m, c]) => `${m} ${usd(c)}`).join(' · ')}
          </p>
        </div>
      )}
    </div>
  );
}
