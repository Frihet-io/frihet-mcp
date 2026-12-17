---
name: gastos
description: >-
  Spot possible duplicate expenses and review suppliers in Frihet. Use for
  revisar gastos, registrar gasto, proveedores, gastos duplicados, expense
  entry, supplier review or a receipt photo or PDF. Guide receipt uploads in
  the app and verify any authorized expense entry.
license: MIT
---

# Gastos y proveedores

Lee [las reglas de Frihet](../frihet-mcp/SKILL.md) antes de actuar.

Si la persona trae una foto o PDF de un ticket o una factura de proveedor,
indícale que escanee o suba el archivo en Gastos. Pídele que revise los datos
extraídos y el original en la app antes de confirmar.

- **Gasto registrado.** Usa `get_expense` si tienes el ID o `list_expenses` para localizarlo por fecha y proveedor.
- **Captura pendiente o estado incierto.** Retoma la captura en Gastos. Usa la captura o el gasto existente para ese justificante, sin crear otro gasto ni emitir una factura de venta.
- **Datos verificados para un gasto nuevo.** Si todavía no hay captura ni gasto registrado, sigue el flujo de alta manual con la autorización de la persona.

Para revisar, resuelve periodo y empresa, recorre `list_expenses` y consulta
`get_expense` cuando falte detalle. Agrupa por categoría, proveedor y moneda
comprobada. Señala los justificantes o datos que quedan por revisar en la app
y los posibles duplicados con sus IDs. Compara fecha, proveedor, importe,
moneda y referencia del justificante si consta. Para cada pareja, indica qué
coincide, qué difiere y qué debe comprobar la persona. Evita marcar como
duplicados dos cargos solo por compartir importe. Una revisión no autoriza
guardar, modificar ni eliminar registros.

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
