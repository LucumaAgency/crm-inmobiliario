/**
 * Ajustes → WhatsApp → Mensaje automático a leads de formularios (services/wa-auto.ts).
 *
 * Cada regla dice: a los leads que entren por esta página / este formulario instantáneo de
 * Meta, mándales sola esta plantilla desde este número. Las variables {{1}}, {{2}}... del
 * cuerpo se rellenan con datos del lead ({nombre}, {proyecto}...) o con texto fijo.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { VARIABLES_WA_AUTO, type ReglaWaAuto } from '@lucuma-crm/shared';
import { api } from '../lib/api.js';

interface Componente { type: string; format?: string; text?: string }
interface Plantilla { name: string; status: string; language: string; category: string; components?: Componente[] }
interface Datos {
  reglas: ReglaWaAuto[];
  numeros: { id: string; displayNumber: string; wabaId: string; owner: { name: string } | null }[];
  paginas: { pageId: string; pageName: string }[];
  formularios: { pageId: string; formId: string; leads: number; ultimo: string | null }[];
}

const nuevaRegla = (): ReglaWaAuto => ({
  id: Math.random().toString(36).slice(2, 10),
  activo: false,
  pageId: null,
  formId: null,
  waNumberId: null,
  plantilla: '',
  idioma: 'es',
  variables: [],
  imagen: null,
  imagenUrl: null,
});

const EJEMPLO: Record<string, string> = {
  '{nombre_completo}': 'Ana Torres',
  '{nombre}': 'Ana',
  '{proyecto}': 'Residencial Olivar',
  '{asesor}': 'Carla',
  '{empresa}': 'tu empresa',
};

function vistaPrevia(cuerpo: string, variables: string[]) {
  return cuerpo.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const v = variables[Number(n) - 1] ?? '';
    return Object.entries(EJEMPLO).reduce((t, [k, x]) => t.replaceAll(k, x), v) || `{{${n}}}`;
  });
}

function Regla({
  regla, datos, plantillas, onCambio, onBorrar,
}: {
  regla: ReglaWaAuto;
  datos: Datos;
  plantillas: Plantilla[];
  onCambio: (r: ReglaWaAuto) => void;
  onBorrar: () => void;
}) {
  const [telefono, setTelefono] = useState('');
  const [estadoPrueba, setEstadoPrueba] = useState<string | null>(null);
  const set = (c: Partial<ReglaWaAuto>) => onCambio({ ...regla, ...c });
  const [subiendo, setSubiendo] = useState(false);
  const [errorImagen, setErrorImagen] = useState<string | null>(null);
  async function subirImagen(archivo: File) {
    setErrorImagen(null);
    if (archivo.size > 5 * 1024 * 1024) return setErrorImagen('WhatsApp acepta imágenes de hasta 5 MB.');
    setSubiendo(true);
    try {
      const datos = new FormData();
      datos.append('archivo', archivo);
      const res = await fetch('/api/v1/whatsapp/auto/imagen', { method: 'POST', credentials: 'same-origin', body: datos });
      const c = await res.json().catch(() => ({}));
      if (!res.ok) return setErrorImagen(c.error ?? `Error ${res.status}`);
      set({ imagen: c.ruta, imagenUrl: null });
    } finally {
      setSubiendo(false);
    }
  }

  const plantilla = plantillas.find((p) => p.name === regla.plantilla && p.language === regla.idioma)
    ?? plantillas.find((p) => p.name === regla.plantilla);
  const cuerpo = plantilla?.components?.find((c) => c.type === 'BODY')?.text ?? '';
  const cabecera = plantilla?.components?.find((c) => c.type === 'HEADER');
  const nVariables = new Set(cuerpo.match(/\{\{\d+\}\}/g) ?? []).size;
  const conNombres = /\{\{[a-z_]+\}\}/i.test(cuerpo);
  const pideImagen = cabecera?.format === 'IMAGE';
  const otraCabecera = cabecera && cabecera.format !== 'IMAGE' && cabecera.format !== 'TEXT';
  // Plantillas de mensaje en el Administrador de WhatsApp, de la cuenta del número elegido.
  const wabaId = (datos.numeros.find((n) => n.id === regla.waNumberId) ?? datos.numeros[0])?.wabaId;
  const urlPlantillas = wabaId ? `https://business.facebook.com/wa/manage/message-templates/?waba_id=${wabaId}` : null;
  const formularios = datos.formularios.filter((f) => !regla.pageId || f.pageId === regla.pageId);

  // Al cambiar de plantilla, una casilla por variable (las que ya había se conservan).
  useEffect(() => {
    if (!plantilla) return;
    if (regla.variables.length !== nVariables) {
      const base = ['{nombre}', '{proyecto}', '{asesor}'];
      set({ variables: Array.from({ length: nVariables }, (_, i) => regla.variables[i] ?? base[i] ?? '') });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plantilla?.name, nVariables]);

  const prueba = useMutation({
    mutationFn: () => api.post<{ ok: boolean; id: string }>('/whatsapp/auto/prueba', { regla, telefono }),
    onMutate: () => setEstadoPrueba('Enviando…'),
    onSuccess: async (r) => {
      // Meta acepta y a veces rechaza segundos después (imagen que no descarga, variable vacía).
      for (let i = 0; i < 8; i++) {
        await new Promise((ok) => setTimeout(ok, 1500));
        const m = await api.get<{ status: string; error: string | null }>(`/whatsapp/mensajes/${r.id}`).catch(() => null);
        if (!m) continue;
        if (m.status === 'fallido') return setEstadoPrueba(`Meta no lo envió: ${m.error ?? 'sin detalle'}`);
        if (m.status === 'entregado' || m.status === 'leido') return setEstadoPrueba('Entregado. Revisa el teléfono.');
        if (m.status === 'enviado') setEstadoPrueba('Enviado a Meta, esperando confirmación de entrega…');
      }
      setEstadoPrueba((e) => e ?? 'Enviado. Si no llega en un minuto, revisa el chat del contacto en el CRM.');
    },
    onError: (e) => setEstadoPrueba((e as Error).message),
  });

  const tieneImagen = Boolean(regla.imagen || regla.imagenUrl);
  const verImagen = regla.imagen ? `/media/${regla.imagen}` : regla.imagenUrl;
  const listo = Boolean(regla.plantilla) && (!pideImagen || tieneImagen) && !conNombres && !otraCabecera;

  return (
    <div className="card" style={{ background: 'var(--superficie-2)', marginTop: 10 }}>
      <div className="fila">
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', margin: 0 }}>
          <input
            type="checkbox"
            checked={regla.activo}
            disabled={!listo && !regla.activo}
            onChange={(e) => set({ activo: e.target.checked })}
          />
          <strong>{regla.activo ? 'Activa' : 'Apagada'}</strong>
        </label>
        <button className="btn btn-sec" style={{ padding: '5px 10px', fontSize: 12 }} onClick={onBorrar}>Quitar</button>
      </div>

      <div className="rejilla-2">
        <div>
          <label>Página de Facebook</label>
          <select value={regla.pageId ?? ''} onChange={(e) => set({ pageId: e.target.value || null, formId: null })}>
            <option value="">Todas las páginas conectadas</option>
            {datos.paginas.map((p) => <option key={p.pageId} value={p.pageId}>{p.pageName}</option>)}
          </select>
        </div>
        <div>
          <label>Formulario instantáneo</label>
          <select value={regla.formId ?? ''} onChange={(e) => set({ formId: e.target.value || null })}>
            <option value="">Todos los formularios</option>
            {formularios.map((f) => (
              <option key={f.formId} value={f.formId}>
                {f.formId} · {f.leads} {f.leads === 1 ? 'lead' : 'leads'}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label>Número que envía</label>
          <select value={regla.waNumberId ?? ''} onChange={(e) => set({ waNumberId: e.target.value || null })}>
            <option value="">El del asesor asignado (si no tiene, el primero)</option>
            {datos.numeros.map((n) => (
              <option key={n.id} value={n.id}>{n.displayNumber}{n.owner ? ` · ${n.owner.name}` : ''}</option>
            ))}
          </select>
        </div>
        <div>
          <label style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <span>Plantilla (solo aprobadas)</span>
            {urlPlantillas && (
              <a href={urlPlantillas} target="_blank" rel="noreferrer" style={{ fontWeight: 400 }}>
                Crear o ver plantillas en Meta ↗
              </a>
            )}
          </label>
          <select
            value={regla.plantilla ? `${regla.plantilla}|${regla.idioma}` : ''}
            onChange={(e) => {
              const [plantilla, idioma] = e.target.value.split('|');
              set({ plantilla: plantilla ?? '', idioma: idioma ?? 'es', activo: false });
            }}
          >
            <option value="">Elige una plantilla</option>
            {plantillas.map((p) => (
              <option key={`${p.name}|${p.language}`} value={`${p.name}|${p.language}`}>
                {p.name} ({p.language}{p.category === 'MARKETING' ? ', marketing' : p.category === 'UTILITY' ? ', utilidad' : ''})
              </option>
            ))}
          </select>
        </div>
      </div>

      {regla.plantilla && !plantilla && (
        <p className="error">La plantilla «{regla.plantilla}» ya no está aprobada en Meta. Elige otra.</p>
      )}
      {conNombres && (
        <p className="error">
          Esta plantilla usa variables con nombre ({'{{nombre}}'}). El CRM solo rellena variables
          numeradas ({'{{1}}'}, {'{{2}}'}…): créala así en Meta.
        </p>
      )}
      {otraCabecera && (
        <p className="error">La cabecera de esta plantilla es de tipo {cabecera?.format?.toLowerCase()}; por ahora solo se admite imagen o texto.</p>
      )}

      {pideImagen && (
        <>
          <label>Imagen de la cabecera</label>
          <div className="fila" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
            <label className="btn btn-sec" style={{ margin: 0, cursor: 'pointer' }}>
              {subiendo ? 'Subiendo…' : regla.imagen ? 'Cambiar imagen' : 'Subir imagen'}
              <input
                type="file"
                accept="image/jpeg,image/png"
                hidden
                disabled={subiendo}
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void subirImagen(f); }}
              />
            </label>
            {regla.imagen && (
              <button className="btn btn-sec" onClick={() => set({ imagen: null, activo: regla.imagenUrl ? regla.activo : false })}>
                Quitar
              </button>
            )}
            {errorImagen && <span className="error">{errorImagen}</span>}
          </div>
          {!regla.imagen && (
            <>
              <p className="meta" style={{ marginTop: 6 }}>o pega la dirección de una imagen ya publicada:</p>
              <input
                type="url"
                placeholder="https://tusitio.com/wp-content/uploads/proyecto.jpg"
                value={regla.imagenUrl ?? ''}
                onChange={(e) => set({ imagenUrl: e.target.value.trim() || null })}
              />
            </>
          )}
          <p className="meta" style={{ marginTop: 4 }}>
            JPG o PNG de hasta 5 MB. Meta la descarga del CRM en cada envío.
          </p>
        </>
      )}

      {nVariables > 0 && (
        <>
          <label>Variables del mensaje</label>
          {regla.variables.map((v, i) => (
            <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
              <code style={{ minWidth: 42 }}>{`{{${i + 1}}}`}</code>
              <input
                value={v}
                onChange={(e) => {
                  const variables = regla.variables.slice();
                  variables[i] = e.target.value;
                  set({ variables });
                }}
              />
            </div>
          ))}
          <p className="meta" style={{ marginTop: 4 }}>
            Usa {Object.entries(VARIABLES_WA_AUTO).map(([k, t], i) => (
              <span key={k}>{i ? ', ' : ''}<code>{k}</code> ({t.toLowerCase()})</span>
            ))} o escribe un texto fijo.
          </p>
        </>
      )}

      {cuerpo && (
        <div className="card" style={{ marginTop: 10, background: 'var(--superficie, #fff)' }}>
          <div className="meta">Así le llega a «Ana Torres»:</div>
          {pideImagen && verImagen && (
            <img src={verImagen} alt="" style={{ maxWidth: 240, borderRadius: 8, marginTop: 6, display: 'block' }} />
          )}
          <div style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{vistaPrevia(cuerpo, regla.variables)}</div>
        </div>
      )}

      {listo && (
        <div className="fila" style={{ marginTop: 10, gap: 8, flexWrap: 'wrap' }}>
          <input
            style={{ maxWidth: 200 }}
            placeholder="Tu celular, ej. 987654321"
            value={telefono}
            onChange={(e) => setTelefono(e.target.value)}
          />
          <button className="btn btn-sec" disabled={!telefono || prueba.isPending} onClick={() => prueba.mutate()}>
            Enviar prueba
          </button>
          {estadoPrueba && <span className="meta">{estadoPrueba}</span>}
        </div>
      )}
      {listo && (
        <p className="meta" style={{ marginTop: 4 }}>
          La prueba es un envío real: Meta la cobra a la cuenta de WhatsApp como cualquier otro
          ({plantilla?.category === 'UTILITY' ? 'utilidad, unos USD 0,03' : 'marketing, unos USD 0,07'} en Perú).
        </p>
      )}
      {!listo && regla.plantilla && !regla.activo && pideImagen && !tieneImagen && (
        <p className="meta">Falta la imagen de la cabecera para poder activarla.</p>
      )}
    </div>
  );
}

export default function WhatsAppAuto() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['wa-auto'], queryFn: () => api.get<Datos>('/whatsapp/auto') });
  const [reglas, setReglas] = useState<ReglaWaAuto[] | null>(null);
  useEffect(() => { if (q.data && reglas === null) setReglas(q.data.reglas); }, [q.data, reglas]);

  // Las plantillas viven en la cuenta de WhatsApp (WABA); con un número basta para listarlas.
  const primerNumero = q.data?.numeros[0]?.id;
  const tpl = useQuery({
    queryKey: ['wa-templates', primerNumero],
    enabled: Boolean(primerNumero),
    queryFn: () => api.get<{ ok: boolean; templates?: Plantilla[]; error?: string }>(`/whatsapp/numbers/${primerNumero}/templates`),
    staleTime: 60_000,
  });
  const aprobadas = useMemo(() => (tpl.data?.templates ?? []).filter((p) => p.status === 'APPROVED'), [tpl.data]);

  const guardar = useMutation({
    mutationFn: () => api.put<{ reglas: ReglaWaAuto[] }>('/whatsapp/auto', { reglas }),
    onSuccess: (r) => { setReglas(r.reglas); qc.invalidateQueries({ queryKey: ['wa-auto'] }); },
  });

  const cambiado = JSON.stringify(reglas) !== JSON.stringify(q.data?.reglas ?? []);
  const datos = q.data;

  return (
    <div className="card">
      <strong>Mensaje automático a leads de formularios de Meta</strong>
      <p className="meta" style={{ marginTop: 6 }}>
        Cuando entra un lead nuevo de un formulario instantáneo (Facebook o Instagram) con
        teléfono, el CRM le manda solo esta plantilla por WhatsApp y el chat queda en su ficha.
        Si la persona responde, el asesor sigue desde ahí. No se manda a duplicados, a leads
        marcados como spam ni a quien ya escribió por WhatsApp.
      </p>
      <p className="meta">
        Meta cobra cada plantilla a la cuenta de WhatsApp (las de marketing, unos USD 0,07 en
        Perú) y necesita un <strong>método de pago</strong> en el Administrador de WhatsApp. Pon
        en el formulario un aviso de que lo contactarán por WhatsApp.
      </p>

      {q.isLoading && <p className="meta">Cargando…</p>}
      {datos && datos.numeros.length === 0 && <p className="meta">Primero conecta un número de WhatsApp arriba.</p>}
      {datos && datos.paginas.length === 0 && (
        <p className="meta">Todavía no hay una página de Facebook conectada para Lead Ads (Ajustes → Meta).</p>
      )}
      {tpl.data && !tpl.data.ok && <p className="error">No se pudieron traer las plantillas: {tpl.data.error}</p>}
      {tpl.data?.ok && aprobadas.length === 0 && (
        <p className="meta">
          No hay plantillas aprobadas.{' '}
          {datos?.numeros[0] && (
            <a href={`https://business.facebook.com/wa/manage/message-templates/?waba_id=${datos.numeros[0].wabaId}`} target="_blank" rel="noreferrer">
              Créala en las plantillas de mensaje de Meta ↗
            </a>
          )}{' '}
          y vuelve aquí cuando la aprueben (suele tardar de minutos a unas horas).
        </p>
      )}

      {datos && reglas?.map((r, i) => (
        <Regla
          key={r.id}
          regla={r}
          datos={datos}
          plantillas={aprobadas}
          onCambio={(nueva) => setReglas(reglas.map((x, j) => (j === i ? nueva : x)))}
          onBorrar={() => setReglas(reglas.filter((_, j) => j !== i))}
        />
      ))}

      {guardar.isError && <p className="error">{(guardar.error as Error).message}</p>}
      {datos && datos.numeros.length > 0 && (
        <div className="acciones">
          <button className="btn btn-sec" onClick={() => setReglas([...(reglas ?? []), nuevaRegla()])}>
            Agregar regla
          </button>
          <button className="btn" disabled={!cambiado || guardar.isPending} onClick={() => guardar.mutate()}>
            {guardar.isPending ? 'Guardando…' : 'Guardar'}
          </button>
        </div>
      )}
    </div>
  );
}
