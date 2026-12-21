import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import ImportarUnidades from './ImportarUnidades.js';
import PaquetesServicio from './PaquetesServicio.js';
import ProcedimientosEspecialidad from './ProcedimientosEspecialidad.js';
import { useEtiquetas, useVertical } from '../lib/vertical.js';
import { usePuede } from '../lib/permisos.js';

interface Tipologia {
  id: string;
  name: string;
  code: string | null;
  bedrooms: number | null;
  bathrooms: number | null;
  areaM2: string | null;
  priceFrom: string | null;
  currency: string;
  description: string | null;
  planUrl: string | null;
  imageUrl: string | null;
  active: boolean;
  _count?: { units: number };
}

interface Unidad {
  id: string;
  code: string;
  typologyId: string | null;
  typologyRef: { id: string; name: string } | null;
  kind: string;
  status: string;
  bedrooms: number | null;
  areaM2: string | null;
  price: string | null;
  currency: string;
  floor: number | null;
  bathrooms?: number | null;
  extra?: { sperant?: { vista?: string | null; area_techada?: number | null; area_libre?: number | null; pertenece_a?: string | null; estado_obra?: string | null } } | null;
}

/** Área, dormitorios, baños, vista y lo que trajo Sperant, en una línea. */
function detalleUnidad(u: Unidad) {
  const sp = u.extra?.sperant;
  const partes = [
    u.areaM2 ? `${Number(u.areaM2)} m²` : null,
    sp?.area_techada != null && sp?.area_libre ? `(${sp.area_techada} techada + ${sp.area_libre} libre)` : null,
    u.bedrooms ? `${u.bedrooms} dorm.` : null,
    u.bathrooms ? `${u.bathrooms} baños` : null,
    sp?.vista ? `vista ${sp.vista.toLowerCase()}` : null,
    sp?.pertenece_a ? `va con la ${sp.pertenece_a}` : null,
  ];
  return partes.filter(Boolean).join(' · ') || '—';
}

const ESTADOS: Record<string, string> = {
  disponible: 'Disponible',
  reservado: 'Reservado',
  vendido: 'Vendido',
  no_disponible: 'No disponible',
};

const TIPOS: Record<string, string> = {
  departamento: 'Departamento',
  estacionamiento: 'Estacionamiento',
  deposito: 'Depósito',
  lote: 'Lote',
  oficina: 'Oficina',
  otro: 'Otro',
};

const num = (v: string) => (v.trim() === '' ? undefined : Number(v));

const formatoPrecio = (moneda: string, v: string | number) =>
  `${moneda} ${Number(v).toLocaleString('es-PE', { maximumFractionDigits: 2 })}`;

/**
 * Precio de lista de una unidad, editable en la misma fila. Solo se ofrece a quien tiene
 * `inventario.precios`; el servidor vuelve a comprobarlo y deja el cambio en el registro.
 * Se pide confirmación con el antes y el después porque es un dato que ve todo el equipo
 * y sale en las proformas nuevas (las ya emitidas guardan su propio precio).
 */
