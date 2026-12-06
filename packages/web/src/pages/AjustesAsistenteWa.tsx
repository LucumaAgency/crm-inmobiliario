import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';

interface Ajustes {
  asistenteWa: { activo: boolean; instrucciones: string };
  servidor: { openai: boolean; claude: boolean; asistente?: 'openai' | 'anthropic' | '' };
}

/**
 * Asistente automático de WhatsApp: la IA contesta con el catálogo y estas instrucciones,
 * y pasa la conversación al asesor cuando hace falta una persona.
 */
export default function AjustesAsistenteWa() {
  const qc = useQueryClient();
  const ajustes = useQuery({ queryKey: ['ajustes'], queryFn: () => api.get<Ajustes>('/ajustes') });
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

      {a.asistenteWa.activo && !a.servidor.asistente && (
        <div className="card" style={{ background: 'var(--ambar-tinte)', borderColor: 'var(--ambar-borde)', marginTop: 12, marginBottom: 0 }}>
          <strong>Falta configurar el servidor</strong>
          <p className="meta" style={{ marginTop: 4, marginBottom: 0 }}>
            Sin <code className="codigo">OPENAI_API_KEY</code> ni <code className="codigo">ANTHROPIC_API_KEY</code> el asistente no contesta. Se agrega en las
            variables del CRM en Plesk y luego se reinicia la aplicación.
          </p>
        </div>
      )}
      <p className="meta" style={{ marginTop: 10 }}>
        <strong>Ley 29733:</strong> los mensajes del cliente se envían a {a.servidor.asistente === 'openai' ? 'OpenAI' : 'Anthropic'} (EE. UU.) para generar la
        respuesta. Debe figurar en la política de privacidad.
      </p>
      {guardar.isError && <p className="error">{(guardar.error as Error).message}</p>}
    </div>
  );
}
