/**
 * `invoice-review` MCP App data builder and text fallback formatter (#351 Slice 1).
 *
 * Connected to real authorized Frihet reads (`getBusinessContext`, `listInvoices`,
 * and in detail mode `getInvoice` + `getInvoicePaymentLink`), keeping zero writes
 * on render, pagination, refresh, or inspection.
 */

import type { IFrihetClient } from "../client-interface.js";
import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import type { UpstreamInvoicePaymentLinkResponse } from "../invoice-payment-link.js";
import {
  accumulateCurrencyBuckets,
  classifyMcpAppClientError,
  daysOverdueFrom,
  DEFAULT_STALE_AFTER_SECONDS,
  finiteNumberOrNull,
  formatCurrencyScalar,
  formatMoneyTriState,
  isDemoClientInstance,
  MCP_APP_VIEW_MODEL_VERSION,
  parseTriStateScalar,
  resolveTriStateDocumentTotal,
  truncateBoundedText,
  type McpAppEnvelopeBase,
  type McpAppLocale,
  type McpAppStateKind,
  type TriStateAmount,
} from "./view-model.js";

export const INVOICE_REVIEW_RESOURCE_URI = "ui://frihet/invoice-review.html" as const;

export interface InvoiceReviewInput {
  readonly invoiceId?: string;
  readonly status?: "draft" | "sent" | "paid" | "overdue" | "cancelled";
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly locale?: McpAppLocale;
  readonly staleAfterSeconds?: number;
  readonly nowIso?: string;
}

export interface InvoiceReviewSummaryCard {
  readonly label: string;
  readonly value: string;
  readonly note?: string;
}

export interface InvoiceReviewTableColumn {
  readonly key: string;
  readonly label: string;
  readonly numeric?: boolean;
  readonly badge?: boolean;
}

export interface InvoiceReviewRow {
  readonly id: string;
  readonly detailArgs: { readonly invoiceId: string };
  readonly cells: Record<string, string>;
  readonly status: string;
  readonly documentNumber: string | null;
  readonly clientName: string;
  readonly issueDate: string | null;
  readonly dueDate: string | null;
  readonly overdueDays: number | null;
  readonly total: TriStateAmount;
  readonly unpaidBalance: TriStateAmount;
}

export interface InvoiceReviewDetail {
  readonly id: string;
  readonly heading: string;
  readonly subheading: string;
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly items: ReadonlyArray<{ readonly description: string; readonly quantity: string; readonly unitPrice: string }>;
  readonly total: TriStateAmount;
  readonly unpaidBalance: TriStateAmount;
  readonly paymentState: string | null;
  readonly authoritySource: string | null;
}

export interface InvoiceReviewPayload {
  readonly cards: readonly InvoiceReviewSummaryCard[];
  readonly columns: readonly InvoiceReviewTableColumn[];
  readonly rows: readonly InvoiceReviewRow[];
  readonly detail: InvoiceReviewDetail | null;
  readonly totalsByCurrency: ReturnType<typeof accumulateCurrencyBuckets>;
  readonly unpaidByCurrency: ReturnType<typeof accumulateCurrencyBuckets>;
  readonly note: string;
}

export type InvoiceReviewViewModel = McpAppEnvelopeBase<"invoice-review", InvoiceReviewPayload>;

function columnsForLocale(locale: McpAppLocale): readonly InvoiceReviewTableColumn[] {
  return locale === "es"
    ? [
        { key: "number", label: "Factura" },
        { key: "client", label: "Cliente" },
        { key: "status", label: "Estado", badge: true },
        { key: "due", label: "Vencimiento" },
        { key: "total", label: "Total", numeric: true },
        { key: "balance", label: "Saldo pendiente", numeric: true },
      ]
    : [
        { key: "number", label: "Invoice" },
        { key: "client", label: "Client" },
        { key: "status", label: "Status", badge: true },
        { key: "due", label: "Due date" },
        { key: "total", label: "Total", numeric: true },
        { key: "balance", label: "Balance", numeric: true },
      ];
}

