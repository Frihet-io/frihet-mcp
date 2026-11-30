---
name: gastos
description: >-
  Review and record expenses and vendors in Frihet. Use for registrar gasto,
  revisar gastos, proveedores, gastos duplicados, a photo or PDF of a receipt
  or incoming supplier invoice, expense entry or supplier review. Distinguishes
  a proposed expense from an authorized saved record.
license: MIT
---

# Gastos y proveedores

Lee [las reglas de Frihet](../frihet-mcp/SKILL.md) antes de actuar.

Si la persona trae una foto o PDF de un ticket o una factura de proveedor,
indícale que escanee o suba el archivo en Gastos. Pídele que revise los datos
extraídos y el original en la app antes de confirmar. [Abrir Gastos en Frihet](https://app.frihet.io/expenses) · [Guía en español](https://docs.frihet.io/gastos/escaneo-ocr) · [English guide](https://docs.frihet.io/en/gastos/escaneo-ocr).

- **Gasto registrado.** Usa `get_expense` si tienes el ID o `list_expenses` para localizarlo por fecha y proveedor.
- **Captura pendiente o estado incierto.** Retoma la captura en Gastos. Usa la captura o el gasto existente para ese justificante, sin crear otro gasto ni emitir una factura de venta.
- **Datos verificados para un gasto nuevo.** Si todavía no hay captura ni gasto registrado, sigue el flujo de alta manual con la autorización de la persona.

Para revisar, resuelve periodo y empresa, recorre `list_expenses` y consulta
`get_expense` cuando falte detalle. Agrupa por categoría, proveedor y moneda
comprobada. Señala los justificantes o datos que quedan por revisar en la app
y los posibles duplicados con sus IDs. Una coincidencia por sí sola no prueba
un duplicado.

Para registrar un gasto autorizado, confirma descripción, importe en la unidad
del esquema, fecha y proveedor. Busca coincidencias antes de crearlo. No des
por deducible un gasto, inventes una fecha de pago ni marques como pagado algo
que solo se ha registrado. Si falta tratamiento fiscal, deja esa decisión
pendiente; el valor por defecto de un campo no prueba que sea correcto.

Usa `create_expense` o `update_expense` solo para los cambios concretos pedidos.
Revisa sus efectos configurados: incluso un alta puede disparar webhooks.
Lee el resultado con `get_expense` y devuelve el ID, los campos guardados y lo
pendiente. Si el resultado es incierto, consulta antes de repetir.

`list_vendors`, `get_vendor`, `create_vendor` y `update_vendor` permiten gestionar
proveedores con la misma comprobación de identidad y alcance. No atribuyas OCR,
carga de adjuntos, borrado de gastos ni transferencias a este flujo: esas
capacidades no se deducen de las herramientas anteriores.
