/**
 * OpenAI Connector v8 / Package 1.0.5+ epic candidate helpers (opt-in only).
 *
 * Strictly isolated behind `FRIHET_OPENAI_CANDIDATE_V8=1` (`openaiCandidateV8: true`),
 * keeping `1.0.2` (33 tools), `1.0.3`/`1.0.4` (`v7`, 37 tools), Claude, and local/stdio
 * surfaces untouched.
 *
 * Expands the reviewed ChatGPT & Codex surface from 37 to 52 tools across full business cycles:
 * - 4 decoupled OpenAI-safe MCP Apps (`review_today`, `review_monthly_billing`,
 *   `review_invoices`, `review_expenses`; excluding `review_reconciliation` because
 *   banking remains outside the OpenAI scope)
 * - 3 read-only core anchors (`get_invoice_payment_link`, `list_series`, `period_close_status`)
 * - 8 workflow & lifecycle tools (`prepare_monthly_billing_plan`, `execute_monthly_billing_batch`,
 *   `update_draft_invoice`, `convert_quote_to_draft_invoice`, `clone_invoice_to_draft`,
 *   `prepare_receivables_collection_review`, `prepare_expense_document_inbox`, `search_workspace_context`)
 * - Pre-write anti-duplicate expense guard + `vendorId` + `idempotencyKey` on `create_expense`
 * - Optional `seriesId` on `create_invoice` + canonical `appUrl` handoff links on single-record outputs
 */

import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { MCP_APP_LOCALES, MCP_APP_VIEW_MODEL_VERSION } from "../mcp-apps/view-model.js";
import { openaiV7FiscalBreakdownSchema } from "../openai-v7/openai-v7-profile.js";

export const OPENAI_V8_CANDIDATE_VERSION = "v8" as const;

export const OPENAI_V8_ALLOWED_TOOL_COUNT = 52;

export const OPENAI_V8_MCP_APP_TOOLS: ReadonlySet<string> = new Set([
  "review_today",
  "review_monthly_billing",
  "review_invoices",
  "review_expenses",
]);

export const OPENAI_V8_EXTRA_INCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "review_today",
  "review_monthly_billing",
  "review_invoices",
  "review_expenses",
  "get_invoice_payment_link",
  "list_series",
  "period_close_status",
  "prepare_monthly_billing_plan",
  "execute_monthly_billing_batch",
  "update_draft_invoice",
  "convert_quote_to_draft_invoice",
  "clone_invoice_to_draft",
  "prepare_receivables_collection_review",
  "prepare_expense_document_inbox",
  "search_workspace_context",
]);

export const OPENAI_V8_CONFIRM_REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  "execute_monthly_billing_batch",
  "update_draft_invoice",
  "convert_quote_to_draft_invoice",
  "clone_invoice_to_draft",
]);

export const OPENAI_V8_WEBHOOK_EVENT_TOOLS: ReadonlySet<string> = new Set([
  "execute_monthly_billing_batch",
  "update_draft_invoice",
  "convert_quote_to_draft_invoice",
  "clone_invoice_to_draft",
]);

const OPENAI_V8_APP_URL_RESOURCE_BY_TOOL: Readonly<Record<string, "invoices" | "quotes" | "expenses">> = {
  get_invoice: "invoices",
  create_invoice: "invoices",
  update_draft_invoice: "invoices",
  convert_quote_to_draft_invoice: "invoices",
  clone_invoice_to_draft: "invoices",
  get_quote: "quotes",
  create_quote: "quotes",
  get_expense: "expenses",
  create_expense: "expenses",
  update_expense: "expenses",
};

export function buildFrihetAppUrl(name: string, id: unknown): string | undefined {
  const segment = OPENAI_V8_APP_URL_RESOURCE_BY_TOOL[name];
  if (!segment || typeof id !== "string" || !id.trim()) return undefined;
  return `https://app.frihet.io/${segment}/${encodeURIComponent(id.trim())}`;
}

