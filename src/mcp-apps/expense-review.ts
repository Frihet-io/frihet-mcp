/**
 * `expense-review` MCP App data builder and text fallback formatter (#351 Slice 3).
 *
 * Connected to real authorized Frihet reads (`getBusinessContext`, `listExpenses`,
 * and `getExpense`), flagging missing vendor/category metadata and preserving
 * tri-state `0` vs `missing` vs `unavailable` amounts with separate currencies.
 */

import type { IFrihetClient } from "../client-interface.js";
import { getCachedBusinessContext } from "./cached-context.js";
import {
  accumulateCurrencyBuckets,
  classifyMcpAppClientError,
  DEFAULT_STALE_AFTER_SECONDS,
  formatCurrencyScalar,
  formatMoneyTriState,
  isDemoClientInstance,
  MCP_APP_VIEW_MODEL_VERSION,
  normalizeMcpAppLocale,
  parseTriStateScalar,
  trLocale,
  truncateBoundedText,
  type McpAppEnvelopeBase,
  type McpAppLocale,
  type McpAppStateKind,
  type TriStateAmount,
} from "./view-model.js";

export const EXPENSE_REVIEW_RESOURCE_URI = "ui://frihet/expense-review.html" as const;

export interface ExpenseReviewInput {
  readonly expenseId?: string;
  readonly vendorId?: string;
  readonly category?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly locale?: McpAppLocale;
  readonly staleAfterSeconds?: number;
  readonly nowIso?: string;
}

export type ExpenseReceiptProvenance = "attached_original" | "ocr_extracted" | "not_recorded";

export interface ExpenseReviewRow {
  readonly id: string;
  readonly detailArgs: { readonly expenseId: string };
  readonly cells: Record<string, string>;
  readonly status: string;
  readonly description: string;
  readonly vendor: string | null;
  readonly category: string | null;
  readonly date: string | null;
  readonly paidDate: string | null;
  readonly taxDeductible: boolean | null;
  readonly missingVendor: boolean;
  readonly missingCategory: boolean;
  readonly receiptProvenance: ExpenseReceiptProvenance;
  readonly duplicateCandidateOf: string | null;
  readonly amount: TriStateAmount;
}

export interface ExpenseReviewDetail {
  readonly id: string;
  readonly heading: string;
  readonly subheading: string;
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly itemColumns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean }>;
  readonly items: ReadonlyArray<Record<string, string>>;
  readonly receiptProvenance: ExpenseReceiptProvenance;
  readonly duplicateCandidateOf: string | null;
  readonly amount: TriStateAmount;
}

export interface ExpenseReviewPayload {
  readonly cards: ReadonlyArray<{ readonly label: string; readonly value: string; readonly note?: string }>;
  readonly columns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly rows: readonly ExpenseReviewRow[];
  readonly detail: ExpenseReviewDetail | null;
  readonly totalsByCurrency: ReturnType<typeof accumulateCurrencyBuckets>;
  readonly missingVendorCount: number;
  readonly missingCategoryCount: number;
  readonly duplicateCandidateCount: number;
  readonly withoutReceiptCount: number;
  readonly note: string;
}

export type ExpenseReviewViewModel = McpAppEnvelopeBase<"expense-review", ExpenseReviewPayload>;

function columnsForLocale(locale: McpAppLocale) {
  return trLocale(locale, {
    es: [
      { key: "date", label: "Fecha" },
      { key: "vendor", label: "Proveedor" },
      { key: "description", label: "Concepto" },
      { key: "category", label: "Categoría" },
      { key: "deductible", label: "Deducible", badge: true },
      { key: "receipt", label: "Justificante", badge: true },
      { key: "amount", label: "Importe", numeric: true },
    ],
    en: [
      { key: "date", label: "Date" },
      { key: "vendor", label: "Vendor" },
      { key: "description", label: "Description" },
      { key: "category", label: "Category" },
      { key: "deductible", label: "Deductible", badge: true },
      { key: "receipt", label: "Receipt", badge: true },
      { key: "amount", label: "Amount", numeric: true },
    ],
    sv: [
      { key: "date", label: "Datum" },
      { key: "vendor", label: "Leverantör" },
      { key: "description", label: "Beskrivning" },
      { key: "category", label: "Kategori" },
      { key: "deductible", label: "Avdragsgill", badge: true },
      { key: "receipt", label: "Underlag", badge: true },
      { key: "amount", label: "Belopp", numeric: true },
    ],
  });
}

