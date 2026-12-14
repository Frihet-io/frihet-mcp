/**
 * Deliberate MCP Apps (`SEP-1865`) registration entrypoint (#351).
 *
 * Strictly opt-in (`options.mcpAppsMode === true`) on general/development compositions.
 * Keeps `list_invoices` / `get_invoice` and all frozen reviewed connector descriptors
 * completely separate from `ui://` resources and `review_*` render tools.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { READ_ONLY_ANNOTATIONS, withToolLogging } from "../tools/shared.js";
import { adaptMcpAppToolResult } from "./adapters.js";
import { renderMcpAppHtml } from "./html-shell.js";
import {
  buildInvoiceReview,
  formatInvoiceReviewText,
  INVOICE_REVIEW_RESOURCE_URI,
} from "./invoice-review.js";
import {
  MCP_APP_CSP_META,
  MCP_APP_MIME_TYPE,
  negotiateMcpAppClient,
} from "./negotiation.js";

function readClientCapabilities(server: McpServer): unknown {
  try {
    return (server.server as { getClientCapabilities?: () => unknown }).getClientCapabilities?.();
  } catch {
    return undefined;
  }
}

function readClientName(server: McpServer): string | undefined {
  try {
    const version = (server.server as { getClientVersion?: () => { name?: string } | undefined }).getClientVersion?.();
    return typeof version?.name === "string" ? version.name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Register Frihet's shared MCP Apps resources (`ui://`) and deliberate read-only
 * review tools on `server`.
 */
export function registerMcpApps(server: McpServer, client: IFrihetClient): void {
  const invoiceReviewHtml = renderMcpAppHtml({
    surface: "invoice-review",
    toolName: "review_invoices",
    detailParam: "invoiceId",
    titleEs: "Revisión de facturas",
    titleEn: "Invoice Review",
    initialLocale: "es",
  });

  server.registerResource(
    "frihet-ui-invoice-review",
    INVOICE_REVIEW_RESOURCE_URI,
    {
      title: "Frihet Invoice Review UI",
      description: "Read-only SEP-1865 interactive invoice list and detail review view.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          csp: MCP_APP_CSP_META,
          prefersBorder: true,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: INVOICE_REVIEW_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: invoiceReviewHtml,
          _meta: {
            ui: {
              csp: MCP_APP_CSP_META,
            },
          },
        },
      ],
    }),
  );

  server.registerTool(
    "review_invoices",
    {
      title: "Review Invoices (Visual / UI)",
      description:
        "Read-only invoice list and detail review with amounts, currency, due dates, unpaid balance semantics, " +
        "and explicit provenance. Attaches the interactive MCP App UI (ui://frihet/invoice-review.html) plus a " +
        "compact text summary for CLI clients. Executes zero writes. " +
        "/ Revisión de facturas en solo lectura con importes, divisa, vencimientos, saldo y procedencia.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          invoiceId: z.string().trim().min(1).max(128).optional().describe("Inspect a single invoice in detail / Ver detalle de factura"),
          status: z.enum(["draft", "sent", "paid", "overdue", "cancelled"]).optional().describe("Filter by invoice status / Filtrar por estado"),
          from: z.string().trim().max(32).optional().describe("Start date YYYY-MM-DD / Fecha inicio"),
          to: z.string().trim().max(32).optional().describe("End date YYYY-MM-DD / Fecha fin"),
          limit: z.number().int().min(1).max(25).optional().describe("Page size (1-25, default 10) / Tamaño de página"),
          offset: z.number().int().min(0).optional().describe("Pagination offset / Desplazamiento"),
          locale: z.enum(["es", "en"]).optional().describe("Display language / Idioma de la vista"),
        })
        .strict(),
      _meta: {
        ui: {
          resourceUri: INVOICE_REVIEW_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async ({ invoiceId, status, from, to, limit, offset, locale }) =>
      withToolLogging("review_invoices", async () => {
        const negotiated = negotiateMcpAppClient(
          readClientCapabilities(server),
          readClientName(server),
        );
        const boundedLimit = Math.min(limit ?? negotiated.maxListItems, negotiated.maxListItems);
        const model = await buildInvoiceReview(client, {
          invoiceId,
          status,
          from,
          to,
          limit: boundedLimit,
          offset,
          locale,
        });
        const adapted = adaptMcpAppToolResult(
          model,
          formatInvoiceReviewText(model),
          negotiated,
          {
            "io.frihet/mcpAppMetrics": adaptedMetricsPlaceholder(model, negotiated.adapterId),
          },
        );
        return {
          content: adapted.content,
          structuredContent: adapted.structuredContent,
          _meta: {
            "io.frihet/mcpAppMetrics": adapted.metrics,
          },
        };
      }),
  );
}

function adaptedMetricsPlaceholder(
  model: { readonly surface: string; readonly state: string },
  adapterId: string,
) {
  return { surface: model.surface, state: model.state, adapterId };
}