export function attachOpenAiV8AppUrlSchema(
  name: string,
  schema: z.ZodObject<z.ZodRawShape>,
): z.ZodObject<z.ZodRawShape> {
  if (!(name in OPENAI_V8_APP_URL_RESOURCE_BY_TOOL)) return schema;
  return schema.extend({
    appUrl: z
      .string()
      .optional()
      .describe("Direct Frihet web application link to review, issue, or manage this record"),
  });
}

export function customizeOpenAiV8CreateExpenseInputSchema(schema: unknown): unknown {
  const shape = schema instanceof z.ZodObject
    ? (schema.shape as Record<string, z.ZodTypeAny>)
    : schema !== null && typeof schema === "object" && !Array.isArray(schema)
      ? (schema as Record<string, z.ZodTypeAny>)
      : undefined;
  if (!shape) return schema;

  const extra = {
    vendorId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        "Canonical supplier/vendor ID from search_vendors or list_vendors (preferred over raw vendor name). " +
          "/ ID canónico de proveedor existente.",
      ),
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(64)
      .regex(/^[A-Za-z0-9._:-]{8,64}$/u, "Use 8-64 safe key characters (letters, digits, '.', '_', ':', '-')")
      .optional()
      .describe(
        "Caller-supplied idempotency key (8-64 safe chars) to avoid duplicate expenses on retry or batch imports. " +
          "/ Clave de idempotencia para evitar duplicados al reintentar.",
      ),
    allowPossibleDuplicate: z
      .boolean()
      .optional()
      .describe(
        "Set true only after confirming an intentional second charge matching an existing expense's vendor, amount, and 3-day window. " +
          "/ Marcar true solo si es un segundo gasto real con el mismo proveedor, importe y ventana de 3 días.",
      ),
  };

  return schema instanceof z.ZodObject ? schema.extend(extra) : { ...shape, ...extra };
}

export const OPENAI_V8_CREATE_EXPENSE_UNSTRIPPED = new Set<string>(["vendorId"]);
export const OPENAI_V8_CREATE_INVOICE_UNSTRIPPED = new Set<string>(["seriesId"]);

export function customizeOpenAiV8CreateInvoiceInputSchema(schema: unknown): unknown {
  const shape = schema instanceof z.ZodObject
    ? (schema.shape as Record<string, z.ZodTypeAny>)
    : schema !== null && typeof schema === "object" && !Array.isArray(schema)
      ? (schema as Record<string, z.ZodTypeAny>)
      : undefined;
  if (!shape || !shape.seriesId) return schema;
  const seriesId = z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional invoice numbering series ID resolved from list_series / ID de serie de facturacion (opcional)");
  return schema instanceof z.ZodObject ? schema.extend({ seriesId }) : { ...shape, seriesId };
}

export function resolveOpenAiV8StripFields(
  name: string,
  baseStripFields: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!baseStripFields) return undefined;
  if (name === "create_expense") {
    return baseStripFields.filter((f) => !OPENAI_V8_CREATE_EXPENSE_UNSTRIPPED.has(f));
  }
  if (name === "create_invoice") {
    return baseStripFields.filter((f) => !OPENAI_V8_CREATE_INVOICE_UNSTRIPPED.has(f));
  }
  return baseStripFields;
}

export interface ExpenseDuplicateMatch {
  readonly existingId: string;
  readonly vendor: string;
  readonly amount: number;
  readonly date: string | null;
}

export interface ExpenseGuardFingerprintInput {
  readonly description?: string;
  readonly amount: number;
  readonly date?: string;
  readonly taxDeductible?: boolean;
  readonly category?: string;
  readonly vendorId?: string;
  readonly vendor?: string;
}

