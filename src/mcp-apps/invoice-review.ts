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
  normalizeMcpAppLocale,
  parseTriStateScalar,
  resolveTriStateDocumentTotal,
  trLocale,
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
  return trLocale(locale, {
    es: [
      { key: "number", label: "Factura" },
      { key: "client", label: "Cliente" },
      { key: "status", label: "Estado", badge: true },
      { key: "due", label: "Vencimiento" },
      { key: "total", label: "Total", numeric: true },
      { key: "balance", label: "Saldo pendiente", numeric: true },
    ],
    en: [
      { key: "number", label: "Invoice" },
      { key: "client", label: "Client" },
      { key: "status", label: "Status", badge: true },
      { key: "due", label: "Due date" },
      { key: "total", label: "Total", numeric: true },
      { key: "balance", label: "Balance", numeric: true },
    ],
    sv: [
      { key: "number", label: "Faktura" },
      { key: "client", label: "Kund" },
      { key: "status", label: "Status", badge: true },
      { key: "due", label: "Förfallodag" },
      { key: "total", label: "Totalt", numeric: true },
      { key: "balance", label: "Kvar att betala", numeric: true },
    ],
  });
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
  const clientName = truncateBoundedText(doc.clientName, 80) || trLocale(locale, {
    es: "(Sin cliente)",
    en: "(Unnamed client)",
    sv: "(Namnlös kund)",
  });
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
    : trLocale(locale, { es: "Sin fecha", en: "No due date", sv: "Utan förfallodag" });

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
  const clientName = truncateBoundedText(doc.clientName, 120) || trLocale(locale, {
    es: "(Sin cliente)",
    en: "(Unnamed client)",
    sv: "(Namnlös kund)",
  });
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

  const missingText = trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" });
  const rawItems = Array.isArray(doc.items) ? doc.items.slice(0, 20) : [];
  const items = rawItems.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const qty = finiteNumberOrNull(item.quantity);
    const price = finiteNumberOrNull(item.unitPrice);
    return {
      description: truncateBoundedText(item.description, 140) || "-",
      quantity: qty !== null ? String(qty) : missingText,
      unitPrice: price !== null ? formatCurrencyScalar(price, currency, locale) : missingText,
    };
  });

  const overdueSuffix = locale === "es" ? "d vencida" : locale === "sv" ? "d förfallen" : "d overdue";
  const fields = [
    { label: trLocale(locale, { es: "Cliente", en: "Client", sv: "Kund" }), value: clientName },
    { label: trLocale(locale, { es: "Estado", en: "Status", sv: "Status" }), value: status },
    { label: trLocale(locale, { es: "Emisión", en: "Issue date", sv: "Utfärdad" }), value: issueDate ?? missingText },
    {
      label: trLocale(locale, { es: "Vencimiento", en: "Due date", sv: "Förfallodag" }),
      value: dueDate
        ? overdueDays && overdueDays > 0
          ? `${dueDate} (${overdueDays}${overdueSuffix})`
          : dueDate
        : missingText,
    },
    { label: trLocale(locale, { es: "Base", en: "Subtotal", sv: "Nettobelopp" }), value: formatMoneyTriState(subtotal, locale) },
    { label: trLocale(locale, { es: "IVA / IGIC", en: "Tax", sv: "Moms / skatt" }), value: formatMoneyTriState(taxAmount, locale) },
    {
      label: trLocale(locale, { es: "IRPF", en: "IRPF", sv: "Källskatt / IRPF" }),
      value: irpfAmount.kind === "value" && authoritative.irpfRate !== null && authoritative.irpfRate > 0
        ? `-${formatMoneyTriState(irpfAmount, locale)} (${authoritative.irpfRate}%)`
        : formatMoneyTriState(irpfAmount, locale),
    },
    { label: trLocale(locale, { es: "Total", en: "Total", sv: "Totalt" }), value: formatMoneyTriState(total, locale) },
    {
      label: trLocale(locale, { es: "Saldo pendiente", en: "Unpaid balance", sv: "Kvar att betala" }),
      value: `${formatMoneyTriState(unpaidBalance, locale)} (${unpaidBalance.sourceField})`,
    },
    ...(doc.notes ? [{ label: trLocale(locale, { es: "Notas", en: "Notes", sv: "Anteckningar" }), value: truncateBoundedText(doc.notes, 200) }] : []),
  ];

  return {
    id,
    heading: documentNumber ? `${documentNumber} · ${clientName}` : `${id} · ${clientName}`,
    subheading: trLocale(locale, {
      es: `Detalle factura · procedencia=${unpaidBalance.provenance}`,
      en: `Invoice detail · provenance=${unpaidBalance.provenance}`,
      sv: `Fakturadetaljer · källa=${unpaidBalance.provenance}`,
    }),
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
  const locale: McpAppLocale = normalizeMcpAppLocale(input.locale);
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
    if (entries.length === 0) return trLocale(locale, { es: "Sin importes disponibles", en: "No amounts available", sv: "Inga belopp tillgängliga" });
    return entries.map((b) => formatCurrencyScalar(b.amount, b.currency, locale)).join(" · ");
  };

  const overdueCount = rows.filter((r) => (r.overdueDays ?? 0) > 0).length;
  const coverageComplete = input.invoiceId ? true : offset + rows.length >= total;

  const cards: InvoiceReviewSummaryCard[] = [
    {
      label: trLocale(locale, { es: "Facturas mostradas", en: "Invoices shown", sv: "Visade fakturor" }),
      value: `${rows.length} / ${total}`,
      note: coverageComplete
        ? trLocale(locale, { es: "Cobertura completa", en: "Full coverage", sv: "Fullständig täckning" })
        : trLocale(locale, { es: "Página parcial (usar paginación)", en: "Partial page (use pagination)", sv: "Delvy (använd sidvisning)" }),
    },
    {
      label: trLocale(locale, { es: "Importe total", en: "Total amount", sv: "Totalt belopp" }),
      value: formatBucketLine(totalsByCurrency),
      note: trLocale(locale, { es: "Divisas separadas sin conversión", en: "Separate currencies, unconverted", sv: "Valutor åtskilda utan omräkning" }),
    },
    {
      label: trLocale(locale, { es: "Saldo pendiente", en: "Unpaid balance", sv: "Kvar att betala" }),
      value: formatBucketLine(unpaidByCurrency),
      note: detail?.authoritySource
        ? detail.authoritySource
        : trLocale(locale, { es: "Nominal sin cobros parciales en lista", en: "Nominal unpaid in list view", sv: "Nominellt obetalt i listvy" }),
    },
    {
      label: trLocale(locale, { es: "Vencidas", en: "Overdue", sv: "Förfallna" }),
      value: String(overdueCount),
      note: trLocale(locale, { es: `a ${asOfDate}`, en: `as of ${asOfDate}`, sv: `per ${asOfDate}` }),
    },
  ];

  const note = trLocale(locale, {
    es: "En listado, el saldo pendiente de facturas sent/overdue refleja el nominal salvo consultar el detalle con enlace de cobro; borradores no son deuda exigible.",
    en: "In list view, sent/overdue balances show nominal invoice totals unless inspected in detail with payment authority; drafts carry no receivable balance.",
    sv: "I listvyn visar skickade och förfallna fakturor nominellt saldo om inte detaljvyn med betallänk öppnas; utkast utgör ingen fordran.",
  });

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "invoice-review",
    state,
    locale,
    title: trLocale(locale, { es: "Revisión de facturas", en: "Invoice Review", sv: "Fakturagranskning" }),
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
    title: trLocale(params.locale, { es: "Revisión de facturas", en: "Invoice Review", sv: "Fakturagranskning" }),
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