function PrecioUnidad({ u, editable, onGuardado }: { u: Unidad; editable: boolean; onGuardado: () => void }) {
  const [editando, setEditando] = useState(false);
  const [valor, setValor] = useState('');
  const guardar = useMutation({
    mutationFn: (precio: number | null) => api.patch(`/units/${u.id}`, { price: precio }),
    onSuccess: () => { setEditando(false); onGuardado(); },
  });

  const actual = u.price ? formatoPrecio(u.currency, u.price) : '—';
  if (!editable) return <>{actual}</>;

  if (!editando) {
    return (
      <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {actual}
        <button
          type="button"
          className="btn btn-sec"
          style={{ padding: '2px 8px', fontSize: 12 }}
          onClick={() => { setValor(u.price ? String(Number(u.price)) : ''); guardar.reset(); setEditando(true); }}
        >
          Cambiar
        </button>
      </span>
    );
  }

  const confirmar = () => {
    const limpio = valor.replace(/[^0-9.,]/g, '').replace(',', '.');
    const nuevo = limpio === '' ? null : Number(limpio);
    if (nuevo !== null && (!Number.isFinite(nuevo) || nuevo <= 0)) return;
    if (String(nuevo ?? '') === String(u.price == null ? '' : Number(u.price))) { setEditando(false); return; }
    const texto = nuevo === null ? 'sin precio' : formatoPrecio(u.currency, nuevo);
    if (!window.confirm(`Unidad ${u.code}: ${actual} → ${texto}. ¿Cambiar el precio de lista?`)) return;
    guardar.mutate(nuevo);
  };

  return (
    <form
      onSubmit={(e) => { e.preventDefault(); confirmar(); }}
      style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
    >
      <span className="meta">{u.currency}</span>
      <input
        autoFocus
        inputMode="decimal"
        aria-label={`Precio de la unidad ${u.code}`}
        value={valor}
        onChange={(e) => setValor(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setEditando(false); }}
        style={{ width: 120 }}
      />
      <button type="submit" className="btn" style={{ padding: '4px 10px', fontSize: 13 }} disabled={guardar.isPending}>
        {guardar.isPending ? 'Guardando…' : 'Guardar'}
      </button>
      <button type="button" className="btn btn-sec" style={{ padding: '4px 10px', fontSize: 13 }} onClick={() => setEditando(false)}>
        Cancelar
      </button>
      {guardar.isError && <span className="error" style={{ width: '100%' }}>{(guardar.error as Error).message}</span>}
    </form>
  );
}

const MAX_INFO = 4000;

