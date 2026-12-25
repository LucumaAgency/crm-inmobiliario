import { useContext, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { CuentaLucumaContext } from '../lib/permisos.js';
import { useEtiquetas, useVertical } from '../lib/vertical.js';

interface Proyecto {
  id: string;
  name: string;
  slug: string;
  code: string | null;
  address: string | null;
  active: boolean;
}

/** El slug va en la URL y en los formularios: se propone, no se escribe a mano. */
function aSlug(texto: string) {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export default function Proyectos() {
  const qc = useQueryClient();
  const L = useEtiquetas();
  const vertical = useVertical();
  const cuentaLucuma = useContext(CuentaLucumaContext);
  const [creando, setCreando] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTocado, setSlugTocado] = useState(false);
  const [code, setCode] = useState('');
  const [address, setAddress] = useState('');

  const proyectos = useQuery({
    queryKey: ['projects'],
    queryFn: () => api.get<Proyecto[]>('/projects'),
  });

  const crear = useMutation({
    mutationFn: () =>
      api.post<Proyecto>('/projects', {
        name: name.trim(),
        slug: slug.trim(),
        code: code.trim() || undefined,
        address: address.trim() || undefined,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['projects'] });
      setCreando(false);
      setName(''); setSlug(''); setSlugTocado(false); setCode(''); setAddress('');
    },
  });

  const invalido = !name.trim() || !/^[a-z0-9-]+$/.test(slug.trim());

  return (
    <>
      <div className="barra-acciones">
        <h2 style={{ flex: 1, margin: 0, fontSize: 20 }}>{L.proyectos}</h2>
        <button type="button" className="btn" onClick={() => setCreando(true)}>+ Nuevo {L.proyecto.toLowerCase()}</button>
      </div>

      {proyectos.isLoading && <div className="vacio">Cargando…</div>}
      {/* Solo la cuenta de Lucuma: el fallo típico es una migración sin aplicar tras desplegar. */}
      {cuentaLucuma && proyectos.isError && (
        <div className="card">
          <p className="error">
            No se pudo cargar la lista: {(proyectos.error as Error).message} Los datos no se han
            borrado: no los crees de nuevo. Revisa si falta correr prisma:deploy en Plesk.
          </p>
          <button type="button" className="btn" disabled={proyectos.isFetching} onClick={() => proyectos.refetch()}>
            {proyectos.isFetching ? 'Reintentando…' : 'Reintentar'}
          </button>
        </div>
      )}
      {proyectos.data?.length === 0 && (
        <div className="vacio">
          {vertical === 'clinica'
            ? 'Todavía no hay especialidades. Crea la primera y cárgale sus procedimientos con precio.'
            : vertical === 'agencia'
            ? 'Todavía no hay servicios. Crea el primero y cárgale sus paquetes con precio.'
            : 'Todavía no hay proyectos. Crea el primero para cargar sus tipologías y unidades.'}
        </div>
      )}

      {proyectos.data?.map((p) => (
        <Link key={p.id} to={`/proyectos/${p.id}`} className="card card-lead">
          <div className="fila">
            <span className="nombre">{p.name}</span>
            {!p.active && <span className="chip chip-gris">inactivo</span>}
          </div>
          <div className="meta" style={{ marginTop: 4 }}>
            {[p.code, p.address, `/${p.slug}`].filter(Boolean).join(' · ')}
          </div>
        </Link>
      ))}

      {creando && (
        <div className="modal-fondo" onClick={() => setCreando(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-cab">
              <h2>Nuevo {L.proyecto.toLowerCase()}</h2>
              <button type="button" className="cerrar" onClick={() => setCreando(false)} aria-label="Cerrar">×</button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!invalido) crear.mutate();
              }}
            >
              <label htmlFor="p-name">Nombre *</label>
              <input
                id="p-name"
                value={name}
                autoFocus
                placeholder={L.ejemploProyecto}
                onChange={(e) => {
                  setName(e.target.value);
                  if (!slugTocado) setSlug(aSlug(e.target.value));
                }}
              />

              <label htmlFor="p-slug">Identificador *</label>
              <input
                id="p-slug"
                value={slug}
                onChange={(e) => { setSlugTocado(true); setSlug(aSlug(e.target.value)); }}
              />
              <p className="meta">Solo minúsculas, números y guiones. Se propone desde el nombre.</p>

              {vertical !== 'clinica' && (
              <div className="rejilla-2">
                <div>
                  <label htmlFor="p-code">{vertical === 'agencia' ? 'Modalidad' : 'Código interno'}</label>
                  <input id="p-code" value={code} placeholder={vertical === 'agencia' ? 'recurrente / proyecto' : ''} onChange={(e) => setCode(e.target.value)} />
                </div>
                {vertical !== 'agencia' && (
                  <div>
                    <label htmlFor="p-address">Dirección</label>
                    <input id="p-address" value={address} onChange={(e) => setAddress(e.target.value)} />
                  </div>
                )}
              </div>
              )}

              {crear.isError && <p className="error">{(crear.error as Error).message}</p>}

              <div className="acciones" style={{ marginTop: 16 }}>
                <button type="submit" className="btn" disabled={invalido || crear.isPending}>
                  {crear.isPending ? 'Creando…' : `Crear ${L.proyecto.toLowerCase()}`}
                </button>
                <button type="button" className="btn btn-sec" onClick={() => setCreando(false)}>Cancelar</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
