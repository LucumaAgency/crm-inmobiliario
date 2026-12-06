# 21 · Bastión y Lucuma en el mismo Plesk, cada una en su subdominio

> 2026-10-10. Objetivo: `bastion.pruebalucuma.site` (inmobiliaria, demo) y
> `lucuma.pruebalucuma.site` (Lucuma) sobre la instalación actual, sin cambiar de dominio ni de
> servidor. `crm.pruebalucuma.site` sigue vivo para webhooks de Meta, el latido del cron y como
> entrada de administración (su subdominio «crm» no es ninguna organización, así que ahí el CRM
> se comporta como hasta hoy: identifica la organización por el usuario).

## Cómo funciona

Con `CRM_BASE_DOMAIN=pruebalucuma.site`, el CRM toma la etiqueta del subdominio como slug de la
organización: `bastion.` → Bastión, `lucuma.` → Lucuma. Un host cuyo slug no existe (`crm.`)
funciona en modo de un solo dominio. Las cookies quedan atadas a cada host: nadie comparte
sesión entre clientes.

## Pasos

### 1. Desplegar el código de hoy (incluye `org:prod`)

Node.js → Run script, en orden: pull (Git) → `npm install` → `prisma:generate` →
`prisma:deploy` → reiniciar. Es el despliegue pendiente de proformas y archivos de WhatsApp.

### 2. Crear la organización Lucuma

Node.js → Run script:

```
org:prod -- lucuma "Lucuma Agency" dev@lucumaagency.com UnaClaveSegura
```

Crea la organización con etapas de agencia (Por contactar, Contactado, Reunión agendada,
Cotizado, Negociación, Ganado, Perdido) y el admin. Bastión ya existe con slug `bastion`.

### 3. Crear los dos subdominios en Plesk (HECHO 2026-10-10 para `bastion`)

**Lo que NO funcionó:** una app Node por subdominio apuntando a la misma carpeta. Plesk lo
rechaza («Otra aplicación Node.js en la suscripción ya usa esta raíz de aplicación»).

**Lo que funcionó:** el subdominio no corre Node; es solo un vhost de nginx que reenvía a la app
de `crm.` pasando el host original en `X-Forwarded-Host`. El CRM lo lee (`hostDePeticion` en
`lib/tenant.ts`, commit ac852e8) y resuelve la organización con él. Un solo proceso Node, una
sola configuración de variables.

Para cada subdominio (`bastion`, `lucuma`), en la suscripción de `pruebalucuma.site`, **entrando
a Plesk como administrador** (como cliente, el campo de directivas nginx está oculto; se habilita
en Suscripciones → Personalizar → Permisos → «opciones de scripting web potencialmente
inseguras»):

1. **Agregar subdominio** con el nombre exacto del slug de la organización (`bastion`, no
   `bastioncrm`). Dejar que Plesk cree el DNS.
2. **Configuración de Apache y nginx**: desmarcar «Modo proxy» y «Servir archivos estáticos
   directamente mediante nginx». En **Directivas adicionales de nginx**:

```
location ~ ^/ {
  proxy_pass https://crm.pruebalucuma.site;
  proxy_set_header Host crm.pruebalucuma.site;
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_ssl_server_name on;
  proxy_read_timeout 120s;
}
```

   Tiene que ser `location ~ ^/` (regex) y no `location /`: Plesk ya genera una `location /` y
   nginx falla con «duplicate location». El aviso de `ssl_stapling` es inofensivo.
3. **SSL/TLS** → Let's Encrypt para el subdominio → redirigir a HTTPS.

### 4. En la app de `crm.`

Pull (≥ ac852e8), variable `CRM_BASE_DOMAIN=pruebalucuma.site`, reiniciar. Con eso `crm.` sigue
siendo el único proceso: resuelve `bastion.`/`lucuma.` por el host reenviado y, cuando lo llaman
directo (webhooks, cron, admin), funciona en modo de un solo dominio.

### 5. Verificar

- `https://bastion.pruebalucuma.site` → login → Domus. ✔ 2026-10-10.
- `https://lucuma.pruebalucuma.site` → login con el admin creado por `org:prod`.
- WhatsApp y formularios siguen entrando por `crm.`; no se toca nada en Meta ni en WordPress.

## Qué NO cambia

Meta (webhook, OAuth, dominios de la app), cron-job.org, los plugins de WordPress y las llaves
de sitio: todos siguen en `crm.pruebalucuma.site`. Cuando llegue la migración de dominio
(`20-VERTICALES-Y-DOMINIO.md` §3) se cambian todos a la vez.

## Trampas

- Si `bastion.` carga pero dice «organización no encontrada», el slug en la base no es
  `bastion` o `CRM_BASE_DOMAIN` no quedó en esa app.
- Si el SPA carga pero la API responde 404 en todo, la raíz de la aplicación de Node está mal
  (debe ser la carpeta del repo, no `public`).
- Si el SPA carga pero la API responde 404 en todo, es que el subdominio tiene Node activado
  con la raíz mal; en este esquema el subdominio NO debe tener Node.
- Si nginx rechaza la config con «duplicate location», se usó `location /` en vez de
  `location ~ ^/`.

## Organizaciones dadas de alta con este esquema

- `bastion` (2026-10-10), `lucuma`, `heavylisting` (2026-11-17, docs/33).
- `didactoys` (2026-12-05): «Didactoys», vertical agencia, admin marketing@didactoysperu.com.
  Creada con `org:prod -- didactoys "Didactoys" marketing@didactoysperu.com --vertical agencia`
  y subdominio nginx según el §3. Verificado: `/api/v1/auth/tenant` → slug didactoys.
  Nota: justo después de guardar las directivas, la raíz mostró unos minutos la página por
  defecto de Plesk; se resolvió sola al recargar nginx.


## 2026-12-05 · En `crm.` ya no se inicia sesión
Antes `crm.` (sin empresa) dejaba entrar y elegía la organización por la contraseña: la cuenta de Lucuma terminaba dentro de Bastión y parecía que el número de Bastión estaba «en el CRM». Ahora (`enRaiz` en lib/tenant.ts) el dominio raíz rechaza login, enlace y canje (403) e ignora cualquier cookie de sesión; el login muestra «Entra desde tu empresa» con un campo para el subdominio (no se listan los clientes). Siguen en `crm.`: webhooks de Meta, cron, /media, /api/health y la página puente `/conectar-whatsapp` (usa pase). Ojo: conectar páginas de Lead Ads se hace desde el subdominio, así que en Meta debe estar registrado el callback `https://<subdominio>/api/v1/meta/oauth/callback` de cada empresa.