function computeInvoiceUnpaidBalance(
  doc: Record<string, unknown>,
  total: TriStateAmount,
  paymentLink?: UpstreamInvoicePaymentLinkResponse | null,
): TriStateAmount {
  const status = typeof doc.status === "string" ? doc.status : "unknown";
  const currency = typeof doc.currency === "string" ? doc.currency : total.currency ?? "EUR";

  if (paymentLink && paymentLink.amountDue !== null && Number.isFinite(paymentLink.amountDue)) {
    return {
      kind: "value",
      amount: Math.round(paymentLink.amountDue * 100) / 100,
      currency: paymentLink.currency || currency,
      provenance: paymentLink.authoritySource,
      sourceField: "paymentLink.amountDue",
      semantics: "canonical_server_balance",
    };
  }
  if (status === "paid" && total.kind === "value") {
    return {
      kind: "value",
      amount: 0,
      currency: total.currency,
      provenance: "stored_field",
      sourceField: "status=paid",
      semantics: "paid_zero",
    };
  }
  if (status === "cancelled") {
    return {
      kind: "value",
      amount: 0,
      currency: total.currency ?? currency,
      provenance: "stored_field",
      sourceField: "status=cancelled",
      semantics: "cancelled_zero",
    };
  }
  if (status === "draft") {
    return {
      kind: "missing",
      amount: null,
      currency: total.currency ?? currency,
      provenance: "missing",
      sourceField: "status=draft",
      reason: "draft_not_issued",
    };
  }
  if (total.kind === "value") {
    return {
      kind: "value",
      amount: total.amount,
      currency: total.currency,
      provenance: total.provenance,
      sourceField: total.sourceField,
      semantics: "nominal_unpaid_without_partial_payments",
    };
  }
  return {
    kind: "unavailable",
    amount: null,
    currency: total.currency ?? currency,
    provenance: "unavailable",
    sourceField: total.sourceField,
    reason: "balance_unavailable",
  };
}

function docForTotalResolution(doc: Record<string, unknown>): Record<string, unknown> {
  if (doc.irpfRate === undefined && typeof doc.withholdingRate === "number") {
    return { ...doc, irpfRate: doc.withholdingRate };
  }
  return doc;
}

function projectInvoiceRow(
  doc: Record<string, unknown>,
  defaultCurrency: string,
  locale: McpAppLocale,
  asOfDate: string,
): InvoiceReviewRow {
  const id = typeof doc.id === "string" ? doc.id : "unknown";
  const documentNumber = typeof doc.documentNumber === "string" && doc.documentNumber.trim() ? doc.documentNumber.trim() : null;
  const clientName = truncateBoundedText(doc.clientName, 80) || (locale === "es" ? "(Sin cliente)" : "(Unnamed client)");
  const status = typeof doc.status === "string" ? doc.status : "unknown";
  const issueDate = typeof doc.issueDate === "string" ? doc.issueDate.slice(0, 10) : null;
  const dueDate = typeof doc.dueDate === "string" ? doc.dueDate.slice(0, 10) : null;
  const overdueDays = status === "paid" || status === "cancelled" || status === "draft"
    ? 0
    : daysOverdueFrom(dueDate, asOfDate);

  const total = resolveTriStateDocumentTotal(docForTotalResolution(doc), defaultCurrency);
  const unpaidBalance = computeInvoiceUnpaidBalance(doc, total);

  const dueDisplay = dueDate
    ? overdueDays && overdueDays > 0
      ? `${dueDate} (+${overdueDays}d)`
      : dueDate
    : locale === "es"
      ? "Sin fecha"
      : "No due date";

  return {
    id,
    detailArgs: { invoiceId: id },
    cells: {
      number: documentNumber ?? id,
      client: clientName,
      status,
      due: dueDisplay,
      total: formatMoneyTriState(total, locale),
      balance: formatMoneyTriState(unpaidBalance, locale),
    },
    status,
    documentNumber,
    clientName,
    issueDate,
    dueDate,
    overdueDays,
    total,
    unpaidBalance,
  };
}