function readReceiptProvenance(doc: Record<string, unknown>): ExpenseReceiptProvenance {
  const urlFields = [doc.receiptUrl, doc.attachmentUrl, doc.fileUrl, doc.documentUrl, doc.originalUrl];
  if (
    urlFields.some((u) => typeof u === "string" && u.trim() !== "")
    || doc.hasReceipt === true
    || (Array.isArray(doc.attachments) && doc.attachments.length > 0)
  ) {
    return "attached_original";
  }
  if (
    doc.extractedByOcr === true
    || doc.source === "ocr"
    || (typeof doc.ocrSource === "string" && doc.ocrSource.trim() !== "")
    || (typeof doc.ocrConfidence === "number" && Number.isFinite(doc.ocrConfidence))
  ) {
    return "ocr_extracted";
  }
  return "not_recorded";
}

function formatReceiptProvenanceLabel(provenance: ExpenseReceiptProvenance, locale: McpAppLocale): string {
  if (provenance === "attached_original") return "Original";
  if (provenance === "ocr_extracted") return "OCR";
  return trLocale(locale, { es: "Sin adjunto", en: "None", sv: "Saknas" });
}

function isCloseExpenseDate(a: string | null, b: string | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return false;
  return Math.abs(aMs - bMs) <= 3 * 86_400_000;
}

function annotateDuplicateExpenses(rows: readonly ExpenseReviewRow[], locale: McpAppLocale): ExpenseReviewRow[] {
  const partners: Array<string | null> = rows.map(() => null);
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i]!;
    if (!a.vendor || a.amount.kind !== "value") continue;
    const vendorA = a.vendor.trim().toLowerCase();
    for (let j = i + 1; j < rows.length; j++) {
      const b = rows[j]!;
      if (!b.vendor || b.amount.kind !== "value") continue;
      if (b.vendor.trim().toLowerCase() !== vendorA) continue;
      if (a.amount.currency !== b.amount.currency || a.amount.amount !== b.amount.amount) continue;
      if (!isCloseExpenseDate(a.date, b.date)) continue;
      if (partners[i] === null) partners[i] = b.id;
      if (partners[j] === null) partners[j] = a.id;
    }
  }
  return rows.map((row, idx) => {
    const dupOf = partners[idx] ?? null;
    if (!dupOf) return row;
    const receiptCell = `${formatReceiptProvenanceLabel(row.receiptProvenance, locale)} · DUP`;
    return {
      ...row,
      duplicateCandidateOf: dupOf,
      cells: {
        ...row.cells,
        receipt: receiptCell,
      },
    };
  });
}

function readVendorLabel(doc: Record<string, unknown>): string | null {
  const raw = typeof doc.vendor === "string" && doc.vendor.trim()
    ? doc.vendor.trim()
    : typeof doc.vendorName === "string" && doc.vendorName.trim()
      ? doc.vendorName.trim()
      : null;
  return raw ? truncateBoundedText(raw, 80) : null;
}

function readCategoryLabel(doc: Record<string, unknown>): string | null {
  return typeof doc.category === "string" && doc.category.trim()
    ? truncateBoundedText(doc.category.trim(), 48)
    : null;
}

