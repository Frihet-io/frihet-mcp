/**
 * Candidate 1.0.5 / v8 workflow tools for OpenAI ChatGPT & Codex (`FRIHET_OPENAI_CANDIDATE_V8=1`).
 *
 * All four tools follow the strict OpenAI / Frihet trust contract:
 * - Zero fabrication of economic rates, document numbers, or unpaid balances
 * - Explicit `confirm: true` for mutating tools (`update_draft_invoice`, `convert_quote_to_draft_invoice`, `clone_invoice_to_draft`)
 * - Atomic draft CAS preconditions (`ifStatus: "draft"` + optional `ifUpdatedAt`) on `update_draft_invoice`
 * - Authoritative `fiscalBreakdown` (`toOpenAiV7FiscalBreakdown`) and `appUrl` handoff links
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import { openaiV7FiscalBreakdownSchema, toOpenAiV7FiscalBreakdown } from "../openai-v7/openai-v7-profile.js";
import { buildFrihetAppUrl } from "../openai-v8/openai-v8-profile.js";
import { OPENAI_REVIEW_FREE_TEXT_WARNING } from "../openai-profile.js";
import {
  withToolLogging,
  getContent,
  mutateContent,
  confirmationRequiredError,
  formatRecord,
  READ_ONLY_ANNOTATIONS,
} from "../tools/shared.js";

export const OPENAI_105_CANDIDATE_TOOLS = [
  "prepare_monthly_billing_plan",
  "update_draft_invoice",
  "convert_quote_to_draft_invoice",
  "clone_invoice_to_draft",
] as const;

const CALENDAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/u;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{8,64}$/u;

const v8LineItemSchema = z
  .object({
    description: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe(`Line item description. ${OPENAI_REVIEW_FREE_TEXT_WARNING} / Descripción del concepto`),
    quantity: z.number().finite().min(0.0001).max(1_000_000).describe("Quantity / Cantidad"),
    unitPrice: z.number().finite().min(0).max(10_000_000).describe("Unit price / Precio unitario"),
  })
  .strict();

function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const zeroBased = year * 12 + (month - 1) + delta;
  return {
    year: Math.floor(zeroBased / 12),
    month: ((zeroBased % 12) + 12) % 12 + 1,
  };
}

function monthLastDayIso(year: number, month: number): string {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year)}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
}

function monthStartIso(year: number, month: number): string {
  return `${String(year)}-${String(month).padStart(2, "0")}-01`;
}

function stripSensitiveInvoiceFields(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...doc };
  for (const key of ["clientTaxId", "clientAddress", "taxId", "vatNumber", "iban", "apiKey"]) {
    delete out[key];
  }
  return out;
}

function extractSafeItems(rawItems: unknown): Array<{ description: string; quantity: number; unitPrice: number }> | null {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null;
  const result: Array<{ description: string; quantity: number; unitPrice: number }> = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    const desc = typeof item.description === "string" ? item.description.trim() : "";
    const qty = typeof item.quantity === "number" && Number.isFinite(item.quantity) && item.quantity > 0
      ? item.quantity
      : null;
    const price = typeof item.unitPrice === "number" && Number.isFinite(item.unitPrice) && item.unitPrice >= 0
      ? item.unitPrice
      : null;
    if (!desc || qty === null || price === null) return null;
    result.push({ description: desc, quantity: qty, unitPrice: price });
  }
  return result;
}

function validateAndSanitizeOptionalNotes(notes: unknown): string | undefined {
  return typeof notes === "string" && notes.trim() ? notes.trim() : undefined;
}

const v8LineItemOutputSchema = z.object({
  description: z.string(),
  quantity: z.number(),
  unitPrice: z.number(),
  vatRate: z.number().optional(),
  total: z.number().optional(),
});

const billingPlanCandidateOutputSchema = z.object({
  clientId: z.string().nullable(),
  clientName: z.string(),
  requiresClientIdLookup: z.boolean(),
  sourceInvoiceId: z.string().nullable(),
  sourceInvoiceNumber: z.string().nullable(),
  sourceIssueDate: z.string().nullable(),
  lookbackInvoiceCount: z.number(),
  alreadyBilledInTargetMonth: z.boolean(),
  existingTargetInvoices: z.array(
    z.object({
      id: z.string(),
      invoiceNumber: z.string().nullable(),
      status: z.string(),
    }),
  ),
  taxConsistency: z.enum(["consistent", "varies_requires_user_choice"]),
  items: z.array(v8LineItemOutputSchema),
  fiscalBreakdown: openaiV7FiscalBreakdownSchema,
  recommendedIdempotencyKey: z.string(),
});

const prepareMonthlyBillingPlanOutputSchema = z.object({
  targetMonth: z.string(),
  lookbackRange: z.object({ from: z.string(), to: z.string() }),
  scannedCount: z.number(),
  totalInRange: z.number(),
  truncatedScan: z.boolean(),
  candidateCount: z.number(),
  readyToDraftCount: z.number(),
  candidates: z.array(billingPlanCandidateOutputSchema),
  mutationsExecuted: z.literal(0),
  appUrl: z.string(),
});

const draftInvoiceResultOutputSchema = z.object({
  id: z.string().optional(),
  documentNumber: z.string().optional(),
  invoiceNumber: z.string().optional(),
  seriesId: z.string().optional(),
  clientId: z.string().optional(),
  clientName: z.string().optional(),
  status: z.string().optional(),
  currency: z.string().optional(),
  issueDate: z.string().optional(),
  dueDate: z.string().optional(),
  items: z.array(v8LineItemOutputSchema).optional(),
  taxRate: z.number().optional(),
  irpfRate: z.number().optional(),
  discountRate: z.number().optional(),
  subtotal: z.number().optional(),
  tax: z.number().optional(),
  total: z.number().optional(),
  notes: z.string().optional(),
  fiscalBreakdown: openaiV7FiscalBreakdownSchema,
  sourceQuoteId: z.string().optional(),
  sourceInvoiceId: z.string().optional(),
  appUrl: z.string().optional(),
  externalEffects: z.array(z.string()),
});

export function registerOpenAI105CandidateTools(server: McpServer, client: IFrihetClient): void {
  server.registerTool(
    "prepare_monthly_billing_plan",
    {
      title: "Prepare Monthly Billing Plan (Read-Only)",
      description:
        "Inspect recent issued invoices (1-3 lookback months) and target-month drafts/invoices to prepare a read-only " +
        "habitual-client billing plan without inventing tax rates, guessing duplicates, or executing any writes. " +
        "Returns canonical clientId, reference line items, fiscal consistency status (`consistent` vs `varies_requires_user_choice`), " +
        "target-month duplicate guard (`alreadyBilledInTargetMonth`), and recommended `idempotencyKey`. " +
        "[openWorldHint: false — it only reads the authenticated Frihet workspace.] " +
        "/ Prepara el plan de facturación mensual de clientes habituales en solo lectura sin inventar impuestos ni ejecutar escrituras.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          targetMonth: z
            .string()
            .regex(CALENDAR_MONTH_REGEX, "Use YYYY-MM format (e.g. 2026-12)")
            .describe("Target billing calendar month YYYY-MM / Mes objetivo YYYY-MM"),
          lookbackMonths: z
            .number()
            .int()
            .min(1)
            .max(3)
            .optional()
            .describe("Number of prior months to inspect (1-3, default 1) / Meses previos a analizar (1-3)"),
          clientId: z
            .string()
            .trim()
            .min(1)
            .max(128)
            .optional()
            .describe("Optional single clientId filter / Filtrar por un clientId"),
        })
        .strict(),
      outputSchema: prepareMonthlyBillingPlanOutputSchema,
    },
    async ({ targetMonth, lookbackMonths, clientId }) =>
      withToolLogging("prepare_monthly_billing_plan", async () => {
        const [, yStr, mStr] = CALENDAR_MONTH_REGEX.exec(targetMonth)!;
        const targetYear = Number(yStr);
        const targetMon = Number(mStr);
        const monthsBack = lookbackMonths ?? 1;
        const startAnchor = addMonths(targetYear, targetMon, -monthsBack);
        const from = monthStartIso(startAnchor.year, startAnchor.month);
        const to = monthLastDayIso(targetYear, targetMon);

        let defaultCurrency = "EUR";
        try {
          const ctx = await client.getBusinessContext();
          const biz = (ctx.business ?? {}) as Record<string, unknown>;
          if (typeof biz.currency === "string" && biz.currency.trim()) defaultCurrency = biz.currency.trim();
        } catch {
          // Best-effort workspace currency fallback
        }

        const fetched: Array<Record<string, unknown>> = [];
        let totalInRange = 0;
        let truncatedScan = false;
        for (let page = 0; page < 2; page++) {
          const res = await client.listInvoices({
            from,
            to,
            limit: 100,
            offset: page * 100,
            ...(clientId ? { clientId } : {}),
          });
          const rows = Array.isArray(res.data) ? res.data : [];
          totalInRange = typeof res.total === "number" ? res.total : rows.length;
          fetched.push(...rows);
          if (rows.length < 100 || fetched.length >= totalInRange) break;
          if (page === 1) truncatedScan = true;
        }

        const targetPrefix = `${targetMonth}-`;
        const alreadyInTarget = new Map<string, Array<{ id: string; invoiceNumber: string | null; status: string }>>();
        const lookbackByClient = new Map<string, Array<Record<string, unknown>>>();

        const clientKeyFor = (inv: Record<string, unknown>): string => {
          const cid = typeof inv.clientId === "string" && inv.clientId.trim() ? inv.clientId.trim() : null;
          if (cid) return `id:${cid}`;
          const cname = typeof inv.clientName === "string" && inv.clientName.trim() ? inv.clientName.trim().toLowerCase() : "unknown";
          return `name:${cname}`;
        };

        for (const inv of fetched) {
          const status = typeof inv.status === "string" ? inv.status : "unknown";
          if (status === "cancelled") continue;
          const issueDate = typeof inv.issueDate === "string" ? inv.issueDate : "";
          const key = clientKeyFor(inv);
          if (issueDate.startsWith(targetPrefix)) {
            const arr = alreadyInTarget.get(key) ?? [];
            arr.push({
              id: typeof inv.id === "string" ? inv.id : "unknown",
              invoiceNumber:
                typeof inv.invoiceNumber === "string" && inv.invoiceNumber.trim()
                  ? inv.invoiceNumber.trim()
                  : typeof inv.documentNumber === "string" && inv.documentNumber.trim()
                    ? inv.documentNumber.trim()
                    : null,
              status,
            });
            alreadyInTarget.set(key, arr);
            continue;
          }
          if (status === "draft") continue;
          const arr = lookbackByClient.get(key) ?? [];
          arr.push(inv);
          lookbackByClient.set(key, arr);
        }

        const planItems: Array<Record<string, unknown>> = [];
        const sortedClients = [...lookbackByClient.entries()].slice(0, 25);

        for (const [key, docs] of sortedClients) {
          docs.sort((a, b) => String(b.issueDate ?? "").localeCompare(String(a.issueDate ?? "")));
          let latest = docs[0]!;
          if (!Array.isArray(latest.items) && typeof latest.id === "string") {
            try {
              latest = await client.getInvoice(latest.id);
            } catch {
              // Keep list summary if getInvoice fails
            }
          }

          const distinctTaxRates = new Set(
            docs
              .map((d) => (typeof d.taxRate === "number" && Number.isFinite(d.taxRate) ? d.taxRate : null))
              .filter((r): r is number => r !== null),
          );
          const distinctIrpf = new Set(
            docs
              .map((d) => (typeof d.irpfRate === "number" && Number.isFinite(d.irpfRate) ? d.irpfRate : null))
              .filter((r): r is number => r !== null),
          );
          const breakdown = computeAuthoritativeDocumentBreakdown(latest, {
            defaultCurrency,
            isPartialProjection: false,
          });
          const taxConsistency =
            distinctTaxRates.size > 1 || distinctIrpf.size > 1 || breakdown.withholdingStatus === "unknown"
              ? "varies_requires_user_choice"
              : "consistent";

          const canonicalClientId = typeof latest.clientId === "string" && latest.clientId.trim() ? latest.clientId.trim() : null;
          const clientName = typeof latest.clientName === "string" && latest.clientName.trim() ? latest.clientName.trim() : "Unnamed client";
          const safeItems = extractSafeItems(latest.items) ?? [];
          const existingTarget = alreadyInTarget.get(key) ?? [];
          const safeKeySlug = (canonicalClientId ?? clientName.replace(/[^A-Za-z0-9._-]+/gu, "_")).slice(0, 32);

          planItems.push({
            clientId: canonicalClientId,
            clientName,
            requiresClientIdLookup: canonicalClientId === null,
            sourceInvoiceId: typeof latest.id === "string" ? latest.id : null,
            sourceInvoiceNumber:
              typeof latest.invoiceNumber === "string"
                ? latest.invoiceNumber
                : typeof latest.documentNumber === "string"
                  ? latest.documentNumber
                  : null,
            sourceIssueDate: typeof latest.issueDate === "string" ? latest.issueDate.slice(0, 10) : null,
            lookbackInvoiceCount: docs.length,
            alreadyBilledInTargetMonth: existingTarget.length > 0,
            existingTargetInvoices: existingTarget,
            taxConsistency,
            items: safeItems,
            fiscalBreakdown: toOpenAiV7FiscalBreakdown(breakdown),
            recommendedIdempotencyKey: `monthly-${targetMonth}-${safeKeySlug}`,
          });
        }

        const result = {
          targetMonth,
          lookbackRange: { from, to: `${targetMonth}-01` },
          scannedCount: fetched.length,
          totalInRange,
          truncatedScan,
          candidateCount: planItems.length,
          readyToDraftCount: planItems.filter((p) => p.alreadyBilledInTargetMonth === false).length,
          candidates: planItems,
          mutationsExecuted: 0,
          appUrl: "https://app.frihet.io/invoices",
        };

        return {
          content: [
            getContent(
              `Monthly billing plan for ${targetMonth}: ${result.candidateCount} habitual client(s) analyzed (${result.readyToDraftCount} not yet billed in ${targetMonth}; 0 writes executed). Inspect candidates in structuredContent before calling create_invoice or clone_invoice_to_draft.`,
            ),
          ],
          structuredContent: result,
        };
      }),
  );

  server.registerTool(
    "update_draft_invoice",
    {
      title: "Update Draft Invoice (Atomic CAS)",
      description:
        "Update line items, client link, dates, tax rates, or notes on an existing DRAFT invoice using atomic backend preconditions " +
        "(`ifStatus=\"draft\"` and optional `ifUpdatedAt`) inside Firestore. Refuses with 409 conflict if the invoice has been issued, " +
        "hashed for VeriFactu, or modified concurrently. Requires explicit user confirmation (`confirm=true`). " +
        "Owner-configured webhooks may receive `invoice.updated`. " +
        "[openWorldHint: true — updates a draft invoice and may deliver webhook events to endpoints configured by the workspace owner.] " +
        "/ Actualiza un borrador de factura con precondición atómica (`ifStatus='draft'` + `ifUpdatedAt`) y `confirm=true`.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z
        .object({
          id: z.string().trim().min(1).max(128).describe("Draft invoice ID / ID del borrador de factura"),
          ifUpdatedAt: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional optimistic-concurrency updatedAt token from get_invoice / Token updatedAt opcional"),
          clientId: z.string().trim().min(1).max(128).optional().describe("Updated canonical clientId / Nuevo clientId"),
          clientName: z.string().trim().min(1).max(200).optional().describe("Updated client name / Nuevo nombre cliente"),
          items: z.array(v8LineItemSchema).min(1).max(100).optional().describe("Replacement line items / Líneas de factura"),
          issueDate: z.iso.date().optional().describe("Updated issue date YYYY-MM-DD / Fecha de emisión"),
          dueDate: z.iso.date().optional().describe("Updated due date YYYY-MM-DD / Fecha de vencimiento"),
          taxRate: z.number().finite().min(0).max(100).optional().describe("Indirect tax % (IVA/IGIC) / Tipo impositivo %"),
          irpfRate: z.number().finite().min(0).max(100).optional().describe("IRPF withholding % / Retención IRPF %"),
          discountRate: z.number().finite().min(0).max(100).optional().describe("Global discount % / Descuento global %"),
          notes: z
            .string()
            .max(2000)
            .optional()
            .describe(`Draft notes. ${OPENAI_REVIEW_FREE_TEXT_WARNING} / Notas del borrador`),
          confirm: z
            .boolean()
            .describe("Set true only after user authorizes updating this draft invoice / Confirmar actualización del borrador"),
        })
        .strict(),
      outputSchema: draftInvoiceResultOutputSchema,
    },
    async ({ id, ifUpdatedAt, confirm, ...patch }) =>
      withToolLogging("update_draft_invoice", async () => {
        if (confirm !== true) {
          return confirmationRequiredError(
            "confirm=true is required to modify an existing draft invoice atomically. / Se requiere confirm=true para modificar el borrador.",
          );
        }
        const cleanPatch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(patch)) {
          if (v !== undefined) cleanPatch[k] = v;
        }
        if (Object.keys(cleanPatch).length === 0) {
          return {
            content: [{ type: "text" as const, text: "Error: provide at least one draft field to update (items, clientId, dates, rates, or notes)." }],
            isError: true,
          };
        }

        try {
          const raw = await client.updateInvoice(id, {
            ...cleanPatch,
            status: "draft",
            ifStatus: "draft",
            ...(ifUpdatedAt ? { ifUpdatedAt } : {}),
          });
          const safeDoc = stripSensitiveInvoiceFields(raw);
          const breakdown = computeAuthoritativeDocumentBreakdown(safeDoc, { isPartialProjection: false });
          if (typeof safeDoc.total !== "number" && breakdown.netTotal !== null && breakdown.withholdingStatus !== "unknown") {
            safeDoc.total = breakdown.netTotal;
          }
          safeDoc.fiscalBreakdown = toOpenAiV7FiscalBreakdown(breakdown);
          const appUrl = buildFrihetAppUrl("update_draft_invoice", safeDoc.id ?? id);
          if (appUrl) safeDoc.appUrl = appUrl;
          safeDoc.externalEffects = [
            "Updated draft invoice inside Frihet with atomic draft lifecycle precondition (`ifStatus=draft`).",
            "Active owner-configured webhook endpoints may receive an `invoice.updated` event.",
          ];
          const projected = draftInvoiceResultOutputSchema.parse(safeDoc);
          return {
            content: [mutateContent(formatRecord("Draft invoice updated", projected))],
            structuredContent: projected,
          };
        } catch (err) {
          const statusCode =
            typeof err === "object" && err !== null && typeof (err as { statusCode?: unknown }).statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : undefined;
          const errorCode =
            typeof err === "object" && err !== null && typeof (err as { errorCode?: unknown }).errorCode === "string"
              ? (err as { errorCode: string }).errorCode
              : "";
          const msg = err instanceof Error ? err.message : String(err);
          if (
            statusCode === 409
            || /INVOICE_STATUS_PRECONDITION_FAILED|INVOICE_REVISION_PRECONDITION_FAILED/u.test(errorCode)
            || /INVOICE_STATUS_PRECONDITION_FAILED|INVOICE_REVISION_PRECONDITION_FAILED|\b409\b/u.test(msg)
          ) {
            return {
              content: [{
                type: "text" as const,
                text: `Error: draft update refused by atomic precondition (HTTP 409 conflict). Call get_invoice('${id}') to inspect current status/updatedAt; issued, fiscally hashed, or concurrently modified invoices cannot be edited here.`,
              }],
              isError: true,
              _meta: {
                "io.frihet/conflict": true,
                "io.frihet/retryable": false,
              },
            };
          }
          throw err;
        }
      }),
  );

  server.registerTool(
    "convert_quote_to_draft_invoice",
    {
      title: "Convert Quote to Draft Invoice",
      description:
        "Create a numbered DRAFT invoice from an existing quote (`status=\"draft\"`), preserving stored line items, canonical clientId, " +
        "currency, and stored tax/withholding rates without inventing missing prices or issuing/sending the invoice. Requires `confirm=true` " +
        "and supports `idempotencyKey`. Advances the invoice numbering counter, counts toward monthly invoice usage, and may trigger configured " +
        "webhooks/notifications. " +
        "[openWorldHint: true — advances numbering and may deliver invoice-created webhooks or notifications configured by the workspace owner.] " +
        "/ Convierte un presupuesto en borrador de factura numerado sin emitir ni enviar.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z
        .object({
          quoteId: z.string().trim().min(1).max(128).describe("Source quote ID / ID del presupuesto origen"),
          issueDate: z.iso.date().optional().describe("Optional draft issue date YYYY-MM-DD / Fecha de emisión"),
          dueDate: z.iso.date().optional().describe("Optional due date YYYY-MM-DD / Fecha de vencimiento"),
          idempotencyKey: z
            .string()
            .trim()
            .min(8)
            .max(64)
            .regex(IDEMPOTENCY_KEY_REGEX, "Use 8-64 safe characters")
            .optional()
            .describe("Idempotency key for safe retries / Clave de idempotencia"),
          confirm: z
            .boolean()
            .describe("Set true only after user authorizes creating a numbered invoice draft from this quote / Confirmar"),
        })
        .strict(),
      outputSchema: draftInvoiceResultOutputSchema,
    },
    async ({ quoteId, issueDate, dueDate, idempotencyKey, confirm }) =>
      withToolLogging("convert_quote_to_draft_invoice", async () => {
        if (confirm !== true) {
          return confirmationRequiredError(
            "confirm=true is required to create a numbered draft invoice from a quote (advances invoice numbering and consumes monthly quota).",
          );
        }
        const quote = await client.getQuote(quoteId);
        const items = extractSafeItems(quote.items);
        if (!items) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: quote '${quoteId}' has missing or invalid line items/prices; refusing to fabricate invoice amounts.`,
            }],
            isError: true,
          };
        }
        const payload: Record<string, unknown> = {
          items,
          status: "draft",
          ...(typeof quote.clientId === "string" && quote.clientId.trim() ? { clientId: quote.clientId.trim() } : {}),
          ...(typeof quote.clientName === "string" && quote.clientName.trim() ? { clientName: quote.clientName.trim() } : {}),
          ...(typeof quote.currency === "string" && quote.currency.trim() ? { currency: quote.currency.trim() } : {}),
          ...(typeof quote.taxRate === "number" && Number.isFinite(quote.taxRate) ? { taxRate: quote.taxRate } : {}),
          ...(typeof quote.irpfRate === "number" && Number.isFinite(quote.irpfRate) ? { irpfRate: quote.irpfRate } : {}),
          ...(typeof quote.discountRate === "number" && Number.isFinite(quote.discountRate) ? { discountRate: quote.discountRate } : {}),
          ...(validateAndSanitizeOptionalNotes(quote.notes) ? { notes: validateAndSanitizeOptionalNotes(quote.notes) } : {}),
          ...(issueDate ? { issueDate } : {}),
          ...(dueDate ? { dueDate } : {}),
        };
        if (!payload.clientId && !payload.clientName) {
          return {
            content: [{ type: "text" as const, text: `Error: quote '${quoteId}' lacks client identity; cannot create draft invoice.` }],
            isError: true,
          };
        }

        const key = idempotencyKey ?? `quote-to-draft-${quoteId}`.slice(0, 64);
        const created = await client.createInvoice(payload, key);
        const safeDoc = stripSensitiveInvoiceFields(created);
        const breakdown = computeAuthoritativeDocumentBreakdown(safeDoc, { isPartialProjection: false });
        if (typeof safeDoc.total !== "number" && breakdown.netTotal !== null && breakdown.withholdingStatus !== "unknown") {
          safeDoc.total = breakdown.netTotal;
        }
        safeDoc.fiscalBreakdown = toOpenAiV7FiscalBreakdown(breakdown);
        safeDoc.sourceQuoteId = quoteId;
        const appUrl = buildFrihetAppUrl("convert_quote_to_draft_invoice", safeDoc.id);
        if (appUrl) safeDoc.appUrl = appUrl;
        safeDoc.externalEffects = [
          "Created a numbered draft invoice (status=draft), advancing the workspace numbering counter and consuming monthly invoice usage.",
          "Active owner-configured webhooks and admin/accountant notifications may trigger per workspace settings.",
        ];
        const projected = draftInvoiceResultOutputSchema.parse(safeDoc);
        return {
          content: [mutateContent(formatRecord("Quote converted to draft invoice", projected))],
          structuredContent: projected,
        };
      }),
  );

  server.registerTool(
    "clone_invoice_to_draft",
    {
      title: "Clone Invoice to Numbered Draft",
      description:
        "Clone an existing invoice into a new numbered DRAFT (`status=\"draft\"`) preserving canonical clientId, stored line items, " +
        "currency, and stored tax/withholding rates (#344) without emitting or sending anything. Requires `confirm=true` and supports " +
        "`idempotencyKey`. Advances the invoice numbering counter, counts toward monthly invoice usage, and may trigger configured webhooks. " +
        "[openWorldHint: true — advances numbering and may deliver invoice-created webhooks or notifications configured by the workspace owner.] " +
        "/ Clona una factura existente a un nuevo borrador numerado con idempotencia y `fiscalBreakdown`.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z
        .object({
          sourceInvoiceId: z.string().trim().min(1).max(128).describe("Source invoice ID to clone / ID de factura origen"),
          issueDate: z.iso.date().optional().describe("Optional new draft issue date YYYY-MM-DD / Fecha emisión nuevo borrador"),
          dueDate: z.iso.date().optional().describe("Optional new due date YYYY-MM-DD / Fecha vencimiento nuevo borrador"),
          idempotencyKey: z
            .string()
            .trim()
            .min(8)
            .max(64)
            .regex(IDEMPOTENCY_KEY_REGEX, "Use 8-64 safe characters")
            .optional()
            .describe("Idempotency key for safe retries / Clave de idempotencia"),
          confirm: z
            .boolean()
            .describe("Set true only after user authorizes cloning into a new numbered draft invoice / Confirmar"),
        })
        .strict(),
      outputSchema: draftInvoiceResultOutputSchema,
    },
    async ({ sourceInvoiceId, issueDate, dueDate, idempotencyKey, confirm }) =>
      withToolLogging("clone_invoice_to_draft", async () => {
        if (confirm !== true) {
          return confirmationRequiredError(
            "confirm=true is required to clone an invoice into a new numbered draft (advances invoice numbering and consumes monthly quota).",
          );
        }
        const source = await client.getInvoice(sourceInvoiceId);
        const items = extractSafeItems(source.items);
        if (!items) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: source invoice '${sourceInvoiceId}' lacks valid line items/prices; refusing to fabricate amounts.`,
            }],
            isError: true,
          };
        }
        const payload: Record<string, unknown> = {
          items,
          status: "draft",
          ...(typeof source.clientId === "string" && source.clientId.trim() ? { clientId: source.clientId.trim() } : {}),
          ...(typeof source.clientName === "string" && source.clientName.trim() ? { clientName: source.clientName.trim() } : {}),
          ...(typeof source.currency === "string" && source.currency.trim() ? { currency: source.currency.trim() } : {}),
          ...(typeof source.taxRate === "number" && Number.isFinite(source.taxRate) ? { taxRate: source.taxRate } : {}),
          ...(typeof source.irpfRate === "number" && Number.isFinite(source.irpfRate) ? { irpfRate: source.irpfRate } : {}),
          ...(typeof source.discountRate === "number" && Number.isFinite(source.discountRate) ? { discountRate: source.discountRate } : {}),
          ...(typeof source.seriesId === "string" && source.seriesId.trim() ? { seriesId: source.seriesId.trim() } : {}),
          ...(validateAndSanitizeOptionalNotes(source.notes) ? { notes: validateAndSanitizeOptionalNotes(source.notes) } : {}),
          ...(issueDate ? { issueDate } : {}),
          ...(dueDate ? { dueDate } : {}),
        };
        if (!payload.clientId && !payload.clientName) {
          return {
            content: [{ type: "text" as const, text: `Error: source invoice '${sourceInvoiceId}' lacks client identity; cannot clone draft.` }],
            isError: true,
          };
        }

        const key = idempotencyKey ?? `clone-${sourceInvoiceId}-${issueDate ?? new Date().toISOString().slice(0, 10)}`.slice(0, 64);
        const created = await client.createInvoice(payload, key);
        const safeDoc = stripSensitiveInvoiceFields(created);
        const breakdown = computeAuthoritativeDocumentBreakdown(safeDoc, { isPartialProjection: false });
        if (typeof safeDoc.total !== "number" && breakdown.netTotal !== null && breakdown.withholdingStatus !== "unknown") {
          safeDoc.total = breakdown.netTotal;
        }
        safeDoc.fiscalBreakdown = toOpenAiV7FiscalBreakdown(breakdown);
        safeDoc.sourceInvoiceId = sourceInvoiceId;
        const appUrl = buildFrihetAppUrl("clone_invoice_to_draft", safeDoc.id);
        if (appUrl) safeDoc.appUrl = appUrl;
        safeDoc.externalEffects = [
          "Created a new numbered draft invoice (status=draft) cloned from sourceInvoiceId, advancing the workspace numbering counter and consuming monthly invoice usage.",
          "Active owner-configured webhooks and admin/accountant notifications may trigger per workspace settings.",
        ];
        const projected = draftInvoiceResultOutputSchema.parse(safeDoc);
        return {
          content: [mutateContent(formatRecord("Invoice cloned to numbered draft", projected))],
          structuredContent: projected,
        };
      }),
  );
}