function buildDetailBlock(
  doc: Record<string, unknown>,
  defaultCurrency: string,
  locale: McpAppLocale,
  asOfDate: string,
  paymentLink: UpstreamInvoicePaymentLinkResponse | null,
): InvoiceReviewDetail {
  const id = typeof doc.id === "string" ? doc.id : "unknown";
  const documentNumber = typeof doc.documentNumber === "string" && doc.documentNumber.trim() ? doc.documentNumber.trim() : null;
  const clientName = truncateBoundedText(doc.clientName, 120) || (locale === "es" ? "(Sin cliente)" : "(Unnamed client)");
  const status = typeof doc.status === "string" ? doc.status : "unknown";
  const issueDate = typeof doc.issueDate === "string" ? doc.issueDate.slice(0, 10) : null;
  const dueDate = typeof doc.dueDate === "string" ? doc.dueDate.slice(0, 10) : null;
  const overdueDays = status === "paid" || status === "cancelled" || status === "draft" ? 0 : daysOverdueFrom(dueDate, asOfDate);

  const total = resolveTriStateDocumentTotal(docForTotalResolution(doc), defaultCurrency);
  const unpaidBalance = computeInvoiceUnpaidBalance(doc, total, paymentLink);
  const currency = total.currency ?? defaultCurrency;
  const authoritative = computeAuthoritativeDocumentBreakdown(doc, {
    defaultCurrency: currency,
    isPartialProjection: false,
  });

  const subtotal = parseTriStateScalar(
    doc.subtotal ?? authoritative.subtotal,
    currency,
    doc.subtotal !== undefined ? "subtotal" : "derived_subtotal",
    { missingWhenAbsent: true },
  );
  const taxAmount = parseTriStateScalar(
    doc.taxAmount ?? authoritative.indirectTaxAmount,
    currency,
    doc.taxAmount !== undefined ? "taxAmount" : "derived_indirectTax",
    { missingWhenAbsent: true },
  );
  const irpfAmount: TriStateAmount =
    authoritative.withholdingStatus === "applied" && authoritative.irpfAmount !== null
      ? {
          kind: "value",
          amount: authoritative.irpfAmount,
          currency,
          provenance: doc.irpfAmount !== undefined ? "stored_field" : "derived_from_items",
          sourceField: doc.irpfAmount !== undefined ? "irpfAmount" : "irpfRate",
          semantics: "withheld_irpf",
        }
      : authoritative.withholdingStatus === "none"
        ? {
            kind: "value",
            amount: 0,
            currency,
            provenance: "stored_field",
            sourceField: "irpfRate=0",
            semantics: "no_withholding",
          }
        : {
            kind: "unavailable",
            amount: null,
            currency,
            provenance: "unavailable",
            sourceField: "irpfRate",
            reason: "withholding_unknown_from_partial_fields",
          };

  const rawItems = Array.isArray(doc.items) ? doc.items.slice(0, 20) : [];
  const items = rawItems.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const qty = finiteNumberOrNull(item.quantity);
    const price = finiteNumberOrNull(item.unitPrice);
    return {
      description: truncateBoundedText(item.description, 140) || "-",
      quantity: qty !== null ? String(qty) : (locale === "es" ? "Sin dato" : "Missing"),
      unitPrice: price !== null ? formatCurrencyScalar(price, currency, locale) : (locale === "es" ? "Sin dato" : "Missing"),
    };
  });

  const fields = [
    { label: locale === "es" ? "Cliente" : "Client", value: clientName },
    { label: locale === "es" ? "Estado" : "Status", value: status },
    { label: locale === "es" ? "Emisión" : "Issue date", value: issueDate ?? (locale === "es" ? "Sin dato" : "Missing") },
    {
      label: locale === "es" ? "Vencimiento" : "Due date",
      value: dueDate
        ? overdueDays && overdueDays > 0
          ? `${dueDate} (${overdueDays}d vencida)`
          : dueDate
        : (locale === "es" ? "Sin dato" : "Missing"),
    },
    { label: locale === "es" ? "Base" : "Subtotal", value: formatMoneyTriState(subtotal, locale) },
    { label: locale === "es" ? "IVA / IGIC" : "Tax", value: formatMoneyTriState(taxAmount, locale) },
    {
      label: "IRPF",
      value: irpfAmount.kind === "value" && authoritative.irpfRate !== null && authoritative.irpfRate > 0
        ? `-${formatMoneyTriState(irpfAmount, locale)} (${authoritative.irpfRate}%)`
        : formatMoneyTriState(irpfAmount, locale),
    },
    { label: locale === "es" ? "Total" : "Total", value: formatMoneyTriState(total, locale) },
    {
      label: locale === "es" ? "Saldo pendiente" : "Unpaid balance",
      value: `${formatMoneyTriState(unpaidBalance, locale)} (${unpaidBalance.sourceField})`,
    },
    ...(doc.notes ? [{ label: locale === "es" ? "Notas" : "Notes", value: truncateBoundedText(doc.notes, 200) }] : []),
  ];

  return {
    id,
    heading: documentNumber ? `${documentNumber} · ${clientName}` : `${id} · ${clientName}`,
    subheading: locale === "es"
      ? `Detalle factura · procedencia=${unpaidBalance.provenance}`
      : `Invoice detail · provenance=${unpaidBalance.provenance}`,
    fields,
    items,
    total,
    unpaidBalance,
    paymentState: paymentLink?.paymentState ?? null,
    authoritySource: paymentLink?.authoritySource ?? null,
  };
}

