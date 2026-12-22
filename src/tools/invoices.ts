/**
 * Invoice tools for the Frihet MCP server.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { InvoicePaymentLinkOutputSchema, paymentLinkInvoiceId, projectInvoicePaymentLinkOutput } from "../invoice-payment-link.js";
import { invoiceIssueResultOutput, invoiceSeriesListOutput, cursorUnsupportedResult } from "./shared.js";
import { withToolLogging, confirmationRequiredError, invoiceNotMarkedPaidResult, formatPaginatedResponse, partialScanText, formatRecord, listContent, getContent, mutateContent, enrichResponse, READ_ONLY_ANNOTATIONS, CREATE_ANNOTATIONS, UPDATE_ANNOTATIONS, DELETE_ANNOTATIONS, paginatedOutput, documentDeleteResultOutput, invoiceItemOutput, actionResultOutput, creditNoteResultOutput, pdfResultOutput, einvoiceResultOutput } from "./shared.js";

const invoiceItemSchema = z.object({
  description: z.string().trim().min(1).max(500).describe("Description of the line item / Descripcion del concepto"),
  quantity: z.number().finite().min(0.0001).max(1_000_000).describe("Quantity / Cantidad"),
  unitPrice: z.number().finite().min(0).max(10_000_000).describe("Unit price in EUR / Precio unitario en EUR"),
}).strict();

function documentResultMetadata(result: {
  id: string;
  contentType: string;
  sizeBytes: number;
  filename?: string;
}): Record<string, unknown> {
  return {
    id: result.id,
    contentType: result.contentType,
    sizeBytes: result.sizeBytes,
    ...(result.filename ? { filename: result.filename } : {}),
  };
}

// Optional client-identity fields the Frihet API accepts on invoice/quote
// create+update. When clientId is supplied the server snapshots the stored
// client record; the other fields can override document-specific details.
const clientIdentityFields = {
  clientId: z
    .string()
    .optional()
    .describe("Existing client ID — stored client details are used for the document / ID de cliente existente"),
  clientTaxId: z
    .string()
    .optional()
    .describe("Client tax ID (NIF/CIF/VAT) shown on the invoice / NIF/CIF del cliente"),
  clientAddress: z
    .string()
    .optional()
    .describe("Client billing address shown on the invoice / Direccion fiscal del cliente"),
};

// Optional Spanish fiscal fields the Frihet API accepts on invoice create+update.
// irpfRate is the freelancer withholding (retencion IRPF) — critical for ES
// autonomos; equivalenceSurchargeRate is recargo de equivalencia.
const invoiceFiscalFields = {
  irpfRate: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("IRPF withholding % (retencion autonomo ES, e.g. 15 or 7) / Retencion IRPF %"),
  equivalenceSurchargeRate: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Recargo de equivalencia % (ES retail regime) / Recargo de equivalencia %"),
  clientLocation: z
    .enum(["peninsula", "canarias", "ceuta_melilla", "eu", "world"])
    .optional()
    .describe("Fiscal zone driving IVA vs IGIC vs exempt / Zona fiscal (IVA/IGIC/exento)"),
  prepayment: z
    .number()
    .min(0)
    .optional()
    .describe("Prepaid/advance amount already collected in EUR / Anticipo cobrado en EUR"),
  discountRate: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Global discount % applied to the invoice / Descuento global %"),
  seriesId: z
    .string()
    .optional()
    .describe("Invoice numbering series ID / ID de serie de numeracion"),
  documentNumber: z
    .string()
    .max(50)
    .optional()
    .describe("Own number, kept as given, for an invoice issued now; not to copy ones issued in another program / Numero propio, tal cual, para una factura que se emite ahora; no para copiar las ya emitidas en otro programa"),
  poNumber: z
    .string()
    .optional()
    .describe("Client purchase-order reference / Numero de pedido del cliente"),
  operationType: z
    .enum(["service", "goods"])
    .optional()
    .describe("Operation type (service or goods) / Tipo de operacion"),
  fiscalTreatment: z
    .enum(["not_subject_location", "export_exempt"])
    .optional()
    .describe("Explicit fiscal treatment declared by the user; never inferred / Tratamiento fiscal declarado expresamente por el usuario; nunca inferido"),
};

export function registerInvoiceTools(server: McpServer, client: IFrihetClient): void {
  server.registerTool(
    "get_invoice_payment_link",
    {
      title: "Get Invoice Payment Link",
      description:
        "Read the signed client payment portal URL and canonical server balance with read scope. " +
        "Unknown balances remain null. Does not issue, email, charge, create Checkout sessions or mark paid. " +
        "/ Lee el enlace firmado al portal de cobro y el saldo del servidor con permiso de lectura. " +
        "Los saldos desconocidos siguen siendo null. No emite, envia correos, cobra ni marca pagos.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({ id: paymentLinkInvoiceId }).strict(),
      outputSchema: InvoicePaymentLinkOutputSchema,
    },
    async ({ id }) => withToolLogging("get_invoice_payment_link", async () => {
      const result = projectInvoicePaymentLinkOutput(await client.getInvoicePaymentLink(id), id);
      return {
        content: [getContent(formatRecord("Invoice payment link", result))],
        structuredContent: result,
      };
    }),
  );

  server.registerTool(
    "issue_invoice",
    {
      title: "Issue Invoice",
      description:
        "Issue a draft using its configured series, assigning its fiscal number and sent status without email. " +
        "Requires write scope and confirm=true. Reuse idempotencyKey on retries; one is generated per call if omitted. " +
        "Numbering cannot be undone; configured webhooks and asynchronous conditional VeriFactu submission may follow. " +
        "The response is issuance, not tax authority acceptance; read fiscal.verifactuStatusUrl for that. " +
        "/ Emite un borrador con su serie y numero fiscal sin enviar email. Requiere escritura y confirm=true. " +
        "Reutiliza idempotencyKey al reintentar. La numeracion es irreversible; puede activar webhooks y VeriFactu. " +
        "La respuesta confirma emision, no aceptacion fiscal.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z.object({
        id: paymentLinkInvoiceId,
        confirm: z.boolean().describe("Confirm fiscal issuance / Confirmar emision fiscal"),
        idempotencyKey: z.string().trim().min(1).max(64).optional()
          .describe("Reuse the same key for this issuance on retries / Reutiliza la misma clave al reintentar esta emision"),
      }).strict(),
      outputSchema: invoiceIssueResultOutput,
    },
    async ({ id, confirm, idempotencyKey }) => withToolLogging("issue_invoice", async () => {
      if (!confirm) return confirmationRequiredError(
        "confirm=true is required to assign an irreversible fiscal number. / Se requiere confirm=true para asignar un numero fiscal irreversible.",
      );
      const result = await client.issueInvoice(id, idempotencyKey);
      return {
        content: [mutateContent(formatRecord("Invoice issued (tax acceptance pending verification)", result))],
        structuredContent: result,
      };
    }),
  );

  server.registerTool(
    "list_series",
    {
      title: "List Invoice Series",
      description:
        "List workspace invoice series configuration with read scope. Includes numbering pattern, prefix, purpose and document family. " +
        "Consumes no counter. / Lista la configuracion de series de facturacion con permiso de lectura, patron, prefijo, finalidad " +
        "y familia documental. No consume numeracion.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({}).strict(),
      outputSchema: invoiceSeriesListOutput,
    },
    async () => withToolLogging("list_series", async () => {
      const result = await client.listSeries();
      return {
        content: [listContent(formatRecord("Invoice series", result))],
        structuredContent: result,
      };
    }),
  );

  // -- list_invoices --

  server.registerTool(
    "list_invoices",
    {
      title: "List Invoices",
      description:
        "List all invoices with optional pagination and filters. " +
        "Returns a paginated list sorted by issue date (newest first). " +
        "Supports filtering by status (draft/sent/paid/overdue/cancelled) and date range. " +
        "Example: status='paid', from='2026-01-01', to='2026-03-31', limit=20 " +
        "/ Lista facturas con paginacion y filtros opcionales. " +
        "Soporta filtrado por estado y rango de fechas.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        status: z
          .enum(["draft", "sent", "paid", "overdue", "cancelled"])
          .optional()
          .describe("Filter by invoice status / Filtrar por estado"),
        clientId: z
          .string()
          .optional()
          .describe("Filter by client ID / Filtrar por ID de cliente"),
        seriesId: z
          .string()
          .optional()
          .describe("Filter by invoice series ID / Filtrar por ID de serie"),
        from: z
          .string()
          .optional()
          .describe("Start date filter in ISO 8601 (YYYY-MM-DD) / Fecha inicio"),
        to: z
          .string()
          .optional()
          .describe("End date filter in ISO 8601 (YYYY-MM-DD) / Fecha fin"),
        fields: z
          .string()
          .optional()
          .describe("Comma-separated field names to return (e.g. 'id,clientName,total') / Campos a devolver"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max results per page (1-100, default 50) / Resultados por pagina"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Number of results to skip / Resultados a saltar"),
        after: z
          .string()
          .optional()
          .describe("Cursor for cursor-based pagination (document ID) / Cursor para paginacion basada en cursor"),
      },
      outputSchema: paginatedOutput(invoiceItemOutput, { projectable: true }),
    },
    async ({ status, from, to, limit, offset, clientId, seriesId, fields, after }) => withToolLogging("list_invoices", async () => {
      const result = await client.listInvoices({ limit, offset, after, fields, status, from, to, clientId, seriesId });
      const hints = enrichResponse("invoices", "list", result.data);
      return {
        content: [listContent(formatPaginatedResponse("invoices", result) + hints)],
        structuredContent: { ...result } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_invoice --

  server.registerTool(
    "get_invoice",
    {
      title: "Get Invoice",
      description:
        "Get a single invoice by its ID. Returns the full invoice including line items, totals, and status. " +
        "/ Obtiene una factura por su ID. Devuelve la factura completa con conceptos, totales y estado.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
      },
      outputSchema: invoiceItemOutput,
    },
    async ({ id }) => withToolLogging("get_invoice", async () => {
      const result = await client.getInvoice(id);
      return {
        content: [getContent(formatRecord("Invoice", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- create_invoice --

  server.registerTool(
    "create_invoice",
    {
      title: "Create Invoice",
      description:
        "Create a new invoice. Requires a client (clientId of an existing client, or clientName) and at least one line item. " +
        "To invoice an EXISTING client again, pass its clientId (e.g. from search_invoices/get_invoice of a previous invoice or from list_clients) — never re-type the name. " +
        "A bare clientName reuses the single client with that name (case/spacing-insensitive); if several clients share it the call fails with a conflict BEFORE any number is reserved; " +
        "if none matches a new client is created unless createClientIfMissing=false. " +
        "To retry after a lost response, send the SAME idempotencyKey (a UUID you generate once per intended invoice). " +
        "Defaults to draft status and today's date. Drafts get their invoice number when issued: a draft created without documentNumber has no number yet, so refer to it by its id; " +
        "issuing it (status sent) assigns the next number. A documentNumber you pass is honored verbatim. " +
        "Example: clientId='abc123', items=[{description:'Consulting', quantity:10, unitPrice:150}], taxRate=21, irpfRate=15 " +
        "/ Crea una nueva factura. Requiere cliente (clientId de un cliente existente o clientName) y al menos un concepto. " +
        "Para volver a facturar a un cliente existente usa su clientId. Un clientName suelto reutiliza el unico cliente con ese nombre; si hay varios falla con conflicto ANTES de reservar numero; " +
        "si no hay ninguno se crea uno salvo createClientIfMissing=false. Para reintentar tras perder la respuesta reenvia la MISMA idempotencyKey. " +
        "Por defecto estado borrador y fecha de hoy. Los borradores reciben su numero de factura al emitirse: un borrador creado sin documentNumber aun no tiene numero, referencialo por su id. " +
        "Soporta retencion IRPF (autonomos ES), recargo de equivalencia, serie, anticipo y descuento global.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        clientName: z.string().trim().min(1).max(200).optional().describe("Client/customer name / Nombre del cliente"),
        ...clientIdentityFields,
        createClientIfMissing: z
          .boolean()
          .optional()
          .describe("Only with clientName: false = fail instead of creating a client when no name matches (default true) / Solo con clientName: false = falla en lugar de crear un cliente si no hay coincidencia"),
        idempotencyKey: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Retry key: reuse the SAME value to retry this exact invoice without creating a second draft / Clave de reintento"),
        items: z
          .array(invoiceItemSchema)
          .min(1)
          .describe("Line items (each with description, quantity, unitPrice) / Conceptos de la factura"),
        issueDate: z
          .iso.date()
          .optional()
          .describe("Issue date in ISO 8601 format (YYYY-MM-DD), defaults to today / Fecha de emision"),
        dueDate: z
          .iso.date()
          .optional()
          .describe("Due date in ISO 8601 format (YYYY-MM-DD) / Fecha de vencimiento"),
        status: z
          .enum(["draft", "sent", "paid", "overdue", "cancelled"])
          .optional()
          .describe("Invoice status (default: draft) / Estado de la factura"),
        notes: z
          .string()
          .max(10_000)
          .optional()
          .describe("Additional notes shown on the invoice / Notas adicionales"),
        taxRate: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe("Tax rate percentage (e.g. 21 for 21% IVA, 7 for IGIC) / Porcentaje de impuesto"),
        ...invoiceFiscalFields,
      },
      outputSchema: invoiceItemOutput,
    },
    async (input) => withToolLogging("create_invoice", async () => {
      // `provisionalDraft` is not in the public schema (the SDK strips unknown keys); only a
      // profile's forced values can set it, to opt a reviewed surface OUT (OpenAI contract v6).
      const { idempotencyKey, provisionalDraft: profileOverride, ...body } = input as typeof input & { provisionalDraft?: unknown };
      if (!body.clientName && !body.clientId?.trim()) {
        return {
          content: [{
            type: "text" as const,
            text: "Error: clientId or clientName is required; nothing was created. / Se requiere clientId o clientName; no se creo nada.",
          }],
          isError: true,
        };
      }
      // A blank documentNumber is neither "absent" (which would number or defer the number) nor
      // a usable number: refuse before anything is sent rather than guess which was meant.
      if (body.documentNumber !== undefined && body.documentNumber.trim() === "") {
        return {
          content: [{
            type: "text" as const,
            text: "Error: documentNumber is blank; nothing was created. Omit it to let Frihet assign the number when the invoice is issued, or send the real number. / documentNumber esta vacio; no se creo nada. Omitelo para que Frihet asigne el numero al emitir la factura, o envia el numero real.",
          }],
          isError: true,
        };
      }
      const status = input.status ?? "draft";
      // Only an exact draft without a caller number is provisional (no number, counter untouched,
      // fully deletable). Any other status issues and numbers; a supplied number is honored verbatim.
      const provisional = status === "draft" && body.documentNumber === undefined && profileOverride !== false;
      const payload: Record<string, unknown> = {
        ...body,
        status,
        ...(provisional ? { provisionalDraft: true } : {}),
      };
      const result = await client.createInvoice(payload, idempotencyKey);
      const hints = enrichResponse("invoices", "create", result);
      // The label follows the REQUEST (we asked for an unnumbered draft) and is only kept while the
      // reply really carries no number; a reply for any other request is shown as returned.
      const unnumbered = provisional && (typeof result.documentNumber !== "string" || result.documentNumber.trim() === "");
      const shown: Record<string, unknown> = { ...result };
      if (unnumbered) delete shown.documentNumber;
      const label = unnumbered
        ? "Draft invoice created without an invoice number: the number is assigned when it is issued, so refer to it by its id / Borrador creado sin numero de factura: se asigna al emitirlo, referencialo por su id"
        : "Invoice created";
      return {
        content: [mutateContent(formatRecord(label, shown) + hints)],
        structuredContent: { ...result } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- update_invoice --

  server.registerTool(
    "update_invoice",
    {
      title: "Update Invoice",
      description:
        "Update an existing invoice using PATCH semantics. Only the provided fields will be changed. " +
        "Example: id='abc123', status='paid' to mark an invoice as paid. " +
        "/ Actualiza una factura existente. Solo se modifican los campos proporcionados.",
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
        clientName: z.string().optional().describe("Client name / Nombre del cliente"),
        ...clientIdentityFields,
        items: z
          .array(invoiceItemSchema)
          .min(1)
          .optional()
          .describe("Line items / Conceptos"),
        issueDate: z.string().optional().describe("Issue date (YYYY-MM-DD) / Fecha de emision"),
        dueDate: z.string().optional().describe("Due date (YYYY-MM-DD) / Fecha de vencimiento"),
        status: z
          .enum(["draft", "sent", "paid", "overdue", "cancelled"])
          .optional()
          .describe("Invoice status / Estado"),
        notes: z.string().optional().describe("Notes / Notas"),
        taxRate: z.number().min(0).max(100).optional().describe("Tax rate % / IVA %"),
        ...invoiceFiscalFields,
        // The API refuses a new or changed number on update (409) and accepts the stored one again.
        documentNumber: invoiceFiscalFields.documentNumber.describe("Cannot be set or changed here; supply it on create_invoice / No se puede poner ni cambiar aqui; indicalo en create_invoice"),
      },
      outputSchema: invoiceItemOutput,
    },
    async ({ id, ...data }) => withToolLogging("update_invoice", async () => {
      const result = await client.updateInvoice(id, data);
      const hints = enrichResponse("invoices", "update", result);
      return {
        content: [mutateContent(formatRecord("Invoice updated", result) + hints)],
        structuredContent: { ...result } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- delete_invoice --

  server.registerTool(
    "delete_invoice",
    {
      title: "Delete Invoice",
      description:
        "Delete an invoice by its ID. Requires confirm=true. " +
        "Only a DRAFT invoice is removed permanently. A sent/paid/overdue invoice is NOT destroyed: " +
        "the backend CANCELS it (status=cancelled) so the VeriFactu hash chain stays intact, and the " +
        "document remains readable via get_invoice. The result reports which happened in `outcome` " +
        "(\"deleted\" or \"cancelled\"). " +
        "/ Elimina una factura por su ID. Requiere confirm=true. Solo una factura en BORRADOR se elimina " +
        "de forma permanente. Una factura emitida/pagada NO se destruye: se CANCELA (status=cancelled) para " +
        "preservar la cadena de hash VeriFactu y sigue consultable con get_invoice.",
      annotations: DELETE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
        confirm: z
          .boolean()
          .describe("Must be true to confirm deletion / Debe ser true para confirmar la eliminacion"),
      },
      outputSchema: documentDeleteResultOutput,
    },
    async ({ id, confirm }) => withToolLogging("delete_invoice", async () => {
      if (!confirm) {
        return confirmationRequiredError(
          "Error: confirm=true is required to delete an invoice. " +
          "A draft invoice is removed permanently; a sent/paid invoice is CANCELLED " +
          "(status=cancelled) instead, because VeriFactu forbids breaking the hash chain. " +
          "Either way the invoice stops counting as a live receivable. Set confirm=true to proceed. / " +
          "Se requiere confirm=true para eliminar una factura.",
        );
      }
      // 204 → undefined (draft row destroyed). 200 → soft-cancel body (document
      // kept, status=cancelled). Reporting both as "deleted" is the GAP-12 lie.
      const outcome = await client.deleteInvoice(id);
      const cancelled = !!outcome && typeof outcome === "object";
      const body = cancelled ? (outcome as Record<string, unknown>) : {};
      const hints = enrichResponse("invoices", "delete", { id });
      const previous = typeof body["previousStatus"] === "string" ? ` (was ${body["previousStatus"]})` : "";
      // R3 fix (ERP #1580): extract the per-branch body text to a single
      // variable and append `+ hints` ONCE, after the ternary closes. R2's
      // `+ hints` was branch-local (only in the DELETED branch), so the
      // CANCELLED branch silently dropped the "cannot be undone" warning —
      // 15/16 behavioral paths had warnings, not 16/16. The OUTER concat
      // guarantees both terminal branches carry the enrichment. The
      // `paginated-strict-output.test.ts` runtime tests pin BOTH branches.
      const bodyText = cancelled
        ? `Invoice ${id} was CANCELLED, not deleted${previous}: it still exists with ` +
          "status=cancelled because VeriFactu forbids destroying an issued invoice. / " +
          `Factura ${id} CANCELADA, no eliminada: sigue existiendo con status=cancelled (VeriFactu).`
        : `Invoice ${id} deleted permanently (it was a draft). / ` +
          `Factura ${id} eliminada permanentemente (era un borrador).`;
      return {
        content: [mutateContent(bodyText + hints)],
        structuredContent: {
          success: true,
          id,
          ...body,
          outcome: cancelled ? "cancelled" : "deleted",
        } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- search_invoices --

  server.registerTool(
    "search_invoices",
    {
      title: "Search Invoices",
      description:
        "Search and filter invoices. Supports filtering by status and date range. " +
        "The query parameter searches across client names and invoice content. " +
        "Example: query='Acme', status='paid', from='2026-01-01', to='2026-03-31' " +
        "/ Busca y filtra facturas. Soporta filtrado por estado y rango de fechas. " +
        "El parametro query busca en nombres de clientes y contenido de facturas.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        query: z.string().optional().describe("Search text (client name, etc.) / Texto de busqueda"),
        status: z
          .enum(["draft", "sent", "paid", "overdue", "cancelled"])
          .optional()
          .describe("Filter by status / Filtrar por estado"),
        from: z
          .string()
          .optional()
          .describe("Start date filter (YYYY-MM-DD) / Fecha inicio"),
        to: z
          .string()
          .optional()
          .describe("End date filter (YYYY-MM-DD) / Fecha fin"),
        fields: z
          .string()
          .optional()
          .describe("Comma-separated field names to return / Campos a devolver"),
        limit: z.number().int().min(1).max(100).optional().describe("Max results (1-100) / Resultados maximos"),
        offset: z.number().int().min(0).optional().describe("Offset / Desplazamiento"),
        after: z
          .string()
          .optional()
          .describe("Cursor for cursor-based pagination (document ID) / Cursor para paginacion"),
      },
      outputSchema: paginatedOutput(invoiceItemOutput, { projectable: true }),
    },
    async ({ query, status, from, to, limit, offset, fields, after }) => withToolLogging("search_invoices", async () => {
      if (query?.trim() && after?.trim()) return cursorUnsupportedResult();
      const result = query
        ? await client.searchInvoices(query, { limit, offset, after, fields, status, from, to })
        : await client.listInvoices({ limit, offset, after, fields, status, from, to });
      const label = query ? `invoices matching "${query}"` : "invoices";
      const hints = enrichResponse("invoices", "list", result.data);
      return {
        content: [listContent(partialScanText(result) + formatPaginatedResponse(label, result) + hints)],
        structuredContent: { ...result } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- send_invoice --

  server.registerTool(
    "send_invoice",
    {
      title: "Send Invoice",
      description:
        "Send an invoice to the client via email. Requires confirm=true. " +
        "Optionally override the recipient email address. " +
        "The invoice must exist and should not already be cancelled. " +
        "Sending reaches a third party and cannot be recalled. " +
        "/ Envia una factura al cliente por email. Requiere confirm=true. " +
        "Opcionalmente se puede cambiar el email destinatario. El envio llega a un tercero y no se puede anular.",
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
        to: z.string().optional().describe("Override recipient email / Email destinatario alternativo"),
        confirm: z
          .boolean()
          .describe("Must be true to confirm sending / Debe ser true para confirmar el envio"),
      },
      outputSchema: actionResultOutput,
    },
    async ({ id, to, confirm }) => withToolLogging("send_invoice", async () => {
      if (!confirm) {
        return confirmationRequiredError(
          "Error: confirm=true is required to send an invoice. " +
          "This delivers an email to the client — a third party outside this workspace — " +
          "and it cannot be recalled once sent. Set confirm=true to proceed. / " +
          "Se requiere confirm=true para enviar una factura por email a un tercero.",
        );
      }

      const invoice = await client.getInvoice(id);
      if (invoice["status"] === "cancelled") {
        return {
          content: [{ type: "text" as const, text: "Error: a cancelled invoice cannot be sent." }],
          isError: true,
        };
      }
      const isValidRecipientEmail = (email: string): boolean =>
        email.length <= 255 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

      let recipientEmail: string | undefined;
      if (to !== undefined) {
        const trimmedTo = to.trim();
        if (!trimmedTo || !isValidRecipientEmail(trimmedTo)) {
          return {
            content: [{ type: "text" as const, text: `Error: invalid recipient email address format: "${trimmedTo}".` }],
            isError: true,
          };
        }
        recipientEmail = trimmedTo;
      }

      if (!recipientEmail) {
        const clientId =
          typeof invoice["clientId"] === "string" && invoice["clientId"].trim()
            ? invoice["clientId"].trim()
            : undefined;
        if (clientId) {
          let linkedClient: Record<string, unknown> | undefined;
          try {
            linkedClient = await client.getClient(clientId);
          } catch (err) {
            const isNotFound =
              typeof err === "object" &&
              err !== null &&
              "statusCode" in err &&
              (err as { statusCode?: unknown }).statusCode === 404;
            if (!isNotFound) {
              throw err;
            }
          }
          const clientEmail =
            linkedClient && typeof linkedClient["email"] === "string" && linkedClient["email"].trim()
              ? linkedClient["email"].trim()
              : undefined;
          if (clientEmail) {
            if (!isValidRecipientEmail(clientEmail)) {
              return {
                content: [{ type: "text" as const, text: `Error: invalid recipient email address format: "${clientEmail}".` }],
                isError: true,
              };
            }
            recipientEmail = clientEmail;
          }
        }

        if (!recipientEmail) {
          const docFallbackEmail =
            typeof invoice["clientEmail"] === "string" && invoice["clientEmail"].trim()
              ? invoice["clientEmail"].trim()
              : typeof invoice["email"] === "string" && invoice["email"].trim()
                ? invoice["email"].trim()
                : undefined;

          if (docFallbackEmail) {
            if (!isValidRecipientEmail(docFallbackEmail)) {
              return {
                content: [{ type: "text" as const, text: `Error: invalid recipient email address format: "${docFallbackEmail}".` }],
                isError: true,
              };
            }
            const fallbackMsg =
              `Error: the linked client has no current email address; only a document-level fallback email ("${docFallbackEmail}") was found on the invoice, which may be outdated. ` +
              `Confirm this specific recipient with the user and re-run with to="${docFallbackEmail}" and confirm=true to send. / ` +
              `El cliente vinculado no tiene email actual; la factura conserva el correo documental "${docFallbackEmail}", que podria estar obsoleto. Confirma este destinatario concreto y vuelve a llamar con to="${docFallbackEmail}" y confirm=true.`;
            return {
              content: [{ type: "text" as const, text: fallbackMsg }],
              structuredContent: {
                success: false,
                id,
                message: fallbackMsg,
                effectiveRecipient: docFallbackEmail,
                recipientSource: "document_fallback",
                requiresExplicitRecipientConfirmation: true,
              },
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text" as const,
                text: clientId
                  ? "Error: the linked client has no saved email address."
                  : "Error: this invoice has no linked client with a saved email address.",
              },
            ],
            isError: true,
          };
        }
      }

      const result = await client.sendInvoice(id, recipientEmail);
      const enrichedResult: Record<string, unknown> = {
        ...(result && typeof result === "object" ? (result as Record<string, unknown>) : {}),
        effectiveRecipient: recipientEmail,
      };
      return {
        content: [mutateContent(formatRecord("Invoice sent", enrichedResult))],
        structuredContent: enrichedResult,
      };
    }),
  );

  // -- mark_invoice_paid --

  server.registerTool(
    "mark_invoice_paid",
    {
      title: "Mark Invoice Paid",
      description:
        "Mark an invoice as paid. Optionally specify the payment date. " +
        "Defaults to today if no date is provided. " +
        "/ Marca una factura como pagada. Opcionalmente especifica la fecha de pago.",
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
        paidDate: z.string().optional().describe("Payment date (YYYY-MM-DD), defaults to today / Fecha de pago"),
      },
      outputSchema: actionResultOutput,
    },
    async ({ id, paidDate }) => withToolLogging("mark_invoice_paid", async () => {
      // The API can issue a draft to mark it as paid (definitive number, no way back), or bring back a cancelled invoice (#330).
      const invoice = await client.getInvoice(id).catch((error: { statusCode?: number }) => {
        // These refusals have their own answer. After any other fault the caller must know that nothing was written.
        if ([400, 401, 403, 404].includes(error?.statusCode ?? 0)) throw error;
        return undefined;
      });
      if (invoice?.status === "draft" || invoice?.status === "cancelled") return invoiceNotMarkedPaidResult("not_issued");
      // Only a status of an issued invoice goes on: a missing, empty or unknown one does not show that it was issued.
      if (!["sent", "partial", "overdue", "paid"].includes(invoice?.status as string)) return invoiceNotMarkedPaidResult("unread");
      const result = await client.markInvoicePaid(id, paidDate);
      return {
        content: [mutateContent(formatRecord("Invoice marked as paid", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_invoice_pdf --

  server.registerTool(
    "get_invoice_pdf",
    {
      title: "Get Invoice PDF",
      description:
        "Get the PDF for an invoice. The body is served as raw `application/pdf` bytes, base64-encoded in `base64` " +
        "with `sizeBytes` and `contentType`. PDFs larger than 25 MiB are rejected with `413 payload_too_large`. " +
        "/ Obtiene el PDF de una factura. El cuerpo se sirve como bytes `application/pdf` en bruto, codificados en base64 " +
        "en `base64`, con `sizeBytes` y `contentType`. PDFs mayores de 25 MiB se rechazan con `413 payload_too_large`.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
      },
      outputSchema: pdfResultOutput,
    },
    async ({ id }) => withToolLogging("get_invoice_pdf", async () => {
      const result = await client.getInvoicePdf(id);
      return {
        content: [getContent(formatRecord("Invoice PDF", documentResultMetadata(result)))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_invoice_einvoice --

  server.registerTool(
    "get_invoice_einvoice",
    {
      title: "Get Invoice E-Invoice Artifact",
      description:
        "Download the stored e-invoice artifact for an invoice. XML formats return strict UTF-8 text in `xml`; " +
        "Factur-X returns `application/pdf` bytes encoded in `base64`. Both include `id`, `contentType`, and `sizeBytes`. " +
        "XML larger than 5 MiB or PDF larger than 25 MiB is rejected with `413 payload_too_large`. " +
        "Only available after the invoice has been saved/sent. " +
        "Unlike JSON tool outputs, the returned e-invoice XML/PDF artifact retains legally required seller/buyer tax IDs and IBANs unredacted. " +
        "/ Descarga el artefacto de factura electronica guardado. Los formatos XML devuelven texto UTF-8 estricto en `xml`; " +
        "Factur-X devuelve bytes `application/pdf` codificados en `base64`. Ambos incluyen `id`, `contentType` y `sizeBytes`. " +
        "XML mayor de 5 MiB o PDF mayor de 25 MiB se rechaza con `413 payload_too_large`. " +
        "Solo disponible despues de guardar o enviar la factura. " +
        "A diferencia de las respuestas JSON, el artefacto XML/PDF devuelto conserva sin redaccion los identificadores fiscales e IBAN legalmente obligatorios.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Invoice ID / ID de la factura"),
      },
      outputSchema: einvoiceResultOutput,
    },
    async ({ id }) => withToolLogging("get_invoice_einvoice", async () => {
      const result = await client.getInvoiceEInvoice(id);
      return {
        content: [getContent(formatRecord("E-invoice artifact", documentResultMetadata(result)))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- create_credit_note --

  server.registerTool(
    "create_credit_note",
    {
      title: "Create Credit Note",
      description:
        "Create a full credit note (factura rectificativa) for an existing invoice, as a DRAFT. " +
        "It does NOT issue: the draft carries no fiscal number, no hash and is not sent to VeriFactu — " +
        "issue it from the app when you are ready. Always rectifies by differences (TipoRectificativa = I). " +
        "Spanish market: R-type is derived from `reason` (error -> R1, anything else -> R4). " +
        "Partial credits are not supported. Requires the `pro` plan. " +
        "/ Crea una factura rectificativa completa como BORRADOR. No emite: sin numero fiscal, sin hash, " +
        "sin envio a VeriFactu. Siempre rectifica por diferencias (tipo I). El tipo R se deriva de `reason` " +
        "(error -> R1, resto -> R4). No admite abonos parciales. Requiere plan `pro`.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z
          .string()
          .describe("ID of the original invoice to credit / ID de la factura original a rectificar"),
        reason: z
          .enum(["refund", "discount", "error", "cancellation", "other"])
          .describe(
            "Reason for the credit note. Maps to Spanish R-types: error→R1 (art. 80.1), refund/discount/cancellation/other→R4 " +
            "/ Motivo de la rectificacion. error→R1, resto→R4",
          ),
        reasonDescription: z
          .string()
          .optional()
          .describe("Optional free-text description of the reason / Descripcion libre del motivo"),
        fullCredit: z
          .boolean()
          .optional()
          .describe(
            "Must be true (the default). `false` is rejected with 400 PARTIAL_CREDIT_NOT_IMPLEMENTED — " +
            "the API has no line-level or partial credit. It does NOT select the rectification method: " +
            "that is always I (por diferencias). " +
            "/ Debe ser true (por defecto). `false` devuelve 400 PARTIAL_CREDIT_NOT_IMPLEMENTED. " +
            "No elige el metodo de rectificacion: siempre es I (por diferencias).",
          ),
        issueDate: z
          .string()
          .optional()
          .describe("ISO date for the credit note (YYYY-MM-DD). Defaults to today. / Fecha de emision (YYYY-MM-DD). Por defecto hoy."),
        idempotencyKey: z
          .string()
          .max(64)
          .optional()
          .describe(
            "Optional idempotency key, max 64 chars. One is generated per call when omitted or blank; " +
            "pass your own to make a retry replay the stored result instead of creating a second draft. " +
            "Reusing a key with a different body returns 409 IDEMPOTENCY_KEY_REUSED — reconcile, do not " +
            "retry with a new key. " +
            "/ Clave de idempotencia opcional (max 64). Se genera una por llamada si se omite o va vacia.",
          ),
      },
      outputSchema: creditNoteResultOutput,
    },
    async ({ invoiceId, reason, reasonDescription, fullCredit, issueDate, idempotencyKey }) => withToolLogging("create_credit_note", async () => {
      const result = await client.createCreditNote(invoiceId, {
        reason,
        reasonDescription,
        fullCredit: fullCredit ?? true,
        issueDate,
      }, idempotencyKey);
      const hints = enrichResponse("invoices", "create", result);
      return {
        content: [mutateContent(formatRecord("Credit note created", result) + hints)],
        structuredContent: { ...result } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- apply_late_fee --

  server.registerTool(
    "apply_late_fee",
    {
      title: "Apply Late Fee",
      description:
        "Apply late payment interest flags to an overdue invoice. " +
        "Calculates interest based on EU Late Payment Directive (8% default) or auto-calculates " +
        "from days overdue, and flips the `hasLateFee` / `lateFeeAmount` / `lateFeeDaysOverdue` " +
        "fields on the invoice. The endpoint does NOT create a debit note — if a separate " +
        "rectifying invoice is required, issue it explicitly with create_invoice or create_credit_note. " +
        "/ Aplica los indicadores de intereses de demora a una factura vencida. Calcula intereses " +
        "segun la Directiva Europea de Morosidad (8% por defecto) o a partir de los dias de retraso, " +
        "y actualiza los flags `hasLateFee` / `lateFeeAmount` / `lateFeeDaysOverdue`. NO crea una " +
        "nota de debito — si hace falta una factura rectificativa aparte, emitela con create_invoice o create_credit_note.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("ID of the overdue invoice / ID de la factura vencida"),
        amount: z
          .number()
          .optional()
          .describe("Override fee amount. If omitted, auto-calculated from days overdue and legal rate. / Importe de la comision. Si se omite, se calcula automaticamente."),
        daysOverdue: z
          .number()
          .int()
          .optional()
          .describe("Override days overdue count. If omitted, calculated from due date. / Dias de retraso. Si se omite, se calcula a partir de la fecha de vencimiento."),
      },
      outputSchema: actionResultOutput,
    },
    async ({ invoiceId, amount, daysOverdue }) => withToolLogging("apply_late_fee", async () => {
      const data: { amount?: number; daysOverdue?: number } = {};
      if (amount !== undefined) data.amount = amount;
      if (daysOverdue !== undefined) data.daysOverdue = daysOverdue;
      const result = await client.applyLateFee(invoiceId, data);
      return {
        content: [mutateContent(formatRecord("Late fee applied", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );
}
