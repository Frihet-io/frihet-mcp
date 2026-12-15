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
import { projectInvoicePaymentLinkOutput, type UpstreamInvoicePaymentLinkResponse } from "../invoice-payment-link.js";
import { isLikelyGovernmentIdQuery } from "../openai-103/openai-expansion-103.js";
import { openaiV7FiscalBreakdownSchema, toOpenAiV7FiscalBreakdown } from "../openai-v7/openai-v7-profile.js";
import { buildFrihetAppUrl, findPossibleDuplicateExpense } from "../openai-v8/openai-v8-profile.js";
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
  "execute_monthly_billing_batch",
  "update_draft_invoice",
  "convert_quote_to_draft_invoice",
  "clone_invoice_to_draft",
  "prepare_receivables_collection_review",
  "prepare_expense_document_inbox",
  "search_workspace_context",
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

const SEARCH_WORKSPACE_TYPES = ["invoices", "expenses", "vendors", "clients", "products"] as const;

const recurringTemplatePlanSchema = z.object({
  id: z.string(),
  name: z.string(),
  clientId: z.string().nullable(),
  clientName: z.string().nullable(),
  frequency: z.string().nullable(),
  nextRunDate: z.string().nullable(),
  status: z.string(),
  estimatedAmount: z.number().nullable(),
  currency: z.string().nullable(),
});

const unbilledTimePlanSchema = z.object({
  from: z.string(),
  to: z.string(),
  totalBillableHours: z.number(),
  entryCount: z.number(),
  byProject: z.array(
    z.object({
      projectKey: z.string(),
      billableHours: z.number(),
    }),
  ),
  rateNote: z.string(),
});

const billableExpensePlanSchema = z.object({
  id: z.string(),
  description: z.string(),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
  date: z.string().nullable(),
  billableClientId: z.string().nullable(),
  markup: z.number().nullable(),
});

const acceptedQuotePlanSchema = z.object({
  id: z.string(),
  quoteNumber: z.string().nullable(),
  clientId: z.string().nullable(),
  clientName: z.string(),
  total: z.number().nullable(),
  currency: z.string().nullable(),
  issueDate: z.string().nullable(),
  appUrl: z.string(),
});

const seriesSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string().nullable(),
  purpose: z.string().nullable(),
  documentFamily: z.string().nullable(),
});