/**
 * Format compact scannable Markdown fallback equivalent to the visual table for non-UI clients (< 4 KB).
 */
export function formatInvoiceReviewText(model: InvoiceReviewViewModel): string {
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
        es: "_Sin facturas para los filtros actuales._",
        en: "_No invoices match the current filter._",
        sv: "_Inga fakturor matchar aktuellt filter._",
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
    if (d.items.length > 0) {
      bodyLines.push(`**${trLocale(model.locale, { es: "Conceptos", en: "Line items", sv: "Rader" })}:**`);
      for (const it of d.items) bodyLines.push(`- ${it.description} (${it.quantity} × ${it.unitPrice})`);
    }
  } else {
    bodyLines.push(`### ${trLocale(model.locale, { es: "Facturas", en: "Invoices", sv: "Fakturor" })} (${model.pagination.returned}/${model.pagination.total})`);
    const dueLbl = trLocale(model.locale, { es: "vence", en: "due", sv: "förfaller" });
    const balLbl = trLocale(model.locale, { es: "saldo", en: "balance", sv: "saldo" });
    for (const row of model.data.rows) {
      bodyLines.push(
        `- **${row.cells.number}** · ${row.cells.client} | ${row.status} | `
        + `${dueLbl}=${row.cells.due} | total=${row.cells.total} | ${balLbl}=${row.cells.balance}`,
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
