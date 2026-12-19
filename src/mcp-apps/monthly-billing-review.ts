/**
 * `monthly-billing-review` MCP App data builder and text fallback formatter.
 *
 * Read-only Monthly Billing Preparation Center unifying up to 5 real ERP sources:
 * 1) Habitual clients from lookback issued invoices (`alreadyBilledInTargetMonth`, `taxConsistency`)
 * 2) Active recurring invoice templates (`listRecurringInvoices`)
 * 3) Billable project hours (`listTimeEntries` + `getTimeSummary`, never inventing rates)
 * 4) Unbilled billable expenses (`listExpenses` where `shouldBeInvoiced && !billedInvoiceId`)
 * 5) Accepted unconverted quotes (`listQuotes` where `status=accepted && !convertedInvoiceId`)
 * plus invoice series (`listSeries`) and fiscal period status (`getCurrentPeriod`).
 *
 * Executes zero writes (`mutationsExecuted: 0`).
 */

import type { IFrihetClient } from "../client-interface.js";
import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import { getCachedBusinessContext } from "./cached-context.js";
import {
  accumulateCurrencyBuckets,
  classifyMcpAppClientError,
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

export const MONTHLY_BILLING_REVIEW_RESOURCE_URI = "ui://frihet/monthly-billing-review.html" as const;

const CALENDAR_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/u;

export interface MonthlyBillingReviewInput {
  readonly targetMonth?: string;
  readonly lookbackMonths?: number;
  readonly clientId?: string;
  readonly itemId?: string;
  readonly limit?: number;
  readonly locale?: McpAppLocale;
  readonly staleAfterSeconds?: number;
  readonly nowIso?: string;
}

export type MonthlyBillingSourceKind =
  | "habitual_client"
  | "recurring_template"
  | "billable_hours"
  | "billable_expense"
  | "accepted_quote";

export type MonthlyBillingReadiness =
  | "ready_to_draft"
  | "already_billed"
  | "requires_user_choice"
  | "requires_user_rate";

export interface MonthlyBillingReviewRow {
  readonly id: string;
  readonly detailArgs: { readonly itemId: string };
  readonly cells: Record<string, string>;
  readonly status: string;
  readonly sourceKind: MonthlyBillingSourceKind;
  readonly clientId: string | null;
  readonly clientName: string;
  readonly readiness: MonthlyBillingReadiness;
  readonly alreadyBilledInTargetMonth: boolean;
  readonly taxConsistency: "consistent" | "varies_requires_user_choice";
  readonly rateStatus?: "stored_rate" | "requires_user_rate";
  readonly amount: TriStateAmount;
  readonly recommendedIdempotencyKey: string;
  readonly appUrl: string | null;
}

export interface MonthlyBillingReviewDetail {
  readonly id: string;
  readonly heading: string;
  readonly subheading: string;
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly itemColumns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly items: ReadonlyArray<Record<string, string>>;
  readonly appUrl: string | null;
  readonly recommendedIdempotencyKey: string;
  readonly mutationsExecuted: 0;
}

export interface MonthlyBillingSeriesOption {
  readonly id: string;
  readonly name: string;
  readonly prefix: string | null;
  readonly pattern: string | null;
  readonly purpose: string | null;
}

export interface MonthlyBillingPeriodStatus {
  readonly fiscalYear: string | null;
  readonly status: string;
  readonly dateRangeFrom: string | null;
  readonly dateRangeTo: string | null;
}

export interface MonthlyBillingReviewPayload {
  readonly cards: ReadonlyArray<{ readonly label: string; readonly value: string; readonly note?: string }>;
  readonly columns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly rows: readonly MonthlyBillingReviewRow[];
  readonly detail: MonthlyBillingReviewDetail | null;
  readonly totalsByCurrency: ReturnType<typeof accumulateCurrencyBuckets>;
  readonly seriesOptions: readonly MonthlyBillingSeriesOption[];
  readonly periodStatus: MonthlyBillingPeriodStatus | null;
  readonly appUrl: string | null;
  readonly mutationsExecuted: 0;
  readonly note: string;
}

export type MonthlyBillingReviewViewModel = McpAppEnvelopeBase<
  "monthly-billing-review",
  MonthlyBillingReviewPayload
>;

interface InternalCandidate {
  readonly row: MonthlyBillingReviewRow;
  readonly detailHeading: string;
  readonly detailSubheading: string;
  readonly extraFields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly itemColumns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly items: ReadonlyArray<Record<string, string>>;
}

function addMonths(year: number, month1: number, delta: number): { year: number; month: number } {
  const idx = year * 12 + (month1 - 1) + delta;
  return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

function monthStartIso(year: number, month1: number): string {
  return `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-01`;
}

function monthLastDayIso(year: number, month1: number): string {
  const d = new Date(Date.UTC(year, month1, 0));
  return d.toISOString().slice(0, 10);
}

function safeSlug(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return (cleaned || "item").slice(0, 32);
}

function buildAppUrl(segment: string, id?: string | null): string {
  if (id && id.trim()) {
    return `https://app.frihet.io/${segment}/${encodeURIComponent(id.trim())}`;
  }
  return `https://app.frihet.io/${segment}`;
}

function columnsForLocale(locale: McpAppLocale) {
  return trLocale(locale, {
    es: [
      { key: "source", label: "Origen" },
      { key: "client", label: "Cliente / Proyecto" },
      { key: "readiness", label: "Estado", badge: true },
      { key: "tax", label: "Fiscal / Tarifa" },
      { key: "amount", label: "Importe", numeric: true },
    ],
    en: [
      { key: "source", label: "Source" },
      { key: "client", label: "Client / Project" },
      { key: "readiness", label: "Readiness", badge: true },
      { key: "tax", label: "Tax / Rate" },
      { key: "amount", label: "Amount", numeric: true },
    ],
    sv: [
      { key: "source", label: "Källa" },
      { key: "client", label: "Kund / Projekt" },
      { key: "readiness", label: "Status", badge: true },
      { key: "tax", label: "Skatt / Pris" },
      { key: "amount", label: "Belopp", numeric: true },
    ],
  });
}

function sourceLabel(kind: MonthlyBillingSourceKind, locale: McpAppLocale): string {
  switch (kind) {
    case "habitual_client":
      return trLocale(locale, { es: "Habitual", en: "Habitual", sv: "Återkommande kund" });
    case "recurring_template":
      return trLocale(locale, { es: "Recurrente", en: "Recurring", sv: "Återkommande mall" });
    case "billable_hours":
      return trLocale(locale, { es: "Horas", en: "Hours", sv: "Timmar" });
    case "billable_expense":
      return trLocale(locale, { es: "Gasto refact.", en: "Billable exp.", sv: "Fakt. utgift" });
    case "accepted_quote":
      return trLocale(locale, { es: "Presupuesto", en: "Accepted quote", sv: "Godkänd offert" });
  }
}

function readinessLabel(readiness: MonthlyBillingReadiness, locale: McpAppLocale): string {
  switch (readiness) {
    case "ready_to_draft":
      return trLocale(locale, { es: "listo", en: "ready", sv: "redo" });
    case "already_billed":
      return trLocale(locale, { es: "ya facturado", en: "already billed", sv: "redan fakturerad" });
    case "requires_user_choice":
      return trLocale(locale, { es: "elegir impuesto", en: "choose tax", sv: "välj skatt" });
    case "requires_user_rate":
      return trLocale(locale, { es: "falta tarifa", en: "needs rate", sv: "saknar timpris" });
  }
}

function normalizeClientKey(clientId: string | null, clientName: string): string {
  if (clientId) return `id:${clientId}`;
  return `name:${clientName.trim().toLowerCase() || "unknown"}`;
}

function nonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function formatLineItemsForDetail(
  rawItems: unknown,
  currency: string,
  locale: McpAppLocale,
): Array<Record<string, string>> {
  if (!Array.isArray(rawItems)) return [];
  const missingText = trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" });
  return rawItems.slice(0, 20).map((entry) => {
    const it = (entry ?? {}) as Record<string, unknown>;
    const qty = finiteNumberOrNull(it.quantity);
    const price = finiteNumberOrNull(it.unitPrice);
    return {
      description: truncateBoundedText(it.description ?? it.name, 120) || "-",
      quantity: qty !== null ? String(qty) : missingText,
      unitPrice: price !== null ? formatCurrencyScalar(price, currency, locale) : missingText,
    };
  });
}

function defaultLineItemColumns(locale: McpAppLocale) {
  return [
    { key: "description", label: trLocale(locale, { es: "Concepto", en: "Description", sv: "Beskrivning" }) },
    { key: "quantity", label: trLocale(locale, { es: "Cant.", en: "Qty", sv: "Antal" }), numeric: true },
    { key: "unitPrice", label: trLocale(locale, { es: "Precio", en: "Unit price", sv: "À-pris" }), numeric: true },
  ];
}

/**
 * Execute read-only Frihet calls across up to 5 billing sources plus series/period
 * state to assemble the `monthly-billing-review` view model.
 */
export async function buildMonthlyBillingReview(
  client: IFrihetClient,
  input: MonthlyBillingReviewInput = {},
): Promise<MonthlyBillingReviewViewModel> {
  const locale: McpAppLocale = normalizeMcpAppLocale(input.locale);
  const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 15)));
  const lookbackMonths = Math.min(3, Math.max(1, Math.trunc(input.lookbackMonths ?? 1)));
  const staleAfterSeconds = Math.max(1, Math.trunc(input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS));
  const fetchedAt = input.nowIso ?? new Date().toISOString();
  const demo = isDemoClientInstance(client);
  const source: "demo_fixture" | "live_api" = demo ? "demo_fixture" : "live_api";

  const candidateMonth = nonEmptyString(input.targetMonth) ?? fetchedAt.slice(0, 7);
  const monthMatch = CALENDAR_MONTH_RE.exec(candidateMonth);
  const targetMonth = monthMatch ? candidateMonth : fetchedAt.slice(0, 7);
  const parsedMonth = CALENDAR_MONTH_RE.exec(targetMonth);
  const targetYear = parsedMonth ? Number(parsedMonth[1]) : Number(fetchedAt.slice(0, 4)) || 2026;
  const targetMon = parsedMonth ? Number(parsedMonth[2]) : Number(fetchedAt.slice(5, 7)) || 1;

  const startAnchor = addMonths(targetYear, targetMon, -lookbackMonths);
  const lookbackFrom = monthStartIso(startAnchor.year, startAnchor.month);
  const targetFrom = monthStartIso(targetYear, targetMon);
  const targetTo = monthLastDayIso(targetYear, targetMon);

  const query: Record<string, unknown> = {
    targetMonth,
    lookbackMonths,
    ...(input.clientId ? { clientId: input.clientId } : {}),
    ...(input.itemId ? { itemId: input.itemId } : {}),
  };

  let workspaceCurrency = "EUR";
  let workspaceName: string | null = null;
  let workspaceZone: string | null = null;
  const toolsUsed: string[] = [];

  try {
    const ctx = await getCachedBusinessContext(client);
    toolsUsed.push("get_business_context");
    const business = ((ctx.business ?? ctx.company) ?? {}) as Record<string, unknown>;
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
        query,
      });
    }
  }

  // 1. Core read: lookback + target month invoices (paginated up to 2 pages)
  const fetchedInvoices: Array<Record<string, unknown>> = [];
  let invoicesTruncated = false;
  try {
    for (let page = 0; page < 2; page++) {
      const res = await client.listInvoices({
        from: lookbackFrom,
        to: targetTo,
        limit: 100,
        offset: page * 100,
        ...(input.clientId ? { clientId: input.clientId } : {}),
      });
      if (page === 0) toolsUsed.push("list_invoices");
      const pageRows = Array.isArray(res?.data) ? res.data : [];
      const totalInRange = typeof res?.total === "number" ? res.total : pageRows.length;
      fetchedInvoices.push(...pageRows);
      if (pageRows.length < 100 || fetchedInvoices.length >= totalInRange) break;
      if (page === 1) invoicesTruncated = true;
    }
  } catch (err) {
    const classified = classifyMcpAppClientError(err, locale);
    return emptyOrErrorEnvelope({
      locale,
      state: classified.state,
      error: classified.error,
      source,
      toolsUsed: [...toolsUsed, "list_invoices"],
      fetchedAt,
      staleAfterSeconds,
      workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
      limit,
      query,
    });
  }

  const targetPrefix = `${targetMonth}-`;
  const alreadyInTarget = new Map<string, Array<{ id: string; invoiceNumber: string | null; status: string }>>();
  const lookbackByClient = new Map<string, Array<Record<string, unknown>>>();

  for (const inv of fetchedInvoices) {
    const status = typeof inv.status === "string" ? inv.status : "unknown";
    if (status === "cancelled") continue;
    const issueDate = typeof inv.issueDate === "string" ? inv.issueDate : "";
    const cid = nonEmptyString(inv.clientId);
    const cname = nonEmptyString(inv.clientName) ?? "unknown";
    const key = normalizeClientKey(cid, cname);

    if (issueDate.startsWith(targetPrefix)) {
      const arr = alreadyInTarget.get(key) ?? [];
      arr.push({
        id: nonEmptyString(inv.id) ?? "unknown",
        invoiceNumber: nonEmptyString(inv.invoiceNumber) ?? nonEmptyString(inv.documentNumber),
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

  // Optional best-effort parallel reads for the remaining 4 sources + series + period
  let partialCoverage = invoicesTruncated;
  const [
    recurringRows,
    timeEntries,
    timeSummary,
    expenseRows,
    quoteRows,
    seriesOptions,
    periodStatus,
  ] = await Promise.all([
    typeof client.listRecurringInvoices === "function"
      ? client
          .listRecurringInvoices({ status: "active", limit: 25 })
          .then((res) => {
            toolsUsed.push("list_recurring_invoices");
            return Array.isArray(res?.data) ? res.data : [];
          })
          .catch(() => {
            partialCoverage = true;
            return [] as Array<Record<string, unknown>>;
          })
      : Promise.resolve([] as Array<Record<string, unknown>>),
    typeof client.listTimeEntries === "function"
      ? client
          .listTimeEntries({ from: targetFrom, to: targetTo, billable: true, limit: 50 })
          .then((res) => {
            toolsUsed.push("list_time_entries");
            return Array.isArray(res?.data) ? res.data : [];
          })
          .catch(() => {
            partialCoverage = true;
            return [] as Array<Record<string, unknown>>;
          })
      : Promise.resolve([] as Array<Record<string, unknown>>),
    typeof client.getTimeSummary === "function"
      ? client
          .getTimeSummary({ from: targetFrom, to: targetTo, groupBy: "project" })
          .then((res) => {
            toolsUsed.push("get_time_summary");
            return res && typeof res === "object" ? res : null;
          })
          .catch(() => {
            partialCoverage = true;
            return null;
          })
      : Promise.resolve(null as Record<string, unknown> | null),
    typeof client.listExpenses === "function"
      ? client
          .listExpenses({ from: targetFrom, to: targetTo, limit: 50 })
          .then((res) => {
            toolsUsed.push("list_expenses");
            return Array.isArray(res?.data) ? res.data : [];
          })
          .catch(() => {
            partialCoverage = true;
            return [] as Array<Record<string, unknown>>;
          })
      : Promise.resolve([] as Array<Record<string, unknown>>),
    typeof client.listQuotes === "function"
      ? client
          .listQuotes({ status: "accepted", limit: 25 })
          .then((res) => {
            toolsUsed.push("list_quotes");
            return Array.isArray(res?.data) ? res.data : [];
          })
          .catch(() => {
            partialCoverage = true;
            return [] as Array<Record<string, unknown>>;
          })
      : Promise.resolve([] as Array<Record<string, unknown>>),
    typeof client.listSeries === "function"
      ? client
          .listSeries()
          .then((res) => {
            toolsUsed.push("list_series");
            if (!Array.isArray(res?.data)) return [] as MonthlyBillingSeriesOption[];
            return res.data.slice(0, 10).map((s) => ({
              id: nonEmptyString(s.id) ?? "default",
              name: truncateBoundedText(s.name ?? s.id, 60) || "default",
              prefix: nonEmptyString(s.prefix),
              pattern: nonEmptyString(s.pattern),
              purpose: nonEmptyString(s.purpose),
            }));
          })
          .catch(() => {
            partialCoverage = true;
            return [] as MonthlyBillingSeriesOption[];
          })
      : Promise.resolve([] as MonthlyBillingSeriesOption[]),
    typeof client.getCurrentPeriod === "function"
      ? client
          .getCurrentPeriod()
          .then((res): MonthlyBillingPeriodStatus | null => {
            toolsUsed.push("period_close_status");
            if (res && typeof res === "object" && typeof res.status === "string") {
              const dr = (res.dateRange ?? {}) as Record<string, unknown>;
              return {
                fiscalYear: nonEmptyString(res.fiscalYear),
                status: res.status,
                dateRangeFrom: nonEmptyString(dr.from),
                dateRangeTo: nonEmptyString(dr.to),
              };
            }
            return null;
          })
          .catch(() => null)
      : Promise.resolve(null as MonthlyBillingPeriodStatus | null),
  ]);

  const candidates: InternalCandidate[] = [];

  // Source (a): Habitual clients
  const sortedHabitual = [...lookbackByClient.entries()].slice(0, 25);
  let detailFetchCount = 0;
  for (const [key, docs] of sortedHabitual) {
    docs.sort((a, b) => String(b.issueDate ?? "").localeCompare(String(a.issueDate ?? "")));
    let latest = docs[0]!;
    if (!Array.isArray(latest.items) && typeof latest.id === "string" && detailFetchCount < 10 && typeof client.getInvoice === "function") {
      detailFetchCount++;
      try {
        latest = await client.getInvoice(latest.id);
      } catch {
        // Keep list summary when getInvoice fails
      }
    }

    const distinctTaxRates = new Set(
      docs
        .map((d) => finiteNumberOrNull(d.taxRate))
        .filter((r): r is number => r !== null),
    );
    const distinctIrpf = new Set(
      docs
        .map((d) => finiteNumberOrNull(d.irpfRate ?? d.withholdingRate))
        .filter((r): r is number => r !== null),
    );
    const normalizedLatest =
      latest.irpfRate === undefined && typeof latest.withholdingRate === "number"
        ? { ...latest, irpfRate: latest.withholdingRate }
        : latest;
    const breakdown = computeAuthoritativeDocumentBreakdown(normalizedLatest, {
      defaultCurrency: workspaceCurrency,
      isPartialProjection: false,
    });
    const taxConsistency: "consistent" | "varies_requires_user_choice" =
      distinctTaxRates.size > 1 || distinctIrpf.size > 1 || breakdown.withholdingStatus === "unknown"
        ? "varies_requires_user_choice"
        : "consistent";

    const canonicalClientId = nonEmptyString(latest.clientId);
    const clientName = truncateBoundedText(latest.clientName, 80) || trLocale(locale, {
      es: "(Sin cliente)",
      en: "(Unnamed client)",
      sv: "(Namnlös kund)",
    });
    const existingTarget = alreadyInTarget.get(key) ?? [];
    const alreadyBilled = existingTarget.length > 0;
    const readiness: MonthlyBillingReadiness = alreadyBilled
      ? "already_billed"
      : taxConsistency === "varies_requires_user_choice"
        ? "requires_user_choice"
        : "ready_to_draft";
    const rowSlug = safeSlug(canonicalClientId ?? clientName);
    const id = `habitual:${rowSlug}`;
    const latestCurrency = nonEmptyString(latest.currency) ?? workspaceCurrency;
    const amount: TriStateAmount =
      breakdown.netTotal !== null && Number.isFinite(breakdown.netTotal)
        ? {
            kind: "value",
            amount: breakdown.netTotal,
            currency: latestCurrency,
            provenance: breakdown.provenance,
            sourceField: "fiscalBreakdown.netTotal",
          }
        : resolveTriStateDocumentTotal(normalizedLatest, workspaceCurrency);
    const refInvNum = nonEmptyString(latest.invoiceNumber) ?? nonEmptyString(latest.documentNumber) ?? nonEmptyString(latest.id);
    const appUrl = buildAppUrl("invoices", nonEmptyString(latest.id));
    const recommendedIdempotencyKey = `monthly-${targetMonth}-${rowSlug}`;
    const taxCell = taxConsistency === "varies_requires_user_choice"
      ? trLocale(locale, { es: "Varía / revisar", en: "Varies / review", sv: "Varierar / granska" })
      : `IVA ${breakdown.indirectTaxRate ?? "-"}%${breakdown.irpfRate ? ` · IRPF ${breakdown.irpfRate}%` : ""}`;

    candidates.push({
      row: {
        id,
        detailArgs: { itemId: id },
        cells: {
          source: sourceLabel("habitual_client", locale),
          client: clientName,
          readiness: readinessLabel(readiness, locale),
          tax: taxCell,
          amount: formatMoneyTriState(amount, locale),
        },
        status: readiness,
        sourceKind: "habitual_client",
        clientId: canonicalClientId,
        clientName,
        readiness,
        alreadyBilledInTargetMonth: alreadyBilled,
        taxConsistency,
        amount,
        recommendedIdempotencyKey,
        appUrl,
      },
      detailHeading: `${sourceLabel("habitual_client", locale)} · ${clientName}`,
      detailSubheading: refInvNum
        ? trLocale(locale, {
            es: `Referencia ${refInvNum} · ${docs.length} factura(s) en rango`,
            en: `Ref ${refInvNum} · ${docs.length} invoice(s) in lookback`,
            sv: `Ref ${refInvNum} · ${docs.length} ${docs.length === 1 ? "faktura" : "fakturor"} i historik`,
          })
        : clientName,
      extraFields: [
        {
          label: trLocale(locale, { es: "Ya facturado en mes", en: "Already billed in month", sv: "Redan fakturerad" }),
          value: alreadyBilled
            ? existingTarget.map((e) => `${e.invoiceNumber ?? e.id} (${e.status})`).join(", ")
            : trLocale(locale, { es: "No", en: "No", sv: "Nej" }),
        },
        {
          label: trLocale(locale, { es: "Consistencia fiscal", en: "Tax consistency", sv: "Skattekonsistens" }),
          value: taxConsistency,
        },
      ],
      itemColumns: defaultLineItemColumns(locale),
      items: formatLineItemsForDetail(latest.items, latestCurrency, locale),
    });
  }

  // Source (b): Active recurring templates
  for (let idx = 0; idx < recurringRows.length; idx++) {
    const tpl = recurringRows[idx]!;
    if (typeof tpl.status === "string" && tpl.status !== "active") continue;
    const tplId = nonEmptyString(tpl.id) ?? `rec_${idx}`;
    const tplClientId = nonEmptyString(tpl.clientId);
    const tplName = truncateBoundedText(tpl.recipient ?? tpl.clientName ?? tpl.templateName ?? tplId, 80) || tplId;
    if (input.clientId && tplClientId !== input.clientId) continue;

    const clientKey = normalizeClientKey(tplClientId, tplName);
    const existingTarget = alreadyInTarget.get(clientKey) ?? [];
    const alreadyBilled = existingTarget.length > 0;
    const readiness: MonthlyBillingReadiness = alreadyBilled ? "already_billed" : "ready_to_draft";

    const tplItems = Array.isArray(tpl.lineItems) ? tpl.lineItems : Array.isArray(tpl.items) ? tpl.items : undefined;
    const tplDocForTotal: Record<string, unknown> = {
      ...tpl,
      ...(tplItems ? { items: tplItems } : {}),
      ...(tpl.total === undefined && typeof tpl.amount === "number" ? { total: tpl.amount } : {}),
    };
    const tplCurrency = nonEmptyString(tpl.currency) ?? workspaceCurrency;
    const amount: TriStateAmount =
      tplDocForTotal.total !== undefined || (Array.isArray(tplDocForTotal.items) && tplDocForTotal.items.length > 0)
        ? resolveTriStateDocumentTotal(tplDocForTotal, tplCurrency)
        : parseTriStateScalar(tpl.amount, tplCurrency, "amount");

    const id = `recurring:${safeSlug(tplId)}`;
    const freq = nonEmptyString(tpl.frequency) ?? "-";
    const nextRun = nonEmptyString(tpl.nextRun) ?? nonEmptyString(tpl.nextRunDate) ?? "-";
    const recommendedIdempotencyKey = `recurring-${targetMonth}-${safeSlug(tplId)}`;

    candidates.push({
      row: {
        id,
        detailArgs: { itemId: id },
        cells: {
          source: sourceLabel("recurring_template", locale),
          client: tplName,
          readiness: readinessLabel(readiness, locale),
          tax: `${freq} · ${nextRun}`,
          amount: formatMoneyTriState(amount, locale),
        },
        status: readiness,
        sourceKind: "recurring_template",
        clientId: tplClientId,
        clientName: tplName,
        readiness,
        alreadyBilledInTargetMonth: alreadyBilled,
        taxConsistency: "consistent",
        amount,
        recommendedIdempotencyKey,
        appUrl: buildAppUrl("invoices"),
      },
      detailHeading: `${sourceLabel("recurring_template", locale)} · ${truncateBoundedText(tpl.templateName ?? tplName, 80)}`,
      detailSubheading: `${freq} · nextRun=${nextRun}`,
      extraFields: [
        { label: trLocale(locale, { es: "Frecuencia", en: "Frequency", sv: "Frekvens" }), value: freq },
        { label: trLocale(locale, { es: "Próxima ejecución", en: "Next run", sv: "Nästa körning" }), value: nextRun },
        {
          label: trLocale(locale, { es: "Ya facturado en mes", en: "Already billed in month", sv: "Redan fakturerad" }),
          value: alreadyBilled ? existingTarget.map((e) => e.invoiceNumber ?? e.id).join(", ") : "No",
        },
      ],
      itemColumns: defaultLineItemColumns(locale),
      items: formatLineItemsForDetail(tplItems, tplCurrency, locale),
    });
  }

  // Source (c): Billable project hours (NEVER invent hourly rate)
  const timeByProject = new Map<string, {
    projectId: string;
    projectLabel: string;
    clientId: string | null;
    clientName: string;
    hours: number;
    entries: Array<Record<string, unknown>>;
    rates: Set<number>;
    missingRate: boolean;
  }>();

  for (const entry of timeEntries) {
    if (entry.billable === false) continue;
    const hrs = finiteNumberOrNull(entry.hours);
    if (hrs === null || hrs <= 0) continue;
    const entryClientId = nonEmptyString(entry.clientId);
    if (input.clientId && entryClientId && entryClientId !== input.clientId) continue;
    const projectId = nonEmptyString(entry.projectId) ?? "unassigned";
    const projectLabel = nonEmptyString(entry.projectName) ?? projectId;
    const entryClientName = nonEmptyString(entry.clientName) ?? projectLabel;
    const rate = finiteNumberOrNull(entry.hourlyRate ?? entry.rate ?? entry.unitPrice);

    const group = timeByProject.get(projectId) ?? {
      projectId,
      projectLabel,
      clientId: entryClientId,
      clientName: entryClientName,
      hours: 0,
      entries: [],
      rates: new Set<number>(),
      missingRate: false,
    };
    group.hours = Math.round((group.hours + hrs) * 100) / 100;
    group.entries.push(entry);
    if (rate !== null && rate >= 0) {
      group.rates.add(rate);
    } else {
      group.missingRate = true;
    }
    if (!group.clientId && entryClientId) group.clientId = entryClientId;
    timeByProject.set(projectId, group);
  }

  const summaryGroups = timeSummary && Array.isArray(timeSummary.groups)
    ? (timeSummary.groups as Array<Record<string, unknown>>)
    : [];
  for (const sg of summaryGroups) {
    const billableHours = finiteNumberOrNull(sg.billableHours);
    if (billableHours === null || billableHours <= 0) continue;
    const projectId = nonEmptyString(sg.key) ?? "unassigned";
    if (!timeByProject.has(projectId)) {
      const label = nonEmptyString(sg.label) ?? projectId;
      timeByProject.set(projectId, {
        projectId,
        projectLabel: label,
        clientId: null,
        clientName: label,
        hours: Math.round(billableHours * 100) / 100,
        entries: [],
        rates: new Set<number>(),
        missingRate: true,
      });
    }
  }

  for (const group of timeByProject.values()) {
    if (input.clientId && group.clientId !== input.clientId) continue;
    const hasStoredRate = !group.missingRate && group.rates.size === 1;
    const storedRate = hasStoredRate ? [...group.rates][0]! : null;
    const rateStatus: "stored_rate" | "requires_user_rate" = hasStoredRate ? "stored_rate" : "requires_user_rate";
    const amount: TriStateAmount = hasStoredRate && storedRate !== null
      ? {
          kind: "value",
          amount: Math.round(group.hours * storedRate * 100) / 100,
          currency: workspaceCurrency,
          provenance: "derived_from_items",
          sourceField: "hours*hourlyRate",
        }
      : {
          kind: "missing",
          amount: null,
          currency: workspaceCurrency,
          provenance: "missing",
          sourceField: "hourlyRate",
          reason: "requires_user_rate",
        };
    const readiness: MonthlyBillingReadiness = hasStoredRate ? "ready_to_draft" : "requires_user_rate";
    const id = `time:${safeSlug(group.projectId)}`;
    const recommendedIdempotencyKey = `time-${targetMonth}-${safeSlug(group.projectId)}`;
    const rateDisplay = hasStoredRate && storedRate !== null
      ? `${group.hours}h × ${formatCurrencyScalar(storedRate, workspaceCurrency, locale)}`
      : `${group.hours}h · ${trLocale(locale, { es: "sin tarifa", en: "no stored rate", sv: "inget timpris" })}`;

    candidates.push({
      row: {
        id,
        detailArgs: { itemId: id },
        cells: {
          source: sourceLabel("billable_hours", locale),
          client: truncateBoundedText(group.clientName, 80),
          readiness: readinessLabel(readiness, locale),
          tax: rateDisplay,
          amount: formatMoneyTriState(amount, locale),
        },
        status: readiness,
        sourceKind: "billable_hours",
        clientId: group.clientId,
        clientName: truncateBoundedText(group.clientName, 80),
        readiness,
        alreadyBilledInTargetMonth: false,
        taxConsistency: "consistent",
        rateStatus,
        amount,
        recommendedIdempotencyKey,
        appUrl: buildAppUrl("time"),
      },
      detailHeading: `${sourceLabel("billable_hours", locale)} · ${truncateBoundedText(group.projectLabel, 80)}`,
      detailSubheading: `${group.hours}h · rateStatus=${rateStatus}`,
      extraFields: [
        { label: trLocale(locale, { es: "Horas facturables", en: "Billable hours", sv: "Fakturerbara timmar" }), value: String(group.hours) },
        { label: trLocale(locale, { es: "Estado de tarifa", en: "Rate status", sv: "Prisstatus" }), value: rateStatus },
      ],
      itemColumns: [
        { key: "date", label: trLocale(locale, { es: "Fecha", en: "Date", sv: "Datum" }) },
        { key: "description", label: trLocale(locale, { es: "Descripción", en: "Description", sv: "Beskrivning" }) },
        { key: "hours", label: trLocale(locale, { es: "Horas", en: "Hours", sv: "Timmar" }), numeric: true },
      ],
      items: group.entries.slice(0, 20).map((e) => ({
        date: nonEmptyString(e.date)?.slice(0, 10) ?? "-",
        description: truncateBoundedText(e.description, 120) || "-",
        hours: String(finiteNumberOrNull(e.hours) ?? 0),
      })),
    });
  }

  // Source (d): Unbilled billable expenses
  for (let idx = 0; idx < expenseRows.length; idx++) {
    const exp = expenseRows[idx]!;
    if (exp.shouldBeInvoiced !== true) continue;
    if (nonEmptyString(exp.billedInvoiceId)) continue;
    const expId = nonEmptyString(exp.id) ?? `exp_${idx}`;
    const expClientId = nonEmptyString(exp.billableClientId) ?? nonEmptyString(exp.clientId);
    if (input.clientId && expClientId !== input.clientId) continue;

    const expClientName =
      truncateBoundedText(exp.clientName ?? exp.vendor ?? exp.description, 80) || expId;
    const expCurrency = nonEmptyString(exp.currency) ?? workspaceCurrency;
    const amount = parseTriStateScalar(exp.amount ?? exp.total, expCurrency, "amount");
    const readiness: MonthlyBillingReadiness = "ready_to_draft";
    const id = `expense:${safeSlug(expId)}`;
    const expDate = nonEmptyString(exp.date)?.slice(0, 10) ?? "-";

    candidates.push({
      row: {
        id,
        detailArgs: { itemId: id },
        cells: {
          source: sourceLabel("billable_expense", locale),
          client: expClientName,
          readiness: readinessLabel(readiness, locale),
          tax: expDate,
          amount: formatMoneyTriState(amount, locale),
        },
        status: readiness,
        sourceKind: "billable_expense",
        clientId: expClientId,
        clientName: expClientName,
        readiness,
        alreadyBilledInTargetMonth: false,
        taxConsistency: "consistent",
        amount,
        recommendedIdempotencyKey: `expense-${targetMonth}-${safeSlug(expId)}`,
        appUrl: buildAppUrl("expenses", expId),
      },
      detailHeading: `${sourceLabel("billable_expense", locale)} · ${truncateBoundedText(exp.description ?? expClientName, 80)}`,
      detailSubheading: `${expDate} · ${expId}`,
      extraFields: [
        { label: trLocale(locale, { es: "Fecha gasto", en: "Expense date", sv: "Utgiftsdatum" }), value: expDate },
        { label: trLocale(locale, { es: "Proveedor", en: "Vendor", sv: "Leverantör" }), value: truncateBoundedText(exp.vendor, 80) || "-" },
        { label: trLocale(locale, { es: "Refacturable", en: "Billable", sv: "Vidarefakturerbar" }), value: "true (billedInvoiceId=null)" },
      ],
      itemColumns: [
        { key: "description", label: trLocale(locale, { es: "Concepto", en: "Description", sv: "Beskrivning" }) },
        { key: "amount", label: trLocale(locale, { es: "Importe", en: "Amount", sv: "Belopp" }), numeric: true },
      ],
      items: [
        {
          description: truncateBoundedText(exp.description ?? exp.vendor, 120) || expId,
          amount: formatMoneyTriState(amount, locale),
        },
      ],
    });
  }

  // Source (e): Accepted unconverted quotes
  for (let idx = 0; idx < quoteRows.length; idx++) {
    const q = quoteRows[idx]!;
    if (typeof q.status === "string" && q.status !== "accepted") continue;
    if (nonEmptyString(q.convertedInvoiceId)) continue;
    const qId = nonEmptyString(q.id) ?? `quo_${idx}`;
    const qClientId = nonEmptyString(q.clientId);
    if (input.clientId && qClientId !== input.clientId) continue;

    const qClientName = truncateBoundedText(q.clientName, 80) || qId;
    const qCurrency = nonEmptyString(q.currency) ?? workspaceCurrency;
    const amount = resolveTriStateDocumentTotal(q, qCurrency);
    const readiness: MonthlyBillingReadiness = "ready_to_draft";
    const id = `quote:${safeSlug(qId)}`;
    const qNum = nonEmptyString(q.documentNumber) ?? nonEmptyString(q.quoteNumber) ?? qId;

    candidates.push({
      row: {
        id,
        detailArgs: { itemId: id },
        cells: {
          source: sourceLabel("accepted_quote", locale),
          client: qClientName,
          readiness: readinessLabel(readiness, locale),
          tax: qNum,
          amount: formatMoneyTriState(amount, locale),
        },
        status: readiness,
        sourceKind: "accepted_quote",
        clientId: qClientId,
        clientName: qClientName,
        readiness,
        alreadyBilledInTargetMonth: false,
        taxConsistency: "consistent",
        amount,
        recommendedIdempotencyKey: `quote-${targetMonth}-${safeSlug(qId)}`,
        appUrl: buildAppUrl("quotes", qId),
      },
      detailHeading: `${sourceLabel("accepted_quote", locale)} · ${qNum} · ${qClientName}`,
      detailSubheading: `status=accepted · convertedInvoiceId=null`,
      extraFields: [
        { label: trLocale(locale, { es: "Presupuesto", en: "Quote ref", sv: "Offert" }), value: qNum },
        { label: trLocale(locale, { es: "Convertido a factura", en: "Converted invoice", sv: "Konverterad faktura" }), value: "No" },
      ],
      itemColumns: defaultLineItemColumns(locale),
      items: formatLineItemsForDetail(q.items, qCurrency, locale),
    });
  }

  // Sort: ready_to_draft / requires_user_* first, already_billed last
  const readinessRank: Record<MonthlyBillingReadiness, number> = {
    ready_to_draft: 0,
    requires_user_choice: 1,
    requires_user_rate: 2,
    already_billed: 3,
  };
  candidates.sort((a, b) => readinessRank[a.row.readiness] - readinessRank[b.row.readiness]);

  let detail: MonthlyBillingReviewDetail | null = null;
  let visibleCandidates = candidates.slice(0, limit);

  if (input.itemId) {
    const found = candidates.find((c) => c.row.id === input.itemId);
    if (!found) {
      return emptyOrErrorEnvelope({
        locale,
        state: "error",
        error: {
          code: "not_found",
          message: trLocale(locale, {
            es: "Elemento de preparación mensual no encontrado para el mes indicado.",
            en: "Monthly billing preparation item not found for the selected month.",
            sv: "Månadsfaktureringsobjekt hittades inte för vald månad.",
          }),
          remediation: trLocale(locale, {
            es: "Actualiza la revisión de facturación mensual para ver los candidatos vigentes.",
            en: "Refresh the monthly billing review to inspect current candidates.",
            sv: "Uppdatera månadsfaktureringen för att visa aktuella objekt.",
          }),
        },
        source,
        toolsUsed: Array.from(new Set(toolsUsed)),
        fetchedAt,
        staleAfterSeconds,
        workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
        limit,
        query,
      });
    }
    const r = found.row;
    const fields: Array<{ readonly label: string; readonly value: string }> = [
      { label: trLocale(locale, { es: "Origen", en: "Source", sv: "Källa" }), value: sourceLabel(r.sourceKind, locale) },
      { label: trLocale(locale, { es: "Cliente / Proyecto", en: "Client / Project", sv: "Kund / Projekt" }), value: r.clientName },
      { label: trLocale(locale, { es: "Preparación", en: "Readiness", sv: "Status" }), value: readinessLabel(r.readiness, locale) },
      { label: trLocale(locale, { es: "Importe", en: "Amount", sv: "Belopp" }), value: formatMoneyTriState(r.amount, locale) },
      { label: trLocale(locale, { es: "Clave idempotencia", en: "Idempotency key", sv: "Idempotensnyckel" }), value: r.recommendedIdempotencyKey },
      ...(seriesOptions.length > 0
        ? [{
            label: trLocale(locale, { es: "Series disponibles", en: "Available series", sv: "Tillgängliga serier" }),
            value: seriesOptions.map((s) => `${s.name} (${s.prefix ?? s.id})`).join(", "),
          }]
        : []),
      ...(periodStatus
        ? [{
            label: trLocale(locale, { es: "Periodo fiscal", en: "Fiscal period", sv: "Räkenskapsperiod" }),
            value: `${periodStatus.fiscalYear ?? ""} · ${periodStatus.status}`.trim(),
          }]
        : []),
      ...found.extraFields,
      { label: trLocale(locale, { es: "Escrituras ejecutadas", en: "Mutations executed", sv: "Utförda ändringar" }), value: "0" },
    ];
    detail = {
      id: r.id,
      heading: found.detailHeading,
      subheading: found.detailSubheading,
      fields,
      itemColumns: found.itemColumns,
      items: found.items,
      appUrl: r.appUrl,
      recommendedIdempotencyKey: r.recommendedIdempotencyKey,
      mutationsExecuted: 0,
    };
    visibleCandidates = [found];
  }

  const visibleRows = visibleCandidates.map((c) => c.row);
  const allRows = candidates.map((c) => c.row);
  const state: McpAppStateKind = visibleRows.length === 0 && !detail ? "empty" : "ready";
  const totalsByCurrency = accumulateCurrencyBuckets(visibleRows.map((r) => ({ triState: r.amount })));

  const readyCount = allRows.filter((r) => r.readiness === "ready_to_draft").length;
  const billedCount = allRows.filter((r) => r.alreadyBilledInTargetMonth).length;
  const missingRateCount = allRows.filter((r) => r.rateStatus === "requires_user_rate").length;
  const totalsLine = (() => {
    const entries = Object.values(totalsByCurrency);
    if (entries.length === 0) return trLocale(locale, { es: "Sin importes fijados", en: "No fixed amounts", sv: "Inga fasta belopp" });
    return entries.map((b) => formatCurrencyScalar(b.amount, b.currency, locale)).join(" · ");
  })();

  const resolvedPeriodLabel = periodStatus
    ? `${periodStatus.fiscalYear ?? targetYear} (${periodStatus.status})`
    : trLocale(locale, { es: "No consultado", en: "Not reported", sv: "Ej rapporterad" });

  const cards = [
    {
      label: trLocale(locale, { es: "Mes objetivo", en: "Target month", sv: "Målmånad" }),
      value: targetMonth,
      note: trLocale(locale, {
        es: `Periodo: ${resolvedPeriodLabel}`,
        en: `Period: ${resolvedPeriodLabel}`,
        sv: `Period: ${resolvedPeriodLabel}`,
      }),
    },
    {
      label: trLocale(locale, { es: "Listos para borrador", en: "Ready to draft", sv: "Redo för utkast" }),
      value: `${readyCount} / ${allRows.length}`,
      note: trLocale(locale, {
        es: `${billedCount} ya facturado(s) · ${missingRateCount} sin tarifa`,
        en: `${billedCount} already billed · ${missingRateCount} missing rate`,
        sv: `${billedCount} redan ${billedCount === 1 ? "fakturerad" : "fakturerade"} · ${missingRateCount} saknar timpris`,
      }),
    },
    {
      label: trLocale(locale, { es: "Importe conocido", en: "Known amount", sv: "Känt belopp" }),
      value: totalsLine,
      note: trLocale(locale, {
        es: "Divisas separadas · horas sin tarifa quedan en Sin dato",
        en: "Currencies separated · unrated hours remain Missing",
        sv: "Valutor åtskilda · timmar utan pris visas som Saknas",
      }),
    },
    {
      label: trLocale(locale, { es: "Series disponibles", en: "Series options", sv: "Serier" }),
      value: String(seriesOptions.length),
      note: seriesOptions.length > 0
        ? seriesOptions.slice(0, 3).map((s) => s.prefix ?? s.name).join(", ")
        : trLocale(locale, { es: "Serie por defecto", en: "Default series", sv: "Standardserie" }),
    },
  ];

  const note = trLocale(locale, {
    es: "Centro de preparación mensual en solo lectura (0 escrituras): unifica habituales, recurrentes, horas facturables (sin inventar tarifas), gastos refacturables y presupuestos aceptados. Confirma serie, IVA/IRPF y periodo antes de crear borradores.",
    en: "Read-only monthly billing preparation (0 writes): unifies habitual clients, recurring templates, billable hours (never inventing hourly rates), billable expenses, and accepted quotes. Confirm series, tax/withholding, and period status before drafting.",
    sv: "Skrivskyddad förberedelse av månadsfakturering (0 ändringar): samlar återkommande kunder, mallar, fakturerbara timmar (utan att hitta på timpris), utgifter och godkända offerter. Bekräfta serie, skatt och period innan utkast skapas.",
  });

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "monthly-billing-review",
    state,
    locale,
    title: trLocale(locale, {
      es: "Revisión de facturación mensual",
      en: "Monthly Billing Review",
      sv: "Granskning av månadsfakturering",
    }),
    subtitle: workspaceName
      ? `${workspaceName} · ${targetMonth} · ${workspaceCurrency}`
      : `${targetMonth} · ${workspaceCurrency}`,
    provenance: {
      source,
      tools: Array.from(new Set(toolsUsed)),
      fetchedAt,
      staleAfterSeconds,
      freshness: "fresh",
      coverageComplete: !partialCoverage,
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
      offset: 0,
      returned: visibleRows.length,
      total: allRows.length,
      hasMore: false,
    },
    query,
    data: {
      cards,
      columns: columnsForLocale(locale),
      rows: visibleRows,
      detail,
      totalsByCurrency,
      seriesOptions,
      periodStatus,
      appUrl: buildAppUrl("invoices"),
      mutationsExecuted: 0,
      note,
    },
  };
}

function emptyOrErrorEnvelope(params: {
  locale: McpAppLocale;
  state: "expired" | "denied" | "error";
  error: McpAppEnvelopeBase<"monthly-billing-review", MonthlyBillingReviewPayload>["error"];
  source: "demo_fixture" | "live_api";
  toolsUsed: string[];
  fetchedAt: string;
  staleAfterSeconds: number;
  workspace: McpAppEnvelopeBase<"monthly-billing-review", MonthlyBillingReviewPayload>["workspace"];
  limit: number;
  query: Record<string, unknown>;
}): MonthlyBillingReviewViewModel {
  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "monthly-billing-review",
    state: params.state,
    locale: params.locale,
    title: trLocale(params.locale, {
      es: "Revisión de facturación mensual",
      en: "Monthly Billing Review",
      sv: "Granskning av månadsfakturering",
    }),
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
    pagination: { limit: params.limit, offset: 0, returned: 0, total: 0, hasMore: false },
    query: params.query,
    error: params.error,
    data: {
      cards: [],
      columns: columnsForLocale(params.locale),
      rows: [],
      detail: null,
      totalsByCurrency: {},
      seriesOptions: [],
      periodStatus: null,
      appUrl: null,
      mutationsExecuted: 0,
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

/** Format compact scannable Markdown fallback equivalent for non-UI MCP hosts (< 4 KB). */
export function formatMonthlyBillingReviewText(model: MonthlyBillingReviewViewModel): string {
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

  headerLines.push("", `### ${trLocale(model.locale, { es: "KPIs y totales fiscales", en: "KPIs & fiscal totals", sv: "Nyckeltal och summor" })}`);
  for (const card of model.data.cards) {
    headerLines.push(`- **${card.label}:** ${card.value}${card.note ? ` (${card.note})` : ""}`);
  }

  const bodyLines: string[] = [""];
  if (model.data.detail) {
    const d = model.data.detail;
    bodyLines.push(`### ${d.heading}`, `_${d.subheading}_`);
    for (const f of d.fields) bodyLines.push(`- **${f.label}:** ${f.value}`);
    if (d.items.length > 0) {
      bodyLines.push(`**${trLocale(model.locale, { es: "Conceptos / entradas", en: "Items / entries", sv: "Rader / poster" })}:**`);
      for (const it of d.items) bodyLines.push(`- ${Object.values(it).join(" | ")}`);
    }
  } else if (model.data.rows.length > 0) {
    bodyLines.push(`### ${trLocale(model.locale, { es: "Candidatos", en: "Candidates", sv: "Kandidater" })} (${model.pagination.returned}/${model.pagination.total})`);
    for (const row of model.data.rows) {
      bodyLines.push(
        `- **[${row.cells.source}]** ${row.cells.client} · ${row.cells.readiness} · ${row.cells.tax} · ${row.cells.amount} (\`key=${row.recommendedIdempotencyKey}\`)`,
      );
    }
  } else {
    bodyLines.push(trLocale(model.locale, {
      es: "_Sin candidatos de facturación mensual pendientes en este rango._",
      en: "_No pending monthly billing candidates found in this range._",
      sv: "_Inga väntande månadsfaktureringskandidater i valt intervall._",
    }));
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
      es: `… (+${n} más; ajusta \`limit\`)`,
      en: `… (+${n} more; adjust \`limit\`)`,
      sv: `… (+${n} till; justera \`limit\`)`,
    }),
  );
}