/** Lo que el asistente de WhatsApp puede contar del proyecto o servicio (docs/30). */
function InfoAsistente({ projectId, inicial }: { projectId: string; inicial: string }) {
  const qc = useQueryClient();
  const puede = usePuede();
  const vertical = useVertical();
  const editable = puede('inventario.editar');
  const [texto, setTexto] = useState(inicial);
  const guardar = useMutation({
    mutationFn: () => api.patch(`/projects/${projectId}`, { infoAsistente: texto.trim() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
  return (
    <div className="card">
      <label htmlFor="info-asistente"><strong>Información para el asistente</strong></label>
      <p className="meta" style={{ marginTop: 6 }}>
        El asistente de WhatsApp ya lee los precios y la disponibilidad. Escribe aquí lo demás que
        puede contarle al cliente; lo que no esté, lo pasa a un asesor. No pongas datos internos.
      </p>
      <textarea
        id="info-asistente"
        rows={10}
        maxLength={MAX_INFO}
        value={texto}
        readOnly={!editable}
        onChange={(e) => setTexto(e.target.value)}
        placeholder={
          vertical === 'agencia'
            ? 'Qué incluye el servicio, plazos, forma de trabajo, preguntas frecuentes…'
            : 'Áreas comunes, fecha de entrega, bancos y financiamiento, acabados, referencias de ubicación…'
        }
      />
      <p className="meta">{texto.length} de {MAX_INFO} caracteres</p>
      {guardar.isError && <p className="error">{(guardar.error as Error).message}</p>}
      {editable && (
        <div className="acciones">
          <button type="button" className="btn" disabled={guardar.isPending || texto.trim() === inicial.trim()} onClick={() => guardar.mutate()}>
            {guardar.isPending ? 'Guardando…' : 'Guardar'}
          </button>
        </div>
      )}
    </div>
  );
}

export default function ProyectoDetail() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const vertical = useVertical();
  const L = useEtiquetas();
  const puede = usePuede();
  type Pestana = 'tipologias' | 'unidades' | 'datos' | 'paquetes' | 'procedimientos' | 'asistente';
  // ?pestana= abre una pestaña directa (la usa la guía de primeros pasos).
  const [params] = useSearchParams();
  const pedida = params.get('pestana') as Pestana | null;
  const validas: Pestana[] =
    vertical === 'clinica' ? ['procedimientos'] : vertical === 'agencia' ? ['paquetes', 'datos', 'asistente'] : ['tipologias', 'unidades', 'datos', 'asistente'];
  const [pestana, setPestana] = useState<Pestana>(pedida && validas.includes(pedida) ? pedida : validas[0]!);
  const [importando, setImportando] = useState(false);

  const proyectos = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.get<{ id: string; name: string }[]>('/projects'),
  });
  const proyecto = proyectos.data?.find((p) => p.id === id);
  const detalle = useQuery({
    queryKey: ['project', id],
    queryFn: () => api.get<{ id: string; name: string; address: string | null; legalName: string | null; ruc: string | null; district: string | null; logoUrl: string | null; infoAsistente: string | null; asistenteDisponible: boolean }>(`/projects/${id}`),
  });
  const [editandoDatos, setEditandoDatos] = useState(false);
  const [dLegal, setDLegal] = useState('');
  const [dRuc, setDRuc] = useState('');
  const [dDistrito, setDDistrito] = useState('');
  const [dDireccion, setDDireccion] = useState('');
  const [logoError, setLogoError] = useState<string | null>(null);
  const guardarDatos = useMutation({
    mutationFn: () => api.patch(`/projects/${id}`, { legalName: dLegal.trim(), ruc: dRuc.trim(), district: dDistrito.trim(), address: dDireccion.trim() }),
    onSuccess: () => { setEditandoDatos(false); qc.invalidateQueries({ queryKey: ['project', id] }); qc.invalidateQueries({ queryKey: ['projects'] }); },
  });
  async function subirLogo(archivo: File) {
    setLogoError(null);
    const datos = new FormData();
    datos.append('archivo', archivo);
    const res = await fetch(`/api/v1/projects/${id}/logo`, { method: 'POST', credentials: 'same-origin', body: datos });
    if (!res.ok) { const c = await res.json().catch(() => ({})); setLogoError(c.error ?? `Error ${res.status}`); return; }
    qc.invalidateQueries({ queryKey: ['project', id] });
  }

  const tipologias = useQuery({
    queryKey: ['typologies', id],
    queryFn: () => api.get<Tipologia[]>(`/projects/${id}/typologies`),
  });
  const unidades = useQuery({
    queryKey: ['units', id],
    queryFn: () => api.get<Unidad[]>(`/projects/${id}/units`),
  });

  const refrescar = () => {
    qc.invalidateQueries({ queryKey: ['typologies', id] });
    qc.invalidateQueries({ queryKey: ['units', id] });
  };

  // ---------------------------------------------------------- tipologías
  const [tNombre, setTNombre] = useState('');
  const [tDorm, setTDorm] = useState('');
  const [tBanos, setTBanos] = useState('');
  const [tArea, setTArea] = useState('');
  const [tPrecio, setTPrecio] = useState('');
  const [tDesc, setTDesc] = useState('');

  const crearTipologia = useMutation({
    mutationFn: () =>
      api.post(`/projects/${id}/typologies`, {
        name: tNombre.trim(),
        bedrooms: num(tDorm),
        bathrooms: num(tBanos),
        areaM2: num(tArea),
        priceFrom: num(tPrecio),
        description: tDesc.trim() || undefined,
      }),
    onSuccess: () => {
      refrescar();
      setTNombre(''); setTDorm(''); setTBanos(''); setTArea(''); setTPrecio(''); setTDesc('');
    },
  });

  const [subiendo, setSubiendo] = useState<string | null>(null);
  const [errorSubida, setErrorSubida] = useState<string | null>(null);

  /**
   * Sube un archivo a una tipología.
   *
   * No usa el helper de la API porque va como multipart y no como JSON: el helper fija
   * `Content-Type: application/json`, que rompería el envío.
   */
  const subir = async (tipologiaId: string, campo: 'planUrl' | 'imageUrl', archivo: File) => {
    setErrorSubida(null);
    setSubiendo(`${tipologiaId}:${campo}`);
    try {
      const datos = new FormData();
      datos.append('archivo', archivo);
      const res = await fetch(`/api/v1/typologies/${tipologiaId}/media?campo=${campo}`, {
        method: 'POST',
        credentials: 'same-origin',
        body: datos,
      });
      if (!res.ok) {
        const cuerpo = await res.json().catch(() => ({}));
        throw new Error(cuerpo.error ?? `Error ${res.status}`);
      }
      refrescar();
    } catch (err) {
      setErrorSubida((err as Error).message);
    } finally {
      setSubiendo(null);
    }
  };

  const borrarTipologia = useMutation({
    mutationFn: (t: Tipologia) => api.del<{ unidadesSinTipologia: number }>(`/typologies/${t.id}`),
    onSuccess: refrescar,
  });

  // ------------------------------------------------------------ unidades
  const [uCodigo, setUCodigo] = useState('');
  const [uTip, setUTip] = useState('');
  const [uPiso, setUPiso] = useState('');
  const [uBanos, setUBanos] = useState('');
  const [uPrecio, setUPrecio] = useState('');
  const [uTipo, setUTipo] = useState('departamento');

  const crearUnidad = useMutation({
    mutationFn: () =>
      api.post(`/projects/${id}/units`, {
        code: uCodigo.trim(),
        typologyId: uTip || undefined,
        kind: uTipo,
        floor: num(uPiso),
        bathrooms: num(uBanos),
        price: num(uPrecio),
      }),
    onSuccess: () => { refrescar(); setUCodigo(''); setUPiso(''); setUPrecio(''); },
  });

  const cambiarUnidad = useMutation({
    mutationFn: (v: { id: string; status?: string; typologyId?: string }) =>
      api.patch(`/units/${v.id}`, v),
    onSuccess: refrescar,
  });

  const porEstado = (unidades.data ?? []).reduce<Record<string, number>>((acc, u) => {
    acc[u.status] = (acc[u.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <>
      <div className="barra-acciones">
        <div style={{ flex: 1 }}>
          <Link to="/proyectos" className="meta">← {L.proyectos}</Link>
          <h2 style={{ margin: '4px 0 0', fontSize: 20 }}>{proyecto?.name ?? L.proyecto}</h2>
        </div>
      </div>

      {vertical === 'clinica' ? (
        <ProcedimientosEspecialidad projectId={id} />
      ) : (
      <>
      <div className="stats">
        {vertical !== 'agencia' && <div className="stat"><div className="n">{tipologias.data?.length ?? '—'}</div><div className="t">Tipologías</div></div>}
        <div className="stat"><div className="n">{unidades.data?.length ?? '—'}</div><div className="t">{L.unidades}</div></div>
        <div className="stat"><div className="n">{porEstado.disponible ?? 0}</div><div className="t">Disponibles</div></div>
        <div className="stat"><div className="n">{porEstado.vendido ?? 0}</div><div className="t">Vendidas</div></div>
      </div>

      <div className="pestanas">
        {vertical === 'agencia' ? (
          <button type="button" className={pestana === 'paquetes' ? 'activa' : ''} onClick={() => setPestana('paquetes')}>
            Paquetes
          </button>
        ) : (
          <>
            <button type="button" className={pestana === 'tipologias' ? 'activa' : ''} onClick={() => setPestana('tipologias')}>
              Tipologías
            </button>
            <button type="button" className={pestana === 'unidades' ? 'activa' : ''} onClick={() => setPestana('unidades')}>
              Unidades
            </button>
          </>
        )}
        <button type="button" className={pestana === 'datos' ? 'activa' : ''} onClick={() => setPestana('datos')}>
          Datos para {L.documentos.toLowerCase()}
        </button>
        {detalle.data?.asistenteDisponible && (
          <button type="button" className={pestana === 'asistente' ? 'activa' : ''} onClick={() => setPestana('asistente')}>
            Asistente
          </button>
        )}
      </div>

      {pestana === 'paquetes' && <PaquetesServicio projectId={id} />}

      {pestana === 'asistente' && detalle.data?.asistenteDisponible && (
        <InfoAsistente key={id} projectId={id} inicial={detalle.data.infoAsistente ?? ''} />
      )}

      {pestana === 'datos' && (
        <div className="card">
          <div className="fila">
            <strong>Datos para {L.documentos.toLowerCase()}</strong>
            {!editandoDatos && detalle.data && (
              <button type="button" className="btn btn-sec" style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => {
                setDLegal(detalle.data!.legalName ?? ''); setDRuc(detalle.data!.ruc ?? '');
                setDDistrito(detalle.data!.district ?? ''); setDDireccion(detalle.data!.address ?? '');
                setEditandoDatos(true);
              }}>Editar</button>
            )}
          </div>
          <p className="meta" style={{ marginTop: 6 }}>
            Lo que sale en «{L.datosEmisor}» de cada {L.documento.toLowerCase()}: la razón
            social y el RUC de quien emite, el distrito y la dirección que van bajo el nombre del
            proyecto, y el logo de la cabecera.
          </p>
          {detalle.data && !editandoDatos && (
            <div style={{ marginTop: 8, fontSize: 13.5, lineHeight: 1.7 }}>
              <div><span className="meta">Razón social: </span>{detalle.data.legalName ?? '—'}</div>
              <div><span className="meta">RUC: </span>{detalle.data.ruc ?? '—'}</div>
              <div><span className="meta">Distrito: </span>{detalle.data.district || '—'}</div>
              <div><span className="meta">Dirección: </span>{detalle.data.address || '—'}</div>
            </div>
          )}
          {editandoDatos && (
            <form onSubmit={(e) => { e.preventDefault(); guardarDatos.mutate(); }}>
              <div className="rejilla-2">
                <div><label htmlFor="d-legal">Razón social</label><input id="d-legal" value={dLegal} onChange={(e) => setDLegal(e.target.value)} placeholder="RESIDENCIAL ODRIOZOLA SAC" /></div>
                <div><label htmlFor="d-ruc">RUC</label><input id="d-ruc" value={dRuc} onChange={(e) => setDRuc(e.target.value)} inputMode="numeric" /></div>
                <div><label htmlFor="d-distrito">Distrito</label><input id="d-distrito" value={dDistrito} onChange={(e) => setDDistrito(e.target.value)} placeholder="Pueblo Libre" /></div>
                <div><label htmlFor="d-direccion">Dirección</label><input id="d-direccion" value={dDireccion} onChange={(e) => setDDireccion(e.target.value)} placeholder="Calle Ernesto Odriozola 175" /></div>
              </div>
              {guardarDatos.isError && <p className="error">{(guardarDatos.error as Error).message}</p>}
              <div className="acciones">
                <button className="btn" disabled={guardarDatos.isPending}>Guardar</button>
                <button type="button" className="btn btn-sec" onClick={() => setEditandoDatos(false)}>Cancelar</button>
              </div>
            </form>
          )}
          <div style={{ marginTop: 14, borderTop: '1px solid var(--borde)', paddingTop: 12 }}>
            <label>Logo (PNG o JPG)</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {detalle.data?.logoUrl && <img src={detalle.data.logoUrl} alt="Logo" style={{ height: 48, maxWidth: 160, objectFit: 'contain' }} />}
              <label htmlFor="p-logo" className="btn btn-sec" style={{ cursor: 'pointer' }}>{detalle.data?.logoUrl ? 'Cambiar' : 'Subir logo'}</label>
              <input id="p-logo" type="file" accept="image/png,image/jpeg" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f) subirLogo(f); e.target.value = ''; }} />
            </div>
            {logoError && <p className="error">{logoError}</p>}
          </div>
        </div>
      )}

      {pestana === 'tipologias' && (
        <>
          <div className="card">
            <strong>Tipologías del proyecto</strong>
            <p className="meta" style={{ marginTop: 4 }}>
              El modelo que se vende. Las unidades apuntan a una tipología, así que se define
              una sola vez y no depende de escribir el mismo texto en cada unidad.
            </p>

            {errorSubida && <p className="error">{errorSubida}</p>}

            {tipologias.data?.length === 0 && (
              <div className="vacio">Aún no hay tipologías. Crea la primera abajo.</div>
            )}

            {(tipologias.data?.length ?? 0) > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table className="tabla tabla-movil" style={{ marginTop: 10 }}>
                  <thead>
                    <tr><th>Nombre</th><th>Dorm.</th><th>Área</th><th>Desde</th><th>Unidades</th><th>Plano</th><th>Render</th><th></th></tr>
                  </thead>
                  <tbody>
                    {tipologias.data?.map((t) => (
                      <tr key={t.id}>
                        <td className="t-titulo">{t.name}</td>
                        <td data-label="Dormitorios">{t.bedrooms ?? '—'}</td>
                        <td data-label="Área">{t.areaM2 ? `${t.areaM2} m²` : '—'}</td>
                        <td data-label="Desde">{t.priceFrom ? `${t.currency} ${t.priceFrom}` : '—'}</td>
                        <td data-label="Unidades">{t._count?.units ?? 0}</td>
                        <td data-label="Plano"><Archivo t={t} campo="planUrl" etiqueta="plano" subiendo={subiendo} subir={subir} /></td>
                        <td data-label="Render"><Archivo t={t} campo="imageUrl" etiqueta="render" subiendo={subiendo} subir={subir} /></td>
                        <td className="accion">
                          <button
                            type="button"
                            className="btn btn-sec"
                            disabled={borrarTipologia.isPending}
                            onClick={() => {
                              const n = t._count?.units ?? 0;
                              const aviso = n
                                ? `${t.name} tiene ${n} unidad(es). No se borran: quedarán sin tipología. ¿Continuar?`
                                : `¿Borrar ${t.name}?`;
                              if (confirm(aviso)) borrarTipologia.mutate(t);
                            }}
                          >
                            Borrar
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <strong>Nueva tipología</strong>
            <form
              onSubmit={(e) => { e.preventDefault(); if (tNombre.trim()) crearTipologia.mutate(); }}
            >
              <label htmlFor="t-nombre">Nombre *</label>
              <input id="t-nombre" value={tNombre} placeholder="Tipo B · 3 dormitorios" onChange={(e) => setTNombre(e.target.value)} />
              <div className="rejilla-2">
                <div>
                  <label htmlFor="t-dorm">Dormitorios</label>
                  <input id="t-dorm" inputMode="numeric" value={tDorm} onChange={(e) => setTDorm(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="t-banos">Baños</label>
                  <input id="t-banos" inputMode="numeric" value={tBanos} onChange={(e) => setTBanos(e.target.value)} />
                </div>
              </div>
              <div className="rejilla-2">
                <div>
                  <label htmlFor="t-area">Área (m²)</label>
                  <input id="t-area" inputMode="decimal" value={tArea} onChange={(e) => setTArea(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="t-precio">Precio desde</label>
                  <input id="t-precio" inputMode="decimal" value={tPrecio} onChange={(e) => setTPrecio(e.target.value)} />
                </div>
              </div>
              <label htmlFor="t-desc">Descripción</label>
              <textarea id="t-desc" rows={2} value={tDesc} onChange={(e) => setTDesc(e.target.value)} />
              {crearTipologia.isError && <p className="error">{(crearTipologia.error as Error).message}</p>}
              <div className="acciones">
                <button type="submit" className="btn" disabled={!tNombre.trim() || crearTipologia.isPending}>
                  {crearTipologia.isPending ? 'Guardando…' : 'Añadir tipología'}
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {pestana === 'unidades' && (
        <>
          {importando && (
            <ImportarUnidades
              projectId={id}
              onCerrar={() => setImportando(false)}
              onImportado={refrescar}
            />
          )}

          <div className="card">
            <div className="fila">
              <strong>Unidades</strong>
              <button type="button" className="btn btn-sec" onClick={() => setImportando(true)}>
                Importar CSV
              </button>
            </div>
            {unidades.data?.length === 0 && (
              <div className="vacio">Aún no hay unidades. Crea primero las tipologías y luego añádelas.</div>
            )}
            {(unidades.data?.length ?? 0) > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table className="tabla tabla-movil" style={{ marginTop: 10 }}>
                  <thead>
                    <tr><th>Código</th><th>Tipología</th><th>Piso</th><th>Detalle</th><th>Precio</th><th>Tipo</th><th>Estado</th></tr>
                  </thead>
                  <tbody>
                    {unidades.data?.map((u) => (
                      <tr key={u.id}>
                        <td className="t-titulo">Unidad {u.code}</td>
                        <td className="ancho" data-label="Tipología">
                          <select
                            value={u.typologyId ?? ''}
                            onChange={(e) => cambiarUnidad.mutate({ id: u.id, typologyId: e.target.value })}
                          >
                            <option value="">— sin tipología —</option>
                            {tipologias.data?.map((t) => (
                              <option key={t.id} value={t.id}>{t.name}</option>
                            ))}
                          </select>
                        </td>
                        <td data-label="Piso">{u.floor ?? '—'}</td>
                        <td data-label="Detalle" className="meta">{detalleUnidad(u)}</td>
                        <td data-label="Precio"><PrecioUnidad u={u} editable={puede('inventario.precios')} onGuardado={refrescar} /></td>
                        <td data-label="Tipo">{TIPOS[u.kind] ?? u.kind}</td>
                        <td data-label="Estado">
                          <select
                            value={u.status}
                            onChange={(e) => cambiarUnidad.mutate({ id: u.id, status: e.target.value })}
                          >
                            {Object.entries(ESTADOS).map(([v, l]) => (
                              <option key={v} value={v}>{l}</option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <strong>Nueva unidad</strong>
            <form onSubmit={(e) => { e.preventDefault(); if (uCodigo.trim()) crearUnidad.mutate(); }}>
              <div className="rejilla-2">
                <div>
                  <label htmlFor="u-codigo">Código *</label>
                  <input id="u-codigo" value={uCodigo} placeholder="601" onChange={(e) => setUCodigo(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="u-tip">Tipología</label>
                  <select id="u-tip" value={uTip} onChange={(e) => setUTip(e.target.value)}>
                    <option value="">— sin tipología —</option>
                    {tipologias.data?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </div>
              </div>
              <div className="rejilla-2">
                <div>
                  <label htmlFor="u-piso">Piso</label>
                  <input id="u-piso" inputMode="numeric" value={uPiso} onChange={(e) => setUPiso(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="u-precio">Precio</label>
                  <input id="u-precio" inputMode="decimal" value={uPrecio} onChange={(e) => setUPrecio(e.target.value)} />
                </div>
              </div>
              <div className="rejilla-2">
                <div>
                  <label htmlFor="u-banos">Baños <span className="meta">(si no, los de la tipología)</span></label>
                  <input id="u-banos" inputMode="numeric" value={uBanos} onChange={(e) => setUBanos(e.target.value)} />
                </div>
                <div />
              </div>
              <label htmlFor="u-tipo">Tipo</label>
              <select id="u-tipo" value={uTipo} onChange={(e) => setUTipo(e.target.value)}>
                {Object.entries(TIPOS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              {crearUnidad.isError && <p className="error">{(crearUnidad.error as Error).message}</p>}
              <div className="acciones">
                <button type="submit" className="btn" disabled={!uCodigo.trim() || crearUnidad.isPending}>
                  {crearUnidad.isPending ? 'Guardando…' : 'Añadir unidad'}
                </button>
              </div>
            </form>
          </div>
        </>
      )}
      </>
      )}
    </>
  );
}

/** Celda de plano o render: muestra el archivo si existe y permite reemplazarlo. */
function Archivo({
  t,
  campo,
  etiqueta,
  subiendo,
  subir,
}: {
  t: Tipologia;
  campo: 'planUrl' | 'imageUrl';
  etiqueta: string;
  subiendo: string | null;
  subir: (id: string, campo: 'planUrl' | 'imageUrl', archivo: File) => void;
}) {
  const url = t[campo];
  const cargando = subiendo === `${t.id}:${campo}`;
  const idInput = `f-${t.id}-${campo}`;

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      {url && (
        <a href={url} target="_blank" rel="noreferrer" title={`Ver ${etiqueta}`}>
          {url.endsWith('.pdf') ? 'PDF' : (
            <img src={url} alt={etiqueta} style={{ width: 30, height: 30, objectFit: 'cover', borderRadius: 4, display: 'block' }} />
          )}
        </a>
      )}
      <label htmlFor={idInput} className="btn btn-sec" style={{ padding: '4px 8px', fontSize: 12, cursor: 'pointer' }}>
        {cargando ? '…' : url ? 'Cambiar' : 'Subir'}
      </label>
      <input
        id={idInput}
        type="file"
        accept="image/jpeg,image/png,image/webp,application/pdf"
        style={{ display: 'none' }}
        disabled={cargando}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) subir(t.id, campo, f);
          e.target.value = '';
        }}
      />
    </div>
  );
}