function projectExpenseRow(
  doc: Record<string, unknown>,
  defaultCurrency: string,
  locale: McpAppLocale,
): ExpenseReviewRow {
  const id = typeof doc.id === "string" && doc.id.trim() ? doc.id.trim() : "unknown";
  const description = truncateBoundedText(doc.description, 80)
    || trLocale(locale, { es: "(Sin descripción)", en: "(No description)", sv: "(Utan beskrivning)" });
  const vendor = readVendorLabel(doc);
  const category = readCategoryLabel(doc);
  const date = typeof doc.date === "string" && doc.date.trim() ? doc.date.trim().slice(0, 10) : null;
  const paidDate = typeof doc.paidDate === "string" && doc.paidDate.trim() ? doc.paidDate.trim().slice(0, 10) : null;
  const taxDeductible = typeof doc.taxDeductible === "boolean" ? doc.taxDeductible : null;
  const currency = typeof doc.currency === "string" && doc.currency.trim() ? doc.currency.trim().toUpperCase() : defaultCurrency;
  const receiptProvenance = readReceiptProvenance(doc);

  const rawField = doc.amount !== undefined ? doc.amount : doc.total;
  const fieldName = doc.amount !== undefined ? "doc.amount" : "doc.total";
  const amount = parseTriStateScalar(rawField, currency, fieldName, { missingWhenAbsent: true });

  const deductibleDisplay = taxDeductible === true
    ? trLocale(locale, { es: "Sí", en: "Yes", sv: "Ja" })
    : taxDeductible === false
      ? trLocale(locale, { es: "No", en: "No", sv: "Nej" })
      : trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" });

  const status = taxDeductible === true
    ? "deductible"
    : vendor === null || category === null
      ? "pending"
      : "recorded";

  return {
    id,
    detailArgs: { expenseId: id },
    cells: {
      date: date ?? trLocale(locale, { es: "Sin fecha", en: "Missing", sv: "Saknas" }),
      vendor: vendor ?? trLocale(locale, { es: "Sin proveedor", en: "Missing vendor", sv: "Saknar leverantör" }),
      description,
      category: category ?? trLocale(locale, { es: "Sin categoría", en: "Uncategorized", sv: "Okategoriserad" }),
      deductible: deductibleDisplay,
      receipt: formatReceiptProvenanceLabel(receiptProvenance, locale),
      amount: formatMoneyTriState(amount, locale),
    },
    status,
    description,
    vendor,
    category,
    date,
    paidDate,
    taxDeductible,
    missingVendor: vendor === null,
    missingCategory: category === null,
    receiptProvenance,
    duplicateCandidateOf: null,
    amount,
  };
}

function buildDetailBlock(
  doc: Record<string, unknown>,
  defaultCurrency: string,
  locale: McpAppLocale,
  duplicateCandidateOf: string | null = null,
): ExpenseReviewDetail {
  const row = projectExpenseRow(doc, defaultCurrency, locale);
  const missingFlags: string[] = [];
  if (row.missingVendor) missingFlags.push(trLocale(locale, { es: "falta proveedor", en: "missing vendor", sv: "saknar leverantör" }));
  if (row.missingCategory) missingFlags.push(trLocale(locale, { es: "falta categoría", en: "missing category", sv: "saknar kategori" }));
  if (row.taxDeductible === null) missingFlags.push(trLocale(locale, { es: "deducibilidad sin confirmar", en: "deductibility unset", sv: "avdragsrätt ej bekräftad" }));
  if (row.receiptProvenance === "not_recorded") missingFlags.push(trLocale(locale, { es: "sin justificante", en: "no receipt recorded", sv: "inget kvitto registrerat" }));
  if (duplicateCandidateOf) missingFlags.push(trLocale(locale, { es: `posible duplicado (${duplicateCandidateOf})`, en: `possible duplicate (${duplicateCandidateOf})`, sv: `möjlig dubblett (${duplicateCandidateOf})` }));

  const missingText = trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" });
  const provenanceText = row.receiptProvenance === "attached_original"
    ? trLocale(locale, { es: "Original adjunto", en: "Attached original", sv: "Bifogat original" })
    : row.receiptProvenance === "ocr_extracted"
      ? trLocale(locale, { es: "Extraído por OCR (revisar)", en: "OCR-extracted (verify)", sv: "OCR-tolkad (granska)" })
      : trLocale(locale, { es: "Sin justificante registrado", en: "No receipt recorded", sv: "Inget kvitto registrerat" });

  const fields = [
    { label: trLocale(locale, { es: "Gasto (ID)", en: "Expense ID", sv: "Utgifts-ID" }), value: row.id },
    { label: trLocale(locale, { es: "Proveedor", en: "Vendor", sv: "Leverantör" }), value: row.cells.vendor },
    { label: trLocale(locale, { es: "Categoría", en: "Category", sv: "Kategori" }), value: row.cells.category },
    { label: trLocale(locale, { es: "Fecha", en: "Date", sv: "Datum" }), value: row.cells.date },
    { label: trLocale(locale, { es: "Fecha pago", en: "Paid date", sv: "Betaldatum" }), value: row.paidDate ?? missingText },
    { label: trLocale(locale, { es: "Deducible", en: "Tax deductible", sv: "Avdragsgill" }), value: row.cells.deductible },
    { label: trLocale(locale, { es: "Importe", en: "Amount", sv: "Belopp" }), value: formatMoneyTriState(row.amount, locale) },
    { label: trLocale(locale, { es: "Procedencia importe", en: "Amount provenance", sv: "Beloppskälla" }), value: `${row.amount.provenance} (${row.amount.sourceField})` },
    { label: trLocale(locale, { es: "Justificante / OCR", en: "Receipt / OCR provenance", sv: "Underlag / OCR-källa" }), value: provenanceText },
    ...(duplicateCandidateOf
      ? [{ label: trLocale(locale, { es: "Posible duplicado de", en: "Possible duplicate of", sv: "Möjlig dubblett av" }), value: duplicateCandidateOf }]
      : []),
    ...(missingFlags.length > 0
      ? [{ label: trLocale(locale, { es: "Revisiones pendientes", en: "Completeness flags", sv: "Granskningspunkter" }), value: missingFlags.join(", ") }]
      : []),
    ...(typeof doc.notes === "string" && doc.notes.trim()
      ? [{ label: trLocale(locale, { es: "Notas", en: "Notes", sv: "Anteckningar" }), value: truncateBoundedText(doc.notes, 200) }]
      : []),
  ];

  const currency = row.amount.currency ?? defaultCurrency;
  const rawItems = Array.isArray(doc.items) ? doc.items.slice(0, 15) : [];
  const items = rawItems.map((entry) => {
    const it = (entry ?? {}) as Record<string, unknown>;
    const qty = typeof it.quantity === "number" && Number.isFinite(it.quantity) ? String(it.quantity) : missingText;
    const unit = parseTriStateScalar(it.unitPrice, currency, "item.unitPrice", { missingWhenAbsent: true });
    return {
      description: truncateBoundedText(it.description, 120) || "-",
      quantity: qty,
      unitPrice: formatMoneyTriState(unit, locale),
    };
  });

  return {
    id: row.id,
    heading: `${row.cells.vendor} · ${row.description}`,
    subheading: missingFlags.length > 0
      ? trLocale(locale, {
          es: `Requiere revisión (${missingFlags.join(", ")})`,
          en: `Needs review (${missingFlags.join(", ")})`,
          sv: `Kräver granskning (${missingFlags.join(", ")})`,
        })
      : trLocale(locale, {
          es: "Gasto completo · solo lectura",
          en: "Complete expense record · read-only",
          sv: "Fullständig utgiftspost · skrivskyddad",
        }),
    fields,
    itemColumns: [
      { key: "description", label: trLocale(locale, { es: "Concepto", en: "Description", sv: "Beskrivning" }) },
      { key: "quantity", label: trLocale(locale, { es: "Cant.", en: "Qty", sv: "Antal" }), numeric: true },
      { key: "unitPrice", label: trLocale(locale, { es: "Precio", en: "Unit price", sv: "À-pris" }), numeric: true },
    ],
    items,
    receiptProvenance: row.receiptProvenance,
    duplicateCandidateOf,
    amount: row.amount,
  };
}

