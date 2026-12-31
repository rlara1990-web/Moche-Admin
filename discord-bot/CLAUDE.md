# Bot de facturas de Moche Verde (Discord)

Bot de Node.js (discord.js) que lee fotos o PDF de facturas de proveedores publicadas en Discord, las interpreta con Gemini y las guarda en la misma base de Supabase que usa el ERP (carpeta raíz de este repo, `index.html`). Este bot vive en la subcarpeta `discord-bot`.

## Cómo trabajar

- Para cada cambio: rama, commit y pull request. Rodrigo revisa y hace el merge. Nada de push directo a la rama principal.
- Rodrigo habla en español. Los mensajes del bot en Discord van en inglés (Zac no habla español).
- Antes de añadir alcance o cambiar el diseño, propón y espera el visto bueno.
- Al terminar, di si solo comprobaste que el código compila o si lo probaste de verdad. Probar de verdad requiere el bot desplegado y conectado a Discord, Gemini y Supabase, así que normalmente no se puede probar desde aquí.

## Seguridad

- El repo es público. No subas nunca `.env`, claves ni tokens. Las variables van solo en la pestaña Variables del servicio en Railway (o en el `.env` local si se ejecuta en un PC).
- El bot usa la clave `service_role` de Supabase, que se salta las reglas de acceso (RLS). Es una clave maestra: úsala solo en este bot, nunca en el `index.html` del ERP ni en código que se publique en la web.
- No escribas IDs de canales de Discord ni NIF en el código ni en la documentación. Los canales de cada festival se leen de la base (`events.discord_channel_id`).

## Cómo se ejecuta

- Antes corría en el PC de Rodrigo, arrancado desde PowerShell con `npm start` (ejecuta `node --env-file=.env index.js`, necesita Node 20.6 o superior).
- Ahora corre en Railway (ya no en el PC): servicio conectado al repo `rlara1990-web/Moche-Admin`, rama `main`, Root Directory `discord-bot`. El despliegue automático estaba desactivado, así que un merge no actualiza el bot por sí solo: hay que desplegar el último commit desde Railway (o activar el auto deploy). Los logs se ven en Deploy Logs.
- Solo debe haber una copia del bot encendida a la vez. Si hay dos, cada factura se procesa dos veces.
- Al arrancar, y tras una caída de conexión, revisa los últimos mensajes de cada canal registrado y procesa las facturas publicadas mientras estaba apagado. Los días hacia atrás los marca `CATCHUP_DAYS` (defecto 14; se configuró a 45). Si el bot pierde la conexión mucho tiempo, conviene reiniciarlo para repetir ese catch-up.
- Gemini: modelo principal `GEMINI_MODEL` (defecto `gemini-3.5-flash-lite`) y de respaldo `GEMINI_FALLBACK_MODEL` (defecto `gemini-3.5-flash`; `gemini-2.5-flash` ya está retirado y da 404). Ante 503 o 429 reintenta con pausas de 5, 15, 45 y 90 s; si el principal sigue dando 503, prueba el de respaldo y lo avisa en el hilo. Cada lectura correcta deja en el log una línea `Read invoice ... with <modelo> in Ns`.
- Si la lectura falla, el hilo muestra un botón Retry (funciona aunque el bot se reinicie). El catch-up no reintenta solo las facturas que fallaron.
- El resumen avisa si la fecha leída es futura o tiene más de 60 días (`DATE_WARN_DAYS`). Solo avisa, no bloquea.
- Durante un redespliegue en Railway puede haber dos copias del bot unos segundos. Si el hilo ya existe, la segunda copia no dice nada y solo lo apunta en el log.

## Latido (`bot_status`)

- `heartbeat.js` actualiza cada hora una única fila de `bot_status` (`last_seen_at`), solo si está conectado a Discord. También apunta el arranque, la última factura leída y el último error (lectura, guardado o catch-up).
- Una tarea programada de Claude lee esa fila cada 3 días y avisa si la última señal tiene más de 2 horas o hay errores recientes. No reinicia el bot.
- La tabla no tiene políticas RLS a propósito: la web no la lee.

## Cómo funciona

- Vigila los canales de facturas: uno por festival (campo "Discord invoice channel ID" del evento en el ERP, se busca en la base en cada mensaje) y, opcionalmente, un canal general (`DISCORD_GENERAL_INVOICE_CHANNEL_ID`). En el canal general las facturas se guardan como costes compartidos de la temporada `DISCORD_GENERAL_SEASON` (defecto 2027), con la categoría "Setup" preseleccionada.
- Por cada mensaje con foto o PDF abre un hilo, lee la factura con Gemini y publica un resumen con botones: quién pagó (Rodrigo, Zac, Moche Verde), categoría (Ingredients, Festival fee, Staff, Truck, Transport, Setup, Misc) y Save o Discard. No escribe nada hasta que se pulsan Save y las dos elecciones.
- QR fiscal (`qr.js`): si alguna foto tiene un QR fiscal portugués legible, la fecha, el número, el NIF del comprador, el IVA por tipo y el total salen de ahí y mandan sobre lo que lea Gemini. El proveedor y los productos los sigue leyendo Gemini, porque el QR no los trae. Si los totales no coinciden, o es una nota de crédito, un documento anulado o algo que no es factura, avisa y la marca "Needs review". Si no hay QR legible, funciona solo con Gemini. Todavía no lee el QR de los PDF. Usa `zxing-wasm` y `sharp`.
- Un mensaje es una factura: todas las fotos de un mismo mensaje (hasta 8) son páginas de la misma factura. Si parece una página parcial (subtotal sin total final), lo avisa y no guarda nada.
- Al guardar crea la factura en `receipts` (el trigger de la base asigna el número interno MV-AAAA-NNNN), una línea por tipo de IVA en `receipt_lines`, y las líneas de artículos en `purchase_items` (solo para la categoría Ingredients/produce). Sube las páginas al bucket privado `invoices` (`<año>/<número>/page-N`); si la subida falla, no guarda nada.
- Botón "IVA not deductible" (se activa y desactiva): para compras personales. Guarda todas las líneas de la factura con `iva_deductible = false`, IVA 0 y el bruto como coste, igual que el formulario del ERP; por defecto el IVA es deducible.
- Aviso de duplicado: busca facturas con el mismo número del proveedor (guardado en la nota como `[ref:...]`), con el mismo ATCUD (código único del documento, en la nota como `[atcud:...]`) o con mismo proveedor, fecha y total. Solo avisa, nunca bloquea. El botón pasa a "Save anyway".
- Botón "Save prices only": guarda solo las líneas de precios y las páginas, sin crear gasto, para facturas que ya están en la contabilidad.
- Las confirmaciones pendientes viven en memoria: si el bot se reinicia, los botones viejos dejan de funcionar y el catch-up los vuelve a preguntar en su hilo.
- Nunca edita ni borra facturas existentes. Solo inserta, y si algo falla a medias, borra la factura parcial.

## Dependencias de la base de datos

El bot necesita que estén ejecutados en Supabase estos scripts del ERP: `sql_invoice_files.sql` (columna `receipt_files` y bucket `invoices`) y `sql_prices_only.sql`. El latido necesita `sql_bot_status.sql` (en esta carpeta); sin él, el bot funciona igual y solo apunta el error en el log. Si cambias lo que el bot guarda, avisa a Rodrigo para que ejecute el SQL correspondiente a mano.

## Pendiente

- Aplicar los alias de ingredientes del ERP al guardar, usar el código de artículo como clave de alias y comparar precios entre proveedores. Hoy solo avisa si el precio se desvía más de un 50 % del último del mismo proveedor.
