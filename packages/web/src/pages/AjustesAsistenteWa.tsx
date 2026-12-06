import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';

interface Ajustes {
  asistenteWa: { activo: boolean; instrucciones: string };
  servidor: { openai: boolean; claude: boolean; asistente?: 'openai' | 'anthropic' | '' };
}

interface EstadoClave {
  propia: { proveedor: string; ultimos4: string } | null;
  servidor: 'openai' | 'anthropic' | null;
}

const NOMBRE_IA: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic (Claude)' };

/**
 * Clave de IA propia de la empresa (PUT/DELETE /asistente/ia). Sin ella el asistente usa la
 * de Lucuma. La clave no vuelve nunca: solo los últimos 4 caracteres.
 */
function ClaveIa({ estado }: { estado: EstadoClave }) {
  const qc = useQueryClient();
  const [proveedor, setProveedor] = useState<'openai' | 'anthropic'>('openai');
  const [clave, setClave] = useState('');
  const [editando, setEditando] = useState(false);
  const refrescar = () => qc.invalidateQueries({ queryKey: ['asistente-ia'] });
  const guardar = useMutation({
    mutationFn: () => api.put<EstadoClave>('/asistente/ia', { proveedor, clave: clave.trim() }),
    onSuccess: () => { setClave(''); setEditando(false); refrescar(); },
  });
  const quitar = useMutation({ mutationFn: () => api.del<EstadoClave>('/asistente/ia'), onSuccess: refrescar });

  return (
    <div className="card" style={{ background: 'var(--superficie-2)', marginTop: 12 }}>
      <strong>Clave de IA</strong>
      {estado.propia ? (
        <p className="meta" style={{ marginTop: 4 }}>
          El asistente usa la clave de {NOMBRE_IA[estado.propia.proveedor] ?? estado.propia.proveedor} de tu
          empresa, terminada en <code className="codigo">…{estado.propia.ultimos4}</code>. El consumo se cobra a esa cuenta.
        </p>
      ) : (
        <p className="meta" style={{ marginTop: 4 }}>
          {estado.servidor
            ? 'Hoy el asistente usa la clave de IA de Lucuma. Si prefieres que use la cuenta de tu empresa, pega aquí tu clave.'
            : 'No hay una clave de IA configurada: pega la de tu empresa para que el asistente pueda contestar.'}
        </p>
      )}

      {(editando || !estado.propia) && (
        <form
          onSubmit={(e) => { e.preventDefault(); guardar.mutate(); }}
          style={{ marginTop: 8 }}
        >
          <div className="rejilla-2">
            <div>
              <label>Proveedor</label>
              <select value={proveedor} onChange={(e) => setProveedor(e.target.value as 'openai' | 'anthropic')}>
                <option value="openai">OpenAI (platform.openai.com)</option>
                <option value="anthropic">Anthropic (console.anthropic.com)</option>
              </select>
            </div>
            <div>
              <label>Clave de API</label>
              <input
                type="password"
                autoComplete="off"
                placeholder={proveedor === 'openai' ? 'sk-…' : 'sk-ant-…'}
                value={clave}
                onChange={(e) => setClave(e.target.value)}
              />
            </div>
          </div>
          <p className="meta" style={{ marginTop: 4 }}>
            Se guarda cifrada y no se vuelve a mostrar. La cuenta necesita saldo cargado: sin saldo, el asistente le pasa
            la conversación al asesor y lo anota en el lead.
          </p>
          {guardar.isError && <p className="error">{(guardar.error as Error).message}</p>}
          <div className="acciones">
            {estado.propia && (
              <button type="button" className="btn btn-sec" onClick={() => { setEditando(false); setClave(''); }}>Cancelar</button>
            )}
            <button type="submit" className="btn" disabled={clave.trim().length < 20 || guardar.isPending}>
              {guardar.isPending ? 'Comprobando…' : 'Guardar clave'}
            </button>
          </div>
        </form>
      )}

      {estado.propia && !editando && (
        <div className="acciones">
          <button type="button" className="btn btn-sec" onClick={() => setEditando(true)}>Cambiar clave</button>
          <button
            type="button"
            className="btn btn-sec"
            disabled={quitar.isPending}
            onClick={() => {
              if (confirm(estado.servidor ? '¿Quitar la clave? El asistente volverá a usar la de Lucuma.' : '¿Quitar la clave? El asistente dejará de contestar.')) quitar.mutate();
            }}
          >
            Quitar
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Asistente automático de WhatsApp: la IA contesta con el catálogo y estas instrucciones,
 * y pasa la conversación al asesor cuando hace falta una persona.
 */
export default function AjustesAsistenteWa() {
  const qc = useQueryClient();
  const ajustes = useQuery({ queryKey: ['ajustes'], queryFn: () => api.get<Ajustes>('/ajustes') });
  const clave = useQuery({ queryKey: ['asistente-ia'], queryFn: () => api.get<EstadoClave>('/asistente/ia') });
  const [instrucciones, setInstrucciones] = useState('');
  const a = ajustes.data;
  useEffect(() => {
    if (a) setInstrucciones(a.asistenteWa.instrucciones);
  }, [a?.asistenteWa.instrucciones]);

  const guardar = useMutation({
    mutationFn: (asistenteWa: Ajustes['asistenteWa']) => api.patch('/ajustes', { asistenteWa }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ajustes'] }),
  });

  if (!a) return null;
  const cambiado = instrucciones !== a.asistenteWa.instrucciones;
  // Con qué IA contesta de verdad: la clave de la empresa manda sobre la del servidor.
  const proveedorEfectivo = clave.data?.propia?.proveedor ?? clave.data?.servidor ?? a.servidor.asistente ?? '';

  return (
    <div className="card">
      <strong>Asistente automático</strong>
      <p className="meta" style={{ marginTop: 6 }}>
        La IA contesta a los clientes al instante con los proyectos, tipologías y unidades
        disponibles del CRM. Cuando el cliente quiere visitar, pide una cotización, negocia, reclama
        o pregunta algo que no está en los datos, le avisa que lo atenderá un asesor, deja de
        contestar y le manda un correo al asesor del lead. Si un asesor escribe a mano, el asistente
        también se retira de esa conversación.
      </p>

      <label className="interruptor">
        <input
          type="checkbox"
          checked={a.asistenteWa.activo}
          disabled={guardar.isPending}
          onChange={(e) => guardar.mutate({ activo: e.target.checked, instrucciones })}
        />
        <span>
          <strong>Contestar automáticamente</strong>
          <span className="meta" style={{ display: 'block', fontWeight: 400 }}>
            En todas las conversaciones dentro de la ventana de 24 horas. Se pausa por chat desde la ficha.
          </span>
        </span>
      </label>

      <label htmlFor="asistente-instr" style={{ marginTop: 12 }}>Lo que el asistente debe saber</label>
      <textarea
        id="asistente-instr"
        rows={8}
        maxLength={6000}
        value={instrucciones}
        onChange={(e) => setInstrucciones(e.target.value)}
        placeholder={'Horario de atención: lunes a sábado de 9 a 7.\nDirección de la oficina: ...\nPreguntas frecuentes: ...\nNo dar precios de los locales comerciales.'}
      />
      <div className="acciones">
        <button
          type="button"
          className="btn"
          disabled={!cambiado || guardar.isPending}
          onClick={() => guardar.mutate({ activo: a.asistenteWa.activo, instrucciones })}
        >
          {guardar.isPending ? 'Guardando…' : 'Guardar instrucciones'}
        </button>
      </div>

      {a.asistenteWa.activo && clave.data && !proveedorEfectivo && (
        <div className="card" style={{ background: 'var(--ambar-tinte)', borderColor: 'var(--ambar-borde)', marginTop: 12, marginBottom: 0 }}>
          <strong>Falta configurar el servidor</strong>
          <p className="meta" style={{ marginTop: 4, marginBottom: 0 }}>
            No hay una clave de IA: pega la de tu empresa abajo, en «Clave de IA», para que el asistente pueda contestar.
          </p>
        </div>
      )}
      {clave.data && <ClaveIa estado={clave.data} />}
      <p className="meta" style={{ marginTop: 10 }}>
        <strong>Ley 29733:</strong> los mensajes del cliente se envían a {proveedorEfectivo === 'anthropic' ? 'Anthropic' : 'OpenAI'} (EE. UU.) para generar la
        respuesta. Debe figurar en la política de privacidad.
      </p>
      {guardar.isError && <p className="error">{(guardar.error as Error).message}</p>}
    </div>
  );
}