export function computeExpenseFingerprint(input: ExpenseGuardFingerprintInput): string {
  return JSON.stringify({
    description: (input.description ?? "").trim(),
    amountCents: Math.round(input.amount * 100),
    date: input.date ?? null,
    taxDeductible: input.taxDeductible ?? null,
    category: input.category ?? null,
    vendorId: input.vendorId?.trim() ?? null,
    vendor: input.vendor?.trim().toLowerCase() ?? null,
  });
}

function shiftIsoDateDays(isoDate: string | undefined, deltaDays: number): string | undefined {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/u.test(isoDate)) return undefined;
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function daysBetweenIso(a: string | null | undefined, b: string | null | undefined): number | null {
  if (!a || !b) return null;
  const msA = Date.parse(a.slice(0, 10));
  const msB = Date.parse(b.slice(0, 10));
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return null;
  return Math.abs(msA - msB) / 86_400_000;
}

export function findPossibleDuplicateExpense(
  existingRows: ReadonlyArray<Record<string, unknown>>,
  input: { vendorId?: string; vendor?: string; amount: number; date?: string },
): ExpenseDuplicateMatch | null {
  const targetAmountCents = Math.round(input.amount * 100);
  const targetVendorNorm = typeof input.vendor === "string" ? input.vendor.trim().toLowerCase() : "";
  const targetVendorId = typeof input.vendorId === "string" ? input.vendorId.trim() : "";
  if (!targetVendorNorm && !targetVendorId) return null;

  for (const row of existingRows) {
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    const rawAmount = typeof row.amount === "number" ? row.amount : typeof row.total === "number" ? row.total : null;
    if (rawAmount === null || !Number.isFinite(rawAmount) || Math.round(rawAmount * 100) !== targetAmountCents) {
      continue;
    }
    const rowVendorId = typeof row.vendorId === "string" ? row.vendorId.trim() : "";
    const rowVendorName = typeof row.vendor === "string"
      ? row.vendor.trim()
      : typeof row.vendorName === "string"
        ? row.vendorName.trim()
        : "";
    const vendorMatches =
      (targetVendorId && rowVendorId && rowVendorId === targetVendorId)
      || (targetVendorNorm && rowVendorName.toLowerCase() === targetVendorNorm);
    if (!vendorMatches) continue;

    const rowDate = typeof row.date === "string" ? row.date.slice(0, 10) : null;
    if (input.date && rowDate) {
      const diff = daysBetweenIso(input.date, rowDate);
      if (diff === null || diff > 3) continue;
    }
    return {
      existingId: id,
      vendor: rowVendorName || rowVendorId || "vendor",
      amount: rawAmount,
      date: rowDate,
    };
  }
  return null;
}

export interface OpenAiV8ExpenseGuard {
  readonly idempotencyCache: Map<
    string,
    {
      readonly fingerprint: string;
      readonly content: Array<{ type: "text"; text: string }>;
      readonly structuredContent?: Record<string, unknown>;
    }
  >;
  checkBeforeCreate: (input: {
    description?: string;
    taxDeductible?: boolean;
    category?: string;
    vendorId?: string;
    vendor?: string;
    amount: number;
    date?: string;
    idempotencyKey?: string;
    allowPossibleDuplicate?: boolean;
  }) => Promise<
    | { kind: "proceed"; fingerprint: string }
    | { kind: "replay"; result: { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown> } }
    | { kind: "idempotency_mismatch"; key: string }
    | { kind: "duplicate_blocked"; match: ExpenseDuplicateMatch }
  >;
  rememberResult: (
    key: string | undefined,
    fingerprint: string,
    result: { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean },
  ) => void;
}

