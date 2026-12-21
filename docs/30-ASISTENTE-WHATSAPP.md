# 30. Asistente automático de WhatsApp

2026-11-02, rama `asistente-whatsapp`. **Unido a `main` el 2026-12-05** (rama `asistente-ia`) y habilitado para `lucuma` y `bastion` (`asistenteWaDisponible` en shared/permisos.ts); apagado por defecto en cada org.

## Qué hace
Claude contesta al cliente en el chat de WhatsApp del CRM con el catálogo (proyectos/servicios, tipologías, unidades disponibles con precio) y las instrucciones que escribe el gerente en Ajustes → WhatsApp → Asistente automático.

**Traspaso**: si el cliente quiere visita/cita/llamada, cotización o proforma, separación, negocia precio o descuento, reclama, pide una persona, pregunta algo que no está en los datos o ya está listo para avanzar → le dice que lo atiende un asesor, se pausa en esa conversación (`wa_conversations.botPausado` + `botMotivo`), deja actividad «sistema» en el lead y manda correo `wa_traspaso` al asesor del lead.

**Se pausa también** cuando un asesor escribe a mano (texto, plantilla o adjunto). Se reactiva o pausa desde el chat de la ficha (POST `/leads/:id/whatsapp/asistente {activo}`).

## Imágenes y planos (2026-12-05)
El catálogo marca cada tipología con `[ref <id>]` y «imagen disponible» / «plano disponible» (solo JPG, PNG o PDF subidos al CRM; la webp no, WhatsApp no la acepta como imagen). La salida de Claude trae `adjuntos: [{tipologia, que: imagen|plano}]`, máx. 3 por respuesta; `enviarAdjuntos` comprueba que la tipología sea de la org, copia el archivo a privados/wa-out y lo manda con `enviarAdjunto` (porBot, sin usuario) con la leyenda «Proyecto · Tipología».

## Con el WhatsApp automático a leads de formularios
El lead llena el formulario → le llega la plantilla (services/wa-auto.ts, no pausa al asistente) → si responde se abre la ventana y contesta el asistente → traspasa al asesor cuando hace falta.

## Consumo y caché (2026-12-05)
Cada llamada a Claude (asistente y notas de voz) deja una fila en `usos_ia` con tokens y costo estimado en USD (`lib/uso-ia.ts`, tarifas de lista; migración `20261205190000_uso_ia`). Lo ve **solo la cuenta de Lucuma** (dev@lucumaagency.com) en Ajustes → WhatsApp → «Consumo de IA» (GET `/uso-ia`, 404 para cualquier otro usuario); desde la org `lucuma` ve todas las empresas. El sistema + catálogo + instrucciones van con `cache_control` y la hora y la conversación después, para leerlos de caché (si el bloque es corto la API no cachea). La clave `ANTHROPIC_API_KEY` es UNA de Lucuma para todas las orgs: el cliente no pone la suya.

## Reglas
- No cuenta como primer contacto: el SLA sigue corriendo para el asesor.
- Espera 7 s y contesta solo al último mensaje del cliente (agrupa mensajes seguidos). Antes de enviar vuelve a comprobar que no llegó otro ni contestó un asesor.
- Tope de 20 respuestas por conversación en 24 h; al llegar, traspasa.
- Solo dentro de la ventana de 24 h, con número activo y lead activo.
- Error de Claude: un reintento corto; si falla, traspasa (mejor una persona que un silencio).
- Corre como tarea desprendida (job `wa.bot.responder` lo dispara y vuelve): la cola va de a un job y no debe frenar los envíos de los asesores.
- Mensajes del bot: `wa_messages.porBot = true`, `userId` null; en el chat salen con «· asistente».

## Proveedor de IA: OpenAI o Claude (2026-12-05)
`env.asistenteWa.proveedor`: `WA_BOT_PROVEEDOR=openai|anthropic`; sin fijarlo, Anthropic si está `ANTHROPIC_API_KEY` y si no OpenAI con `OPENAI_API_KEY` (la misma de las notas de voz). OpenAI: Chat Completions con `response_format` json_schema estricto, modelo `WA_BOT_MODEL_OPENAI` (por defecto `gpt-4.1-mini`); caché automática por prefijo (sistema + catálogo en el mensaje de sistema). Sin ninguna clave, el asistente no contesta y Ajustes lo avisa. El consumo de los dos va a `usos_ia`. El resumen de notas de voz sigue siendo solo con Claude.

## Clave de IA propia de la empresa (2026-12-06)
Ajustes → WhatsApp → Asistente → «Clave de IA» (permiso `embudo.configurar`): la empresa pega su clave de OpenAI o Anthropic; se prueba listando modelos (no cuesta), se guarda cifrada en `organizations.iaProveedor` / `iaClaveEnc` (fuera de `settings`, que viaja al navegador) y solo se muestran los últimos 4. Manda sobre la del servidor; sin ninguna, el asistente no contesta. Su consumo va a `usos_ia` con `clavePropia = true`. Rutas GET/PUT/DELETE `/asistente/ia`. Migración `20261206120000_ia_clave_propia`. Sin saldo (429 de cuota) no se reintenta y la nota del lead dice «la cuenta de IA de la empresa/de Lucuma no tiene saldo»; 401 dice «la clave no es válida».

## Configuración
- `ANTHROPIC_API_KEY` (la misma de notas de voz). Modelo: `WA_BOT_MODEL`, por defecto `claude-opus-5-5`, effort low, salida JSON con esquema, `fallbacks: "default"`.
- Ajuste por org: `settings.asistenteWa = { activo, instrucciones }` (apagado por defecto).
- Ley 29733: los mensajes se envían a Anthropic (EE. UU.); declararlo en la política de privacidad.

## Desplegar
pull + `prisma:generate` + `prisma:deploy` (migración `20261205180000_asistente_whatsapp`, renombrada desde 20261102… para que vaya después de las ya aplicadas) + reiniciar. Requiere `ANTHROPIC_API_KEY` en el entorno de Plesk. Luego en Lucuma: Ajustes → WhatsApp → prender y escribir instrucciones (horario, dirección, preguntas frecuentes).

## Probado
En local con un Claude simulado (ANTHROPIC_BASE_URL): dos mensajes seguidos → una respuesta; pedido de visita → traspaso, pausa, actividad y correo encolado; pausado → no responde. No probado contra Claude real ni con Meta real. 2026-12-05: probado en local (Claude simulado) que manda texto + imagen de la tipología, ignora la webp y la tipología de otra org.

## Catálogo más completo (2026-12-21, rama `asistente-catalogo`, sin desplegar)
- **Información por proyecto o servicio**: pestaña «Asistente» en la ficha del proyecto (solo orgs con asistente). Campo `projects.infoAsistente`, máx. 4.000 caracteres, permiso `inventario.editar`. Migración `20261221120000_info_asistente`.
- **Tipo de unidad**: el catálogo dice si es departamento, estacionamiento, depósito, lote u oficina (solo vertical inmobiliaria) y el prompt pide no mezclarlos.
- **Tope de unidades**: de 80 a 300 una por una por proyecto, departamentos primero; el resto va resumido por tipo, tipología y moneda (cantidad, m² y precios), con el total real.
- Probado en local: catálogo con 320 unidades, guardado y pestaña en el navegador. No probado con una IA real.
- Pendiente: los datos `extra` de cada unidad o paquete se siguen cortando a 400 caracteres.
