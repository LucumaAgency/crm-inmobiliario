/**
 * Conversación de WhatsApp dentro de la ficha del lead.
 *
 * Va aquí y no en una bandeja aparte porque el asesor contesta mirando el proyecto, la
 * unidad y el historial. Lo que la pantalla tiene que dejar claro antes que nada es si la
 * ventana de 24 horas sigue abierta: define si puede escribir lo que quiera o solo una
 * plantilla, y lo segundo se paga.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { ding } from '../lib/sonido.js';

interface Mensaje {
  id: string;
  direction: 'entrante' | 'saliente';
  type: string;
  body: string | null;
  media: { id?: string; mime?: string; path?: string; error?: string; filename?: string; lat?: number; lng?: number; animated?: boolean } | null;
  templateName: string | null;
  status: 'pendiente' | 'enviado' | 'entregado' | 'leido' | 'fallido';
  error: string | null;
  createdAt: string;
  sentAt: string | null;
  /** telefono = el asesor lo escribió en la app (coexistencia); historial = importado al conectar. */
  via?: string | null;
  porBot?: boolean;
}

interface Respuesta {
  conversacion: {
    id: string;
    waId: string;
    windowExpiresAt: string | null;
    waNumber: { displayNumber: string; active: boolean };
    messages: Mensaje[];
    botPausado?: boolean;
    botMotivo?: string | null;
  } | null;
  ventanaAbierta: boolean;
  /** El asistente automático está prendido en la organización. */
  asistente?: boolean;
}

interface Plantilla {
  name: string;
  status?: string;
  language?: string;
}

const ACUSE: Record<Mensaje['status'], string> = {
  pendiente: 'enviando…',
  enviado: '✓',
  entregado: '✓✓',
  leido: '✓✓ leído',
  fallido: 'no se envió',
};

