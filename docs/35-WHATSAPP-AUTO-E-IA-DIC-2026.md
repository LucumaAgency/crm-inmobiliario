# 35 · WhatsApp automático, asistente con IA y cierre de `crm.` (5 y 6 de diciembre de 2026)

> Bitácora de lo hecho para Bastión tras la reunión del 2026-12-05. Todo está **en producción**
> (verificado el 2026-12-06). El detalle técnico de cada pieza está en `plataforma/docs/WHATSAPP.md`,
> `30-ASISTENTE-WHATSAPP.md` y `21-DOS-ORGANIZACIONES-PLESK.md`; este documento es el resumen.

## Qué se pidió

La campaña de Bastión lleva a un **formulario instantáneo** de Meta en vez de a WhatsApp. Al
entrar el lead, el cliente tiene que recibir solo un WhatsApp (imagen + texto) desde el número
de la empresa, y si responde, una IA tiene que contestar con la información de los proyectos
hasta que haga falta un asesor.

## Qué quedó hecho

| # | Pieza | Dónde se configura | Commit |
|---|---|---|---|
| 1 | **Mensaje automático** a leads de formularios: plantilla aprobada con imagen, variables ({nombre}, {proyecto}, {asesor}, {empresa}), reglas por página/formulario, número que envía | Ajustes → WhatsApp → «Mensaje automático a leads de formularios de Meta» | rama `plantilla-automatica` |
| 2 | **Imagen de cabecera subida al CRM** (JPG/PNG, máx. 5 MB) en vez de solo URL | Misma sección, en cada regla | — |
| 3 | **Aviso de cobro** junto a «Enviar prueba»: la prueba es un envío real y Meta la cobra (utilidad ~USD 0,03, marketing ~USD 0,07 en Perú) | Misma sección | — |
| 4 | **Asistente con IA** que contesta con el catálogo del CRM (proyectos, tipologías, unidades, precios) + las instrucciones escritas en Ajustes; pasa al asesor cuando hace falta (pausa el chat y avisa por correo) | Ajustes → WhatsApp → «Asistente automático» | rama `asistente-whatsapp` |
| 5 | El asistente **manda imágenes y planos** de tipologías (solo JPG/PNG/PDF; WebP no lo acepta WhatsApp), máximo 3 por respuesta | Subir los archivos en cada tipología | — |
| 6 | **OpenAI** como proveedor del asistente (además de Anthropic), modelo `gpt-4.1-mini` por defecto | Variables de Plesk: `OPENAI_API_KEY`, opcional `WA_BOT_PROVEEDOR`, `WA_BOT_MODEL_OPENAI` | e64872f |
| 7 | **Consumo de IA** por empresa y mes (tokens y USD), con caché de prompt. Visible **solo** para dev@lucumaagency.com | Ajustes → «Consumo de IA» | e64872f |
| 8 | **`crm.pruebalucuma.site` ya no inicia sesión**: pide la dirección de la empresa (sin listar clientes). Antes entraba a la primera empresa donde coincidía la contraseña (por eso se veía el número de Bastión) | — | dad63e9 |
| 9 | **Clave de IA propia por empresa** (OpenAI o Anthropic): se valida, se guarda cifrada, solo se ven los últimos 4; manda sobre la de Lucuma. Consumo marcado `clavePropia` | Ajustes → WhatsApp → Asistente → «Clave de IA» | 8c08aab |
| 10 | **Enlace a las plantillas de Meta** del número elegido, junto al selector de plantilla y en el aviso «no hay plantillas aprobadas» | Ajustes → WhatsApp → Mensaje automático | 8c08aab |
| 11 | Nota del lead **clara cuando falla la IA**: «la cuenta de IA de la empresa/de Lucuma no tiene saldo» o «la clave no es válida» (sin saldo no se reintenta) | — | 8c08aab |

Disponibilidad: el asistente y la clave de IA están habilitados solo para las organizaciones
`lucuma` y `bastion` (`asistenteWaDisponible` en `packages/shared/src/permisos.ts`).

## Migraciones aplicadas en producción

- `20261205180000_asistente_whatsapp` (botPausado, botMotivo, porBot)
- `20261205190000_uso_ia` (tabla `usos_ia`)
- `20261206120000_ia_clave_propia` (organizations.iaProveedor / iaClaveEnc, usos_ia.clavePropia)

Despliegue estándar: Plesk → crm.pruebalucuma.site → Git → Extraer actualizaciones →
`prisma:generate` → `prisma:deploy` → Reiniciar aplicación. Sin migración basta extraer y reiniciar.

## Cómo se entra ahora

- Cada empresa por su subdominio: `lucuma.pruebalucuma.site`, `bastion.pruebalucuma.site`,
  `heavylisting.pruebalucuma.site`, `didactoys.pruebalucuma.site`.
- `crm.pruebalucuma.site` solo sirve webhooks (WhatsApp y Meta Lead Ads), cron, `/media`,
  `/api/health` y la página puente `/conectar-whatsapp`. Escribir «crm» en el campo de empresa
  vuelve a la misma pantalla (esperado).
- Conectar páginas de Lead Ads se hace desde el subdominio: en Meta debe estar registrado
  `https://<subdominio>.pruebalucuma.site/api/v1/meta/oauth/callback` de cada empresa.

## Claves de IA: quién paga

- **Sin clave propia:** el asistente usa la clave de OpenAI de Lucuma (variable de Plesk) y el
  costo lo paga Lucuma. El 2026-12-06 la primera prueba falló por **cuenta sin saldo**
  («429 You have no credits remaining»); se cargó saldo y funcionó.
- **Con clave propia:** la empresa la pega en Ajustes y paga su consumo. Necesita saldo cargado
  en platform.openai.com (o console.anthropic.com).
- Pendiente de decisión comercial: si el consumo con la clave de Lucuma se cobra aparte o va
  incluido en la mensualidad de Bastión. Se ve en «Consumo de IA».

## Verificación

- Local: 14 pruebas del mensaje automático, pruebas del asistente con Claude y OpenAI simulados
  (catálogo, imágenes, traspaso, consumo, clave propia, sin saldo), y pruebas en navegador de
  cada pantalla. Scripts en el scratchpad de la sesión (no versionados).
- Producción (2026-12-06): `crm.` responde `raiz` y rechaza login (403); `bastion.` resuelve la
  empresa; la ruta `/asistente/ia` existe (401 sin sesión); el bundle servido es el del último build.
- Prueba real del asistente hecha por Carlos desde su celular en la org Lucuma (con saldo cargado).

## Pendientes

**De Bastión (Alonso):**
1. Método de pago en el Administrador de WhatsApp de Meta.
2. Plantilla de marketing con imagen de cabecera, aprobada por Meta.
3. Aviso en el formulario instantáneo de que lo contactarán por WhatsApp.
4. Imágenes y planos de tipologías en JPG/PNG.
5. Mención del proveedor de IA (OpenAI, EE. UU.) en su política de privacidad (Ley 29733).
6. Opcional: su propia clave de IA en Ajustes.

**Nuestros:**
- Primera prueba del envío automático a un lead **real** de formulario con Meta (aún no probado
  de punta a punta en producción): hacerla junto con Alonso.
- Opcional: mensaje «crm no es una empresa» si alguien escribe `crm` o `www` en el campo.