export async function buildExpenseReview(
  client: IFrihetClient,
  input: ExpenseReviewInput = {},
): Promise<ExpenseReviewViewModel> {
  const locale: McpAppLocale = normalizeMcpAppLocale(input.locale);
  const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 10)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const staleAfterSeconds = Math.max(1, Math.trunc(input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS));
  const fetchedAt = input.nowIso ?? new Date().toISOString();
  const demo = isDemoClientInstance(client);
  const source: "demo_fixture" | "live_api" = demo ? "demo_fixture" : "live_api";

  const query: Record<string, unknown> = {
    ...(input.expenseId ? { expenseId: input.expenseId } : {}),
    ...(input.vendorId ? { vendorId: input.vendorId } : {}),
    ...(input.category ? { category: input.category } : {}),
    ...(input.from ? { from: input.from } : {}),
    ...(input.to ? { to: input.to } : {}),
  };

  let workspaceCurrency = "EUR";
  let workspaceName: string | null = null;
  let workspaceZone: string | null = null;
  const toolsUsed: string[] = [];

  try {
    const ctx = await getCachedBusinessContext(client);
    toolsUsed.push("get_business_context");
    const business = (ctx.business ?? {}) as Record<string, unknown>;
    if (typeof business.currency === "string" && business.currency.trim()) workspaceCurrency = business.currency.trim();
    if (typeof business.name === "string" && business.name.trim()) workspaceName = truncateBoundedText(business.name, 80);
    if (typeof business.fiscalZone === "string" && business.fiscalZone.trim()) workspaceZone = business.fiscalZone.trim();
  } catch (err) {
    const classified = classifyMcpAppClientError(err, locale);
    if (classified.state === "expired" || classified.state === "denied") {
      return emptyOrErrorEnvelope({
        locale,
        state: classified.state,
        error: classified.error,
        source,
        toolsUsed: ["get_business_context"],
        fetchedAt,
        staleAfterSeconds,
        workspace: { name: null, currency: workspaceCurrency, fiscalZone: null, language: locale },
        limit,
        offset,
        query,
      });
    }
  }

  let detail: ExpenseReviewDetail | null = null;
  let rows: ExpenseReviewRow[] = [];
  let total = 0;

  try {
    if (input.expenseId) {
      const exp = await client.getExpense(input.expenseId);
      toolsUsed.push("get_expense");
      detail = buildDetailBlock(exp, workspaceCurrency, locale);
      rows = [projectExpenseRow(exp, workspaceCurrency, locale)];
      total = 1;
    } else {
      const listed = await client.listExpenses({
        vendorId: input.vendorId,
        category: input.category,
        from: input.from,
        to: input.to,
        limit,
        offset,
      });
      toolsUsed.push("list_expenses");
      const rawData = Array.isArray(listed.data) ? listed.data : [];
      total = typeof listed.total === "number" && Number.isFinite(listed.total) ? listed.total : rawData.length;
      rows = annotateDuplicateExpenses(rawData.map((doc) => projectExpenseRow(doc, workspaceCurrency, locale)), locale);
    }
  } catch (err) {
    const classified = classifyMcpAppClientError(err, locale);
    return emptyOrErrorEnvelope({
      locale,
      state: classified.state,
      error: classified.error,
      source,
      toolsUsed: [...toolsUsed, input.expenseId ? "get_expense" : "list_expenses"],
      fetchedAt,
      staleAfterSeconds,
      workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
      limit,
      offset,
      query,
    });
  }

  const state: McpAppStateKind = rows.length === 0 && !detail ? "empty" : "ready";
  const totalsByCurrency = accumulateCurrencyBuckets(rows.map((r) => ({ triState: r.amount })));
  const deductibleBuckets = accumulateCurrencyBuckets(
    rows.filter((r) => r.taxDeductible === true).map((r) => ({ triState: r.amount })),
  );

  const formatBucketLine = (buckets: ReturnType<typeof accumulateCurrencyBuckets>) => {
    const entries = Object.values(buckets);
    if (entries.length === 0) return trLocale(locale, { es: "Sin importes disponibles", en: "No amounts available", sv: "Inga belopp tillgängliga" });
    return entries.map((b) => formatCurrencyScalar(b.amount, b.currency, locale)).join(" · ");
  };

  const missingVendorCount = rows.filter((r) => r.missingVendor).length;
  const missingCategoryCount = rows.filter((r) => r.missingCategory).length;
  const duplicateCandidateCount = rows.filter((r) => r.duplicateCandidateOf !== null).length;
  const deductibleCount = rows.filter((r) => r.taxDeductible === true).length;
  const withoutReceiptCount = rows.filter((r) => r.receiptProvenance === "not_recorded").length;
  const coverageComplete = input.expenseId ? true : offset + rows.length >= total;

  const cards = [
    {
      label: trLocale(locale, { es: "Gastos mostrados", en: "Expenses shown", sv: "Visade utgifter" }),
      value: `${rows.length} / ${total}`,
      note: coverageComplete
        ? trLocale(locale, { es: "Cobertura completa", en: "Full coverage", sv: "Fullständig täckning" })
        : trLocale(locale, { es: "Página parcial (usar paginación)", en: "Partial page (use pagination)", sv: "Delvy (använd sidvisning)" }),
    },
    {
      label: trLocale(locale, { es: "Total registrado", en: "Recorded total", sv: "Registrerat totalt" }),
      value: formatBucketLine(totalsByCurrency),
      note: trLocale(locale, { es: "Divisas separadas sin conversión", en: "Separate currencies, unconverted", sv: "Valutor åtskilda utan omräkning" }),
    },
    {
      label: trLocale(locale, { es: "Marcado como deducible", en: "Marked deductible", sv: "Markerat som avdragsgillt" }),
      value: formatBucketLine(deductibleBuckets),
      note: trLocale(locale, {
        es: `${deductibleCount} gasto(s)`,
        en: `${deductibleCount} item(s)`,
        sv: `${deductibleCount} ${deductibleCount === 1 ? "post" : "poster"}`,
      }),
    },
    {
      label: trLocale(locale, { es: "Revisión y duplicados", en: "Review & duplicates", sv: "Granskning och dubbletter" }),
      value: String(rows.filter((r) => r.missingVendor || r.missingCategory || r.duplicateCandidateOf !== null || r.receiptProvenance === "not_recorded").length),
      note: trLocale(locale, {
        es: `${missingVendorCount} sin proveedor · ${withoutReceiptCount} sin justificante · ${duplicateCandidateCount} posibles dup.`,
        en: `${missingVendorCount} missing vendor · ${withoutReceiptCount} no receipt · ${duplicateCandidateCount} possible dup.`,
        sv: `${missingVendorCount} saknar lev. · ${withoutReceiptCount} utan kvitto · ${duplicateCandidateCount} möjliga dubbletter`,
      }),
    },
  ];

  const note = trLocale(locale, {
    es: "Vista de gastos en solo lectura: distingue 0 de sin dato/no disponible, muestra procedencia real del justificante (Original/OCR/Sin adjunto) y señala posibles duplicados sin borrar ni modificar registros.",
    en: "Read-only expense review surface: distinguishes 0 from missing/unavailable, reports real receipt provenance (Original/OCR/None) without fabrication, and flags possible duplicates with zero writes.",
    sv: "Skrivskyddad utgiftsvy: skiljer 0 från saknas/ej tillgängligt, redovisar verklig kvittokälla (Original/OCR/Saknas) och markerar möjliga dubbletter utan att ändra poster.",
  });

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "expense-review",
    state,
    locale,
    title: trLocale(locale, { es: "Revisión de gastos", en: "Expense Review", sv: "Utgiftsgranskning" }),
    subtitle: workspaceName
      ? `${workspaceName} · ${workspaceCurrency}${workspaceZone ? ` · ${workspaceZone}` : ""}`
      : workspaceCurrency,
    provenance: {
      source,
      tools: toolsUsed,
      fetchedAt,
      staleAfterSeconds,
      freshness: "fresh",
      coverageComplete,
      ...(demo ? { demoNotice: "DEMO MODE — synthetic fixtures" } : {}),
    },
    workspace: {
      name: workspaceName,
      currency: workspaceCurrency,
      fiscalZone: workspaceZone,
      language: locale,
    },
    pagination: {
      limit,
      offset,
      returned: rows.length,
      total,
      hasMore: !input.expenseId && offset + rows.length < total,
    },
    ...(Object.keys(query).length > 0 ? { query } : {}),
    data: {
      cards,
      columns: columnsForLocale(locale),
      rows,
      detail,
      totalsByCurrency,
      missingVendorCount,
      missingCategoryCount,
      duplicateCandidateCount,
      withoutReceiptCount,
      note,
    },
  };
}