export default function ChatWhatsApp({ leadId }: { leadId: string }) {
  const qc = useQueryClient();
  const [texto, setTexto] = useState('');
  const [plantilla, setPlantilla] = useState('');
  const [variables, setVariables] = useState('');
  const finRef = useRef<HTMLDivElement>(null);

  const chat = useQuery({
    queryKey: ['wa', leadId],
    queryFn: () => api.get<Respuesta>(`/leads/${leadId}/whatsapp`),
    // El mensaje del cliente llega por webhook, no por esta pestaña: sin refresco, el
    // asesor cree que nadie le contestó.
    refetchInterval: 4_000,
    refetchIntervalInBackground: false,
  });

  // Con la ficha abierta el mensaje se marca leído al cargarlo y el total global no sube,
  // así que el ding sale de aquí: suena en cuanto este sondeo trae un entrante nuevo.
  const entrantesRef = useRef<number | null>(null);
  useEffect(() => {
    const msgs = chat.data?.conversacion?.messages;
    if (!msgs) return;
    const entrantes = msgs.filter((m) => m.direction === 'entrante').length;
    if (entrantesRef.current !== null && entrantes > entrantesRef.current) {
      ding();
      void qc.invalidateQueries({ queryKey: ['wa-no-leidos'] });
    }
    entrantesRef.current = entrantes;
  }, [chat.data, qc]);

  const plantillas = useQuery({
    queryKey: ['wa-templates'],
    queryFn: () => api.get<{ ok: boolean; templates?: Plantilla[]; error?: string }>('/whatsapp/templates'),
    enabled: chat.data?.conversacion != null && !chat.data.ventanaAbierta,
    staleTime: 5 * 60 * 1000,
  });

  const archivoRef = useRef<HTMLInputElement>(null);
  const [errorAdjunto, setErrorAdjunto] = useState<string | null>(null);

  /**
   * Adjuntar un archivo. El texto escrito en el cuadro viaja como pie (caption) del
   * archivo, así el asesor no manda dos mensajes para una sola idea.
   */
  const adjuntar = useMutation({
    mutationFn: async (archivo: File) => {
      const fd = new FormData();
      // Los campos van ANTES del archivo: el servidor solo ve los que llegan antes.
      fd.append('caption', texto.trim());
      fd.append('archivo', archivo, archivo.name);
      const res = await fetch(`/api/v1/leads/${leadId}/whatsapp/adjunto`, { method: 'POST', body: fd, credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `Error ${res.status}`);
    },
    onSuccess: () => {
      setTexto(''); setErrorAdjunto(null);
      qc.invalidateQueries({ queryKey: ['wa', leadId] });
      qc.invalidateQueries({ queryKey: ['lead', leadId] });
    },
    onError: (e: Error) => setErrorAdjunto(e.message),
  });

  const enviar = useMutation({
    mutationFn: (cuerpo: Record<string, unknown>) => api.post(`/leads/${leadId}/whatsapp`, cuerpo),
    onSuccess: () => {
      setTexto(''); setVariables('');
      qc.invalidateQueries({ queryKey: ['wa', leadId] });
      qc.invalidateQueries({ queryKey: ['lead', leadId] });
    },
  });

  const asistente = useMutation({
    mutationFn: (activo: boolean) => api.post(`/leads/${leadId}/whatsapp/asistente`, { activo }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['wa', leadId] });
      qc.invalidateQueries({ queryKey: ['lead', leadId] });
    },
  });

  const mensajes = chat.data?.conversacion?.messages ?? [];
  useEffect(() => {
    finRef.current?.scrollIntoView({ block: 'nearest' });
  }, [mensajes.length]);

  if (chat.isLoading) return null;

  if (!chat.data?.conversacion) {
    return (
      <div className="card">
        <strong>WhatsApp</strong>
        <p className="meta" style={{ marginTop: 6 }}>
          Todavía no hay conversación con este contacto. WhatsApp no permite escribir
          primero: la conversación la abre el cliente, desde un anuncio o desde el número
          publicado.
        </p>
      </div>
    );
  }

  const { conversacion, ventanaAbierta } = chat.data;
  const vence = conversacion.windowExpiresAt ? new Date(conversacion.windowExpiresAt) : null;
  const horas = vence ? Math.max(0, Math.round((vence.getTime() - Date.now()) / 3600_000)) : 0;

  const aprobadas = (plantillas.data?.templates ?? []).filter((p) => p.status === 'APPROVED');
  const elegida = aprobadas.find((p) => p.name === plantilla);

  return (
    <div className="card">
      <div className="fila">
        <strong>WhatsApp</strong>
        <span className={ventanaAbierta ? 'chip' : 'chip chip-alerta'}>
          {ventanaAbierta ? `ventana abierta · ${horas} h` : 'ventana cerrada'}
        </span>
      </div>
      <p className="meta" style={{ marginTop: 4 }}>
        Desde {conversacion.waNumber.displayNumber}
        {!conversacion.waNumber.active && ' · número pausado'}
      </p>

      {chat.data.asistente && (
        <div className="fila" style={{ marginTop: 8, gap: 8, flexWrap: 'wrap' }}>
          <span className={conversacion.botPausado ? 'chip chip-gris' : 'chip chip-verde'}>
            {conversacion.botPausado ? 'Asistente pausado' : 'Asistente contestando'}
          </span>
          {conversacion.botPausado && conversacion.botMotivo && (
            <span className="meta">{conversacion.botMotivo}</span>
          )}
          <button
            type="button"
            className="btn btn-sec"
            disabled={asistente.isPending}
            onClick={() => asistente.mutate(!!conversacion.botPausado)}
            title={conversacion.botPausado
              ? 'El asistente vuelve a contestar los próximos mensajes del cliente.'
              : 'El asistente deja de contestar en esta conversación. Escribir a mano también lo pausa.'}
          >
            {conversacion.botPausado ? 'Reactivar asistente' : 'Pausar asistente'}
          </button>
        </div>
      )}
      {asistente.isError && <p className="error">{(asistente.error as Error).message}</p>}

      <div className="chat">
        {mensajes.map((m) => (
          <div key={m.id} className={m.direction === 'entrante' ? 'burbuja entra' : 'burbuja sale'}>
            <Contenido m={m} />
            <div className="meta acuse">
              {new Date(m.sentAt ?? m.createdAt).toLocaleString('es-PE', {
                day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
              })}
              {m.porBot && ' · asistente'}
              {m.direction === 'saliente' && ` · ${ACUSE[m.status]}`}
              {m.via === 'telefono' && ' · desde el celular'}
              {m.via === 'historial' && ' · historial'}
            </div>
            {m.error && <div className="error">{m.error}</div>}
          </div>
        ))}
        <div ref={finRef} />
      </div>

      {ventanaAbierta ? (
        <form
          onSubmit={(e) => { e.preventDefault(); if (texto.trim()) enviar.mutate({ text: texto.trim() }); }}
        >
          <label htmlFor="wa-texto">Responder</label>
          <textarea
            id="wa-texto"
            rows={3}
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            placeholder="Escribe tu respuesta"
          />
          <input
            ref={archivoRef}
            type="file"
            accept="image/jpeg,image/png,video/mp4,application/pdf,.doc,.docx,.xls,.xlsx,.pptx"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) adjuntar.mutate(f);
            }}
          />
          <div className="acciones">
            <button type="submit" className="btn" disabled={!texto.trim() || enviar.isPending || adjuntar.isPending}>
              {enviar.isPending ? 'Enviando…' : 'Enviar'}
            </button>
            <button
              type="button"
              className="btn btn-sec"
              disabled={adjuntar.isPending || enviar.isPending}
              onClick={() => archivoRef.current?.click()}
              title="Imagen, video, PDF u Office, hasta 8 MB. El texto escrito va como pie del archivo."
            >
              {adjuntar.isPending ? 'Subiendo…' : '📎 Adjuntar archivo'}
            </button>
          </div>
          {errorAdjunto && <p className="error">{errorAdjunto}</p>}
        </form>
      ) : (
        <div style={{ borderTop: '1px solid var(--borde)', paddingTop: 12, marginTop: 12 }}>
          <p className="meta">
            Pasaron más de 24 horas desde el último mensaje del cliente. WhatsApp solo deja
            escribir con una plantilla aprobada, y esa sí se cobra. Al responder el cliente,
            la ventana se reabre.
          </p>
          {plantillas.data && plantillas.data.ok === false && (
            <p className="error">No se pudieron traer las plantillas: {plantillas.data.error}</p>
          )}
          <label htmlFor="wa-plantilla">Plantilla</label>
          <select id="wa-plantilla" value={plantilla} onChange={(e) => setPlantilla(e.target.value)}>
            <option value="">Elegir una plantilla</option>
            {aprobadas.map((p) => (
              <option key={p.name} value={p.name}>{p.name}</option>
            ))}
          </select>
          {aprobadas.length === 0 && plantillas.data?.ok && (
            <p className="meta">Esta cuenta todavía no tiene plantillas aprobadas por Meta.</p>
          )}
          <label htmlFor="wa-vars">Variables (separadas por coma, en orden)</label>
          <input
            id="wa-vars"
            value={variables}
            onChange={(e) => setVariables(e.target.value)}
            placeholder="Jorge, Edificio Aurora"
          />
          <div className="acciones">
            <button
              type="button"
              className="btn"
              disabled={!plantilla || enviar.isPending}
              onClick={() =>
                enviar.mutate({
                  templateName: plantilla,
                  language: elegida?.language ?? 'es',
                  variables: variables.split(',').map((v) => v.trim()).filter(Boolean),
                })
              }
            >
              {enviar.isPending ? 'Enviando…' : 'Enviar plantilla'}
            </button>
          </div>
        </div>
      )}
      {enviar.isError && <p className="error">{(enviar.error as Error).message}</p>}
    </div>
  );
}


