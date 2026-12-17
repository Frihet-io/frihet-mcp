/**
 * Deliberate MCP Apps (`SEP-1865`) registration entrypoint (#351).
 *
 * Strictly opt-in (`options.mcpAppsMode === true`) on general/development compositions.
 * Keeps canonical API tools and all frozen reviewed connector descriptors
 * completely separate from `ui://` resources and `review_*` render tools.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { READ_ONLY_ANNOTATIONS, withToolLogging } from "../tools/shared.js";
import { adaptMcpAppToolResult } from "./adapters.js";
import {
  buildExpenseReview,
  EXPENSE_REVIEW_RESOURCE_URI,
  formatExpenseReviewText,
} from "./expense-review.js";
import { renderMcpAppHtml, type McpAppHtmlConfig } from "./html-shell.js";
import {
  buildInvoiceReview,
  formatInvoiceReviewText,
  INVOICE_REVIEW_RESOURCE_URI,
} from "./invoice-review.js";
import {
  buildMonthlyBillingReview,
  formatMonthlyBillingReviewText,
  MONTHLY_BILLING_REVIEW_RESOURCE_URI,
} from "./monthly-billing-review.js";
import {
  MCP_APP_CSP_META,
  MCP_APP_MIME_TYPE,
  negotiateMcpAppClient,
  type NegotiatedClientSurface,
} from "./negotiation.js";
import {
  buildReconciliationReview,
  formatReconciliationReviewText,
  RECONCILIATION_REVIEW_RESOURCE_URI,
} from "./reconciliation-review.js";
import {
  buildTodaySummary,
  formatTodaySummaryText,
  TODAY_SUMMARY_RESOURCE_URI,
} from "./today-summary.js";
import {
  MCP_APP_LOCALES,
  type McpAppEnvelopeBase,
  type McpAppSurfaceId,
} from "./view-model.js";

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

function registerHtmlSurfaceResource(
  server: McpServer,
  name: string,
  uri: string,
  title: string,
  description: string,
  htmlConfig: McpAppHtmlConfig,
): void {
  const html = renderMcpAppHtml(htmlConfig);
  server.registerResource(
    name,
    uri,
    {
      title,
      description,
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
          uri,
          mimeType: MCP_APP_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              csp: MCP_APP_CSP_META,
            },
          },
        },
      ],
    }),
  );
}

function formatAdaptedResult<TSurface extends McpAppSurfaceId, TPayload>(
  viewModel: McpAppEnvelopeBase<TSurface, TPayload>,
  textFallback: string,
  negotiated: NegotiatedClientSurface,
) {
  const adapted = adaptMcpAppToolResult(viewModel, textFallback, negotiated);
  return {
    content: adapted.content,
    structuredContent: adapted.structuredContent,
    _meta: {
      "io.frihet/mcpAppMetrics": adapted.metrics,
    },
  };
}

export interface RegisterMcpAppsOptions {
  readonly excludeSurfaces?: ReadonlySet<McpAppSurfaceId>;
}

/**
 * Register Frihet's shared MCP Apps resources (`ui://`) and deliberate read-only
 * review tools on `server`.
 */