function emptyOrErrorEnvelope(params: {
  locale: McpAppLocale;
  state: "expired" | "denied" | "error";
  error: McpAppEnvelopeBase<"expense-review", ExpenseReviewPayload>["error"];
  source: "demo_fixture" | "live_api";
  toolsUsed: string[];
  fetchedAt: string;
  staleAfterSeconds: number;
  workspace: McpAppEnvelopeBase<"expense-review", ExpenseReviewPayload>["workspace"];
  limit: number;
  offset: number;
  query?: Record<string, unknown>;
}): ExpenseReviewViewModel {
  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "expense-review",
    state: params.state,
    locale: params.locale,
    title: trLocale(params.locale, { es: "Revisión de gastos", en: "Expense Review", sv: "Utgiftsgranskning" }),
    subtitle: params.workspace.name ?? params.workspace.currency,
    provenance: {
      source: params.source,
      tools: toolsUsedOrUnique(params.toolsUsed),
      fetchedAt: params.fetchedAt,
      staleAfterSeconds: params.staleAfterSeconds,
      freshness: "stale",
      coverageComplete: false,
    },
    workspace: params.workspace,
    pagination: { limit: params.limit, offset: params.offset, returned: 0, total: 0, hasMore: false },
    ...(params.query && Object.keys(params.query).length > 0 ? { query: params.query } : {}),
    error: params.error,
    data: {
      cards: [],
      columns: columnsForLocale(params.locale),
      rows: [],
      detail: null,
      totalsByCurrency: {},
      missingVendorCount: 0,
      missingCategoryCount: 0,
      duplicateCandidateCount: 0,
      withoutReceiptCount: 0,
      note: params.error?.remediation ?? "",
    },
  };
}

