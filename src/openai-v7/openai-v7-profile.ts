/**
 * OpenAI Connector v7 / Package 1.0.3 candidate helpers (opt-in only).
 *
 * Strictly isolated behind `FRIHET_OPENAI_CANDIDATE_V7=1` (while default
 * `FRIHET_OPENAI_MODE=true` keeps the frozen v6 33-tool surface untouched).
 *
 * Adds:
 * - Commercial-name search & operational brief tools (via openai-103 expansion: 33 -> 37 tools)
 * - Canonical `clientId`, `createClientIfMissing`, `irpfRate`, and `idempotencyKey` on `create_invoice`
 *   (and `clientId` + `irpfRate` on `create_quote`) with stripped gov IDs/addresses and forced draft status
 * - Closed `fiscalBreakdown` + `total` on invoice reads/writes/lists without collapsing unknown withholding to zero
 * - v7-actionable 409 `CLIENT_NAME_AMBIGUOUS` disambiguation guidance pointing to `search_clients` -> `clientId`
 */

import { z } from "zod/v4";
import type { AuthoritativeFiscalBreakdown } from "../fiscal-document-breakdown.js";

export type OpenAIProfileCandidateVersion = "1.0.2" | "1.0.3" | "v7" | "v8";

export const OPENAI_V7_CANDIDATE_VERSION = "v7" as const;

export const OPENAI_V7_ALLOWED_TOOL_COUNT = 37;

export const OPENAI_V7_INVOICE_BREAKDOWN_TOOLS = new Set<string>([
  "get_invoice",
  "create_invoice",
  "list_invoices",
  "search_invoices",
]);

/**
 * Nested breakdown fields use neutral `withholding*` keys instead of raw
 * `irpfRate` / `irpfRetained` so global output redaction preserves the reviewed
 * fiscal summary while still stripping unreviewed root/PII fields everywhere.
 */
export const openaiV7FiscalBreakdownSchema = z
  .object({
    currency: z.string().describe("ISO currency code (e.g. EUR)"),
    subtotal: z.number().nullable().describe("Taxable subtotal after line and document discounts"),
    discountAmount: z.number().nullable().describe("Total discount amount applied"),
    indirectTaxRate: z.number().nullable().describe("Uniform indirect tax rate % (e.g. IVA 21, IGIC 7) when determinable"),
    indirectTaxAmount: z.number().nullable().describe("Authoritative indirect tax amount"),
    surchargeRate: z.number().nullable().describe("Equivalence surcharge rate % when applicable"),
    surchargeAmount: z.number().nullable().describe("Authoritative equivalence surcharge amount"),
    withholdingStatus: z.enum(["applied", "none", "unknown"]).describe("Explicit IRPF withholding state; unknown never collapses to zero"),
    withholdingRatePct: z.number().nullable().describe("IRPF withholding percentage when recorded"),
    withholdingAmount: z.number().nullable().describe("IRPF withholding amount subtracted from gross + indirect tax"),
    netTotal: z.number().nullable().describe("Authoritative net payable total = subtotal + indirectTax + surcharge - withholding"),
    unpaidBalanceDeterminable: z.literal(false).describe("List/get invoices omit partial payment settlement ledgers"),
    provenance: z.enum(["stored_and_verified", "stored_field", "derived_from_items", "unavailable"]),
  })
  .strict();

export type OpenAIV7FiscalBreakdown = z.infer<typeof openaiV7FiscalBreakdownSchema>;

export function toOpenAiV7FiscalBreakdown(
  breakdown: AuthoritativeFiscalBreakdown,
): OpenAIV7FiscalBreakdown {
  return {
    currency: breakdown.currency,
    subtotal: breakdown.subtotal,
    discountAmount: breakdown.discountAmount,
    indirectTaxRate: breakdown.indirectTaxRate,
    indirectTaxAmount: breakdown.indirectTaxAmount,
    surchargeRate: breakdown.surchargeRate,
    surchargeAmount: breakdown.surchargeAmount,
    withholdingStatus: breakdown.withholdingStatus,
    withholdingRatePct: breakdown.irpfRate,
    withholdingAmount: breakdown.irpfAmount,
    netTotal: breakdown.netTotal,
    unpaidBalanceDeterminable: false,
    provenance: breakdown.provenance,
  };
}

export const OPENAI_V7_CREATE_INVOICE_UNSTRIPPED = new Set<string>([
  "clientId",
  "createClientIfMissing",
  "irpfRate",
  "idempotencyKey",
]);

export const OPENAI_V7_CREATE_QUOTE_UNSTRIPPED = new Set<string>([
  "clientId",
  "irpfRate",
]);