/**
 * Execute read-only Frihet calls and assemble the bounded `invoice-review` view model.
 */
export async function buildInvoiceReview(
  client: IFrihetClient,
  input: InvoiceReviewInput = {},
): Promise<InvoiceReviewViewModel> {
  const locale: McpAppLocale = input.locale === "en" ? "en" : "es";
  const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 10)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const staleAfterSeconds = Math.max(1, Math.trunc(input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS));
  const fetchedAt = input.nowIso ?? new Date().toISOString();
  const asOfDate = fetchedAt.slice(0, 10);
  const demo = isDemoClientInstance(client);
  const source: "demo_fixture" | "live_api" = demo ? "demo_fixture" : "live_api";

  const query: Record<string, unknown> = {
    ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
    ...(input.status ? { status: input.status } : {}),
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
    // 401/403 on context immediately closes in expired/denied state; otherwise let invoice read attempt or fail cleanly.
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

  let detail: InvoiceReviewDetail | null = null;
  let rows: InvoiceReviewRow[] = [];
  let total = 0;

  try {
    if (input.invoiceId) {
      const inv = await client.getInvoice(input.invoiceId);
      toolsUsed.push("get_invoice");
      let paymentLink: UpstreamInvoicePaymentLinkResponse | null = null;
      try {
        paymentLink = await client.getInvoicePaymentLink(input.invoiceId);
        toolsUsed.push("get_invoice_payment_link");
      } catch {
        // Payment link endpoint may reject drafts or unconfigured Stripe portals; preserve invoice detail honestly.
      }
      detail = buildDetailBlock(inv, workspaceCurrency, locale, asOfDate, paymentLink);
      rows = [projectInvoiceRow(inv, workspaceCurrency, locale, asOfDate)];
      total = 1;
    } else {
      const listed = await client.listInvoices({
        limit,
        offset,
        status: input.status,
        from: input.from,
        to: input.to,
      });
      toolsUsed.push("list_invoices");
      const rawData = Array.isArray(listed.data) ? listed.data : [];
      total = typeof listed.total === "number" && Number.isFinite(listed.total) ? listed.total : rawData.length;
      rows = rawData.map((doc) => projectInvoiceRow(doc, workspaceCurrency, locale, asOfDate));
    }
  } catch (err) {
    const classified = classifyMcpAppClientError(err, locale);
    return emptyOrErrorEnvelope({
      locale,
      state: classified.state,
      error: classified.error,
      source,
      toolsUsed: [...toolsUsed, input.invoiceId ? "get_invoice" : "list_invoices"],
      fetchedAt,
      staleAfterSeconds,
      workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
      limit,
      offset,
      query,
    });
  }

  const state: McpAppStateKind = rows.length === 0 && !detail ? "empty" : "ready";
  const totalsByCurrency = accumulateCurrencyBuckets(rows.map((r) => ({ triState: r.total })));
  const unpaidByCurrency = accumulateCurrencyBuckets(rows.map((r) => ({ triState: r.unpaidBalance })));

  const formatBucketLine = (buckets: ReturnType<typeof accumulateCurrencyBuckets>) => {
    const entries = Object.values(buckets);
    if (entries.length === 0) return locale === "es" ? "Sin importes disponibles" : "No amounts available";
    return entries.map((b) => formatCurrencyScalar(b.amount, b.currency, locale)).join(" · ");
  };

  const overdueCount = rows.filter((r) => (r.overdueDays ?? 0) > 0).length;
  const coverageComplete = input.invoiceId ? true : offset + rows.length >= total;

  const cards: InvoiceReviewSummaryCard[] = [
    {
      label: locale === "es" ? "Facturas mostradas" : "Invoices shown",
      value: `${rows.length} / ${total}`,
      note: coverageComplete
        ? (locale === "es" ? "Cobertura completa" : "Full coverage")
        : (locale === "es" ? "Página parcial (usar paginación)" : "Partial page (use pagination)"),
    },
    {
      label: locale === "es" ? "Importe total" : "Total amount",
      value: formatBucketLine(totalsByCurrency),
      note: locale === "es" ? "Divisas separadas sin conversión" : "Separate currencies, unconverted",
    },
    {
      label: locale === "es" ? "Saldo pendiente" : "Unpaid balance",
      value: formatBucketLine(unpaidByCurrency),
      note: detail?.authoritySource
        ? detail.authoritySource
        : (locale === "es" ? "Nominal sin cobros parciales en lista" : "Nominal unpaid in list view"),
    },
    {
      label: locale === "es" ? "Vencidas" : "Overdue",
      value: String(overdueCount),
      note: `as of ${asOfDate}`,
    },
  ];

  const note = locale === "es"
    ? "En listado, el saldo pendiente de facturas sent/overdue refleja el nominal salvo consultar el detalle con enlace de cobro; borradores no son deuda exigible."
    : "In list view, sent/overdue balances show nominal invoice totals unless inspected in detail with payment authority; drafts carry no receivable balance.";

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "invoice-review",
    state,
    locale,
    title: locale === "es" ? "Revisión de facturas" : "Invoice Review",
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
      hasMore: !input.invoiceId && offset + rows.length < total,
    },
    ...(Object.keys(query).length > 0 ? { query } : {}),
    data: {
      cards,
      columns: columnsForLocale(locale),
      rows,
      detail,
      totalsByCurrency,
      unpaidByCurrency,
      note,
    },
  };
}