function toolsUsedOrUnique(tools: string[]): string[] {
  return Array.from(new Set(tools));
}

const TEXT_ENCODER = new TextEncoder();

function boundFallbackMarkdown(
  headerLines: readonly string[],
  bodyLines: readonly string[],
  footerLines: readonly string[],
  moreLabel: (omitted: number) => string,
  maxBytes = 3960,
): string {
  const head = headerLines.join("\n");
  const footer = footerLines.filter(Boolean).join("\n");
  let used = TEXT_ENCODER.encode(head).byteLength + (footer ? TEXT_ENCODER.encode("\n\n" + footer).byteLength : 0);
  const kept: string[] = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i]!;
    const left = bodyLines.length - (i + 1);
    const reserve = left > 0 ? TEXT_ENCODER.encode("\n" + moreLabel(left)).byteLength : 0;
    const cost = TEXT_ENCODER.encode("\n" + line).byteLength;
    if (used + cost + reserve > maxBytes) {
      kept.push(moreLabel(bodyLines.length - i));
      break;
    }
    kept.push(line);
    used += cost;
  }
  let out = [head, ...kept, ...(footer ? ["", footer] : [])].join("\n");
  while (TEXT_ENCODER.encode(out).byteLength > 4095 && out.length > 0) {
    out = out.slice(0, -16).trimEnd() + "…";
  }
  return out;
}