export function createOpenAiV8ExpenseGuard(client: IFrihetClient | undefined): OpenAiV8ExpenseGuard {
  const idempotencyCache = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly content: Array<{ type: "text"; text: string }>;
      readonly structuredContent?: Record<string, unknown>;
    }
  >();

  return {
    idempotencyCache,
    async checkBeforeCreate(input) {
      const fingerprint = computeExpenseFingerprint(input);
      if (input.idempotencyKey && idempotencyCache.has(input.idempotencyKey)) {
        const cached = idempotencyCache.get(input.idempotencyKey)!;
        if (cached.fingerprint !== fingerprint) {
          return { kind: "idempotency_mismatch", key: input.idempotencyKey };
        }
        return {
          kind: "replay",
          result: {
            content: cached.content.map((b) => ({ ...b })),
            ...(cached.structuredContent ? { structuredContent: structuredClone(cached.structuredContent) } : {}),
          },
        };
      }
      if (!client || input.allowPossibleDuplicate === true) {
        return { kind: "proceed", fingerprint };
      }
      if (!input.vendorId && (!input.vendor || !input.vendor.trim())) {
        return { kind: "proceed", fingerprint };
      }
      try {
        const from = shiftIsoDateDays(input.date, -3);
        const to = shiftIsoDateDays(input.date, 3);
        const listRes = await client.listExpenses({
          ...(input.vendorId ? { vendorId: input.vendorId } : {}),
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          limit: 50,
        });
        const rows = Array.isArray(listRes?.data) ? listRes.data : [];
        const match = findPossibleDuplicateExpense(rows, input);
        if (match) return { kind: "duplicate_blocked", match };
      } catch {
        // Pre-write dedup lookup is best-effort defense-in-depth; if upstream read
        // fails, allow explicit user-confirmed create_expense to proceed cleanly.
      }
      return { kind: "proceed", fingerprint };
    },
    rememberResult(key, fingerprint, result) {
      if (!key || result.isError) return;
      if (idempotencyCache.size >= 128) {
        const firstKey = idempotencyCache.keys().next().value;
        if (firstKey !== undefined) idempotencyCache.delete(firstKey);
      }
      idempotencyCache.set(key, {
        fingerprint,
        content: result.content.map((b) => ({ ...b })),
        ...(result.structuredContent ? { structuredContent: structuredClone(result.structuredContent) } : {}),
      });
    },
  };
}

const triStateAmountSchema = z.object({
  kind: z.enum(["value", "missing", "unavailable"]),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
  provenance: z.string(),
  sourceField: z.string(),
  semantics: z.string().optional(),
  reason: z.string().optional(),
});

const currencyBucketSchema = z.object({
  amount: z.number(),
  currency: z.string(),
  provenance: z.enum(["stored_field", "derived_from_items"]),
  documentCount: z.number(),
});

const summaryCardSchema = z.object({
  label: z.string(),
  value: z.string(),
  note: z.string().optional(),
});

const tableColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  numeric: z.boolean().optional(),
  badge: z.boolean().optional(),
});

const mcpAppEnvelopeSharedShape = {
  schemaVersion: z.literal(MCP_APP_VIEW_MODEL_VERSION),
  state: z.enum(["ready", "empty", "error", "denied", "expired", "stale"]),
  locale: z.enum(MCP_APP_LOCALES),
  title: z.string(),
  subtitle: z.string(),
  provenance: z.object({
    source: z.enum(["live_api", "demo_fixture"]),
    tools: z.array(z.string()),
    fetchedAt: z.string(),
    staleAfterSeconds: z.number(),
    freshness: z.enum(["fresh", "stale"]),
    coverageComplete: z.boolean(),
    demoNotice: z.string().optional(),
  }),
  workspace: z.object({
    name: z.string().nullable(),
    currency: z.string(),
    fiscalZone: z.string().nullable(),
    language: z.enum(MCP_APP_LOCALES),
  }),
  pagination: z.object({
    limit: z.number(),
    offset: z.number(),
    returned: z.number(),
    total: z.number(),
    hasMore: z.boolean(),
  }),
  query: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.null()]),
  ).optional(),
  error: z.object({
    code: z.enum(["expired", "denied", "not_found", "unavailable", "error"]),
    message: z.string(),
    remediation: z.string(),
  }).optional(),
  _adapter: z.enum(["standard-mcp-app", "chatgpt-bounded", "antigravity-host", "text-only"]).optional(),
};

