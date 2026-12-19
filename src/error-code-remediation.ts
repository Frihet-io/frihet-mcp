// Static remediation hints keyed by backend error code. Lives outside tools/shared.ts so
// src/client.ts can read the key set without an import cycle (shared.ts imports client.ts).

/**
 * Static, provider-independent remediation hints keyed by normalized backend
 * `errorCode`. Never interpolate `error.message`, `error.detail`, or IDs here.
 */
export const STATIC_ERROR_CODE_REMEDIATION: Readonly<Record<string, string>> = {
  IDEMPOTENCY_KEY_REUSED:
    "The same Idempotency-Key was reused with a different request payload. Reconcile the existing record before deciding whether to retry with a new key. / La misma Idempotency-Key se reutilizó con otros parámetros. Consulta el registro existente antes de decidir si reintentar con una nueva clave.",
  INVOICE_STATUS_PRECONDITION_FAILED:
    "The invoice status changed or does not allow this operation. Read the invoice with get_invoice before retrying. / El estado de la factura cambió o no permite esta operación. Consulta la factura con get_invoice antes de reintentar.",
  INVOICE_REVISION_PRECONDITION_FAILED:
    "The invoice was modified concurrently (stale revision). Read the latest invoice with get_invoice before retrying. / La factura fue modificada concurrentemente. Consulta la última versión con get_invoice antes de reintentar.",
  TRANSACTION_CONFLICT:
    "Concurrent update conflict on this record. Read the current record state before retrying. / Conflicto de actualización concurrente en este registro. Consulta el estado actual antes de reintentar.",
  CLIENT_NAME_AMBIGUOUS:
    "Several clients in this workspace share that name, so no draft was created and no document number was reserved. Identify the intended client (for example from its most recent invoice) and retry with its clientId (with a NEW idempotencyKey if you sent one); if this connector does not accept clientId, ask the user to resolve the duplicate contacts in Frihet first. / Varios clientes comparten ese nombre: no se creó ningún borrador ni se reservó número. Identifica el cliente correcto (p. ej. por su última factura) y reintenta con su clientId (con una idempotencyKey NUEVA si enviaste una); si este conector no admite clientId, pide al usuario que resuelva los contactos duplicados en Frihet.",
  CLIENT_NOT_FOUND_BY_NAME:
    "No client matches that name and client creation was disabled, so nothing was created or numbered. Check the name or pass the clientId of an existing client. / Ningún cliente coincide con ese nombre y la creación estaba desactivada: no se creó ni numeró nada. Revisa el nombre o pasa el clientId de un cliente existente.",
  CLIENT_NOT_FOUND:
    "No client with that clientId exists in this workspace; if this was an invoice creation, nothing was created or numbered. Look the client up with list_clients (or from one of its previous invoices) and retry with a valid clientId, or send clientName instead. / No existe ningún cliente con ese clientId en este espacio de trabajo; si era la creación de una factura, no se creó ni numeró nada. Búscalo con list_clients (o en una factura anterior) y reintenta con un clientId válido, o envía clientName.",
  ALREADY_ISSUED:
    "This document has already been issued and cannot be issued or edited as a draft again. Read the current record or create a credit note if rectification is needed. / Este documento ya fue emitido y no puede volver a emitirse o editarse como borrador. Consulta el registro actual o crea una rectificativa si corresponde.",
  PERIOD_CLOSED:
    "The target fiscal/accounting period is closed. Check the accounting period status before retrying in an open period. / El periodo fiscal/contable está cerrado. Comprueba el estado del periodo antes de reintentar.",
  ORIGINAL_INVOICE_IS_DRAFT:
    "A credit note cannot be created for a draft invoice. Issue or finalize the original invoice first, or edit/delete the draft directly. / No se puede crear una rectificativa sobre una factura en borrador. Emite primero la factura original o edita/elimina el borrador.",
  ORIGINAL_INVOICE_FULLY_CREDITED:
    "The original invoice has already been fully credited. Read the invoice and existing credit notes before taking further action. / La factura original ya ha sido abonada en su totalidad. Consulta la factura y sus rectificativas antes de continuar.",
  INVOICE_CANCELLED:
    "The invoice is cancelled and cannot be issued, so do not retry. If the work still has to be invoiced, create a new invoice. / La factura está cancelada y no se puede emitir: no lo reintentes. Si el trabajo aún se tiene que facturar, crea una factura nueva.",
  INVOICE_STATE_CHANGED:
    "The invoice changed while it was being issued. Read it with get_invoice before issuing it again. / La factura cambió mientras se emitía. Consúltala con get_invoice antes de volver a emitirla.",
  UNKNOWN_SERIES_ID:
    "The numbering series that was sent or stored is not configured in this workspace, so this request issued and changed no document. Use a series that is configured, or none. If the document already exists, read it before doing anything else: it can be already issued. / La serie de numeración enviada o guardada no está configurada en este espacio de trabajo, así que esta solicitud no emitió ni cambió ningún documento. Usa una serie configurada, o ninguna. Si el documento ya existe, consúltalo antes de hacer nada más: puede estar ya emitido.",
  MISSING_FISCAL_INFO:
    "The workspace has no fiscal details, so the PDF cannot be generated. A person must add the business name and the tax ID in the Frihet app; after that, ask for the PDF again. / El espacio de trabajo no tiene datos fiscales, así que no se puede generar el PDF. Una persona debe añadir la razón social y el NIF en la app de Frihet; después, vuelve a pedir el PDF.",
  ALREADY_CLOCKED_IN:
    "This employee already has an open shift or an entry for today, so no new entry was created. Do not retry. / Este empleado ya tiene un turno abierto o un fichaje de hoy, así que no se creó otro. No lo reintentes.",
  ALREADY_CLOCKED_OUT:
    "Nothing changed: this entry, or the shift of today, is already closed. Do not retry. An entry from an earlier day can still be open, and this server cannot read it: ask a person to review it in the Frihet app. / No cambió nada: este fichaje, o el turno de hoy, ya está cerrado. No lo reintentes. Un fichaje de un día anterior puede seguir abierto, y este servidor no puede leerlo: pide a una persona que lo revise en la app de Frihet.",
  NO_ACTIVE_SHIFT:
    "Nothing changed: the API found no open shift for today. Do not retry. An entry from an earlier day can still be open, and this server cannot read it: ask a person to review it in the Frihet app. / No cambió nada: la API no encontró ningún turno abierto de hoy. No lo reintentes. Un fichaje de un día anterior puede seguir abierto, y este servidor no puede leerlo: pide a una persona que lo revise en la app de Frihet.",
  PLAN_UPGRADE_REQUIRED:
    "This action requires a higher Frihet workspace plan. Check current plan limits with get_business_context and upgrade the workspace plan if needed. / Esta acción requiere un plan superior de Frihet. Revisa los límites del plan actual con get_business_context.",
  EXPENSE_LEDGER_POSTED_NOT_DELETABLE:
    "This expense already has live entries posted to the general ledger and cannot be deleted via API or MCP. Use the Frihet web app to reverse the ledger posting and delete the expense. / Este gasto ya tiene asientos vivos contabilizados en el libro diario y no puede eliminarse por API o MCP. Usa la aplicación web de Frihet para revertir el asiento y eliminar el gasto.",
  EXPENSE_BOOKED_NOT_DELETABLE:
    "This expense has a vendor invoice number (booked) and cannot be deleted via API or MCP. Use the Frihet web app to manage or reverse the booked expense. / Este gasto tiene un número de factura de proveedor (contabilizado) y no puede eliminarse por API o MCP. Usa la aplicación web de Frihet para gestionarlo o revertirlo.",
  EXPENSE_BILLED_INVOICE_NOT_DELETABLE:
    "This expense is linked to an issued or locked invoice and cannot be deleted via API or MCP. Inspect or rectify the linked invoice in the Frihet web app first. / Este gasto está vinculado a una factura emitida o bloqueada y no puede eliminarse por API o MCP. Revisa o rectifica primero la factura vinculada en la aplicación web de Frihet.",
  PO_BILLED_EXPENSE_NOT_DELETABLE:
    "This expense was billed from a purchase order and cannot be deleted via API or MCP. Manage it from the originating purchase order in the Frihet web app. / Este gasto fue facturado desde un pedido de compra y no puede eliminarse por API o MCP. Gestiónalo desde el pedido de compra de origen en la aplicación web de Frihet.",
};

/**
 * Codes `normalizeApiError` may read from an envelope's `code` when `error` is prose: the keys
 * above plus IDEMPOTENCY_REQUEST_IN_PROGRESS, which handleToolError treats as "outcome unknown"
 * (it has no static hint, so it is not a key of the table).
 */
export const ENVELOPE_PROMOTED_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(STATIC_ERROR_CODE_REMEDIATION),
  "IDEMPOTENCY_REQUEST_IN_PROGRESS",
]);
