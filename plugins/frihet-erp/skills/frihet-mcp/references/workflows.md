# Flujos de trabajo de Frihet

Aplica primero las reglas de SKILL.md y el contrato del servidor conectado.
Los nombres siguientes son ejemplos canónicos; descubre su equivalente agrupado
si el servidor lo usa. Un flujo no autoriza todas sus escrituras.

## Cobros pendientes

1. Define fecha de corte y empresa. Lee list_invoices con los filtros admitidos y
   completa la paginación. Incluye pagos parciales; no dependas únicamente de una
   etiqueta overdue. Usa get_invoice cuando falten vencimiento, moneda o saldo.
2. Obtén el saldo pendiente comprobado tras pagos y abonos. Excluye borradores,
   documentos cancelados y saldos no positivos del total de cobros exigibles.
   Separa vencidos, todavía no vencidos y datos desconocidos. Ordena por antigüedad
   y por saldo dentro de cada moneda, sin comparar monedas como si fueran iguales.
3. Muestra documento, cliente, vencimiento, saldo y moneda; totales por moneda,
   registros pendientes de verificar y cobertura de páginas. Prepara recordatorios
   únicamente como texto. Si se solicita un envío, comprueba que la herramienta
   disponible envía ese contenido, y valida destinatario, texto y autorización.
   send_invoice puede enviar la factura y no un recordatorio personalizable;
   no lo uses como sustituto si su contrato no lo admite.

## Documentos

1. Resuelve cliente y documento de origen; recupera contexto, conceptos, cantidades,
   precios, moneda y condiciones. Revisa el tratamiento fiscal en tax-guide.md.
   No supongas la moneda ni los impuestos por la ubicación del cliente.
   Para volver a facturar a un cliente existente, recupera su clientId (última
   factura con search_invoices/get_invoice, o list_clients) y pásalo a create_invoice
   sin reescribir nombre, NIF ni dirección. Si el contrato no admite clientId y
   create_invoice devuelve conflicto por nombre ambiguo, no reintentes con otro
   nombre: indica al usuario que hay clientes duplicados y que debe elegir en Frihet.
2. Presenta la propuesta con los campos conocidos y pendientes. «Prepara» no
   implica crear. Para una creación autorizada, usa create_invoice o create_quote
   con estado draft si su esquema lo permite; si la moneda requerida no se puede
   representar en el contrato actual, no guardes en la moneda por defecto.
3. Verifica ID, estado y cantidades devueltos. Los borradores reciben su número de
   factura al emitirse (drafts get their invoice number when issued): un borrador
   recién creado no tiene número; refiérete a él por su id y no cites ni inventes
   un número. Si se pierde la respuesta, consulta
   el estado antes de cualquier reintento; si el contrato admite idempotencyKey,
   reenvía la misma clave en el reintento. Para convertir un presupuesto, busca
   una operación explícita de conversión que preserve el vínculo y comprueba si
   ya existe una factura asociada. Si no está disponible, completa la conversión
   desde Frihet; no crees una factura copiando conceptos y alterando el presupuesto.

## Documentos más recientes

1. Para «últimas facturas» o «últimos presupuestos», resuelve empresa, fecha civil
   de corte y zona horaria. Para «hasta hoy», usa el día de la empresa; no asumas
   UTC ni incluyas fechas futuras. Si no puedes determinarlo, pregunta la fecha.
2. Solicita list_invoices o list_quotes con to igual a la fecha de corte y limit
   igual al número solicitado; para tres documentos, limit es 3. Usa from solo
   si se pidió una fecha inicial. El filtro de fecha activa la ordenación del
   servidor por issueDate descendente, documentNumber descendente y, en empate
   exacto, ID descendente. No ordenes una página de la consulta sin fechas para
   afirmar que contiene los últimos documentos de la empresa.
3. Si necesitas continuar, usa after con el cursor devuelto y conserva los filtros
   de fecha, cliente, serie y estado. No mezcles un cursor de la consulta por ID
   con una consulta por fecha. Sin rango de fechas, el servidor ordena por ID
   ascendente para incluir históricos incompletos; una página de esa consulta
   no acredita los últimos documentos. Continúa con nextCursor mientras siga
   llegando; no te guíes por total para suponer que quedan más filas visibles.
   El total puede contar documentos sin número que no aparecen en estas páginas.
   Una página completa puede dar un cursor que conduce a una última página vacía.
4. El rango fechado excluye históricos sin fecha o sin número almacenado
   (issueDate o documentNumber ausentes), incluidos borradores sin número.
   Un número vacío almacenado sí participa en la ordenación. Presenta el resultado
   como los documentos fechados disponibles hasta el corte. Si se necesita revisar
   todo el histórico, pagina sin rango hasta completar la cobertura y separa los
   registros sin fecha o número; no les inventes fecha ni orden de emisión.

For latest dated invoices or quotes, use the workspace civil cutoff as to and
request the required limit. Keep filters with each after cursor. Without a date
range the API uses ID order; sorting one page cannot establish the latest records.
Follow nextCursor while present, even if it ends in an empty page. The total
may count documents missing a number that cannot appear in the ordered pages.
Disclose missing date/number coverage and keep incomplete history separate.

## Revisión mensual

1. Define mes, empresa y zona horaria. Usa get_monthly_summary cuando esté
   disponible, comprobando qué incluye. Lee invoices y expenses del periodo con
   todas sus páginas cuando necesites detalle o contrastar la cobertura.
2. Separa facturación emitida de borradores y cancelaciones, base de impuestos,
   cobrado de pendiente y abonos de ingresos originales. Usa los importes y estados
   reales. No trates el total de una factura parcialmente pagada como cobrado o
   pendiente. Identifica gastos faltantes o sin validar y evita duplicar registros.
3. Presenta por moneda las métricas que puedas verificar y los documentos que las
   sustentan. Una diferencia aritmética entre facturas y gastos no acredita cierre
   contable, beneficio neto ni impuestos a presentar. Si la cobertura es parcial,
   no concluyas que el mes está cerrado. Propón acciones sin ejecutarlas.

## Otros flujos

Para clientes, productos, gastos y otros dominios, prepara los datos necesarios,
resuelve duplicados, muestra el cambio y respeta la autorización concreta. En un
lote, conserva el resultado individual de cada registro y señala fallos parciales.
La clasificación propuesta de un gasto requiere el catálogo real de categorías;
no garantiza deducibilidad. Una revisión no incluye modificar categorías,
conciliar movimientos, enviar documentos ni ejecutar recurrencias.