export function resolveOpenAiV7StripFields(
  name: string,
  baseStripFields: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!baseStripFields) return undefined;
  if (name === "create_invoice") {
    return baseStripFields.filter((f) => !OPENAI_V7_CREATE_INVOICE_UNSTRIPPED.has(f));
  }
  if (name === "create_quote") {
    return baseStripFields.filter((f) => !OPENAI_V7_CREATE_QUOTE_UNSTRIPPED.has(f));
  }
  return baseStripFields;
}

export function customizeOpenAiV7CreateInputSchema(
  name: string,
  schema: unknown,
): unknown {
  if (name !== "create_invoice" && name !== "create_quote") return schema;
  const shape =
    schema instanceof z.ZodObject
      ? (schema.shape as Record<string, z.ZodTypeAny>)
      : schema !== null && typeof schema === "object" && !Array.isArray(schema)
        ? (schema as Record<string, z.ZodTypeAny>)
        : undefined;
  if (!shape) return schema;

  const clientId = shape.clientId
    ? z
        .string()
        .trim()
        .min(1)
        .max(128)
        .optional()
        .describe(
          "Existing client ID from search_clients, list_clients, or get_invoice. " +
            "Required when multiple contacts share a name; when supplied, clientName may be omitted. " +
            "/ ID de cliente existente obtenido con search_clients; opcional si envias clientName unico.",
        )
    : undefined;

  const clientName = shape.clientName
    ? shape.clientName.optional().describe(
        "Commercial client name. Optional when clientId is provided; if multiple clients share this name, " +
          "Frihet rejects with 409 CLIENT_NAME_AMBIGUOUS instead of guessing. " +
          "/ Nombre comercial del cliente; opcional si indicas clientId.",
      )
    : undefined;

  const idempotencyKey = name === "create_invoice" && shape.idempotencyKey
    ? z
        .string()
        .trim()
        .min(8)
        .max(64)
        .regex(
          /^[A-Za-z0-9._:-]{8,64}$/u,
          "Use 8-64 safe key characters (letters, digits, '.', '_', ':', '-')",
        )
        .optional()
        .describe(
          "Caller-supplied idempotency key (8-64 safe chars: A-Z, a-z, 0-9, ., _, :, -). Reuse the exact same key only to safely retry the same draft; " +
            "use a fresh key for a new invoice or after resolving an ambiguity conflict. " +
            "/ Clave de idempotencia; reutilizala solo al reintentar el mismo borrador.",
        )
    : undefined;

  const irpfRate = shape.irpfRate
    ? z
        .number()
        .finite()
        .min(0)
        .max(100)
        .optional()
        .describe(
          "IRPF withholding percentage (0-100, e.g. 7 or 15). Subtracted from subtotal + indirect tax. " +
            "/ Porcentaje de retencion IRPF (0-100).",
        )
    : undefined;

  const patch: Record<string, z.ZodTypeAny> = {};
  if (clientId) patch.clientId = clientId;
  if (clientName) patch.clientName = clientName;
  if (idempotencyKey) patch.idempotencyKey = idempotencyKey;
  if (irpfRate) patch.irpfRate = irpfRate;

  return schema instanceof z.ZodObject ? schema.extend(patch) : { ...shape, ...patch };
}

export const OPENAI_V7_DESCRIPTION_OVERRIDES: Readonly<Record<string, string>> = {
  create_invoice:
    "Prepare a draft invoice that reserves an internal number, advances the workspace counter, and links an existing client by `clientId` (preferred after `search_clients`) or exact unambiguous `clientName`; always forces `status=\"draft\"` and never issues, emails, pays, cancels, hashes, or files with AEAT/VeriFactu. " +
    "Supports `irpfRate` (withholding % subtracted from gross + indirect tax), `createClientIfMissing` (set false to refuse creating a new contact when `clientName` does not match), and `idempotencyKey` (replay identical retries safely; use a new key for a distinct draft). " +
    "The draft counts toward monthly invoice usage even if optional PostHog analytics are declined; active owner-configured webhooks, admin/accountant Novu notifications, and referral activation credits may trigger per workspace settings. " +
    "/ Prepara un borrador de factura con `clientId` (recomendado tras `search_clients`) o `clientName`, `irpfRate` e `idempotencyKey`. Fuerza estado borrador y no emite, envia ni presenta en AEAT/VeriFactu.",

  create_quote:
    "Prepare a draft quote that reserves a document number, advances the numbering counter, and supports `clientId` or `clientName` and `irpfRate`; always forces `status=\"draft\"` and cannot send or accept it. Active owner-configured webhooks may receive the resulting business event. " +
    "/ Prepara un presupuesto en borrador con `clientId`, `clientName` e `irpfRate`; siempre fuerza borrador y no envia ni acepta.",

  get_invoice:
    "Get one invoice by ID with stored line items, linked client identity (`clientId`, `clientName`), dates, status, authoritative `total`, and closed `fiscalBreakdown` (subtotal, discountAmount, indirectTaxAmount, surchargeAmount, withholdingStatus, withholdingRatePct, withholdingAmount, netTotal, provenance). " +
    "When `fiscalBreakdown.withholdingStatus` is `\"unknown\"`, never reconstruct the net total from `items + taxRate` alone. " +
    "/ Obtiene una factura por ID con su `total` y `fiscalBreakdown` autoritativo.",
};