function emptyOrErrorEnvelope(params: {
  locale: McpAppLocale;
  state: "expired" | "denied" | "error";
  error: McpAppEnvelopeBase<"invoice-review", InvoiceReviewPayload>["error"];
  source: "demo_fixture" | "live_api";
  toolsUsed: string[];
  fetchedAt: string;
  staleAfterSeconds: number;
  workspace: McpAppEnvelopeBase<"invoice-review", InvoiceReviewPayload>["workspace"];
  limit: number;
  offset: number;
  query?: Record<string, unknown>;
}): InvoiceReviewViewModel {
  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "invoice-review",
    state: params.state,
    locale: params.locale,
    title: params.locale === "es" ? "Revisión de facturas" : "Invoice Review",
    subtitle: params.workspace.name ?? params.workspace.currency,
    provenance: {
      source: params.source,
      tools: params.toolsUsed,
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
      unpaidByCurrency: {},
      note: params.error?.remediation ?? "",
    },
  };
}

/**
 * Format compact plain-text fallback equivalent to the visual table for non-UI clients.
 */
export function formatInvoiceReviewText(model: InvoiceReviewViewModel): string {
  const lines: string[] = [
    `${model.title} — ${model.subtitle} [${model.provenance.source}]`,
  ];

  if (model.error) {
    lines.push(`Estado: ${model.state} — ${model.error.message}`, `Siguiente paso: ${model.error.remediation}`);
    return lines.join("\n");
  }

  if (model.state === "empty") {
    lines.push(model.locale === "es" ? "Sin facturas para los filtros actuales." : "No invoices match the current filter.");
    return lines.join("\n");
  }

  for (const card of model.data.cards) {
    lines.push(`- ${card.label}: ${card.value}${card.note ? ` (${card.note})` : ""}`);
  }

  if (model.data.detail) {
    const d = model.data.detail;
    lines.push("", d.heading);
    for (const f of d.fields) lines.push(`  • ${f.label}: ${f.value}`);
    if (d.items.length > 0) {
      lines.push(model.locale === "es" ? "  Conceptos:" : "  Line items:");
      for (const it of d.items) lines.push(`    - ${it.description} (${it.quantity} × ${it.unitPrice})`);
    }
  } else {
    lines.push("");
    for (const row of model.data.rows) {
      lines.push(
        `• ${row.cells.number} | ${row.cells.client} | ${row.status} | `
        + `vence=${row.cells.due} | total=${row.cells.total} | saldo=${row.cells.balance}`,
      );
    }
  }

  lines.push("", `${model.data.note}`, `Provenance: ${model.provenance.tools.join(", ")} @ ${model.provenance.fetchedAt}`);
  return lines.join("\n");
}