const TIPO_ES: Record<string, string> = {
  image: 'imagen', audio: 'audio', video: 'video', document: 'documento', sticker: 'sticker',
  location: 'ubicación', unsupported: 'contenido', template: 'plantilla', text: 'texto',
};

/**
 * Cuerpo de una burbuja según el tipo.
 *
 * Los archivos se descargan de Meta en segundo plano al llegar el mensaje; hasta que estén,
 * o si no se pudieron bajar, se muestra el aviso de siempre. Los audios de WhatsApp vienen
 * en ogg/opus, que Chrome y Firefox reproducen; Safari en iPhone no, y ahí queda el enlace.
 */
function Contenido({ m }: { m: Mensaje }) {
  const url = m.media?.path ? `/api/v1/leads/whatsapp/media/${m.id}` : null;
  const pendiente = m.media?.id && !m.media.path && !m.media.error;
  const texto = m.body ? <span>{m.body}</span> : null;

  if (m.type === 'location' && m.media?.lat != null && m.media?.lng != null) {
    return (
      <span>
        <a href={`https://www.google.com/maps?q=${m.media.lat},${m.media.lng}`} target="_blank" rel="noreferrer">
          📍 {m.body ?? 'Ubicación'}
        </a>
      </span>
    );
  }
  if (!url) {
    if (m.type === 'text' || m.type === 'template' || m.type === 'button' || m.type === 'interactive') {
      return texto ?? <span className="meta">[{TIPO_ES[m.type] ?? m.type}]</span>;
    }
    if (m.type === 'document' && m.direction === 'saliente') return texto ?? <span className="meta">[documento]</span>;
    // Lo que WhatsApp no entrega a la API: el texto ya explica qué fue.
    if (m.type === 'unsupported' && texto) return <span className="meta">{texto}</span>;
    return (
      <span>
        {texto}
        <span className="meta" style={{ display: 'block' }}>
          [{TIPO_ES[m.type] ?? m.type}] {pendiente ? 'descargando…' : m.media?.error ? 'no se pudo descargar; se ve en el teléfono' : 'se ve en el teléfono'}
        </span>
      </span>
    );
  }
  switch (m.type) {
    case 'image':
      return (
        <span>
          <a href={url} target="_blank" rel="noreferrer"><img className="wa-imagen" src={url} alt={m.body ?? 'Imagen'} loading="lazy" /></a>
          {texto && <span style={{ display: 'block', marginTop: 4 }}>{texto}</span>}
        </span>
      );
    case 'sticker':
      return <img className="wa-sticker" src={url} alt="Sticker" loading="lazy" />;
    case 'audio':
      return (
        <span style={{ display: 'block' }}>
          <audio className="wa-audio" controls preload="metadata" src={url} />
          <a className="meta" href={url} target="_blank" rel="noreferrer" style={{ display: 'block' }}>abrir audio</a>
        </span>
      );
    case 'video':
      return (
        <span>
          <video className="wa-video" controls preload="metadata" src={url} />
          {texto && <span style={{ display: 'block', marginTop: 4 }}>{texto}</span>}
        </span>
      );
    default:
      return (
        <span>
          <a href={url} target="_blank" rel="noreferrer">📎 {m.media?.filename ?? m.body ?? 'Documento'}</a>
          {m.body && m.media?.filename && m.body !== m.media.filename && <span style={{ display: 'block' }}>{m.body}</span>}
        </span>
      );
  }
}
