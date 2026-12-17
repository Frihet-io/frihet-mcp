/**
 * Intelligence tools for the Frihet MCP server.
 *
 * These tools go beyond CRUD — they provide contextual business intelligence
 * that helps AI agents understand the user's business at a glance.
 *
 * - get_business_context: Full business snapshot (call FIRST in any session)
 * - get_monthly_summary: Monthly P&L and invoice stats
 * - get_quarterly_taxes: Tax prep data for Modelo 303/130
 * - duplicate_invoice: Clone an invoice for a new period
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import {
  withToolLogging,
  formatRecord,
  getContent,
  mutateContent,
  invoiceItemOutput,
  openObjectOutput,
  READ_ONLY_ANNOTATIONS,
  CREATE_ANNOTATIONS,
} from "./shared.js";

const usageLimitOutput = z.union([z.number(), z.literal("unlimited")]);

const businessContextOutput = z.object({
  business: z.object({
    name: z.string(),
    taxId: z.string().optional(),
    fiscalZone: z.string(),
    currency: z.string(),
    language: z.string(),
    country: z.string(),
  }).passthrough(),
  defaults: z.object({
    taxRate: z.number(),
    irpfRate: z.number(),
    dueDays: z.number(),
    currency: z.string(),
  }).passthrough(),
  plan: z.object({
    name: z.string(),
    invoices: z.object({ used: z.number(), limit: usageLimitOutput }),
    expenses: z.object({ used: z.number(), limit: usageLimitOutput }),
    aiMessages: z.object({ used: z.number(), limit: usageLimitOutput }),
  }).passthrough(),
  series: z.array(z.object({
    id: z.string().optional(),
    prefix: z.string().optional(),
    current: z.number().optional(),
    year: z.number().optional(),
  }).passthrough()),
  recentActivity: z.object({
    lastInvoice: z.object({
      number: z.string().optional(),
      date: z.string().optional(),
      client: z.string().optional(),
    }).passthrough().nullable(),
    lastExpense: z.object({
      date: z.string().optional(),
      vendor: z.string().optional(),
      amount: z.number(),
    }).passthrough().nullable(),
    overdueCount: z.number(),
    overdueAmount: z.number(),
    unpaidCount: z.number(),
  }).passthrough(),
  topClients: z.array(z.object({
    name: z.string(),
    totalRevenue: z.number(),
    invoiceCount: z.number(),
  }).passthrough()),
  currentMonth: z.object({
    revenue: z.number(),
    expenses: z.number(),
    profit: z.number(),
    invoiceCount: z.number(),
    expenseCount: z.number(),
  }).passthrough(),
}).passthrough().describe(
  "Business context snapshot: workspace profile, defaults, plan usage, recent activity and current-month performance",
);

const monthlySummaryOutput = z.object({
  period: z.string(),
  revenue: z.object({
    total: z.number(),
    taxBase: z.number(),
    tax: z.number(),
    irpf: z.number(),
  }).passthrough(),
  expenses: z.object({
    total: z.number(),
    deductible: z.number(),
    tax: z.number(),
  }).passthrough(),
  profit: z.object({
    gross: z.number(),
    net: z.number(),
  }).passthrough(),
  invoices: z.object({
    created: z.number(),
    sent: z.number(),
    paid: z.number(),
    overdue: z.number(),
  }).passthrough(),
  topClients: z.array(z.object({
    name: z.string(),
    totalRevenue: z.number(),
    invoiceCount: z.number(),
  }).passthrough()),
  byCategory: z.record(z.string(), z.number()),
  taxLiability: z.object({
    vatPayable: z.number(),
    irpfRetained: z.number(),
    estimatedModel303: z.number(),
  }).passthrough(),
}).passthrough().describe(
  "Monthly business summary with revenue, expenses, profit, invoice status, top clients and expense categories",
);

export function registerIntelligenceTools(server: McpServer, client: IFrihetClient): void {
  // -- get_business_context --

  server.registerTool(
    "get_business_context",
    {
      title: "Get Business Context",
      description:
        "Get complete business context — profile, defaults, plan limits, recent activity, top clients, " +
        "and current month summary. Call this FIRST in any session to understand the user's business. " +
        "Returns everything an AI agent needs to provide personalized help without multiple round-trips. " +
        "/ Obtiene el contexto completo del negocio — perfil, limites del plan, actividad reciente, " +
        "principales clientes y resumen del mes actual. Llama a esto PRIMERO en cualquier sesion.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {},
      outputSchema: businessContextOutput,
    },
    async () => withToolLogging("get_business_context", async () => {
      const result = await client.getBusinessContext();
      return {
        content: [getContent(formatRecord("Business Context", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_monthly_summary --

  server.registerTool(
    "get_monthly_summary",
    {
      title: "Get Monthly Summary",
      description:
        "Get complete monthly financial summary — revenue, expenses, profit, tax liability, " +
        "invoice stats, expense breakdown by category. Defaults to current month. " +
        "Use this to answer questions about financial performance, cash flow, or monthly P&L. " +
        "/ Resumen financiero mensual completo — ingresos, gastos, beneficio, impuestos, " +
        "estadisticas de facturas, desglose de gastos por categoria. Por defecto el mes actual.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe(
            "Month in YYYY-MM format (defaults to current month). Example: '2026-03' " +
            "/ Mes en formato YYYY-MM (por defecto el mes actual)",
          ),
      },
      outputSchema: monthlySummaryOutput,
    },
    async ({ month }) => withToolLogging("get_monthly_summary", async () => {
      const result = await client.getMonthlySummary(month);
      const label = month ? `Monthly Summary (${month})` : "Monthly Summary (current month)";
      return {
        content: [getContent(formatRecord(label, result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_quarterly_taxes --

  server.registerTool(
    "get_quarterly_taxes",
    {
      title: "Get Quarterly Taxes",
      description:
        "Read quarterly accounting totals, Modelo 303 for IVA territory (TAI) where available, and year-to-date Modelo 130 for IRPF. " +
        "Review regulatory status and limitations when available. Defaults to the current quarter. " +
        "/ Consulta totales contables trimestrales, Modelo 303 en el TAI cuando esté disponible y Modelo 130 acumulado de IRPF. " +
        "Revisa el estado regulatorio y las limitaciones cuando consten. Por defecto, trimestre actual.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        quarter: z
          .string()
          .optional()
          .describe(
            "Quarter in YYYY-Q# format (defaults to current quarter). Example: '2026-Q1' " +
            "/ Trimestre en formato YYYY-Q# (por defecto trimestre actual)",
          ),
      },
      outputSchema: openObjectOutput(
        "Quarterly accounting totals and year-to-date Modelo 130, with availability and regulatory limits from the API / Totales trimestrales y Modelo 130 acumulado, con disponibilidad y límites de la API",
      ),
    },
    async ({ quarter }) => withToolLogging("get_quarterly_taxes", async () => {
      const result = await client.getQuarterlyTaxes(quarter);
      const label = quarter ? `Quarterly Taxes (${quarter})` : "Quarterly Taxes (current quarter)";
      return {
        content: [getContent(formatRecord(label, result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- duplicate_invoice --

  server.registerTool(
    "duplicate_invoice",
    {
      title: "Duplicate Invoice",
      description:
        "Duplicate an existing invoice for a new period. Copies all line items, client data, tax rate, and notes. " +
        "Strips the original ID, document number, status, and timestamps. " +
        "The new invoice starts as 'draft' with today's date (or the provided date); drafts get their invoice number when issued. " +
        "Perfect for recurring invoices — duplicate last month's invoice and adjust if needed. " +
        "/ Duplica una factura existente para un nuevo periodo. Copia conceptos, cliente, impuestos y notas. " +
        "La nueva factura empieza como 'borrador' con fecha de hoy.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("ID of the invoice to duplicate / ID de la factura a duplicar"),
        newIssueDate: z
          .string()
          .optional()
          .describe("Issue date for the new invoice (YYYY-MM-DD), defaults to today / Fecha de emision de la nueva factura"),
        newDueDate: z
          .string()
          .optional()
          .describe("Due date for the new invoice (YYYY-MM-DD) / Fecha de vencimiento de la nueva factura"),
      },
      outputSchema: invoiceItemOutput.describe(
        "The newly created draft invoice, cloned from the original / La nueva factura borrador, clonada de la original",
      ),
    },
    async ({ id, newIssueDate, newDueDate }) => withToolLogging("duplicate_invoice", async () => {
      // 1. Validate caller-supplied newIssueDate before touching the API.
      if (newIssueDate !== undefined) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(newIssueDate);
        const validCalendar = (() => {
          if (!match) return false;
          const y = Number(match[1]);
          const m = Number(match[2]);
          const d = Number(match[3]);
          if (m < 1 || m > 12 || d < 1 || d > 31) return false;
          const dt = new Date(Date.UTC(y, m - 1, d));
          return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
        })();
        if (!validCalendar) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: invalid newIssueDate "${newIssueDate}". Use a real calendar date in YYYY-MM-DD format.`,
              },
            ],
            isError: true,
          };
        }
      }

      // 2. Fetch the original invoice (returns the FULL raw stored document —
      //    payments, verifactu, eInvoice, createdBy, etc.)
      const original = await client.getInvoice(id);

      // 3. Allowlist-PICK only the fields the create endpoint actually accepts.
      //    The create POST validates against a Zod `.strict()` schema that
      //    REJECTS unknown keys (HTTP 400). Spreading the raw GET doc and only
      //    blacklisting a handful of fields left stored-only fields (payments,
      //    amountPaid, verifactu, eInvoice, createdBy,
      //    sentTo/sentAt, cancelled*, attachments, …) in the body, so any paid /
      //    sent / cancelled / e-invoiced invoice failed to duplicate. Picking
      //    the writable subset mirrors the create schema and never 400s.
      //    Deliberately NOT copied: documentNumber (fresh gapless number),
      //    status (forced draft), recurring (a copy is a one-off), and every
      //    lifecycle/computed field (total, payments, verifactu, …).
      const COPYABLE_INVOICE_FIELDS = [
        "clientName",
        "clientId",
        "clientAddress",
        "clientTaxId",
        "items",
        "dueDate",
        "notes",
        "taxRate",
        "irpfRate",
        "equivalenceSurchargeRate",
        "clientLocation",
        "operationType",
        "fiscalTreatment",
        "prepayment",
        "seriesId",
      ] as const;

      const ALLOWED_ADDRESS_KEYS = [
        "street",
        "city",
        "zip",
        "province",
        "country",
        "countryCode",
        "state",
        "postalCode",
      ] as const;

      // 4. Build the duplicate from the writable subset + new values.
      //    Note: Firestore documents frequently store `null` for unset optional
      //    fields (e.g. `notes: null`, `seriesId: null`, `clientTaxId: null`), and
      //    stored `items` often carry computed/UI keys (`total`, `taxRate`,
      //    `discount`, `productId`) that `invoiceItemSchema.strict()` rejects.
      //    Economic integrity invariant: NEVER fabricate `0` when `quantity` or
      //    `unitPrice` is missing, null, non-finite, or invalid. Preserve `0` only
      //    when it is an explicit finite number (or explicit numeric string).
      const parseExplicitFiniteNumber = (raw: unknown): number | undefined => {
        if (typeof raw === "number") {
          return Number.isFinite(raw) ? raw : undefined;
        }
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (trimmed === "") return undefined;
          const parsed = Number(trimmed);
          return Number.isFinite(parsed) ? parsed : undefined;
        }
        return undefined;
      };

      if (typeof original.clientName !== "string" || !original.clientName.trim()) {
        return {
          content: [{
            type: "text" as const,
            text: "Error: cannot duplicate invoice because it is missing a valid clientName. / Error: no se puede duplicar la factura porque falta el nombre del cliente.",
          }],
          isError: true,
        };
      }

      if (!Array.isArray(original.items) || original.items.length === 0) {
        return {
          content: [{
            type: "text" as const,
            text: "Error: cannot duplicate invoice because it has no valid line items. / Error: no se puede duplicar la factura porque no tiene lineas validas.",
          }],
          isError: true,
        };
      }

      const sanitizedItems: Array<{ id?: string; description: string; quantity: number; unitPrice: number }> = [];
      for (let i = 0; i < original.items.length; i++) {
        const rawItem = original.items[i];
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: cannot duplicate invoice: line item ${i + 1} is not a valid object. / Error: no se puede duplicar la factura: la linea ${i + 1} es invalida.`,
            }],
            isError: true,
          };
        }
        const itemObj = rawItem as Record<string, unknown>;
        const description = typeof itemObj.description === "string" ? itemObj.description.trim() : "";
        if (!description) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: cannot duplicate invoice: line item ${i + 1} is missing a description. / Error: no se puede duplicar la factura: falta la descripcion en la linea ${i + 1}.`,
            }],
            isError: true,
          };
        }
        const quantity = parseExplicitFiniteNumber(itemObj.quantity);
        if (quantity === undefined) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: cannot duplicate invoice: line item ${i + 1} has a missing or invalid quantity. Refusing to fabricate economic values. / Error: no se puede duplicar la factura: la linea ${i + 1} carece de cantidad valida.`,
            }],
            isError: true,
          };
        }
        const unitPrice = parseExplicitFiniteNumber(itemObj.unitPrice);
        if (unitPrice === undefined) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: cannot duplicate invoice: line item ${i + 1} has a missing or invalid unitPrice. Refusing to fabricate economic values. / Error: no se puede duplicar la factura: la linea ${i + 1} carece de precio unitario valido.`,
            }],
            isError: true,
          };
        }
        sanitizedItems.push({
          ...(typeof itemObj.id === "string" && itemObj.id.trim() ? { id: itemObj.id.trim() } : {}),
          description: itemObj.description as string,
          quantity,
          unitPrice,
        });
      }

      const today = new Date().toISOString().split("T")[0];
      const invoiceData: Record<string, unknown> = {
        clientName: original.clientName,
        items: sanitizedItems,
      };
      for (const field of COPYABLE_INVOICE_FIELDS) {
        if (field === "items") continue;
        const val = original[field];
        if (val === undefined || val === null || val === "") continue;
        if (field === "clientAddress" && typeof val === "object" && !Array.isArray(val)) {
          const addrObj = val as Record<string, unknown>;
          const cleanAddr: Record<string, string> = {};
          for (const k of ALLOWED_ADDRESS_KEYS) {
            if (typeof addrObj[k] === "string" && (addrObj[k] as string).trim()) {
              cleanAddr[k] = (addrObj[k] as string).trim();
            }
          }
          if (Object.keys(cleanAddr).length > 0) {
            invoiceData.clientAddress = cleanAddr;
          }
          continue;
        }
        invoiceData[field] = val;
      }
      invoiceData.status = "draft";
      // An unnumbered draft: nothing consumed, fully deletable, numbered when issued. documentNumber
      // is never copied, so this is always the provisional case.
      invoiceData.provisionalDraft = true;
      invoiceData.issueDate = newIssueDate || today;

      if (newDueDate) {
        invoiceData.dueDate = newDueDate;
      }

      // 5. Create the duplicate (always as draft, never issued or sent)
      const rawResult = await client.createInvoice(invoiceData);
      const result: Record<string, unknown> = {
        ...(rawResult && typeof rawResult === "object" ? (rawResult as Record<string, unknown>) : {}),
      };
      for (const nullableField of ["clientId", "issueDate", "dueDate", "status", "notes", "createdAt", "updatedAt"] as const) {
        if (result[nullableField] === null) {
          delete result[nullableField];
        }
      }
      const hasNumber = typeof result.documentNumber === "string" && result.documentNumber.trim() !== "";
      const shown: Record<string, unknown> = { ...result };
      if (!hasNumber) delete shown.documentNumber;
      return {
        content: [
          mutateContent(
            formatRecord(hasNumber ? "Invoice duplicated" : "Draft invoice duplicated without an invoice number", shown) +
            `\n\nDuplicated from invoice ${id}. Status set to 'draft'.` +
            (hasNumber ? "" : " The draft has no invoice number yet: it gets its number when issued, so refer to it by its id.") +
            ` / Duplicada de la factura ${id}. Estado: borrador.` +
            (hasNumber ? "" : " El borrador aún no tiene número de factura: lo recibe al emitirse; referéncialo por su id."),
          ),
        ],
        structuredContent: result,
      };
    }),
  );
}