const reviewTodayOutputSchema = z.object({
  ...mcpAppEnvelopeSharedShape,
  surface: z.literal("today-summary"),
  data: z.object({
    cards: z.array(summaryCardSchema),
    columns: z.array(tableColumnSchema),
    rows: z.array(
      z.object({
        id: z.string(),
        cells: z.record(z.string(), z.string()),
        status: z.string(),
        detailArgs: z.object({ itemId: z.string() }).optional(),
        priority: z.enum(["high", "medium", "low"]).optional(),
        category: z.string().optional(),
        title: z.string().optional(),
        why: z.string().optional(),
        recommendedTool: z.string().optional(),
        requiresConfirmation: z.boolean().optional(),
        autoExecuted: z.literal(false).optional(),
        amount: triStateAmountSchema.nullable().optional(),
      }),
    ),
    detail: z.object({
      id: z.string(),
      heading: z.string(),
      subheading: z.string(),
      fields: z.array(z.object({ label: z.string(), value: z.string() })),
      itemColumns: z.array(z.object({ key: z.string(), label: z.string() })),
      items: z.array(z.record(z.string(), z.string())),
      mutationsExecuted: z.literal(0),
    }).nullable(),
    knownUnknowns: z.array(z.string()),
    mutationsExecuted: z.literal(0),
    isPartialCoverage: z.boolean(),
    realOutstandingBalanceDeterminable: z.literal(false),
    note: z.string(),
  }),
});

const reviewInvoicesOutputSchema = z.object({
  ...mcpAppEnvelopeSharedShape,
  surface: z.literal("invoice-review"),
  data: z.object({
    cards: z.array(summaryCardSchema),
    columns: z.array(tableColumnSchema),
    rows: z.array(
      z.object({
        id: z.string(),
        cells: z.record(z.string(), z.string()),
        status: z.string(),
        detailArgs: z.object({ invoiceId: z.string() }).optional(),
        documentNumber: z.string().nullable().optional(),
        clientName: z.string().optional(),
        issueDate: z.string().nullable().optional(),
        dueDate: z.string().nullable().optional(),
        overdueDays: z.number().nullable().optional(),
        total: triStateAmountSchema.optional(),
        paidAmount: triStateAmountSchema.optional(),
        paidRatio: z.number().nullable().optional(),
        unpaidBalance: triStateAmountSchema.optional(),
        deliveryContinuity: z.object({ state: z.string(), guidance: z.string() }).optional(),
        fiscalBreakdown: openaiV7FiscalBreakdownSchema.optional(),
      }),
    ),
    detail: z.object({
      id: z.string(),
      heading: z.string(),
      subheading: z.string(),
      status: z.string().optional(),
      paidRatio: z.number().nullable().optional(),
      fields: z.array(z.object({ label: z.string(), value: z.string() })),
      items: z.array(z.object({ description: z.string(), quantity: z.string(), unitPrice: z.string() })),
      total: triStateAmountSchema,
      paidAmount: triStateAmountSchema.optional(),
      unpaidBalance: triStateAmountSchema,
      paymentState: z.string().nullable(),
      authoritySource: z.string().nullable(),
      deliveryContinuity: z.object({ state: z.string(), guidance: z.string() }).optional(),
    }).nullable(),
    totalsByCurrency: z.record(z.string(), currencyBucketSchema),
    unpaidByCurrency: z.record(z.string(), currencyBucketSchema),
    note: z.string(),
  }),
});