export function registerMcpApps(
  server: McpServer,
  client: IFrihetClient,
  options?: RegisterMcpAppsOptions,
): void {
  const excluded = options?.excludeSurfaces;
  registerHtmlSurfaceResource(
    server,
    "frihet-ui-invoice-review",
    INVOICE_REVIEW_RESOURCE_URI,
    "Frihet Invoice Review UI",
    "Read-only SEP-1865 interactive invoice list and detail review view.",
    {
      surface: "invoice-review",
      toolName: "review_invoices",
      detailParam: "invoiceId",
      titleEs: "Revisión de facturas",
      titleEn: "Invoice Review",
      titleSv: "Fakturagranskning",
      initialLocale: "es",
    },
  );

  if (!excluded?.has("reconciliation-review")) {
    registerHtmlSurfaceResource(
      server,
      "frihet-ui-reconciliation-review",
      RECONCILIATION_REVIEW_RESOURCE_URI,
      "Frihet Bank Reconciliation Review UI",
      "Read-only SEP-1865 interactive bank reconciliation comparison view with candidate evidence and zero automatic selection.",
      {
        surface: "reconciliation-review",
        toolName: "review_reconciliation",
        detailParam: "transactionId",
        titleEs: "Revisión de conciliación bancaria",
        titleEn: "Bank Reconciliation Review",
        titleSv: "Bankavstämning",
        initialLocale: "es",
      },
    );
  }

  registerHtmlSurfaceResource(
    server,
    "frihet-ui-expense-review",
    EXPENSE_REVIEW_RESOURCE_URI,
    "Frihet Expense Review UI",
    "Read-only SEP-1865 expense review highlighting missing vendor/category metadata and tri-state amounts.",
    {
      surface: "expense-review",
      toolName: "review_expenses",
      detailParam: "expenseId",
      titleEs: "Revisión de gastos",
      titleEn: "Expense Review",
      titleSv: "Utgiftsgranskning",
      initialLocale: "es",
    },
  );

  registerHtmlSurfaceResource(
    server,
    "frihet-ui-today-summary",
    TODAY_SUMMARY_RESOURCE_URI,
    "Frihet Today Operational Summary UI",
    "Read-only SEP-1865 daily operational summary separating drafts from issued activity with known unknowns.",
    {
      surface: "today-summary",
      toolName: "review_today",
      detailParam: "itemId",
      titleEs: "Resumen operativo «Hoy»",
      titleEn: "Today Operational Summary",
      titleSv: "Daglig översikt «Idag»",
      initialLocale: "es",
    },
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
          status: z.enum(["draft", "sent", "partial", "paid", "overdue", "cancelled"]).optional().describe("Filter by invoice status / Filtrar por estado"),
          from: z.string().trim().max(32).optional().describe("Start date YYYY-MM-DD / Fecha inicio"),
          to: z.string().trim().max(32).optional().describe("End date YYYY-MM-DD / Fecha fin"),
          limit: z.number().int().min(1).max(25).optional().describe("Page size (1-25, default 10) / Tamaño de página"),
          offset: z.number().int().min(0).optional().describe("Pagination offset / Desplazamiento"),
          locale: z.enum(MCP_APP_LOCALES).optional().describe("Display language across 17 Frihet locales / Idioma de la vista"),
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
        return formatAdaptedResult(model, formatInvoiceReviewText(model), negotiated);
      }),
  );

  if (!excluded?.has("reconciliation-review")) {
    server.registerTool(
      "review_reconciliation",
      {
        title: "Review Bank Reconciliation (Visual / UI)",
        description:
          "Read-only bank reconciliation review displaying transactions, candidate match scores/evidence, amount/date diffs, " +
          "and alternatives without automatic selection. Attaches ui://frihet/reconciliation-review.html plus text fallback. Executes zero writes. " +
          "/ Revisión comparativa de conciliación bancaria en solo lectura con candidatos, evidencia y cero selección automática.",
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: z
          .object({
            transactionId: z.string().trim().min(1).max(128).optional().describe("Inspect candidates for a single bank transaction / Ver candidatos de movimiento"),
            accountId: z.string().trim().min(1).max(128).optional().describe("Filter by bank account id / Filtrar por cuenta"),
            status: z.string().trim().min(1).max(32).optional().describe("Filter by transaction status / Filtrar por estado"),
            from: z.string().trim().max(32).optional().describe("Start date YYYY-MM-DD / Fecha inicio"),
            to: z.string().trim().max(32).optional().describe("End date YYYY-MM-DD / Fecha fin"),
            limit: z.number().int().min(1).max(25).optional().describe("Page size (1-25, default 10) / Tamaño de página"),
            offset: z.number().int().min(0).optional().describe("Pagination offset / Desplazamiento"),
            locale: z.enum(MCP_APP_LOCALES).optional().describe("Display language across 17 Frihet locales / Idioma de la vista"),
          })
          .strict(),
        _meta: {
          ui: {
            resourceUri: RECONCILIATION_REVIEW_RESOURCE_URI,
            visibility: ["model", "app"],
          },
        },
      },
      async ({ transactionId, accountId, status, from, to, limit, offset, locale }) =>
        withToolLogging("review_reconciliation", async () => {
          const negotiated = negotiateMcpAppClient(
            readClientCapabilities(server),
            readClientName(server),
          );
          const boundedLimit = Math.min(limit ?? negotiated.maxListItems, negotiated.maxListItems);
          const model = await buildReconciliationReview(client, {
            transactionId,
            accountId,
            status,
            from,
            to,
            limit: boundedLimit,
            offset,
            locale,
          });
          return formatAdaptedResult(model, formatReconciliationReviewText(model), negotiated);
        }),
    );
  }

  server.registerTool(
    "review_expenses",
    {
      title: "Review Expenses (Visual / UI)",
      description:
        "Read-only expense list and detail review highlighting missing vendor/category metadata, deductibility, and tri-state " +
        "amounts with separated currencies. Attaches ui://frihet/expense-review.html plus text fallback. Executes zero writes. " +
        "/ Revisión de gastos en solo lectura señalando proveedor/categoría ausentes e importes por divisa.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          expenseId: z.string().trim().min(1).max(128).optional().describe("Inspect a single expense / Ver detalle de gasto"),
          vendorId: z.string().trim().min(1).max(128).optional().describe("Filter by vendor id / Filtrar por proveedor"),
          category: z.string().trim().min(1).max(64).optional().describe("Filter by category / Filtrar por categoría"),
          from: z.string().trim().max(32).optional().describe("Start date YYYY-MM-DD / Fecha inicio"),
          to: z.string().trim().max(32).optional().describe("End date YYYY-MM-DD / Fecha fin"),
          limit: z.number().int().min(1).max(25).optional().describe("Page size (1-25, default 10) / Tamaño de página"),
          offset: z.number().int().min(0).optional().describe("Pagination offset / Desplazamiento"),
          locale: z.enum(MCP_APP_LOCALES).optional().describe("Display language across 17 Frihet locales / Idioma de la vista"),
        })
        .strict(),
      _meta: {
        ui: {
          resourceUri: EXPENSE_REVIEW_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async ({ expenseId, vendorId, category, from, to, limit, offset, locale }) =>
      withToolLogging("review_expenses", async () => {
        const negotiated = negotiateMcpAppClient(
          readClientCapabilities(server),
          readClientName(server),
        );
        const boundedLimit = Math.min(limit ?? negotiated.maxListItems, negotiated.maxListItems);
        const model = await buildExpenseReview(client, {
          expenseId,
          vendorId,
          category,
          from,
          to,
          limit: boundedLimit,
          offset,
          locale,
        });
        return formatAdaptedResult(model, formatExpenseReviewText(model), negotiated);
      }),
  );

  server.registerTool(
    "review_today",
    {
      title: "Review Today Operational Summary (Visual / UI)",
      description:
        "Read-only «Today» business summary separating draft vs issued documents, nominal unpaid totals, prioritized " +
        "actions, and explicit known unknowns. Attaches ui://frihet/today-summary.html plus text fallback. Executes zero writes. " +
        "/ Resumen operativo «Hoy» en solo lectura con separación de borradores, prioridades e incógnitas conocidas.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          itemId: z.string().trim().min(1).max(160).optional().describe("Inspect a single priority item / Ver detalle de prioridad"),
          limit: z.number().int().min(1).max(25).optional().describe("Maximum priority rows / Máximo de prioridades"),
          staleAfterDays: z.number().int().min(1).max(365).optional().describe("Freshness threshold in days / Umbral de frescura (días)"),
          locale: z.enum(MCP_APP_LOCALES).optional().describe("Display language across 17 Frihet locales / Idioma de la vista"),
        })
        .strict(),
      _meta: {
        ui: {
          resourceUri: TODAY_SUMMARY_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async ({ itemId, limit, staleAfterDays, locale }) =>
      withToolLogging("review_today", async () => {
        const negotiated = negotiateMcpAppClient(
          readClientCapabilities(server),
          readClientName(server),
        );
        const boundedLimit = Math.min(limit ?? negotiated.maxListItems, negotiated.maxListItems);
        const model = await buildTodaySummary(client, {
          itemId,
          limit: boundedLimit,
          staleAfterDays,
          locale,
        });
        return formatAdaptedResult(model, formatTodaySummaryText(model), negotiated);
      }),
  );

  if (!excluded?.has("monthly-billing-review")) {
    const monthlyTool = server.registerTool(
      "review_monthly_billing",
      {
        title: "Review Monthly Billing (Visual / UI)",
        description:
          "Read-only Monthly Billing Preparation Center unifying habitual clients, active recurring templates, billable project hours " +
          "(without inventing hourly rates), unbilled billable expenses, accepted unconverted quotes, series, and period status. " +
          "Attaches ui://frihet/monthly-billing-review.html plus text fallback. Executes zero writes. " +
          "/ Revisión mensual de facturación en solo lectura con habituales, recurrentes, horas, gastos refacturables y presupuestos aceptados.",
        annotations: READ_ONLY_ANNOTATIONS,
        inputSchema: z
          .object({
            targetMonth: z
              .string()
              .trim()
              .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/u, "Use YYYY-MM format (e.g. 2026-12)")
              .optional()
              .describe("Target billing calendar month YYYY-MM / Mes objetivo YYYY-MM"),
            lookbackMonths: z
              .number()
              .int()
              .min(1)
              .max(3)
              .optional()
              .describe("Number of prior months to inspect (1-3, default 1) / Meses previos a analizar (1-3)"),
            clientId: z.string().trim().min(1).max(128).optional().describe("Filter by canonical clientId / Filtrar por clientId"),
            itemId: z.string().trim().min(1).max(160).optional().describe("Inspect a single preparation item / Ver detalle de candidato"),
            limit: z.number().int().min(1).max(25).optional().describe("Maximum rows (1-25) / Máximo de filas"),
            locale: z.enum(MCP_APP_LOCALES).optional().describe("Display language across 17 Frihet locales / Idioma de la vista"),
          })
          .strict(),
        _meta: {
          ui: {
            resourceUri: MONTHLY_BILLING_REVIEW_RESOURCE_URI,
            visibility: ["model", "app"],
          },
        },
      },
      async ({ targetMonth, lookbackMonths, clientId, itemId, limit, locale }) =>
        withToolLogging("review_monthly_billing", async () => {
          const negotiated = negotiateMcpAppClient(
            readClientCapabilities(server),
            readClientName(server),
          );
          const boundedLimit = Math.min(limit ?? negotiated.maxListItems, negotiated.maxListItems);
          const model = await buildMonthlyBillingReview(client, {
            targetMonth,
            lookbackMonths,
            clientId,
            itemId,
            limit: boundedLimit,
            locale,
          });
          return formatAdaptedResult(model, formatMonthlyBillingReviewText(model), negotiated);
        }),
    );

    if (monthlyTool !== undefined) {
      registerHtmlSurfaceResource(
        server,
        "frihet-ui-monthly-billing-review",
        MONTHLY_BILLING_REVIEW_RESOURCE_URI,
        "Frihet Monthly Billing Review UI",
        "Read-only SEP-1865 monthly billing preparation center unifying habitual clients, recurring templates, billable hours, expenses, and accepted quotes.",
        {
          surface: "monthly-billing-review",
          toolName: "review_monthly_billing",
          detailParam: "itemId",
          titleEs: "Revisión de facturación mensual",
          titleEn: "Monthly Billing Review",
          titleSv: "Granskning av månadsfakturering",
          initialLocale: "es",
        },
      );
    }
  }
}