const periodStateSummarySchema = z.object({
  fiscalYear: z.string().nullable(),
  status: z.enum(["open", "closed", "unknown"]),
  from: z.string().nullable(),
  to: z.string().nullable(),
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
  recurringTemplates: z.array(recurringTemplatePlanSchema),
  unbilledTime: unbilledTimePlanSchema,
  billableExpenses: z.array(billableExpensePlanSchema),
  acceptedUnconvertedQuotes: z.array(acceptedQuotePlanSchema),
  availableSeries: z.array(seriesSummarySchema),
  periodStatus: periodStateSummarySchema,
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

const executeMonthlyBillingBatchOutputSchema = z.object({
  targetMonth: z.string(),
  batchId: z.string(),
  requestedCount: z.number(),
  createdCount: z.number(),
  skippedCount: z.number(),
  failedCount: z.number(),
  mutationsExecuted: z.number(),
  periodBlocked: z.boolean(),
  results: z.array(
    z.object({
      index: z.number(),
      mode: z.enum(["clone_invoice", "convert_quote", "custom_items"]),
      status: z.enum([
        "created_draft",
        "skipped_already_billed",
        "skipped_already_converted",
        "refused_missing_data",
        "blocked_closed_period",
        "failed_recoverable",
      ]),
      retryIdempotencyKey: z.string(),
      clientId: z.string().nullable(),
      clientName: z.string().nullable(),
      invoiceId: z.string().nullable(),
      invoiceNumber: z.string().nullable(),
      fiscalBreakdown: openaiV7FiscalBreakdownSchema.nullable(),
      appUrl: z.string().nullable(),
      message: z.string(),
    }),
  ),
  externalEffects: z.array(z.string()),
});

const receivablesCurrencyBucketSchema = z.object({
  currency: z.string(),
  nominalOpenTotal: z.number(),
  verifiedAmountDueTotal: z.number().nullable(),
  verifiedCount: z.number(),
  unknownAuthorityCount: z.number(),
});

const prepareReceivablesReviewOutputSchema = z.object({
  asOfDate: z.string(),
  clientIdFilter: z.string().nullable(),
  totalOpenInvoices: z.number(),
  overdueCount: z.number(),
  dueSoonCount: z.number(),
  totalsByCurrency: z.array(receivablesCurrencyBucketSchema),
  agingBuckets: z.object({
    overdue_1_7: z.number(),
    overdue_8_30: z.number(),
    overdue_31_60: z.number(),
    overdue_60_plus: z.number(),
    due_soon: z.number(),
  }),
  priorityItems: z.array(
    z.object({
      invoiceId: z.string(),
      invoiceNumber: z.string().nullable(),
      clientId: z.string().nullable(),
      clientName: z.string(),
      issueDate: z.string().nullable(),
      dueDate: z.string().nullable(),
      daysOverdue: z.number().nullable(),
      status: z.string(),
      currency: z.string(),
      nominalTotal: z.number().nullable(),
      amountPaid: z.number().nullable(),
      amountDue: z.number().nullable(),
      payable: z.boolean().nullable(),
      paymentState: z.string().nullable(),
      authoritySource: z.string().nullable(),
      authorityState: z.string().nullable(),
      authorizedPortalUrl: z.string().nullable(),
      recentActivityCount: z.number().nullable(),
      latestActivityDate: z.string().nullable(),
      appUrl: z.string(),
    }),
  ),
  mutationsExecuted: z.literal(0),
  note: z.string(),
});

const prepareExpenseInboxOutputSchema = z.object({
  documentCount: z.number(),
  readyCount: z.number(),
  duplicateCount: z.number(),
  closedPeriodBlockedCount: z.number(),
  missingDataCount: z.number(),
  periodStatus: periodStateSummarySchema,
  items: z.array(
    z.object({
      documentRef: z.string(),
      fileName: z.string().nullable(),
      vendorResolution: z.enum([
        "matched_existing",
        "ambiguous_multiple",
        "new_vendor_would_be_created",
        "missing_vendor",
      ]),
      resolvedVendorId: z.string().nullable(),
      resolvedVendorName: z.string().nullable(),
      duplicateStatus: z.enum([
        "clean",
        "workspace_duplicate_3d",
        "intra_batch_duplicate",
      ]),
      duplicateOfId: z.string().nullable(),
      duplicateOfDocumentRef: z.string().nullable(),
      periodState: z.enum(["open", "closed", "unknown"]),
      missingRequiredFields: z.array(z.string()),
      readyToRecord: z.boolean(),
      recommendedIdempotencyKey: z.string(),
      summary: z.string(),
    }),
  ),
  mutationsExecuted: z.literal(0),
  note: z.string(),
});

const searchWorkspaceContextOutputSchema = z.object({
  query: z.string(),
  types: z.array(z.enum(SEARCH_WORKSPACE_TYPES)),
  total: z.number(),
  returned: z.number(),
  hasMore: z.boolean(),
  truncated: z.boolean(),
  results: z.array(
    z.object({
      type: z.string(),
      id: z.string(),
      title: z.string(),
      subtitle: z.string().nullable(),
      status: z.string().nullable(),
      date: z.string().nullable(),
      amount: z.number().nullable(),
      currency: z.string().nullable(),
      appUrl: z.string().nullable(),
      nextReadTool: z.string(),
    }),
  ),
  mutationsExecuted: z.literal(0),
});

async function safeReadPeriodState(client: IFrihetClient): Promise<{
  fiscalYear: string | null;
  status: "open" | "closed" | "unknown";
  from: string | null;
  to: string | null;
}> {
  try {
    const p = await client.getCurrentPeriod();
    const status = p?.status === "open" || p?.status === "closed" ? p.status : "unknown";
    const dr = p?.dateRange && typeof p.dateRange === "object" ? (p.dateRange as Record<string, unknown>) : undefined;
    return {
      fiscalYear: typeof p?.fiscalYear === "string" ? p.fiscalYear : null,
      status,
      from: typeof dr?.from === "string" ? dr.from : null,
      to: typeof dr?.to === "string" ? dr.to : null,
    };
  } catch {
    return { fiscalYear: null, status: "unknown", from: null, to: null };
  }
}

function isIsoDateInClosedPeriod(
  isoDate: string | undefined,
  period: { status: "open" | "closed" | "unknown"; from: string | null; to: string | null },
): boolean {
  if (period.status !== "closed") return false;
  if (!isoDate || !period.from || !period.to) return true;
  const day = isoDate.slice(0, 10);
  return day >= period.from && day <= period.to;
}

function isFinancialOrGovIdentifierQuery(raw: string): boolean {
  if (isLikelyGovernmentIdQuery(raw)) return true;
  const labelStripped = raw.replace(/\b(?:iban|ccc|cuenta|account|card|tarjeta|pan)\b\s*[:#=-]?/giu, " ");
  const hasIbanDigits = (candidate: string): boolean => (candidate.match(/\d/gu)?.length ?? 0) >= 6;
  const compact = labelStripped.replace(/[\s-]+/gu, "").toUpperCase();
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/u.test(compact) && hasIbanDigits(compact)) return true;
  if (/^\d{13,19}$/u.test(compact)) return true;
  for (const m of labelStripped.matchAll(/\b[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]){10,30}\b/giu)) {
    if (hasIbanDigits(m[0])) return true;
  }
  if (/(?:^|[^\d])(?:\d[\s-]*){13,19}(?:$|[^\d])/u.test(labelStripped)) return true;
  return false;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function daysBetweenDates(laterIso: string, earlierIso: string): number | null {
  const a = Date.parse(`${laterIso.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${earlierIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / 86_400_000);
}

function projectCreatedDraftRecord(
  created: Record<string, unknown>,
  extra: Record<string, unknown>,
) {
  const safeDoc = stripSensitiveInvoiceFields(created);
  const breakdown = computeAuthoritativeDocumentBreakdown(safeDoc, { isPartialProjection: false });
  if (typeof safeDoc.total !== "number" && breakdown.netTotal !== null && breakdown.withholdingStatus !== "unknown") {
    safeDoc.total = breakdown.netTotal;
  }
  safeDoc.fiscalBreakdown = toOpenAiV7FiscalBreakdown(breakdown);
  Object.assign(safeDoc, extra);
  return draftInvoiceResultOutputSchema.parse(safeDoc);
}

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

        const [
          recurringRes,
          timeSummaryRes,
          timeEntriesRes,
          expensesRes,
          quotesRes,
          seriesRes,
          periodStatus,
        ] = await Promise.all([
          client.listRecurringInvoices({ status: "active", limit: 25 }).catch(() => ({ data: [] })),
          client.getTimeSummary({ from, to, groupBy: "project" }).catch(() => null),
          client.listTimeEntries({ from, to, billable: true, limit: 50 }).catch(() => ({ data: [] })),
          client.listExpenses({ from, to, limit: 50 }).catch(() => ({ data: [] })),
          client.listQuotes({ status: "accepted", limit: 25 }).catch(() => ({ data: [] })),
          client.listSeries().catch(() => ({ data: [] })),
          safeReadPeriodState(client),
        ]);

        const recurringTemplates = (Array.isArray(recurringRes?.data) ? recurringRes.data : [])
          .filter((tpl) => {
            if (!clientId) return true;
            return tpl.clientId === clientId;
          })
          .slice(0, 25)
          .map((tpl) => ({
            id: typeof tpl.id === "string" ? tpl.id : "unknown",
            name: typeof tpl.name === "string" ? tpl.name : "Recurring template",
            clientId: typeof tpl.clientId === "string" && tpl.clientId.trim() ? tpl.clientId.trim() : null,
            clientName: typeof tpl.clientName === "string" && tpl.clientName.trim() ? tpl.clientName.trim() : null,
            frequency: typeof tpl.frequency === "string" ? tpl.frequency : null,
            nextRunDate: typeof tpl.nextRunDate === "string" ? tpl.nextRunDate.slice(0, 10) : null,
            status: typeof tpl.status === "string" ? tpl.status : "active",
            estimatedAmount: typeof tpl.total === "number" && Number.isFinite(tpl.total) ? tpl.total : null,
            currency: typeof tpl.currency === "string" ? tpl.currency : defaultCurrency,
          }));

        const timeEntries = Array.isArray(timeEntriesRes?.data) ? timeEntriesRes.data : [];
        const timeProjectTotals = new Map<string, number>();
        let computedBillableHours = 0;
        let unbilledEntryCount = 0;
        for (const entry of timeEntries) {
          if (entry.billed === true || entry.status === "deleted") continue;
          const hrs = typeof entry.hours === "number" && Number.isFinite(entry.hours) ? entry.hours : 0;
          if (hrs <= 0) continue;
          unbilledEntryCount += 1;
          computedBillableHours = Math.round((computedBillableHours + hrs) * 100) / 100;
          const pk =
            typeof entry.projectId === "string" && entry.projectId.trim()
              ? entry.projectId.trim()
              : typeof entry.projectName === "string" && entry.projectName.trim()
                ? entry.projectName.trim()
                : "general";
          timeProjectTotals.set(pk, Math.round(((timeProjectTotals.get(pk) ?? 0) + hrs) * 100) / 100);
        }
        const rawSummaryBillable =
          timeSummaryRes && typeof timeSummaryRes.billableHours === "number" && Number.isFinite(timeSummaryRes.billableHours)
            ? timeSummaryRes.billableHours
            : computedBillableHours;
        const summaryBreakdown =
          timeSummaryRes && timeSummaryRes.breakdown && typeof timeSummaryRes.breakdown === "object"
            ? (timeSummaryRes.breakdown as Record<string, unknown>)
            : undefined;
        const byProject = timeProjectTotals.size > 0
          ? [...timeProjectTotals.entries()].map(([projectKey, billableHours]) => ({ projectKey, billableHours }))
          : summaryBreakdown
            ? Object.entries(summaryBreakdown)
                .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
                .map(([projectKey, v]) => ({ projectKey, billableHours: v as number }))
            : [];
        const unbilledTime = {
          from,
          to,
          totalBillableHours: Math.max(computedBillableHours, rawSummaryBillable),
          entryCount:
            unbilledEntryCount > 0
              ? unbilledEntryCount
              : timeSummaryRes && typeof timeSummaryRes.entryCount === "number"
                ? timeSummaryRes.entryCount
                : 0,
          byProject: byProject.slice(0, 20),
          rateNote: "Billable hours report recorded duration only; confirm unit hourly rate from product catalogue or user input before creating a draft.",
        };

        const billableExpenses = (Array.isArray(expensesRes?.data) ? expensesRes.data : [])
          .filter((exp) => exp.shouldBeInvoiced === true && !exp.billedInvoiceId)
          .filter((exp) => !clientId || (exp.billableClientId ?? exp.clientId) === clientId)
          .slice(0, 25)
          .map((exp) => ({
            id: typeof exp.id === "string" ? exp.id : "unknown",
            description: typeof exp.description === "string" ? exp.description : "Billable expense",
            amount: typeof exp.amount === "number" && Number.isFinite(exp.amount) ? exp.amount : null,
            currency: typeof exp.currency === "string" ? exp.currency : defaultCurrency,
            date: typeof exp.date === "string" ? exp.date.slice(0, 10) : null,
            billableClientId:
              typeof exp.billableClientId === "string"
                ? exp.billableClientId
                : typeof exp.clientId === "string"
                  ? exp.clientId
                  : null,
            markup: typeof exp.markup === "number" && Number.isFinite(exp.markup) ? exp.markup : null,
          }));

        const acceptedUnconvertedQuotes = (Array.isArray(quotesRes?.data) ? quotesRes.data : [])
          .filter((q) => !q.convertedInvoiceId && q.status !== "converted")
          .filter((q) => !clientId || q.clientId === clientId)
          .slice(0, 25)
          .map((q) => ({
            id: typeof q.id === "string" ? q.id : "unknown",
            quoteNumber:
              typeof q.quoteNumber === "string"
                ? q.quoteNumber
                : typeof q.documentNumber === "string"
                  ? q.documentNumber
                  : null,
            clientId: typeof q.clientId === "string" && q.clientId.trim() ? q.clientId.trim() : null,
            clientName: typeof q.clientName === "string" && q.clientName.trim() ? q.clientName.trim() : "Unnamed client",
            total: typeof q.total === "number" && Number.isFinite(q.total) ? q.total : null,
            currency: typeof q.currency === "string" ? q.currency : defaultCurrency,
            issueDate: typeof q.issueDate === "string" ? q.issueDate.slice(0, 10) : null,
            appUrl: `https://app.frihet.io/quotes/${encodeURIComponent(typeof q.id === "string" ? q.id : "unknown")}`,
          }));

        const availableSeries = (Array.isArray(seriesRes?.data) ? seriesRes.data : [])
          .slice(0, 20)
          .map((s) => ({
            id: typeof s.id === "string" ? s.id : "default",
            name: typeof s.name === "string" ? s.name : "Default",
            prefix: typeof s.prefix === "string" ? s.prefix : null,
            purpose: typeof s.purpose === "string" ? s.purpose : null,
            documentFamily: typeof s.documentFamily === "string" ? s.documentFamily : null,
          }));

        const result = {
          targetMonth,
          lookbackRange: { from, to },
          scannedCount: fetched.length,
          totalInRange,
          truncatedScan,
          candidateCount: planItems.length,
          readyToDraftCount: planItems.filter((p) => p.alreadyBilledInTargetMonth === false).length,
          candidates: planItems,
          recurringTemplates,
          unbilledTime,
          billableExpenses,
          acceptedUnconvertedQuotes,
          availableSeries,
          periodStatus,
          mutationsExecuted: 0 as const,
          appUrl: "https://app.frihet.io/invoices",
        };

        return {
          content: [
            getContent(
              `Monthly billing plan for ${targetMonth}: ${result.candidateCount} habitual client(s) (${result.readyToDraftCount} unbilled), ${recurringTemplates.length} recurring template(s), ${unbilledTime.totalBillableHours}h billable time, ${billableExpenses.length} billable expense(s), ${acceptedUnconvertedQuotes.length} accepted quote(s); 0 writes executed.`,
            ),
          ],
          structuredContent: prepareMonthlyBillingPlanOutputSchema.parse(result),
        };
      }),
  );

  server.registerTool(
    "execute_monthly_billing_batch",
    {
      title: "Execute Monthly Billing Batch (Drafts Only)",
      description:
        "Prepare selected numbered invoice drafts (`status=\"draft\"`) in one confirmed batch after reviewing `prepare_monthly_billing_plan` or `review_monthly_billing`. " +
        "Checks fiscal period open/closed state, skips duplicate target-month drafts or already-converted quotes, uses per-item idempotency keys (`${batchId}-item-${index}`), " +
        "and captures partial failures cleanly so retrying with the same `batchId` recovers without duplicate drafts. Never issues, emails, or collects payment. " +
        "Requires `confirm=true`. [openWorldHint: true — advances numbering counters, consumes monthly quota, and may trigger owner-configured webhooks/notifications.] " +
        "/ Prepara borradores seleccionados en lote tras confirmación con idempotencia por ítem y recuperación parcial.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z
        .object({
          targetMonth: z.string().regex(CALENDAR_MONTH_REGEX, "Use YYYY-MM format (e.g. 2026-12)").describe("Target billing month YYYY-MM / Mes objetivo YYYY-MM"),
          batchId: z
            .string()
            .trim()
            .min(8)
            .max(40)
            .regex(/^[A-Za-z0-9._:-]{8,40}$/u, "Use 8-40 safe batch characters")
            .describe("Deterministic batch ID for idempotent retries / ID de lote para reintentos seguros"),
          seriesId: z.string().trim().min(1).max(128).optional().describe("Optional numbering seriesId / Serie de facturación"),
          issueDate: z.iso.date().optional().describe("Optional shared draft issue date YYYY-MM-DD / Fecha de emisión"),
          dueDate: z.iso.date().optional().describe("Optional shared due date YYYY-MM-DD / Fecha de vencimiento"),
          selections: z
            .array(
              z
                .object({
                  mode: z.enum(["clone_invoice", "convert_quote", "custom_items"]),
                  clientId: z.string().trim().min(1).max(128).optional(),
                  clientName: z.string().trim().min(1).max(200).optional(),
                  sourceInvoiceId: z.string().trim().min(1).max(128).optional(),
                  quoteId: z.string().trim().min(1).max(128).optional(),
                  items: z.array(v8LineItemSchema).min(1).max(100).optional(),
                  taxRate: z.number().finite().min(0).max(100).optional(),
                  irpfRate: z.number().finite().min(0).max(100).optional(),
                  discountRate: z.number().finite().min(0).max(100).optional(),
                  notes: z.string().max(2000).optional(),
                  allowDuplicateClientDraft: z.boolean().optional(),
                })
                .strict(),
            )
            .min(1)
            .max(10)
            .describe("Selected billing items (max 10 per confirmed batch) / Elementos seleccionados"),
          confirm: z.boolean().describe("Set true only after user approves the selected monthly drafts / Confirmar lote"),
        })
        .strict(),
      outputSchema: executeMonthlyBillingBatchOutputSchema,
    },
    async ({ targetMonth, batchId, seriesId, issueDate, dueDate, selections, confirm }) =>
      withToolLogging("execute_monthly_billing_batch", async () => {
        if (confirm !== true) {
          return confirmationRequiredError(
            "confirm=true is required to create the selected monthly draft invoices (advances numbering and consumes monthly quota).",
          );
        }

        const effectiveIssueDate = issueDate ?? `${targetMonth}-01`;
        const periodState = await safeReadPeriodState(client);
        const periodBlocked = isIsoDateInClosedPeriod(effectiveIssueDate, periodState);
        if (periodBlocked) {
          const blockedResults = selections.map((sel, index) => ({
            index,
            mode: sel.mode,
            status: "blocked_closed_period" as const,
            retryIdempotencyKey: `${batchId}-item-${index}`.slice(0, 64),
            clientId: sel.clientId ?? null,
            clientName: sel.clientName ?? null,
            invoiceId: null,
            invoiceNumber: null,
            fiscalBreakdown: null,
            appUrl: null,
            message: `Blocked before writing because fiscal period ${periodState.fiscalYear ?? targetMonth} is closed.`,
          }));
          const blockedOut = executeMonthlyBillingBatchOutputSchema.parse({
            targetMonth,
            batchId,
            requestedCount: selections.length,
            createdCount: 0,
            skippedCount: 0,
            failedCount: selections.length,
            mutationsExecuted: 0,
            periodBlocked: true,
            results: blockedResults,
            externalEffects: ["Zero drafts created: fiscal period is closed."],
          });
          return {
            content: [{
              type: "text" as const,
              text: `Error: monthly billing batch blocked (0 writes executed) because fiscal year ${periodState.fiscalYear ?? ""} is closed.`,
            }],
            structuredContent: blockedOut,
            isError: true,
          };
        }

        const [, yStr, mStr] = CALENDAR_MONTH_REGEX.exec(targetMonth)!;
        const targetFrom = monthStartIso(Number(yStr), Number(mStr));
        const targetTo = monthLastDayIso(Number(yStr), Number(mStr));
        const existingTargetClients = new Set<string>();
        try {
          const existing = await client.listInvoices({ from: targetFrom, to: targetTo, limit: 100 });
          for (const inv of Array.isArray(existing.data) ? existing.data : []) {
            if (inv.status === "cancelled") continue;
            if (typeof inv.clientId === "string" && inv.clientId.trim()) existingTargetClients.add(`id:${inv.clientId.trim()}`);
            if (typeof inv.clientName === "string" && inv.clientName.trim()) {
              existingTargetClients.add(`name:${inv.clientName.trim().toLowerCase()}`);
            }
          }
        } catch {
          // Best-effort duplicate scan before per-item creation
        }

        const results: z.infer<typeof executeMonthlyBillingBatchOutputSchema>["results"] = [];
        let createdCount = 0;
        let skippedCount = 0;
        let failedCount = 0;

        for (let index = 0; index < selections.length; index++) {
          const sel = selections[index]!;
          const retryIdempotencyKey = `${batchId}-item-${index}`.slice(0, 64);

          try {
            let payload: Record<string, unknown> | undefined;
            let resolvedClientId = sel.clientId ?? null;
            let resolvedClientName = sel.clientName ?? null;

            if (sel.mode === "clone_invoice") {
              if (!sel.sourceInvoiceId) {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "refused_missing_data",
                  retryIdempotencyKey,
                  clientId: resolvedClientId,
                  clientName: resolvedClientName,
                  invoiceId: null,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: null,
                  message: "Missing sourceInvoiceId for clone_invoice selection.",
                });
                continue;
              }
              const src = await client.getInvoice(sel.sourceInvoiceId);
              resolvedClientId = resolvedClientId ?? (typeof src.clientId === "string" ? src.clientId.trim() : null);
              resolvedClientName = resolvedClientName ?? (typeof src.clientName === "string" ? src.clientName.trim() : null);
              const dupKey = resolvedClientId
                ? `id:${resolvedClientId}`
                : resolvedClientName
                  ? `name:${resolvedClientName.toLowerCase()}`
                  : null;
              if (dupKey && existingTargetClients.has(dupKey) && sel.allowDuplicateClientDraft !== true) {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "skipped_already_billed",
                  retryIdempotencyKey,
                  clientId: resolvedClientId,
                  clientName: resolvedClientName,
                  invoiceId: null,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: null,
                  message: `Client already has a non-cancelled invoice or draft in ${targetMonth}.`,
                });
                continue;
              }
              const items = extractSafeItems(src.items);
              if (!items || (!resolvedClientId && !resolvedClientName)) {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "refused_missing_data",
                  retryIdempotencyKey,
                  clientId: resolvedClientId,
                  clientName: resolvedClientName,
                  invoiceId: null,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: null,
                  message: `Source invoice '${sel.sourceInvoiceId}' lacks valid items or client identity.`,
                });
                continue;
              }
              payload = {
                items,
                status: "draft",
                ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
                ...(resolvedClientName ? { clientName: resolvedClientName } : {}),
                ...(typeof src.currency === "string" ? { currency: src.currency } : {}),
                ...(typeof sel.taxRate === "number" ? { taxRate: sel.taxRate } : typeof src.taxRate === "number" ? { taxRate: src.taxRate } : {}),
                ...(typeof sel.irpfRate === "number" ? { irpfRate: sel.irpfRate } : typeof src.irpfRate === "number" ? { irpfRate: src.irpfRate } : {}),
                ...(typeof sel.discountRate === "number" ? { discountRate: sel.discountRate } : typeof src.discountRate === "number" ? { discountRate: src.discountRate } : {}),
                ...(seriesId ? { seriesId } : typeof src.seriesId === "string" ? { seriesId: src.seriesId } : {}),
                ...(validateAndSanitizeOptionalNotes(sel.notes ?? src.notes) ? { notes: validateAndSanitizeOptionalNotes(sel.notes ?? src.notes) } : {}),
                issueDate: effectiveIssueDate,
                ...(dueDate ? { dueDate } : {}),
              };
            } else if (sel.mode === "convert_quote") {
              if (!sel.quoteId) {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "refused_missing_data",
                  retryIdempotencyKey,
                  clientId: resolvedClientId,
                  clientName: resolvedClientName,
                  invoiceId: null,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: null,
                  message: "Missing quoteId for convert_quote selection.",
                });
                continue;
              }
              const quote = await client.getQuote(sel.quoteId);
              const existingConvertedId = typeof quote.convertedInvoiceId === "string" && quote.convertedInvoiceId.trim()
                ? quote.convertedInvoiceId.trim()
                : null;
              if (quote.status === "converted" || existingConvertedId) {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "skipped_already_converted",
                  retryIdempotencyKey,
                  clientId: typeof quote.clientId === "string" ? quote.clientId : resolvedClientId,
                  clientName: typeof quote.clientName === "string" ? quote.clientName : resolvedClientName,
                  invoiceId: existingConvertedId,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: existingConvertedId ? `https://app.frihet.io/invoices/${encodeURIComponent(existingConvertedId)}` : null,
                  message: `Quote '${sel.quoteId}' was already converted.`,
                });
                continue;
              }
              resolvedClientId = resolvedClientId ?? (typeof quote.clientId === "string" ? quote.clientId.trim() : null);
              resolvedClientName = resolvedClientName ?? (typeof quote.clientName === "string" ? quote.clientName.trim() : null);
              const items = extractSafeItems(quote.items);
              if (!items || (!resolvedClientId && !resolvedClientName)) {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "refused_missing_data",
                  retryIdempotencyKey,
                  clientId: resolvedClientId,
                  clientName: resolvedClientName,
                  invoiceId: null,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: null,
                  message: `Quote '${sel.quoteId}' lacks valid items or client identity.`,
                });
                continue;
              }
              payload = {
                items,
                status: "draft",
                ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
                ...(resolvedClientName ? { clientName: resolvedClientName } : {}),
                ...(typeof quote.currency === "string" ? { currency: quote.currency } : {}),
                ...(typeof sel.taxRate === "number" ? { taxRate: sel.taxRate } : typeof quote.taxRate === "number" ? { taxRate: quote.taxRate } : {}),
                ...(typeof sel.irpfRate === "number" ? { irpfRate: sel.irpfRate } : typeof quote.irpfRate === "number" ? { irpfRate: quote.irpfRate } : {}),
                ...(typeof sel.discountRate === "number" ? { discountRate: sel.discountRate } : typeof quote.discountRate === "number" ? { discountRate: quote.discountRate } : {}),
                ...(seriesId ? { seriesId } : {}),
                ...(validateAndSanitizeOptionalNotes(sel.notes ?? quote.notes) ? { notes: validateAndSanitizeOptionalNotes(sel.notes ?? quote.notes) } : {}),
                issueDate: effectiveIssueDate,
                ...(dueDate ? { dueDate } : {}),
              };
            } else {
              const items = extractSafeItems(sel.items);
              if (!items || (!resolvedClientId && !resolvedClientName) || typeof sel.taxRate !== "number") {
                skippedCount++;
                results.push({
                  index,
                  mode: sel.mode,
                  status: "refused_missing_data",
                  retryIdempotencyKey,
                  clientId: resolvedClientId,
                  clientName: resolvedClientName,
                  invoiceId: null,
                  invoiceNumber: null,
                  fiscalBreakdown: null,
                  appUrl: null,
                  message: "custom_items requires clientId/clientName, non-empty items, and explicit taxRate.",
                });
                continue;
              }
              payload = {
                items,
                status: "draft",
                ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
                ...(resolvedClientName ? { clientName: resolvedClientName } : {}),
                taxRate: sel.taxRate,
                ...(typeof sel.irpfRate === "number" ? { irpfRate: sel.irpfRate } : {}),
                ...(typeof sel.discountRate === "number" ? { discountRate: sel.discountRate } : {}),
                ...(seriesId ? { seriesId } : {}),
                ...(validateAndSanitizeOptionalNotes(sel.notes) ? { notes: validateAndSanitizeOptionalNotes(sel.notes) } : {}),
                issueDate: effectiveIssueDate,
                ...(dueDate ? { dueDate } : {}),
              };
            }

            const created = await client.createInvoice(payload, retryIdempotencyKey);
            const safeDoc = projectCreatedDraftRecord(created, { externalEffects: [] });
            const createdId = typeof safeDoc.id === "string" ? safeDoc.id : null;
            const createdNumber = typeof safeDoc.invoiceNumber === "string"
              ? safeDoc.invoiceNumber
              : typeof safeDoc.documentNumber === "string"
                ? safeDoc.documentNumber
                : null;
            createdCount++;
            if (resolvedClientId) existingTargetClients.add(`id:${resolvedClientId}`);
            if (resolvedClientName) existingTargetClients.add(`name:${resolvedClientName.toLowerCase()}`);
            results.push({
              index,
              mode: sel.mode,
              status: "created_draft",
              retryIdempotencyKey,
              clientId: resolvedClientId,
              clientName: resolvedClientName,
              invoiceId: createdId,
              invoiceNumber: createdNumber,
              fiscalBreakdown: safeDoc.fiscalBreakdown,
              appUrl: createdId ? `https://app.frihet.io/invoices/${encodeURIComponent(createdId)}` : null,
              message: `Created draft invoice ${createdNumber ?? createdId ?? ""}`.trim(),
            });
          } catch {
            failedCount++;
            results.push({
              index,
              mode: sel.mode,
              status: "failed_recoverable",
              retryIdempotencyKey,
              clientId: sel.clientId ?? null,
              clientName: sel.clientName ?? null,
              invoiceId: null,
              invoiceNumber: null,
              fiscalBreakdown: null,
              appUrl: null,
              message: `Draft creation failed for item ${index}; retry with the same batchId/idempotencyKey (${retryIdempotencyKey}) after checking list_invoices.`,
            });
          }
        }

        const out = executeMonthlyBillingBatchOutputSchema.parse({
          targetMonth,
          batchId,
          requestedCount: selections.length,
          createdCount,
          skippedCount,
          failedCount,
          mutationsExecuted: createdCount,
          periodBlocked: false,
          results,
          externalEffects:
            createdCount > 0
              ? [
                  `Created ${createdCount} numbered draft invoice(s) (status=draft), advancing numbering counters and consuming monthly invoice usage.`,
                  "Active owner-configured webhooks and admin/accountant notifications may trigger per workspace settings.",
                ]
              : ["Zero new drafts were created in this batch."],
        });

        return {
          content: [
            mutateContent(
              `Monthly billing batch ${batchId} (${targetMonth}): ${createdCount} draft(s) created, ${skippedCount} skipped, ${failedCount} recoverable failure(s). Inspect results in structuredContent.`,
            ),
          ],
          structuredContent: out,
          ...(failedCount > 0 && createdCount === 0 ? { isError: true } : {}),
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
          allowAdditionalDraft: z
            .boolean()
            .optional()
            .describe("Set true only to intentionally create an extra draft from an already-converted quote / Permitir borrador adicional"),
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
    async ({ quoteId, issueDate, dueDate, allowAdditionalDraft, idempotencyKey, confirm }) =>
      withToolLogging("convert_quote_to_draft_invoice", async () => {
        if (confirm !== true) {
          return confirmationRequiredError(
            "confirm=true is required to create a numbered draft invoice from a quote (advances invoice numbering and consumes monthly quota).",
          );
        }
        const quote = await client.getQuote(quoteId);
        const existingConvertedId =
          typeof quote.convertedInvoiceId === "string" && quote.convertedInvoiceId.trim()
            ? quote.convertedInvoiceId.trim()
            : null;
        if ((quote.status === "converted" || existingConvertedId) && allowAdditionalDraft !== true) {
          const linkText = existingConvertedId ? ` (${`https://app.frihet.io/invoices/${encodeURIComponent(existingConvertedId)}`})` : "";
          return {
            content: [{
              type: "text" as const,
              text: `Error: quote '${quoteId}' was already converted${existingConvertedId ? ` to invoice '${existingConvertedId}'${linkText}` : ""}. Pass allowAdditionalDraft=true only if a second draft is explicitly requested.`,
            }],
            isError: true,
          };
        }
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
          seriesId: z.string().trim().min(1).max(128).optional().describe("Optional target numbering seriesId / Serie de destino"),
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
    async ({ sourceInvoiceId, seriesId, issueDate, dueDate, idempotencyKey, confirm }) =>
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
          ...(seriesId
            ? { seriesId }
            : typeof source.seriesId === "string" && source.seriesId.trim()
              ? { seriesId: source.seriesId.trim() }
              : {}),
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

  server.registerTool(
    "prepare_receivables_collection_review",
    {
      title: "Prepare Receivables & Collection Review (Read-Only)",
      description:
        "Inspect open/overdue invoices, group aging buckets and totals strictly by currency, fetch authoritative partial-payment balances " +
        "and verified portal payment links via `getInvoicePaymentLink` (`payment_authority_v1`, keeping unknown balances null), and summarize " +
        "latest client CRM activity without sending emails or initiating charges/transfers. " +
        "[openWorldHint: false — strictly read-only workspace and signed-link verification.] " +
        "/ Prepara el seguimiento de cobros, saldos parciales autoritativos y enlaces de pago en solo lectura.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          asOfDate: z.iso.date().optional().describe("Reference date YYYY-MM-DD (default today UTC) / Fecha de referencia"),
          includeDueWithinDays: z.number().int().min(0).max(60).optional().describe("Due-soon horizon in days (0-60, default 7) / Días próximos a vencer"),
          maxVerifiedLinks: z.number().int().min(1).max(10).optional().describe("Max priority invoices to hydrate with verified payment links (1-10, default 5)"),
          clientId: z.string().trim().min(1).max(128).optional().describe("Optional single clientId filter / Filtrar por clientId"),
        })
        .strict(),
      outputSchema: prepareReceivablesReviewOutputSchema,
    },
    async ({ asOfDate, includeDueWithinDays, maxVerifiedLinks, clientId }) =>
      withToolLogging("prepare_receivables_collection_review", async () => {
        const refDate = asOfDate ?? new Date().toISOString().slice(0, 10);
        const horizonDays = includeDueWithinDays ?? 7;
        const maxLinks = maxVerifiedLinks ?? 5;

        const [overdueRes, sentRes] = await Promise.all([
          client.listInvoices({ status: "overdue", limit: 50, ...(clientId ? { clientId } : {}) }).catch(() => ({ data: [] })),
          client.listInvoices({ status: "sent", limit: 50, ...(clientId ? { clientId } : {}) }).catch(() => ({ data: [] })),
        ]);

        const seenIds = new Set<string>();
        const openInvoices: Array<Record<string, unknown>> = [];
        for (const row of [...(Array.isArray(overdueRes.data) ? overdueRes.data : []), ...(Array.isArray(sentRes.data) ? sentRes.data : [])]) {
          const id = typeof row.id === "string" ? row.id : "";
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          openInvoices.push(row);
        }

        const agingBuckets = { overdue_1_7: 0, overdue_8_30: 0, overdue_31_60: 0, overdue_60_plus: 0, due_soon: 0 };
        let overdueCount = 0;
        let dueSoonCount = 0;

        const classified = openInvoices.map((inv) => {
          const dueDate = typeof inv.dueDate === "string" ? inv.dueDate.slice(0, 10) : null;
          const daysOverdue = dueDate ? daysBetweenDates(refDate, dueDate) : null;
          const explicitOverdue = inv.status === "overdue" || (daysOverdue !== null && daysOverdue > 0);
          if (explicitOverdue) {
            overdueCount++;
            if (daysOverdue === null || daysOverdue <= 7) agingBuckets.overdue_1_7++;
            else if (daysOverdue <= 30) agingBuckets.overdue_8_30++;
            else if (daysOverdue <= 60) agingBuckets.overdue_31_60++;
            else agingBuckets.overdue_60_plus++;
          } else if (daysOverdue !== null && daysOverdue >= -horizonDays) {
            dueSoonCount++;
            agingBuckets.due_soon++;
          }
          return { inv, dueDate, daysOverdue, explicitOverdue };
        });

        classified.sort((a, b) => (b.daysOverdue ?? -999) - (a.daysOverdue ?? -999));

        const currencyMap = new Map<string, {
          currency: string;
          nominalOpenTotal: number;
          verifiedAmountDueTotal: number;
          hasAnyVerified: boolean;
          verifiedCount: number;
          unknownAuthorityCount: number;
        }>();

        const priorityItems: z.infer<typeof prepareReceivablesReviewOutputSchema>["priorityItems"] = [];
        const crmCache = new Map<string, { count: number | null; latestDate: string | null }>();

        for (let i = 0; i < classified.length; i++) {
          const { inv, dueDate, daysOverdue } = classified[i]!;
          const invoiceId = typeof inv.id === "string" ? inv.id : "unknown";
          const currency = typeof inv.currency === "string" && inv.currency.trim() ? inv.currency.trim().toUpperCase() : "EUR";
          const breakdown = computeAuthoritativeDocumentBreakdown(inv, { defaultCurrency: currency, isPartialProjection: true });
          const nominalTotal = typeof inv.total === "number" && Number.isFinite(inv.total) ? inv.total : breakdown.netTotal;

          const curBucket = currencyMap.get(currency) ?? {
            currency,
            nominalOpenTotal: 0,
            verifiedAmountDueTotal: 0,
            hasAnyVerified: false,
            verifiedCount: 0,
            unknownAuthorityCount: 0,
          };
          if (nominalTotal !== null) {
            curBucket.nominalOpenTotal = Math.round((curBucket.nominalOpenTotal + nominalTotal) * 100) / 100;
          }

          let amountPaid: number | null = null;
          let amountDue: number | null = null;
          let payable: boolean | null = null;
          let paymentState: string | null = null;
          let authoritySource: string | null = null;
          let authorityState: string | null = null;
          let authorizedPortalUrl: string | null = null;
          let recentActivityCount: number | null = null;
          let latestActivityDate: string | null = null;

          if (i < maxLinks) {
            try {
              const link = await client.getInvoicePaymentLink(invoiceId);
              const projected = projectInvoicePaymentLinkOutput(
                link as UpstreamInvoicePaymentLinkResponse,
                invoiceId,
              );
              amountPaid = projected.amountPaid;
              amountDue = projected.amountDue;
              payable = projected.payable;
              paymentState = projected.paymentState;
              authoritySource = projected.authoritySource;
              authorityState = projected.authorityState;
              authorizedPortalUrl = projected.authorizedPortalUrl;
              if (
                projected.authorityState === "verified"
                && projected.amountDue !== null
                && projected.currency.toUpperCase() === currency
              ) {
                curBucket.hasAnyVerified = true;
                curBucket.verifiedCount++;
                curBucket.verifiedAmountDueTotal = Math.round((curBucket.verifiedAmountDueTotal + projected.amountDue) * 100) / 100;
              } else {
                curBucket.unknownAuthorityCount++;
              }
            } catch {
              curBucket.unknownAuthorityCount++;
            }

            const cid = typeof inv.clientId === "string" && inv.clientId.trim() ? inv.clientId.trim() : null;
            if (cid) {
              if (!crmCache.has(cid)) {
                try {
                  const actRes = await client.listClientActivities(cid, { limit: 3 });
                  const acts = Array.isArray(actRes.data) ? actRes.data : [];
                  const firstAct = acts[0] as Record<string, unknown> | undefined;
                  const dt = typeof firstAct?.date === "string"
                    ? firstAct.date.slice(0, 10)
                    : typeof firstAct?.createdAt === "string"
                      ? firstAct.createdAt.slice(0, 10)
                      : null;
                  crmCache.set(cid, { count: typeof actRes.total === "number" ? actRes.total : acts.length, latestDate: dt });
                } catch {
                  crmCache.set(cid, { count: null, latestDate: null });
                }
              }
              const cachedCrm = crmCache.get(cid);
              recentActivityCount = cachedCrm?.count ?? null;
              latestActivityDate = cachedCrm?.latestDate ?? null;
            }

            priorityItems.push({
              invoiceId,
              invoiceNumber:
                typeof inv.invoiceNumber === "string"
                  ? inv.invoiceNumber
                  : typeof inv.documentNumber === "string"
                    ? inv.documentNumber
                    : null,
              clientId: cid,
              clientName: typeof inv.clientName === "string" && inv.clientName.trim() ? inv.clientName.trim() : "Unnamed client",
              issueDate: typeof inv.issueDate === "string" ? inv.issueDate.slice(0, 10) : null,
              dueDate,
              daysOverdue,
              status: typeof inv.status === "string" ? inv.status : "sent",
              currency,
              nominalTotal,
              amountPaid,
              amountDue,
              payable,
              paymentState,
              authoritySource,
              authorityState,
              authorizedPortalUrl,
              recentActivityCount,
              latestActivityDate,
              appUrl: `https://app.frihet.io/invoices/${encodeURIComponent(invoiceId)}`,
            });
          } else {
            curBucket.unknownAuthorityCount++;
          }

          currencyMap.set(currency, curBucket);
        }

        const totalsByCurrency = [...currencyMap.values()].map((b) => ({
          currency: b.currency,
          nominalOpenTotal: b.nominalOpenTotal,
          verifiedAmountDueTotal: b.unknownAuthorityCount === 0 && b.hasAnyVerified ? b.verifiedAmountDueTotal : null,
          verifiedCount: b.verifiedCount,
          unknownAuthorityCount: b.unknownAuthorityCount,
        }));

        const out = prepareReceivablesReviewOutputSchema.parse({
          asOfDate: refDate,
          clientIdFilter: clientId ?? null,
          totalOpenInvoices: openInvoices.length,
          overdueCount,
          dueSoonCount,
          totalsByCurrency,
          agingBuckets,
          priorityItems,
          mutationsExecuted: 0 as const,
          note: "Read-only receivables review: verified balances come from payment_authority_v1 when available, unknown balances stay null, and zero emails or charges were executed.",
        });

        return {
          content: [
            getContent(
              `Receivables review (${refDate}): ${openInvoices.length} open invoice(s), ${overdueCount} overdue, ${dueSoonCount} due within ${horizonDays}d; ${priorityItems.length} priority item(s) checked with payment authority (0 writes/emails executed).`,
            ),
          ],
          structuredContent: out,
        };
      }),
  );

  server.registerTool(
    "prepare_expense_document_inbox",
    {
      title: "Prepare Multi-Receipt Expense Inbox (Read-Only)",
      description:
        "Preflight 1-20 candidate expenses or receipts before calling `create_expense`: resolves canonical `vendorId`, detects intra-batch " +
        "and workspace ±3-day duplicates, checks open/closed fiscal period state, flags missing required fields (`description`, `amount`, `date`, `taxDeductible`), " +
        "and emits deterministic `recommendedIdempotencyKey` values. Executes zero writes. " +
        "[openWorldHint: false — read-only pre-flight across workspace vendors, recent expenses, and fiscal period status.] " +
        "/ Prepara y valida en solo lectura un lote de 1 a 20 justificantes antes de registrar gastos.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          documents: z
            .array(
              z
                .object({
                  documentRef: z.string().trim().min(1).max(128),
                  fileName: z.string().trim().max(255).optional(),
                  vendorName: z.string().trim().max(200).optional(),
                  vendorId: z.string().trim().min(1).max(128).optional(),
                  description: z.string().trim().max(500).optional(),
                  amount: z.number().finite().positive().max(10_000_000).optional(),
                  currency: z.string().trim().max(10).optional(),
                  date: z.iso.date().optional(),
                  category: z.string().trim().max(100).optional(),
                  taxDeductible: z.boolean().optional(),
                })
                .strict(),
            )
            .min(1)
            .max(20)
            .describe("Candidate expense receipts/items to preflight (1-20) / Justificantes a validar"),
        })
        .strict(),
      outputSchema: prepareExpenseInboxOutputSchema,
    },
    async ({ documents }) =>
      withToolLogging("prepare_expense_document_inbox", async () => {
        const datedValues = documents
          .map((d) => d.date)
          .filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(d))
          .sort();
        const from = datedValues.length > 0 ? shiftIsoDate(datedValues[0]!, -3) : undefined;
        const to = datedValues.length > 0 ? shiftIsoDate(datedValues[datedValues.length - 1]!, 3) : undefined;

        const [vendorsRes, expensesRes, periodStatus] = await Promise.all([
          client.listVendors({ limit: 100 }).catch(() => ({ data: [] })),
          client.listExpenses({ ...(from ? { from } : {}), ...(to ? { to } : {}), limit: 100 }).catch(() => ({ data: [] })),
          safeReadPeriodState(client),
        ]);

        const vendors = Array.isArray(vendorsRes.data) ? vendorsRes.data : [];
        const existingExpenses = Array.isArray(expensesRes.data) ? expensesRes.data : [];
        const seenInBatch = new Map<string, string>();

        let readyCount = 0;
        let duplicateCount = 0;
        let closedPeriodBlockedCount = 0;
        let missingDataCount = 0;

        const items = documents.map((doc) => {
          const missingRequiredFields: string[] = [];
          if (!doc.description || !doc.description.trim()) missingRequiredFields.push("description");
          if (typeof doc.amount !== "number" || !Number.isFinite(doc.amount) || doc.amount <= 0) missingRequiredFields.push("amount");
          if (!doc.date) missingRequiredFields.push("date");
          if (typeof doc.taxDeductible !== "boolean") missingRequiredFields.push("taxDeductible");

          let vendorResolution: "matched_existing" | "ambiguous_multiple" | "new_vendor_would_be_created" | "missing_vendor" = "missing_vendor";
          let resolvedVendorId: string | null = doc.vendorId ?? null;
          let resolvedVendorName: string | null = doc.vendorName ?? null;

          if (doc.vendorId) {
            const byId = vendors.find((v) => v.id === doc.vendorId);
            vendorResolution = byId || doc.vendorId ? "matched_existing" : "new_vendor_would_be_created";
            resolvedVendorId = doc.vendorId;
            resolvedVendorName = typeof byId?.name === "string" ? byId.name : resolvedVendorName;
          } else if (doc.vendorName && doc.vendorName.trim()) {
            const normTarget = doc.vendorName.trim().toLowerCase();
            const exact = vendors.filter((v) => typeof v.name === "string" && v.name.trim().toLowerCase() === normTarget);
            const partial = exact.length > 0
              ? exact
              : vendors.filter((v) => typeof v.name === "string" && v.name.trim().toLowerCase().includes(normTarget));
            if (partial.length === 1 && typeof partial[0]?.id === "string") {
              vendorResolution = "matched_existing";
              resolvedVendorId = partial[0].id;
              resolvedVendorName = typeof partial[0].name === "string" ? partial[0].name : doc.vendorName;
            } else if (partial.length > 1) {
              vendorResolution = "ambiguous_multiple";
            } else {
              vendorResolution = "new_vendor_would_be_created";
            }
          }

          let duplicateStatus: "clean" | "workspace_duplicate_3d" | "intra_batch_duplicate" = "clean";
          let duplicateOfId: string | null = null;
          let duplicateOfDocumentRef: string | null = null;

          if (typeof doc.amount === "number" && (resolvedVendorId || resolvedVendorName)) {
            const batchKey = `${(resolvedVendorId ?? resolvedVendorName ?? "").toLowerCase()}|${Math.round(doc.amount * 100)}|${doc.date ?? "undated"}`;
            if (seenInBatch.has(batchKey)) {
              duplicateStatus = "intra_batch_duplicate";
              duplicateOfDocumentRef = seenInBatch.get(batchKey)!;
            } else {
              seenInBatch.set(batchKey, doc.documentRef);
              const wsDup = findPossibleDuplicateExpense(existingExpenses, {
                vendorId: resolvedVendorId ?? undefined,
                vendor: resolvedVendorName ?? undefined,
                amount: doc.amount,
                date: doc.date,
              });
              if (wsDup) {
                duplicateStatus = "workspace_duplicate_3d";
                duplicateOfId = wsDup.existingId;
              }
            }
          }

          const isClosed = isIsoDateInClosedPeriod(doc.date, periodStatus);
          const periodState: "open" | "closed" | "unknown" = isClosed
            ? "closed"
            : periodStatus.status === "open"
              ? "open"
              : "unknown";

          if (missingRequiredFields.length > 0) missingDataCount++;
          if (duplicateStatus !== "clean") duplicateCount++;
          if (periodState === "closed") closedPeriodBlockedCount++;

          const readyToRecord =
            missingRequiredFields.length === 0
            && duplicateStatus === "clean"
            && vendorResolution !== "ambiguous_multiple"
            && periodState !== "closed";
          if (readyToRecord) readyCount++;

          const safeRef = doc.documentRef.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 28) || "receipt";
          const recommendedIdempotencyKey = `inbox-${safeRef}-${doc.date ?? "undated"}-${typeof doc.amount === "number" ? Math.round(doc.amount * 100) : 0}`.slice(0, 64);

          const summary = readyToRecord
            ? `Ready to record with confirm=true (${resolvedVendorName ?? "no vendor"}, ${doc.amount} ${doc.currency ?? ""}, deductible=${String(doc.taxDeductible)}).`
            : `Blocked (${[
                missingRequiredFields.length > 0 ? `missing ${missingRequiredFields.join(",")}` : "",
                duplicateStatus !== "clean" ? duplicateStatus : "",
                vendorResolution === "ambiguous_multiple" ? "ambiguous vendor" : "",
                periodState === "closed" ? "closed period" : "",
              ].filter(Boolean).join("; ")}).`;

          return {
            documentRef: doc.documentRef,
            fileName: doc.fileName ?? null,
            vendorResolution,
            resolvedVendorId,
            resolvedVendorName,
            duplicateStatus,
            duplicateOfId,
            duplicateOfDocumentRef,
            periodState,
            missingRequiredFields,
            readyToRecord,
            recommendedIdempotencyKey,
            summary,
          };
        });

        const out = prepareExpenseInboxOutputSchema.parse({
          documentCount: documents.length,
          readyCount,
          duplicateCount,
          closedPeriodBlockedCount,
          missingDataCount,
          periodStatus,
          items,
          mutationsExecuted: 0 as const,
          note: "Read-only receipt preflight: zero expenses or vendors created; confirm=true is still required per create_expense call.",
        });

        return {
          content: [
            getContent(
              `Expense document inbox preflight: ${documents.length} item(s) inspected (${readyCount} ready, ${duplicateCount} possible duplicate(s), ${missingDataCount} missing required fields, ${closedPeriodBlockedCount} in closed period; 0 writes executed).`,
            ),
          ],
          structuredContent: out,
        };
      }),
  );

  server.registerTool(
    "search_workspace_context",
    {
      title: "Search Workspace Context (Read-Only)",
      description:
        "Cross-workspace read-only search across invoices, expenses, vendors, clients, and products through a closed DTO without exposing " +
        "government tax IDs, street addresses, IBANs, or secrets. Rejects tax-ID/IBAN/card lookup queries and returns canonical IDs, appUrl deep links, " +
        "and next read tool hints. [openWorldHint: false — strictly read-only search over the authenticated workspace.] " +
        "/ Búsqueda transversal en solo lectura (facturas, gastos, proveedores, clientes, productos) sin exponer NIF/direcciones.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z
        .object({
          query: z.string().trim().min(1).max(120).describe("Commercial name, product, description, or document reference / Texto comercial o referencia"),
          types: z.array(z.enum(SEARCH_WORKSPACE_TYPES)).optional().describe("Optional resource types / Tipos a incluir"),
          limit: z.number().int().min(1).max(30).optional().describe("Max hits (1-30, default 15) / Resultados máximos"),
          offset: z.number().int().min(0).max(500).optional().describe("Pagination offset / Desplazamiento"),
        })
        .strict(),
      outputSchema: searchWorkspaceContextOutputSchema,
    },
    async ({ query, types, limit, offset }) =>
      withToolLogging("search_workspace_context", async () => {
        const cleanQ = query.trim();
        if (isFinancialOrGovIdentifierQuery(cleanQ)) {
          return {
            content: [{
              type: "text" as const,
              text: "Error: search_workspace_context only searches commercial names, product titles, and references. Government tax IDs, IBANs, and card numbers are rejected.",
            }],
            isError: true,
          };
        }

        const effectiveLimit = limit ?? 15;
        const effectiveOffset = offset ?? 0;
        const raw = await client.globalSearch({
          q: cleanQ,
          types,
          limit: effectiveLimit,
          offset: effectiveOffset,
        });

        const nextReadByType: Record<string, string> = {
          invoices: "get_invoice",
          invoice: "get_invoice",
          expenses: "get_expense",
          expense: "get_expense",
          vendors: "get_vendor",
          vendor: "get_vendor",
          clients: "get_client",
          client: "get_client",
          products: "get_product",
          product: "get_product",
        };
        const urlSegmentByType: Record<string, string> = {
          invoices: "invoices",
          invoice: "invoices",
          expenses: "expenses",
          expense: "expenses",
          vendors: "vendors",
          vendor: "vendors",
          clients: "clients",
          client: "clients",
          products: "products",
          product: "products",
        };

        const results = (Array.isArray(raw.data) ? raw.data : []).map((row) => {
          const type = typeof row.type === "string" ? row.type : "unknown";
          const id = typeof row.id === "string" ? row.id : "unknown";
          const seg = urlSegmentByType[type];
          const title =
            typeof row.name === "string" && row.name.trim()
              ? row.name.trim()
              : typeof row.title === "string" && row.title.trim()
                ? row.title.trim()
                : typeof row.invoiceNumber === "string" && row.invoiceNumber.trim()
                  ? row.invoiceNumber.trim()
                  : typeof row.documentNumber === "string" && row.documentNumber.trim()
                    ? row.documentNumber.trim()
                    : typeof row.description === "string" && row.description.trim()
                      ? row.description.trim()
                      : id;
          const subtitle =
            typeof row.clientName === "string" && row.clientName.trim()
              ? row.clientName.trim()
              : typeof row.vendorName === "string" && row.vendorName.trim()
                ? row.vendorName.trim()
                : typeof row.vendor === "string" && row.vendor.trim()
                  ? row.vendor.trim()
                  : typeof row.category === "string" && row.category.trim()
                    ? row.category.trim()
                    : null;
          return {
            type,
            id,
            title,
            subtitle,
            status: typeof row.status === "string" ? row.status : null,
            date:
              typeof row.issueDate === "string"
                ? row.issueDate.slice(0, 10)
                : typeof row.date === "string"
                  ? row.date.slice(0, 10)
                  : null,
            amount:
              typeof row.total === "number" && Number.isFinite(row.total)
                ? row.total
                : typeof row.amount === "number" && Number.isFinite(row.amount)
                  ? row.amount
                  : typeof row.unitPrice === "number" && Number.isFinite(row.unitPrice)
                    ? row.unitPrice
                    : null,
            currency: typeof row.currency === "string" ? row.currency : null,
            appUrl: seg && id !== "unknown" ? `https://app.frihet.io/${seg}/${encodeURIComponent(id)}` : null,
            nextReadTool: nextReadByType[type] ?? "get_business_context",
          };
        });

        const out = searchWorkspaceContextOutputSchema.parse({
          query: cleanQ,
          types: raw.types ?? types ?? [...SEARCH_WORKSPACE_TYPES],
          total: typeof raw.total === "number" ? raw.total : results.length,
          returned: results.length,
          hasMore: Boolean(raw.hasMore),
          truncated: Boolean(raw.truncated),
          results,
          mutationsExecuted: 0 as const,
        });

        return {
          content: [
            getContent(
              `Workspace search for "${cleanQ}": ${out.returned} hit(s) returned (total=${out.total}, hasMore=${out.hasMore}; 0 writes executed).`,
            ),
          ],
          structuredContent: out,
        };
      }),
  );
}