const reviewExpensesOutputSchema = z.object({
  ...mcpAppEnvelopeSharedShape,
  surface: z.literal("expense-review"),
  data: z.object({
    cards: z.array(summaryCardSchema),
    columns: z.array(tableColumnSchema),
    rows: z.array(
      z.object({
        id: z.string(),
        cells: z.record(z.string(), z.string()),
        status: z.string(),
        detailArgs: z.object({ expenseId: z.string() }).optional(),
        description: z.string().optional(),
        vendor: z.string().nullable().optional(),
        category: z.string().nullable().optional(),
        date: z.string().nullable().optional(),
        paidDate: z.string().nullable().optional(),
        taxDeductible: z.boolean().nullable().optional(),
        missingVendor: z.boolean().optional(),
        missingCategory: z.boolean().optional(),
        receiptProvenance: z.enum(["attached_original", "ocr_extracted", "not_recorded"]).optional(),
        duplicateCandidateOf: z.string().nullable().optional(),
        amount: triStateAmountSchema.optional(),
      }),
    ),
    detail: z.object({
      id: z.string(),
      heading: z.string(),
      subheading: z.string(),
      fields: z.array(z.object({ label: z.string(), value: z.string() })),
      itemColumns: z.array(z.object({ key: z.string(), label: z.string(), numeric: z.boolean().optional() })),
      items: z.array(z.record(z.string(), z.string())),
      receiptProvenance: z.enum(["attached_original", "ocr_extracted", "not_recorded"]),
      duplicateCandidateOf: z.string().nullable(),
      amount: triStateAmountSchema,
    }).nullable(),
    totalsByCurrency: z.record(z.string(), currencyBucketSchema),
    missingVendorCount: z.number(),
    missingCategoryCount: z.number(),
    duplicateCandidateCount: z.number(),
    withoutReceiptCount: z.number(),
    note: z.string(),
  }),
});

const reviewMonthlyBillingOutputSchema = z.object({
  ...mcpAppEnvelopeSharedShape,
  surface: z.literal("monthly-billing-review"),
  data: z.object({
    cards: z.array(summaryCardSchema),
    columns: z.array(tableColumnSchema),
    rows: z.array(
      z.object({
        id: z.string(),
        cells: z.record(z.string(), z.string()),
        status: z.string(),
        detailArgs: z.object({ itemId: z.string() }).optional(),
        sourceKind: z.enum([
          "habitual_client",
          "recurring_template",
          "billable_hours",
          "billable_expense",
          "accepted_quote",
        ]).optional(),
        clientId: z.string().nullable().optional(),
        clientName: z.string().optional(),
        readiness: z.enum([
          "ready_to_draft",
          "already_billed",
          "requires_user_choice",
          "requires_user_rate",
        ]).optional(),
        alreadyBilledInTargetMonth: z.boolean().optional(),
        taxConsistency: z.enum(["consistent", "varies_requires_user_choice"]).optional(),
        rateStatus: z.enum(["stored_rate", "requires_user_rate"]).optional(),
        amount: triStateAmountSchema.optional(),
        recommendedIdempotencyKey: z.string().optional(),
        appUrl: z.string().nullable().optional(),
      }),
    ),
    detail: z.object({
      id: z.string(),
      heading: z.string(),
      subheading: z.string(),
      fields: z.array(z.object({ label: z.string(), value: z.string() })),
      itemColumns: z.array(tableColumnSchema),
      items: z.array(z.record(z.string(), z.string())),
      appUrl: z.string().nullable(),
      recommendedIdempotencyKey: z.string(),
      mutationsExecuted: z.literal(0),
    }).nullable(),
    totalsByCurrency: z.record(z.string(), currencyBucketSchema),
    seriesOptions: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        prefix: z.string().nullable(),
        pattern: z.string().nullable(),
        purpose: z.string().nullable(),
      }),
    ),
    periodStatus: z.object({
      fiscalYear: z.string().nullable(),
      status: z.string(),
      dateRangeFrom: z.string().nullable(),
      dateRangeTo: z.string().nullable(),
    }).nullable(),
    appUrl: z.string().nullable().optional(),
    mutationsExecuted: z.literal(0),
    note: z.string(),
  }),
});

