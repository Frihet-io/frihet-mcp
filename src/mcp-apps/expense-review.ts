/**
 * `expense-review` MCP App data builder and text fallback formatter (#351 Slice 3).
 *
 * Connected to real authorized Frihet reads (`getBusinessContext`, `listExpenses`,
 * and `getExpense`), flagging missing vendor/category metadata and preserving
 * tri-state `0` vs `missing` vs `unavailable` amounts with separate currencies.
 */

import type { IFrihetClient } from "../client-interface.js";
import {
  accumulateCurrencyBuckets,
  classifyMcpAppClientError,
  DEFAULT_STALE_AFTER_SECONDS,
  formatCurrencyScalar,
  formatMoneyTriState,
  isDemoClientInstance,
  MCP_APP_VIEW_MODEL_VERSION,
  parseTriStateScalar,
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
  readonly amount: TriStateAmount;
}

export interface ExpenseReviewDetail {
  readonly id: string;
  readonly heading: string;
  readonly subheading: string;
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly itemColumns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean }>;
  readonly items: ReadonlyArray<Record<string, string>>;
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
  readonly note: string;
}

export type ExpenseReviewViewModel = McpAppEnvelopeBase<"expense-review", ExpenseReviewPayload>;

function columnsForLocale(locale: McpAppLocale) {
  return locale === "es"
    ? [
        { key: "date", label: "Fecha" },
        { key: "vendor", label: "Proveedor" },
        { key: "description", label: "Concepto" },
        { key: "category", label: "Categoría" },
        { key: "deductible", label: "Deducible", badge: true },
        { key: "amount", label: "Importe", numeric: true },
      ]
    : [
        { key: "date", label: "Date" },
        { key: "vendor", label: "Vendor" },
        { key: "description", label: "Description" },
        { key: "category", label: "Category" },
        { key: "deductible", label: "Deductible", badge: true },
        { key: "amount", label: "Amount", numeric: true },
      ];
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
  const description = truncateBoundedText(doc.description, 80) || (locale === "es" ? "(Sin descripción)" : "(No description)");
  const vendor = readVendorLabel(doc);
  const category = readCategoryLabel(doc);
  const date = typeof doc.date === "string" ? doc.date.slice(0, 10) : null;
  const paidDate = typeof doc.paidDate === "string" ? doc.paidDate.slice(0, 10) : null;
  const taxDeductible = typeof doc.taxDeductible === "boolean" ? doc.taxDeductible : null;
  const currency = typeof doc.currency === "string" && doc.currency.trim() ? doc.currency.trim().toUpperCase() : defaultCurrency;

  const rawField = doc.amount !== undefined ? doc.amount : doc.total;
  const fieldName = doc.amount !== undefined ? "doc.amount" : "doc.total";
  const amount = parseTriStateScalar(rawField, currency, fieldName, { missingWhenAbsent: true });

  const deductibleDisplay = taxDeductible === true
    ? (locale === "es" ? "Sí" : "Yes")
    : taxDeductible === false
      ? "No"
      : (locale === "es" ? "Sin dato" : "Missing");

  const status = taxDeductible === true
    ? "deductible"
    : vendor === null || category === null
      ? "pending"
      : "recorded";

  return {
    id,
    detailArgs: { expenseId: id },
    cells: {
      date: date ?? (locale === "es" ? "Sin fecha" : "Missing"),
      vendor: vendor ?? (locale === "es" ? "Sin proveedor" : "Missing vendor"),
      description,
      category: category ?? (locale === "es" ? "Sin categoría" : "Uncategorized"),
      deductible: deductibleDisplay,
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
    amount,
  };
}

function buildDetailBlock(
  doc: Record<string, unknown>,
  defaultCurrency: string,
  locale: McpAppLocale,
): ExpenseReviewDetail {
  const row = projectExpenseRow(doc, defaultCurrency, locale);
  const missingFlags: string[] = [];
  if (row.missingVendor) missingFlags.push(locale === "es" ? "falta proveedor" : "missing vendor");
  if (row.missingCategory) missingFlags.push(locale === "es" ? "falta categoría" : "missing category");
  if (row.taxDeductible === null) missingFlags.push(locale === "es" ? "deducibilidad sin confirmar" : "deductibility unset");

  const fields = [
    { label: locale === "es" ? "Gasto (ID)" : "Expense ID", value: row.id },
    { label: locale === "es" ? "Proveedor" : "Vendor", value: row.cells.vendor },
    { label: locale === "es" ? "Categoría" : "Category", value: row.cells.category },
    { label: locale === "es" ? "Fecha" : "Date", value: row.cells.date },
    { label: locale === "es" ? "Fecha pago" : "Paid date", value: row.paidDate ?? (locale === "es" ? "Sin dato" : "Missing") },
    { label: locale === "es" ? "Deducible" : "Tax deductible", value: row.cells.deductible },
    { label: locale === "es" ? "Importe" : "Amount", value: formatMoneyTriState(row.amount, locale) },
    { label: locale === "es" ? "Procedencia importe" : "Amount provenance", value: `${row.amount.provenance} (${row.amount.sourceField})` },
    ...(missingFlags.length > 0
      ? [{ label: locale === "es" ? "Revisiones pendientes" : "Completeness flags", value: missingFlags.join(", ") }]
      : []),
    ...(typeof doc.notes === "string" && doc.notes.trim()
      ? [{ label: locale === "es" ? "Notas" : "Notes", value: truncateBoundedText(doc.notes, 200) }]
      : []),
  ];

  const currency = row.amount.currency ?? defaultCurrency;
  const rawItems = Array.isArray(doc.items) ? doc.items.slice(0, 15) : [];
  const items = rawItems.map((entry) => {
    const it = (entry ?? {}) as Record<string, unknown>;
    const qty = typeof it.quantity === "number" && Number.isFinite(it.quantity) ? String(it.quantity) : (locale === "es" ? "Sin dato" : "Missing");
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
      ? (locale === "es" ? `Requiere revisión (${missingFlags.join(", ")})` : `Needs review (${missingFlags.join(", ")})`)
      : (locale === "es" ? "Gasto completo · solo lectura" : "Complete expense record · read-only"),
    fields,
    itemColumns: [
      { key: "description", label: locale === "es" ? "Concepto" : "Description" },
      { key: "quantity", label: locale === "es" ? "Cant." : "Qty", numeric: true },
      { key: "unitPrice", label: locale === "es" ? "Precio" : "Unit price", numeric: true },
    ],
    items,
    amount: row.amount,
  };
}

/**
 * Execute read-only Frihet calls for expense review and completeness inspection.
 */
export async function buildExpenseReview(
  client: IFrihetClient,
  input: ExpenseReviewInput = {},
): Promise<ExpenseReviewViewModel> {
  const locale: McpAppLocale = input.locale === "en" ? "en" : "es";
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
    const ctx = await client.getBusinessContext();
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
      rows = rawData.map((doc) => projectExpenseRow(doc, workspaceCurrency, locale));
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
    if (entries.length === 0) return locale === "es" ? "Sin importes disponibles" : "No amounts available";
    return entries.map((b) => formatCurrencyScalar(b.amount, b.currency, locale)).join(" · ");
  };

  const missingVendorCount = rows.filter((r) => r.missingVendor).length;
  const missingCategoryCount = rows.filter((r) => r.missingCategory).length;
  const coverageComplete = input.expenseId ? true : offset + rows.length >= total;

  const cards = [
    {
      label: locale === "es" ? "Gastos mostrados" : "Expenses shown",
      value: `${rows.length} / ${total}`,
      note: coverageComplete
        ? (locale === "es" ? "Cobertura completa" : "Full coverage")
        : (locale === "es" ? "Página parcial (usar paginación)" : "Partial page (use pagination)"),
    },
    {
      label: locale === "es" ? "Total registrado" : "Recorded total",
      value: formatBucketLine(totalsByCurrency),
      note: locale === "es" ? "Divisas separadas sin conversión" : "Separate currencies, unconverted",
    },
    {
      label: locale === "es" ? "Marcado como deducible" : "Marked deductible",
      value: formatBucketLine(deductibleBuckets),
      note: locale === "es"
        ? `${rows.filter((r) => r.taxDeductible === true).length} gasto(s)`
        : `${rows.filter((r) => r.taxDeductible === true).length} item(s)`,
    },
    {
      label: locale === "es" ? "Datos incompletos" : "Missing metadata",
      value: String(rows.filter((r) => r.missingVendor || r.missingCategory).length),
      note: locale === "es"
        ? `${missingVendorCount} sin proveedor · ${missingCategoryCount} sin categoría`
        : `${missingVendorCount} missing vendor · ${missingCategoryCount} uncategorized`,
    },
  ];

  const note = locale === "es"
    ? "Vista de gastos en solo lectura: distingue explícitamente importes a 0 de datos ausentes o no disponibles y señala proveedor/categoría faltantes antes del cierre trimestral."
    : "Read-only expense review surface: separates explicit 0 amounts from missing/unavailable values and flags missing vendor or category fields before tax prep.";

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "expense-review",
    state,
    locale,
    title: locale === "es" ? "Revisión de gastos" : "Expense Review",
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
    title: params.locale === "es" ? "Revisión de gastos" : "Expense Review",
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
      note: params.error?.remediation ?? "",
    },
  };
}

