# Frihet para Claude

¿Qué facturas necesitan seguimiento hoy? Pide a Claude que compruebe el saldo
tras pagos y abonos y te prepare un recordatorio. Tú decides si enviarlo.

## Conecta tu cuenta

1. **Añade Frihet** desde el directorio de Claude. Si ves «Se ha añadido Frihet»
   junto a «No conectado», ya tienes las ocho guías. Falta vincular tu cuenta.
2. **Pulsa Conectar** junto a `frihet`. También puedes ir a **Finalizar configuración**
   y elegir **Añadir…**. Si Claude muestra «Añadir conector personalizado», revisa
   los datos que ya aparecen y pulsa **Continuar** para usar el conector incluido.
3. **Inicia sesión en Frihet** con tu correo verificado. Comprueba la cuenta y
   los permisos antes de autorizar el acceso. Vuelve a Claude y pulsa **Probar en chat**.

Para comprobar que el conector responde sin consultar registros, prueba esto.

> Consulta solo el catálogo de Frihet. Dime tres áreas disponibles sin leer datos del negocio ni hacer cambios.

Que aparezca un área indica que el conector la ofrece. Tu plan y tus permisos
determinan qué operaciones puedes usar en cada empresa.

## Tres consultas para empezar

- **Cobros** · «En Frihet, ¿qué facturas están vencidas hoy? Separa los saldos por moneda, ten en cuenta los pagos y abonos y redacta un recordatorio para la más antigua con saldo verificado. No guardes ni envíes nada».
- **Gastos** · «Revisa los gastos del mes pasado en Frihet. ¿Cuáles podrían estar duplicados y qué debería comprobar? No cambies nada».
- **Resumen mensual** · «Resume el mes pasado en Frihet por moneda. Separa lo facturado, lo cobrado en el mes y lo pendiente. Señala los datos que faltan. Solo lectura».

## Si la conexión se interrumpe

- Si ya añadiste el conector, vuelve a **Conectar** y revisa la cuenta y la
  verificación del correo antes de crear otra conexión.
- Si falta acceso a una función, comprueba la empresa y tus permisos en Frihet.
  Si el servicio no está disponible temporalmente, vuelve a intentarlo más tarde.
- Si persiste el problema, indica a [soporte](https://claude-mcp.frihet.io/support)
  el paso, la hora y el error sin datos personales. Si la página no abre, escribe
  [al equipo de soporte](mailto:support@frihet.io). No compartas contraseñas,
  claves, códigos de acceso ni enlaces de autorización.

## Quick start in English

Add Frihet in Claude and select **Connect** next to `frihet`. If you see **Finish setup**,
choose **Add** for the included connector and review the prefilled details. Sign in
to Frihet with a verified email, check the permissions and return to Claude.

> Check only the Frihet tool catalog. Name three available areas without reading business records or making changes.

- **Receivables** · “Which invoices are overdue today in Frihet? Group balances by currency, account for payments and credits and draft a reminder for the oldest verified balance. Do not save or send anything.”
- **Expenses** · “Review last month’s expenses in Frihet. Which entries might be duplicates and what should I check? Make no changes.”
- **Monthly review** · “Summarize last month in Frihet by currency. Separate amounts billed, payments received during the month and outstanding balances. Flag missing data. Read only.”

If the connector is still disconnected, check your account and email verification.
For missing permissions, check the active workspace. For a temporary outage, try
again later. Share only the step, time and sanitized error with
[support](https://claude-mcp.frihet.io/support) or
[email the support team](mailto:support@frihet.io). Keep credentials and sign-in links private.

## Qué puedes hacer

| Necesidad | Ejemplo de petición | Resultado esperado |
| --- | --- | --- |
| Facturas y presupuestos | «Prepara el presupuesto para este cliente con los conceptos acordados» | Propuesta y, si lo autorizas, borrador guardado |
| Cobros | «Revisa los vencimientos y redacta los recordatorios» | Saldos verificados por moneda y textos preparados |
| Gastos y proveedores | «Registra este gasto con estos datos» | Registro verificado, con importe, fecha e ID |
| Bancos | «Revisa los movimientos y propone conciliaciones» | Posibles coincidencias y diferencias por comprobar |
| CRM | «Ponme al día sobre este cliente y guarda esta nota» | Contexto de sus registros y nota guardada con verificación |
| Revisión mensual | «Cómo fue septiembre y qué debería resolver» | Resumen con cobertura, incidencias y próximos pasos |
| Operaciones | «Revisa las horas del equipo o los tickets pendientes» | Lectura del módulo y acciones específicas según permisos |

Las ocho guías cubren `frihet-mcp`, `documentos`, `cobros`, `gastos`, `tesoreria`,
`clientes`, `revision-mensual` y `operaciones`. Describe la tarea en tu idioma.
Claude consulta las herramientas disponibles en tu conexión.

## Cambios claros y resultados comprobados

Puedes pedir una revisión o una propuesta sin guardar ni enviar nada.
Una petición expresa de guardar un cambio concreto puede autorizarlo si todos
los datos están claros. Al guardar un borrador pueden activarse eventos en
Frihet. Para identificar una factura sin número, usa el ID que devuelve Frihet.
Los envíos, cambios de equipo, recurrencias y operaciones fiscales requieren
su propia autorización.

Los importes se separan por moneda. Una factura parcialmente pagada requiere
comprobar su saldo. Un informe con páginas pendientes es parcial.
Los creadores actuales de facturas, presupuestos y gastos expresan importes en
EUR. Una propuesta en otra divisa necesita una operación que pueda representarla.
Una escritura con resultado desconocido se consulta antes de repetirla.

El catálogo excluye transferencias de dinero, operaciones diferidas, rutas de
factura electrónica no disponibles para esta conexión, determinados borrados y
artefactos PDF/XML que no puedan sanearse. Conciliar o registrar un pago no
mueve fondos. Una revisión fiscal no equivale a presentar ni garantiza aceptación
por una autoridad. El detalle de cada herramienta determina sus efectos reales.

## Datos y soporte

El paquete aporta instrucciones y la conexión remota. No instala ejecutables,
hooks ni procesos locales. Anthropic recibe los parámetros y resultados de las
herramientas bajo las condiciones de tu cuenta. Cloudflare gestiona OAuth y
sesiones. Firebase Authentication verifica la identidad y el backend de Google
Cloud procesa los registros de Frihet. El host Claude desactiva Langfuse.

Las escrituras pueden generar eventos de negocio en PostHog EU, notificaciones
por Novu, envíos o webhooks según la operación y la configuración del workspace.
Revisa esos efectos antes de autorizarlos. Los resultados de Claude omiten campos
sensibles de la política compartida, incluidos identificadores fiscales, IBAN,
secretos, `documentNumber` y `verifactuHash`. El texto libre puede contener otros
datos personales. Utiliza solo los necesarios.

[Documentación](https://docs.frihet.io/desarrolladores/mcp-server) ·
[Soporte](https://claude-mcp.frihet.io/support) ·
[Privacidad](https://www.frihet.io/es/privacy) ·
[Condiciones](https://www.frihet.io/es/terms) ·
[Contacto](mailto:contact@frihet.io)