export const OPENAI_V8_MCP_APP_OUTPUT_SCHEMAS: Readonly<Record<string, z.ZodObject<z.ZodRawShape>>> = {
  review_today: reviewTodayOutputSchema,
  review_monthly_billing: reviewMonthlyBillingOutputSchema,
  review_invoices: reviewInvoicesOutputSchema,
  review_expenses: reviewExpensesOutputSchema,
};

export const OPENAI_V8_DESCRIPTION_OVERRIDES: Readonly<Record<string, string>> = {
  create_expense:
    "Record a new dated business expense after explicit user authorization (confirm=true). Supports canonical `vendorId` (from search_vendors), optional `idempotencyKey`, and automatic pre-write duplicate detection across vendor, amount, and ±3-day window (override only with `allowPossibleDuplicate=true`). " +
    "Active owner-configured webhooks, admin/accountant Novu notifications, and referral activation credits may trigger per workspace settings. [openWorldHint: true — may notify eligible admins/accountants through Novu, may award referral credits, and may deliver full business events to owner-configured webhook endpoints.] " +
    "/ Registra un gasto fechado con `vendorId`, `idempotencyKey` y detección previa de posibles duplicados.",
  create_invoice:
    "Prepare a draft invoice that reserves an internal number, advances the workspace counter, and links an existing client by `clientId` (preferred after `search_clients`) or exact unambiguous `clientName`, with optional `seriesId` from `list_series`; always forces `status=\"draft\"` and never issues, emails, pays, cancels, hashes, or files with AEAT/VeriFactu. " +
    "Supports `irpfRate` (withholding % subtracted from gross + indirect tax), `createClientIfMissing` (set false to refuse creating a new contact when `clientName` does not match), and `idempotencyKey` (replay identical retries safely; use a new key for a distinct draft). " +
    "The draft counts toward monthly invoice usage even if optional PostHog analytics are declined; active owner-configured webhooks, admin/accountant Novu notifications, and referral activation credits may trigger per workspace settings. " +
    "Requires confirm=true. [openWorldHint: true — may notify eligible admins/accountants through Novu, award referral credits, deliver full business events to owner-configured webhook endpoints, and send invoice analytics to PostHog's analytics service if the connected account has enabled analytics in Frihet.] " +
    "/ Prepara un borrador de factura con `clientId`, `seriesId` opcional, `irpfRate` e `idempotencyKey` sin emitir, enviar ni presentar impuestos.",
  get_invoice_payment_link:
    "Read-only check of an invoice's signed client payment portal URL (`authorizedPortalUrl`) and authoritative balance (`totalAmount`, `amountPaid`, `amountDue`, `payable`, `authorityState`). " +
    "Executes zero writes, creates zero Stripe Checkout sessions, initiates zero bank or card transfers, never emails the client, and leaves `amountDue` as `null` when payment authority is `unknown`. " +
    "[openWorldHint: false — it only reads the authenticated Frihet workspace and verifies the signed portal link without charging, emailing, or mutating data.] " +
    "/ Consulta en solo lectura el enlace de cobro verificado y el saldo pendiente autoritativo sin mover dinero ni crear cobros.",
  list_series:
    "List configured workspace invoice numbering series (`id`, `name`, `pattern`, `prefix`, `purpose`, `documentFamily`) in read-only mode so drafts use the right series before calling `create_invoice` or `execute_monthly_billing_batch`. Consumes no document number and executes zero writes. " +
    "[openWorldHint: false — it only reads the authenticated Frihet workspace.] " +
    "/ Lista en solo lectura las series de numeración de facturas del espacio sin consumir numeración.",
  period_close_status:
    "Check whether a fiscal year (`open` vs `closed`, inclusive date range, and nullable closing metrics) is open before preparing monthly drafts or expenses. Read-only only — period closing/reopening stays in the Frihet web app. " +
    "[openWorldHint: false — it only reads the authenticated Frihet workspace.] " +
    "/ Comprueba en solo lectura si un ejercicio fiscal está abierto o cerrado antes de registrar borradores o gastos.",
};