export const OPENAI_V7_AMBIGUOUS_CLIENT_TEXT =
  "Error: multiple clients in this workspace share that clientName (409 CLIENT_NAME_AMBIGUOUS), so Frihet refused to guess, " +
  "create a duplicate client, or reserve a document number. Call `search_clients` by commercial name, inspect stage/city/totalInvoiced, " +
  "confirm the exact recipient with the user if needed, and retry using that explicit `clientId` (with a fresh `idempotencyKey` if you pass one). " +
  "/ Varios clientes comparten ese nombre (409 CLIENT_NAME_AMBIGUOUS); Frihet rechazo adivinar o reservar numero. Llama a `search_clients`, identifica el `clientId` exacto y reintenta con `clientId` (y nueva `idempotencyKey` si procede).";

export const OPENAI_V7_MISSING_CLIENT_IDENTITY_TEXT =
  "Error: provide either an existing `clientId` (from search_clients/list_clients) or `clientName`; nothing was created. " +
  "/ Indica un `clientId` existente o `clientName`; no se creo nada.";

export function formatBreakdownNoteForV7(
  name: string,
  breakdown: AuthoritativeFiscalBreakdown,
  rowBreakdowns?: readonly AuthoritativeFiscalBreakdown[],
): string {
  const fmt = (amount: number, currency: string) => `${amount.toFixed(2)} ${currency}`;
  if (name === "get_invoice" || name === "create_invoice") {
    if (breakdown.netTotal !== null && breakdown.withholdingStatus === "applied") {
      const baseText = breakdown.subtotal !== null ? fmt(breakdown.subtotal, breakdown.currency) : "unavailable";
      const taxText = breakdown.indirectTaxAmount !== null ? fmt(breakdown.indirectTaxAmount, breakdown.currency) : "unavailable";
      const irpfText = breakdown.irpfAmount !== null ? fmt(breakdown.irpfAmount, breakdown.currency) : "unavailable";
      const rateText = breakdown.irpfRate !== null ? ` at ${breakdown.irpfRate}%` : "";
      return ` Authoritative net payable total: ${fmt(breakdown.netTotal, breakdown.currency)} (subtotal ${baseText}, indirect tax +${taxText}, IRPF withholding -${irpfText}${rateText}; see structuredContent.fiscalBreakdown).`;
    }
    if (breakdown.netTotal !== null && breakdown.withholdingStatus === "none") {
      return ` Authoritative net payable total: ${fmt(breakdown.netTotal, breakdown.currency)} (no IRPF withholding; see structuredContent.fiscalBreakdown).`;
    }
    return " Authoritative net payable total or IRPF withholding status is unknown in stored fields; inspect structuredContent.fiscalBreakdown and verify in the Frihet web app before issuing.";
  }
  if (name === "create_quote") {
    if (breakdown.netTotal !== null && breakdown.withholdingStatus === "applied") {
      const baseText = breakdown.subtotal !== null ? fmt(breakdown.subtotal, breakdown.currency) : "unavailable";
      const taxText = breakdown.indirectTaxAmount !== null ? fmt(breakdown.indirectTaxAmount, breakdown.currency) : "unavailable";
      const irpfText = breakdown.irpfAmount !== null ? fmt(breakdown.irpfAmount, breakdown.currency) : "unavailable";
      const rateText = breakdown.irpfRate !== null ? ` at ${breakdown.irpfRate}%` : "";
      return ` Authoritative quote net total: ${fmt(breakdown.netTotal, breakdown.currency)} (subtotal ${baseText}, indirect tax +${taxText}, IRPF withholding -${irpfText}${rateText}).`;
    }
    if (breakdown.netTotal !== null) {
      return ` Authoritative quote net total: ${fmt(breakdown.netTotal, breakdown.currency)}.`;
    }
    return " Authoritative quote net total cannot be determined from stored fields alone.";
  }
  if (rowBreakdowns && rowBreakdowns.some((b) => b.netTotal === null || b.withholdingStatus === "unknown")) {
    return " Note: rows whose withholdingStatus is 'unknown' omit inferred net totals; call get_invoice on individual IDs before quoting payable amounts.";
  }
  return "";
}