/** Format compact scannable Markdown fallback equivalent for non-UI MCP hosts (< 4 KB). */
export function formatExpenseReviewText(model: ExpenseReviewViewModel): string {
  const headerLines: string[] = [
    `## ${model.title}`,
    `_${model.subtitle}_ · \`${model.provenance.source}\``,
  ];

  if (model.error) {
    return [
      ...headerLines,
      `**${trLocale(model.locale, { es: "Estado", en: "Status", sv: "Status" })}:** ${model.state} — ${model.error.message}`,
      `**${trLocale(model.locale, { es: "Siguiente paso", en: "Next step", sv: "Nästa steg" })}:** ${model.error.remediation}`,
    ].join("\n");
  }

  if (model.state === "empty") {
    return [
      ...headerLines,
      trLocale(model.locale, {
        es: "_Sin gastos para los filtros actuales._",
        en: "_No expenses match the current filter._",
        sv: "_Inga utgifter matchar aktuellt filter._",
      }),
    ].join("\n");
  }

  headerLines.push("", `### ${trLocale(model.locale, { es: "KPIs y totales", en: "KPIs & totals", sv: "Nyckeltal och summor" })}`);
  for (const card of model.data.cards) {
    headerLines.push(`- **${card.label}:** ${card.value}${card.note ? ` (${card.note})` : ""}`);
  }

  const bodyLines: string[] = [""];
  if (model.data.detail) {
    const d = model.data.detail;
    bodyLines.push(`### ${d.heading}`, `_${d.subheading}_`);
    for (const f of d.fields) bodyLines.push(`- **${f.label}:** ${f.value}`);
  } else {
    bodyLines.push(`### ${trLocale(model.locale, { es: "Gastos", en: "Expenses", sv: "Utgifter" })} (${model.pagination.returned}/${model.pagination.total})`);
    for (const row of model.data.rows) {
      bodyLines.push(
        `- **${row.cells.date}** · ${row.cells.vendor} · ${row.cells.description} | cat=${row.cells.category} | ded=${row.cells.deductible} | receipt=${row.receiptProvenance}`
        + (row.duplicateCandidateOf ? ` | dup=${row.duplicateCandidateOf}` : "")
        + ` | **${row.cells.amount}**`,
      );
    }
  }

  const footerLines = [
    model.data.note,
    `Provenance: ${model.provenance.tools.join(", ")} @ ${model.provenance.fetchedAt}`,
  ];
  return boundFallbackMarkdown(
    headerLines,
    bodyLines,
    footerLines,
    (n) => trLocale(model.locale, {
      es: `… (+${n} más; usa \`limit\`/\`offset\`)`,
      en: `… (+${n} more; use \`limit\`/\`offset\`)`,
      sv: `… (+${n} till; använd \`limit\`/\`offset\`)`,
    }),
  );
}