function toolsUsedOrUnique(tools: string[]): string[] {
  return Array.from(new Set(tools));
}

/** Format compact plain-text fallback equivalent for non-UI MCP hosts. */
export function formatExpenseReviewText(model: ExpenseReviewViewModel): string {
  const lines: string[] = [
    `${model.title} — ${model.subtitle} [${model.provenance.source}]`,
  ];

  if (model.error) {
    lines.push(`Estado: ${model.state} — ${model.error.message}`, `Siguiente paso: ${model.error.remediation}`);
    return lines.join("\n");
  }

  if (model.state === "empty") {
    lines.push(model.locale === "es" ? "Sin gastos para los filtros actuales." : "No expenses match the current filter.");
    return lines.join("\n");
  }

  for (const card of model.data.cards) {
    lines.push(`- ${card.label}: ${card.value}${card.note ? ` (${card.note})` : ""}`);
  }

  if (model.data.detail) {
    const d = model.data.detail;
    lines.push("", d.heading);
    for (const f of d.fields) lines.push(`  • ${f.label}: ${f.value}`);
  } else {
    lines.push("");
    for (const row of model.data.rows) {
      lines.push(
        `• ${row.cells.date} | ${row.cells.vendor} | ${row.cells.description} | cat=${row.cells.category} | ded=${row.cells.deductible} | ${row.cells.amount}`,
      );
    }
  }

  lines.push("", model.data.note, `Provenance: ${model.provenance.tools.join(", ")} @ ${model.provenance.fetchedAt}`);
  return lines.join("\n");
}
