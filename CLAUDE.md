# Moche Verde Admin (ERP)

Back-office de Moche Verde, un negocio de comida peruana en festivales de música de Portugal (Rodrigo y Zac, 50/50). Publicado en admin.mocheverde.com con GitHub Pages. Lo usan Rodrigo y Zac con un login compartido.

## Cómo trabajar

- Para cada cambio: crea una rama, haz commit y abre un pull request. Nada de push directo a la rama principal. Rodrigo revisa y hace el merge.
- Rodrigo habla en español. La interfaz de la app va siempre en inglés (Zac no habla español).
- Antes de cambiar el diseño o añadir alcance que no se pidió, propón y espera el visto bueno. Si hay una forma mejor de hacer algo, dilo.
- Prioridad: que la app funcione bien y guarde bien los datos. Los importes de temporadas cerradas ("euros más euros menos") no son prioridad.
- Al terminar, di si solo revisaste que el JavaScript compila o si lo probaste con datos reales. No afirmes que funciona sin haberlo probado.

## Arquitectura

- Un único `index.html` (HTML, CSS y JS juntos), sin build ni dependencias nuevas. Mantenlo así salvo que Rodrigo diga otra cosa.
- Datos en Supabase (proyecto "Moche-Verde-Admin"), leídos desde el navegador con la clave pública anon y RLS. La clave `service_role`, tokens y contraseñas no deben aparecer nunca en este repo (el sitio es público).
- Función Edge `ai-assist` en Supabase (Gemini): lee facturas y contratos. Solo responde a usuarios con sesión: el ERP envía el token de la sesión en cada petición (`callAI()`). Se despliega pegando el código en el editor del panel de Supabase, no desde este repo.
- Bot de Discord (carpeta `discord-bot` de este repo): lee fotos de facturas con Gemini y las guarda en la misma base. Corre en Railway y deja un latido cada hora en la tabla `bot_status`.
- Tablas principales: `events`, `sales_lines`, `receipts`, `receipt_lines`, `purchase_items`, `staff_shifts`, `event_contracts`. Almacenamiento privado: buckets `invoices` y `contracts`. Si existe `schema.sql`, es la referencia del esquema.
- Los cambios de base de datos se entregan como un archivo `sql_*.sql` que Rodrigo ejecuta a mano en Supabase. Avísale siempre que un cambio lo necesite.

## Módulos

Menú agrupado: Overview, Operations, Money, Kitchen.

- **Events**: lista de festivales y formulario (incluye la regla de comisión, el canal de Discord y los días extra).
- **Finance** (con selector de festival): tres pestañas. Pre-season costs; Festival comparison (cadena de resultados en euros y columna "Fee check"); Season balance (resultado de la temporada y quién pagó).
- **Reports**: pestañas Spend, Detail e IVA, con desglose por factura.
- **Staff**: fichaje (clock in/out), resumen de horas y coste, y mapa de cobertura por hora.
- **Suppliers**: proveedores, historial de compras y tendencia de precios.
- **Ingredients**: matriz de precios por proveedor, sin IVA. Cola "Items to match" para emparejar líneas de factura con ingredientes.
- **Contracts**: se sube el PDF del contrato por festival y la IA extrae la regla de comisión y las fechas.
- Selector de temporada (2026, 2027, All seasons) que filtra Dashboard, Events, Finance, Staff y Reports.

## Reglas de negocio

**Facturas y costes**
- Una categoría por factura: Ingredients (produce), Festival fee, Staff, Truck, Transport, Setup, Misc. "Paid by" es obligatorio (Rodrigo, Zac o Moche Verde).
- El importe se introduce por tipo de IVA (6, 13 y 23 %). El IVA se calcula como bruto ÷ (1 + tipo) y se puede editar.
- Los costes compartidos de pre-temporada son facturas normales sin festival (`is_shared` + temporada). Se reparten entre los festivales de esa temporada según su parte de los ingresos.
- Numeración interna MV-AAAA-NNNN, asignada por un trigger de la base de datos. El trimestre es el trimestre natural de la fecha de emisión.
- Los costes de personal salen de las horas de los turnos por la tarifa, más bonus, en vivo.
- La comisión del festival es una factura normal con IVA del 23 %. Las facturas de procesadores de pago (Zig, SIBS, etc.) se excluyen del "Fee check" por nombre del proveedor.
- Los ingresos tienen una sola regla: líneas de venta netas, si no hay, importe manual neto, si no, ingresos del evento.

**Pestaña Sales (BI por festival)**
- Un "bowl" es cualquier línea cuyo nombre contiene "bowl", sin descuentos, depósitos de vasos ni extras (función `classifySale()`). En Waking Life las proteínas vendidas aparte (tofu, black bean, etc.) forman parte del plato.
- Las horas se muestran en hora de Lisboa (Europe/Lisbon), no en UTC. Los días siguen usando UTC.
- "Sales per day" y "Sales by hour" tienen un selector de métrica: Euros, Bowls, Watermelon slice, Tigers Milk Shot y Moonboy. Los botones de producto solo aparecen si el festival tiene ventas de ese producto. "Extra Watermelon" es un topping del bowl y no cuenta como slice. Las líneas que empiezan por "Discount:" nunca se cuentan.
- Tarjeta "Peak hour": máximo de bowls en una sola hora, sin contar los días extra.
- Los días extra (camping, etc.) se marcan en `events.extra_days` y se excluyen de los promedios por día.
- Los Moonboy son bebidas compradas para reventa: sus facturas (por proveedor) se separan del coste por bowl.

## Convenciones de interfaz

- Tablas ordenables con clic, números alineados a la derecha, cabeceras fijas.
- Avisos con toasts y confirmaciones dentro de la app; nada de `alert()` ni `confirm()` del navegador.
- Es útil también en el móvil para consultar y cargar datos. Lo pesado se hace desde el PC.

## Pendiente

- Eventos 2027 (hasta ahora solo existe Waking Life 27, de prueba).
- El bot todavía no aplica alias de ingredientes al guardar ni compara precios entre proveedores.
- Borrar filas heredadas de comisión y personal automáticos y los datos TEST de personal, cuando Rodrigo lo pida.
- Versión B de Sales (personal frente a ventas por hora, comparación entre festivales): ofrecida, no pedida.
