/**
 * Quote tools for the Frihet MCP server.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { withToolLogging, confirmationRequiredError, formatPaginatedResponse, formatRecord, listContent, getContent, mutateContent, enrichResponse, READ_ONLY_ANNOTATIONS, CREATE_ANNOTATIONS, UPDATE_ANNOTATIONS, DELETE_ANNOTATIONS, paginatedOutput, documentDeleteResultOutput, quoteItemOutput, actionResultOutput, pdfResultOutput } from "./shared.js";

const quoteItemSchema = z.object({
  description: z.string().trim().min(1).max(500).describe("Description of the line item / Descripcion del concepto"),
  quantity: z.number().finite().min(0.0001).max(1_000_000).describe("Quantity / Cantidad"),
  unitPrice: z.number().finite().min(0).max(10_000_000).describe("Unit price in EUR / Precio unitario en EUR"),
}).strict();

// Optional client-identity + ES fiscal fields the Frihet API accepts on quote
// create+update (mirrors the invoice subset the backend supports for quotes).
const quoteOptionalFields = {
  clientId: z
    .string()
    .optional()
    .describe("Existing client ID — stored client details are used for the document / ID de cliente existente"),
  clientTaxId: z
    .string()
    .optional()
    .describe("Client tax ID (NIF/CIF/VAT) / NIF/CIF del cliente"),
  clientAddress: z
    .string()
    .optional()
    .describe("Client billing address / Direccion fiscal del cliente"),
  issueDate: z
    .iso.date()
    .optional()
    .describe("Issue date in ISO 8601 (YYYY-MM-DD), defaults to today / Fecha de emision"),
  dueDate: z
    .iso.date()
    .optional()
    .describe("Due date in ISO 8601 (YYYY-MM-DD) / Fecha de vencimiento"),
  taxRate: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Tax rate % (e.g. 21 IVA, 7 IGIC) / Porcentaje de impuesto"),
  irpfRate: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("IRPF withholding % (retencion autonomo ES) / Retencion IRPF %"),
  equivalenceSurchargeRate: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Recargo de equivalencia % / Recargo de equivalencia %"),
  clientLocation: z
    .enum(["peninsula", "canarias", "ceuta_melilla", "eu", "world"])
    .optional()
    .describe("Fiscal zone driving IVA vs IGIC vs exempt / Zona fiscal"),
};

export function registerQuoteTools(server: McpServer, client: IFrihetClient): void {
  server.registerTool(
    "get_quote_pdf",
    {
      title: "Get Quote PDF",
      description:
        "Download a quote PDF with read scope. Returns base64, contentType, sizeBytes and document ID; rejects PDFs above 25 MiB. " +
        "/ Descarga el PDF de un presupuesto con permiso de lectura. Devuelve base64, contentType, sizeBytes e ID; rechaza PDFs mayores de 25 MiB.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        id: z.string().trim().min(1).max(128).describe("Quote ID / ID del presupuesto"),
      }).strict(),
      outputSchema: pdfResultOutput,
    },
    async ({ id }) => withToolLogging("get_quote_pdf", async () => {
      const result = await client.getQuotePdf(id);
      const { id: documentId, contentType, sizeBytes, filename } = result;
      return {
        content: [getContent(formatRecord("Quote PDF", { id: documentId, contentType, sizeBytes, ...(filename ? { filename } : {}) }))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- list_quotes --

  server.registerTool(
    "list_quotes",
    {
      title: "List Quotes",
      description:
        "List all quotes/estimates with optional pagination and filters. " +
        "Quotes are proposals sent to clients before they become invoices. " +
        "Supports filtering by status (draft/sent/accepted/rejected/expired) and date range. " +
        "Example: status='sent', from='2026-01-01', limit=20 " +
        "/ Lista todos los presupuestos con paginacion y filtros opcionales. " +
        "Soporta filtrado por estado y rango de fechas.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        status: z
          .enum(["draft", "sent", "accepted", "rejected", "expired"])
          .optional()
          .describe("Filter by quote status / Filtrar por estado"),
        clientId: z
          .string()
          .optional()
          .describe("Filter by client ID / Filtrar por ID de cliente"),
        seriesId: z
          .string()
          .optional()
          .describe("Filter by quote series ID / Filtrar por ID de serie"),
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
          .describe("Comma-separated field names to return (e.g. 'id,clientName,total') / Campos a devolver"),
        limit: z.number().int().min(1).max(100).optional().describe("Max results (1-100) / Resultados maximos"),
        offset: z.number().int().min(0).optional().describe("Offset / Desplazamiento"),
        after: z
          .string()
          .optional()
          .describe("Cursor for cursor-based pagination (document ID) / Cursor para paginacion basada en cursor"),
      },
      outputSchema: paginatedOutput(quoteItemOutput, { projectable: true }),
    },
    async ({ status, from, to, limit, offset, clientId, seriesId, fields, after }) => withToolLogging("list_quotes", async () => {
      const result = await client.listQuotes({ limit, offset, after, fields, status, from, to, clientId, seriesId });
      return {
        content: [listContent(formatPaginatedResponse("quotes", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_quote --

  server.registerTool(
    "get_quote",
    {
      title: "Get Quote",
      description:
        "Get a single quote/estimate by its ID. Returns the full quote with line items and totals. " +
        "/ Obtiene un presupuesto por su ID. Devuelve el presupuesto completo con conceptos y totales.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Quote ID / ID del presupuesto"),
      },
      outputSchema: quoteItemOutput,
    },
    async ({ id }) => withToolLogging("get_quote", async () => {
      const result = await client.getQuote(id);
      return {
        content: [getContent(formatRecord("Quote", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- create_quote --
  // Note (#344 item 3): single-shot create_quote (like create_invoice) deliberately
  // does NOT auto-derive a deterministic idempotencyKey from its arguments, so
  // intentional duplicate drafts (same client/items/date) are never silently
  // collapsed; batch orchestration passes explicit caller/batch item keys.

  server.registerTool(
    "create_quote",
    {
      title: "Create Quote",
      description:
        "Create a new quote/estimate for a client. Requires a client (clientId of an existing client, or clientName) and at least one line item. " +
        "To quote an EXISTING client again, pass its clientId (e.g. from list_clients or get_quote) to skip ambiguous name lookup. " +
        "A bare clientName reuses the single client with that name; if several clients share it the call fails with a conflict; " +
        "if none matches a new client is created unless createClientIfMissing=false. " +
        "Quotes can later be converted to invoices. Defaults to draft status. " +
        "Example: clientId='abc123', items=[{description:'Design', quantity:1, unitPrice:3000}], validUntil='2026-04-30' " +
        "/ Crea un nuevo presupuesto. Requiere cliente (clientId de un cliente existente o clientName) y al menos un concepto. " +
        "Para volver a presupuestar a un cliente existente usa su clientId. Un clientName suelto reutiliza el unico cliente con ese nombre; " +
        "si hay varios falla con conflicto; si no hay ninguno se crea uno salvo createClientIfMissing=false. " +
        "Los presupuestos se pueden convertir en facturas despues.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        clientName: z.string().trim().min(1).max(200).optional().describe("Client name / Nombre del cliente"),
        ...quoteOptionalFields,
        clientId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe("Existing client ID (preferred when known; skips ambiguous name lookup) / ID de cliente existente"),
        createClientIfMissing: z
          .boolean()
          .optional()
          .describe("Opt-in: create client automatically if no exact match exists / Crear cliente automaticamente si no existe"),
        items: z
          .array(quoteItemSchema)
          .min(1)
          .describe("Line items (each with description, quantity, unitPrice) / Conceptos del presupuesto"),
        validUntil: z
          .iso.date()
          .optional()
          .describe("Expiry date in ISO 8601 (YYYY-MM-DD) / Fecha de validez"),
        notes: z.string().max(10_000).optional().describe("Additional notes shown on the quote / Notas adicionales"),
        status: z
          .enum(["draft", "sent", "accepted", "rejected", "expired"])
          .optional()
          .describe("Quote status (default: draft) / Estado del presupuesto"),
      },
      outputSchema: quoteItemOutput,
    },
    async (input) => withToolLogging("create_quote", async () => {
      const normalizedClientName = input.clientName?.trim();
      const normalizedClientId = input.clientId?.trim();
      if (!normalizedClientName && !normalizedClientId) {
        return {
          content: [{
            type: "text" as const,
            text: "Error: clientId or clientName is required; nothing was created. / Se requiere clientId o clientName; no se creo nada.",
          }],
          isError: true,
        };
      }
      const { clientName: _rawClientName, clientId: _rawClientId, ...rest } = input;
      const payload: Record<string, unknown> = {
        ...rest,
        ...(normalizedClientName ? { clientName: normalizedClientName } : {}),
        ...(normalizedClientId ? { clientId: normalizedClientId } : {}),
        status: input.status ?? "draft",
      };
      const result = await client.createQuote(payload);
      const hints = enrichResponse("quotes", "create", result);
      return {
        content: [mutateContent(formatRecord("Quote created", result) + hints)],
        structuredContent: { ...result } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- update_quote --

  server.registerTool(
    "update_quote",
    {
      title: "Update Quote",
      description:
        "Update an existing quote using PATCH semantics. Only the provided fields will be changed. " +
        "Example: id='abc123', status='accepted' to mark a quote as accepted. " +
        "/ Actualiza un presupuesto existente. Solo se modifican los campos proporcionados.",
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Quote ID / ID del presupuesto"),
        clientName: z.string().optional().describe("Client name / Nombre del cliente"),
        ...quoteOptionalFields,
        items: z.array(quoteItemSchema).min(1).optional().describe("Line items / Conceptos"),
        validUntil: z.string().optional().describe("Expiry date (YYYY-MM-DD) / Fecha de validez"),
        notes: z.string().optional().describe("Notes / Notas"),
        status: z
          .enum(["draft", "sent", "accepted", "rejected", "expired"])
          .optional()
          .describe("Status / Estado"),
      },
      outputSchema: quoteItemOutput,
    },
    async ({ id, ...data }) => withToolLogging("update_quote", async () => {
      const result = await client.updateQuote(id, data);
      return {
        content: [mutateContent(formatRecord("Quote updated", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- delete_quote --

  server.registerTool(
    "delete_quote",
    {
      title: "Delete Quote",
      description:
        "Delete a quote by its ID. Requires confirm=true. " +
        "Only a clean DRAFT with no delivery, response, attachment, or conversion evidence is removed permanently; a protected draft is refused and left unchanged. A sent/accepted/rejected/expired quote is NOT " +
        "destroyed: the backend CANCELS it (status=cancelled) — the same non-destructive path invoices " +
        "take — and it stays readable via get_quote. The result reports which happened in `outcome` " +
        "(\"deleted\" or \"cancelled\"). " +
        "/ Elimina un presupuesto por su ID. Requiere confirm=true. Solo un BORRADOR limpio sin evidencia de entrega, respuesta, adjuntos o conversion se " +
        "elimina de forma permanente; un borrador protegido se rechaza sin cambios. Uno ya enviado/aceptado/rechazado NO se destruye: se CANCELA " +
        "(status=cancelled) y sigue consultable con get_quote.",
      annotations: DELETE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Quote ID / ID del presupuesto"),
        confirm: z
          .boolean()
          .describe("Must be true to confirm deletion / Debe ser true para confirmar la eliminacion"),
      },
      outputSchema: documentDeleteResultOutput,
    },
    async ({ id, confirm }) => withToolLogging("delete_quote", async () => {
      if (!confirm) {
        return confirmationRequiredError(
          "Error: confirm=true is required to delete a quote. " +
          "A clean draft without delivery, response, attachment, or conversion evidence is removed permanently; a protected draft is refused; a sent/accepted quote is CANCELLED " +
          "(status=cancelled) instead and remains in the record. " +
          "Set confirm=true to proceed. / " +
          "Se requiere confirm=true para eliminar un presupuesto.",
        );
      }
      // 204 → undefined (draft row destroyed). 200 → soft-cancel body. See GAP-12.
      const outcome = await client.deleteQuote(id);
      const cancelled = !!outcome && typeof outcome === "object";
      const body = cancelled ? (outcome as Record<string, unknown>) : {};
      const previous = typeof body["previousStatus"] === "string" ? ` (was ${body["previousStatus"]})` : "";
      return {
        content: [mutateContent(
          cancelled
            ? `Quote ${id} was CANCELLED, not deleted${previous}: it still exists with status=cancelled. / ` +
              `Presupuesto ${id} CANCELADO, no eliminado: sigue existiendo con status=cancelled.`
            : `Quote ${id} deleted permanently (it was a draft). / ` +
              `Presupuesto ${id} eliminado permanentemente (era un borrador).`,
        )],
        structuredContent: {
          success: true,
          id,
          ...body,
          outcome: cancelled ? "cancelled" : "deleted",
        } as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- send_quote --

  server.registerTool(
    "send_quote",
    {
      title: "Send Quote",
      description:
        "Send a quote/estimate to the client via email. Requires confirm=true. " +
        "Optionally override the recipient email address. " +
        "The quote must exist and should not already be expired or rejected. " +
        "Sending reaches a third party and cannot be recalled. " +
        "/ Envia un presupuesto al cliente por email. Requiere confirm=true. " +
        "Opcionalmente se puede cambiar el email destinatario. El envio llega a un tercero y no se puede anular.",
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Quote ID / ID del presupuesto"),
        to: z.string().optional().describe("Override recipient email / Email destinatario alternativo"),
        confirm: z
          .boolean()
          .describe("Must be true to confirm sending / Debe ser true para confirmar el envio"),
      },
      outputSchema: actionResultOutput,
    },
    async ({ id, to, confirm }) => withToolLogging("send_quote", async () => {
      if (!confirm) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Error: confirm=true is required to send a quote. " +
                "This delivers an email to the client — a third party outside this workspace — " +
                "and it cannot be recalled once sent. Set confirm=true to proceed. / " +
                "Se requiere confirm=true para enviar un presupuesto por email a un tercero.",
            },
          ],
          isError: true,
        };
      }
      const quote = await client.getQuote(id);
      const status = typeof quote["status"] === "string" ? quote["status"] : undefined;
      if (status && ["expired", "rejected", "cancelled"].includes(status)) {
        return {
          content: [{ type: "text" as const, text: `Error: a ${status} quote cannot be sent.` }],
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
          typeof quote["clientId"] === "string" && quote["clientId"].trim()
            ? quote["clientId"].trim()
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
            typeof quote["clientEmail"] === "string" && quote["clientEmail"].trim()
              ? quote["clientEmail"].trim()
              : typeof quote["email"] === "string" && quote["email"].trim()
                ? quote["email"].trim()
                : undefined;

          if (docFallbackEmail) {
            if (!isValidRecipientEmail(docFallbackEmail)) {
              return {
                content: [{ type: "text" as const, text: `Error: invalid recipient email address format: "${docFallbackEmail}".` }],
                isError: true,
              };
            }
            const fallbackMsg =
              `Error: the linked client has no current email address; only a document-level fallback email ("${docFallbackEmail}") was found on the quote, which may be outdated. ` +
              `Confirm this specific recipient with the user and re-run with to="${docFallbackEmail}" and confirm=true to send. / ` +
              `El cliente vinculado no tiene email actual; el presupuesto conserva el correo documental "${docFallbackEmail}", que podria estar obsoleto. Confirma este destinatario concreto y vuelve a llamar con to="${docFallbackEmail}" y confirm=true.`;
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
                  : "Error: this quote has no linked client with a saved email address.",
              },
            ],
            isError: true,
          };
        }
      }
      const result = await client.sendQuote(id, recipientEmail);
      const enrichedResult: Record<string, unknown> = {
        ...(result && typeof result === "object" ? (result as Record<string, unknown>) : {}),
        effectiveRecipient: recipientEmail,
      };
      return {
        content: [mutateContent(formatRecord("Quote sent", enrichedResult))],
        structuredContent: enrichedResult,
      };
    }),
  );
}
