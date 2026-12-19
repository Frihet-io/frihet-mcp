/**
 * `reconciliation-review` MCP App data builder and text fallback formatter (#351 Slice 2).
 *
 * Connected to real authorized Frihet reads (`getBusinessContext`, `listTransactions`,
 * `getBankingTransactionSuggestions`, and optional `listInvoices` / `listExpenses`
 * enrichment). Enforces zero automatic candidate selection and zero writes.
 */

import type { IFrihetClient } from "../client-interface.js";
import type { BankTransactionSuggestions, ReconciliationSuggestion } from "../types.js";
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
  trLocale,
  truncateBoundedText,
  type McpAppEnvelopeBase,
  type McpAppLocale,
  type McpAppStateKind,
  type TriStateAmount,
} from "./view-model.js";

export const RECONCILIATION_REVIEW_RESOURCE_URI = "ui://frihet/reconciliation-review.html" as const;

export interface ReconciliationReviewInput {
  readonly transactionId?: string;
  readonly accountId?: string;
  readonly status?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly locale?: McpAppLocale;
  readonly staleAfterSeconds?: number;
  readonly nowIso?: string;
}

export interface ReconciliationCandidateView {
  readonly documentId: string;
  readonly documentType: "invoice" | "expense";
  readonly documentLabel: string;
  /** null = the API sent no usable value (unknown); 0 is a real zero. */
  readonly score: number | null;
  readonly confidence: number | null;
  readonly suggested: boolean;
  readonly amountDiff: number | null;
  readonly dateDiff: number | null;
  readonly reasons: readonly string[];
  readonly breakdownSummary: string;
}

export interface ReconciliationReviewRow {
  readonly id: string;
  readonly detailArgs: { readonly transactionId: string };
  readonly cells: Record<string, string>;
  readonly status: string;
  readonly date: string | null;
  readonly matchedDocId: string | null;
  readonly description: string;
  readonly amount: TriStateAmount;
  readonly candidateCount: number | null;
  readonly topConfidence: number | null;
}

export interface ReconciliationReviewDetail {
  readonly id: string;
  readonly heading: string;
  readonly subheading: string;
  readonly autoSelected: null;
  readonly mutationsExecuted: 0;
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly itemColumns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly items: ReadonlyArray<Record<string, string>>;
  readonly candidates: readonly ReconciliationCandidateView[];
}

export interface ReconciliationReviewPayload {
  readonly cards: ReadonlyArray<{ readonly label: string; readonly value: string; readonly note?: string }>;
  readonly columns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly rows: readonly ReconciliationReviewRow[];
  readonly detail: ReconciliationReviewDetail | null;
  readonly totalsByCurrency: ReturnType<typeof accumulateCurrencyBuckets>;
  readonly autoSelected: null;
  readonly mutationsExecuted: 0;
  readonly suggestionsUnavailableCount: number;
  readonly note: string;
}

export type ReconciliationReviewViewModel = McpAppEnvelopeBase<
  "reconciliation-review",
  ReconciliationReviewPayload
>;

function columnsForLocale(locale: McpAppLocale) {
  return trLocale(locale, {
    es: [
      { key: "date", label: "Fecha" },
      { key: "description", label: "Concepto" },
      { key: "status", label: "Estado", badge: true },
      { key: "amount", label: "Importe", numeric: true },
      { key: "candidates", label: "Candidatos", numeric: true },
    ],
    en: [
      { key: "date", label: "Date" },
      { key: "description", label: "Description" },
      { key: "status", label: "Status", badge: true },
      { key: "amount", label: "Amount", numeric: true },
      { key: "candidates", label: "Candidates", numeric: true },
    ],
    sv: [
      { key: "date", label: "Datum" },
      { key: "description", label: "Beskrivning" },
      { key: "status", label: "Status", badge: true },
      { key: "amount", label: "Belopp", numeric: true },
      { key: "candidates", label: "Förslag", numeric: true },
    ],
  });
}

function candidateColumnsForLocale(locale: McpAppLocale) {
  return trLocale(locale, {
    es: [
      { key: "document", label: "Documento candidato" },
      { key: "confidence", label: "Confianza", numeric: true },
      { key: "amountDiff", label: "Dif. importe", numeric: true },
      { key: "dateDiff", label: "Dif. días", numeric: true },
      { key: "evidence", label: "Evidencia / señales" },
    ],
    en: [
      { key: "document", label: "Candidate document" },
      { key: "confidence", label: "Confidence", numeric: true },
      { key: "amountDiff", label: "Amount diff", numeric: true },
      { key: "dateDiff", label: "Day diff", numeric: true },
      { key: "evidence", label: "Evidence / signals" },
    ],
    sv: [
      { key: "document", label: "Kandidatdokument" },
      { key: "confidence", label: "Träffsäkerhet", numeric: true },
      { key: "amountDiff", label: "Beloppsdiff", numeric: true },
      { key: "dateDiff", label: "Dagsdiff", numeric: true },
      { key: "evidence", label: "Bevis / signaler" },
    ],
  });
}

function formatConfidencePercent(value: number | null, unknown = "-"): string {
  if (value === null || !Number.isFinite(value)) return unknown;
  const pct = value <= 1 ? value * 100 : value;
  return `${Math.round(pct)}%`;
}

function readTransactionDate(tx: Record<string, unknown>): string | null {
  if (typeof tx.date === "string" && tx.date.trim()) return tx.date.trim().slice(0, 10);
  if (typeof tx.postedAt === "string" && tx.postedAt.trim()) return tx.postedAt.trim().slice(0, 10);
  return null;
}

function readMatchedDocId(tx: Record<string, unknown>): string | null {
  if (typeof tx.matchedDocumentId === "string" && tx.matchedDocumentId.trim()) return tx.matchedDocumentId.trim();
  if (typeof tx.matchedDocId === "string" && tx.matchedDocId.trim()) return tx.matchedDocId.trim();
  if (typeof tx.reconciledId === "string" && tx.reconciledId.trim()) return tx.reconciledId.trim();
  return null;
}

/** The API gives no suggestions for a row that is `reconciled`, "matched" or "categorized". A linked document counts too. */
function isTransactionMatched(tx: Record<string, unknown>): boolean {
  return tx.reconciled === true || tx.status === "matched" || tx.status === "categorized" || tx.status === "reconciled" || readMatchedDocId(tx) !== null;
}

/** The API compares the filter with the stored word, so any other word finds no row. The demo rows have their own words. */
const STORED_STATUSES: readonly string[] = ["raw", "recognized", "matched", "categorized", "excluded"];

function unknownStatusNote(locale: McpAppLocale, status: unknown, source: string): string | undefined {
  if (source !== "live_api" || typeof status !== "string" || STORED_STATUSES.includes(status)) return undefined;
  return trLocale(locale, {
    es: "Ese estado no existe en los movimientos guardados, así que el filtro no encuentra ninguno. Usa raw, recognized, matched, categorized o excluded, o quita el filtro.",
    en: "No stored transaction has that status, so the filter finds none. Use raw, recognized, matched, categorized or excluded, or remove the filter.",
    sv: "Ingen sparad transaktion har den statusen, så filtret hittar inget. Använd raw, recognized, matched, categorized eller excluded, eller ta bort filtret.",
  });
}

function projectTransactionRow(
  tx: Record<string, unknown>,
  defaultCurrency: string,
  locale: McpAppLocale,
  candidateInfo?: { readonly count: number | null; readonly topConfidence: number | null; readonly note?: string },
): ReconciliationReviewRow {
  const id = typeof tx.id === "string" && tx.id.trim() ? tx.id.trim() : "unknown";
  const date = readTransactionDate(tx);
  const matchedDocId = readMatchedDocId(tx);
  const matched = isTransactionMatched(tx);
  const description = truncateBoundedText(tx.description ?? tx.counterpartyName ?? tx.reference, 80)
    || trLocale(locale, { es: "(Sin concepto)", en: "(No description)", sv: "(Utan beskrivning)" });
  const status = typeof tx.status === "string" ? tx.status : "unknown";
  const currency = typeof tx.currency === "string" && tx.currency.trim() ? tx.currency.trim().toUpperCase() : defaultCurrency;
  const amount = parseTriStateScalar(tx.amount, currency, "tx.amount", { missingWhenAbsent: true });

  const count = candidateInfo?.count ?? null;
  const topConfidence = candidateInfo?.topConfidence ?? null;
  const candDisplay = matched
    ? matchedDocId
      ? trLocale(locale, { es: `Conciliado (${matchedDocId})`, en: `Matched (${matchedDocId})`, sv: `Avstämd (${matchedDocId})` })
      : trLocale(locale, { es: "Conciliado", en: "Matched", sv: "Avstämd" })
    : status === "excluded"
      ? trLocale(locale, { es: "Excluido", en: "Excluded", sv: "Exkluderad" })
      : count !== null
        ? `${count}${count > 0 ? ` (${formatConfidencePercent(topConfidence, trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" }))})` : ""}`
        : (candidateInfo?.note ?? trLocale(locale, { es: "Ver detalle", en: "Inspect", sv: "Granska" }));

  return {
    id,
    detailArgs: { transactionId: id },
    cells: {
      date: date ?? trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" }),
      description,
      status,
      amount: formatMoneyTriState(amount, locale),
      candidates: candDisplay,
    },
    status,
    date,
    matchedDocId,
    description,
    amount,
    candidateCount: count,
    topConfidence,
  };
}

function mapSuggestion(
  s: ReconciliationSuggestion,
  currency: string,
  locale: McpAppLocale,
  docIndex: ReadonlyMap<string, string>,
): ReconciliationCandidateView {
  const typeLabel = s.documentType === "invoice"
    ? trLocale(locale, { es: "Factura", en: "Invoice", sv: "Faktura" })
    : trLocale(locale, { es: "Gasto", en: "Expense", sv: "Utgift" });
  const extraLabel = docIndex.get(`${s.documentType}:${s.documentId}`);
  const documentLabel = extraLabel
    ? `${typeLabel} · ${extraLabel}`
    : `${typeLabel} · ${s.documentId}`;
  const reasons = Array.isArray(s.reasons) ? s.reasons.slice(0, 5).map((r) => truncateBoundedText(r, 80)) : [];
  const breakdownSummary = Array.isArray(s.breakdown)
    ? s.breakdown
        .slice(0, 4)
        .map((b) => `${b.signal}:${b.points}pt (${truncateBoundedText(b.reason, 48)})`)
        .join("; ")
    : "";

  const amountDiff = finiteNumberOrNull(s.amountDiff);
  const dateDiff = finiteNumberOrNull(s.dateDiff);
  const confidence = finiteNumberOrNull(s.confidence);

  return {
    documentId: s.documentId,
    documentType: s.documentType,
    documentLabel,
    score: finiteNumberOrNull(s.score),
    confidence,
    suggested: s.suggested === true,
    amountDiff,
    dateDiff,
    reasons,
    breakdownSummary,
  };
}

function buildDetailBlock(
  tx: Record<string, unknown>,
  suggestionsRes: BankTransactionSuggestions | null,
  defaultCurrency: string,
  locale: McpAppLocale,
  docIndex: ReadonlyMap<string, string>,
  suggestionsErrorNote?: string,
): ReconciliationReviewDetail {
  const id = typeof tx.id === "string" ? tx.id : "unknown";
  const date = readTransactionDate(tx);
  const matchedDocId = readMatchedDocId(tx);
  const missingText = trLocale(locale, { es: "Sin dato", en: "Missing", sv: "Saknas" });
  const description = truncateBoundedText(tx.description ?? tx.reference, 120)
    || trLocale(locale, { es: "(Sin concepto)", en: "(No description)", sv: "(Utan beskrivning)" });
  const status = typeof tx.status === "string" ? tx.status : "unknown";
  const currency = typeof tx.currency === "string" && tx.currency.trim() ? tx.currency.trim().toUpperCase() : defaultCurrency;
  const amount = parseTriStateScalar(tx.amount, currency, "tx.amount", { missingWhenAbsent: true });

  const rawSuggestions = Array.isArray(suggestionsRes?.suggestions) ? suggestionsRes.suggestions : [];
  const candidates = rawSuggestions
    .slice(0, 10)
    .map((s) => mapSuggestion(s, currency, locale, docIndex));

  const fields: Array<{ readonly label: string; readonly value: string }> = [
    { label: trLocale(locale, { es: "Movimiento", en: "Transaction", sv: "Transaktion" }), value: id },
    { label: trLocale(locale, { es: "Fecha", en: "Date", sv: "Datum" }), value: date ?? missingText },
    { label: trLocale(locale, { es: "Importe", en: "Amount", sv: "Belopp" }), value: formatMoneyTriState(amount, locale) },
    { label: trLocale(locale, { es: "Estado", en: "Status", sv: "Status" }), value: status },
    {
      label: trLocale(locale, { es: "Cuenta (ID)", en: "Account ID", sv: "Konto-ID" }),
      value: [tx.accountId, tx.connectionId].find((id): id is string => typeof id === "string" && id.trim() !== "") ?? missingText,
    },
    ...(matchedDocId
      ? [{ label: trLocale(locale, { es: "Documento enlazado", en: "Linked document", sv: "Kopplat dokument" }), value: matchedDocId }]
      : []),
    {
      label: trLocale(locale, { es: "Selección automática", en: "Auto-selection", sv: "Automatval" }),
      value: trLocale(locale, {
        es: "Desactivada (solo revisión comparativa)",
        en: "Disabled (review alternatives only)",
        sv: "Inaktiverat (endast jämförande granskning)",
      }),
    },
    ...(suggestionsErrorNote
      ? [{ label: trLocale(locale, { es: "Estado de sugerencias", en: "Suggestions status", sv: "Förslagsstatus" }), value: suggestionsErrorNote }]
      : []),
  ];

  const items = candidates.map((c) => ({
    document: `${c.documentLabel}${c.suggested ? " ★" : ""}`,
    confidence: `${formatConfidencePercent(c.confidence, missingText)} (${c.score ?? missingText})`,
    amountDiff: c.amountDiff !== null ? formatCurrencyScalar(c.amountDiff, currency, locale) : missingText,
    dateDiff: c.dateDiff !== null ? `${c.dateDiff}d` : missingText,
    evidence: c.breakdownSummary || c.reasons.join("; ") || "-",
  }));

  return {
    id,
    heading: `${date ?? id} · ${description}`,
    subheading: trLocale(locale, {
      es: `${candidates.length} candidato(s) con evidencia · 0 escrituras ejecutadas`,
      en: `${candidates.length} candidate(s) with evidence · 0 writes executed`,
      sv: `${candidates.length} förslag med underlag · 0 ändringar utförda`,
    }),
    autoSelected: null,
    mutationsExecuted: 0,
    fields,
    itemColumns: candidateColumnsForLocale(locale),
    items,
    candidates,
  };
}

/**
 * Execute read-only Frihet calls for bank reconciliation inspection and alternatives.
 */
export async function buildReconciliationReview(
  client: IFrihetClient,
  input: ReconciliationReviewInput = {},
): Promise<ReconciliationReviewViewModel> {
  const locale: McpAppLocale = normalizeMcpAppLocale(input.locale);
  const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 10)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const staleAfterSeconds = Math.max(1, Math.trunc(input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS));
  const fetchedAt = input.nowIso ?? new Date().toISOString();
  const demo = isDemoClientInstance(client);
  const source: "demo_fixture" | "live_api" = demo ? "demo_fixture" : "live_api";

  const query: Record<string, unknown> = {
    ...(input.transactionId ? { transactionId: input.transactionId } : {}),
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.status ? { status: input.status } : {}),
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

  let transactions: Record<string, unknown>[] = [];
  let total = 0;
  /** Some rows may have been left unread, so a missing id does not prove that the transaction does not exist. */
  let someUnread = Boolean(input.accountId || input.status || input.from || input.to);

  try {
    if (input.transactionId) {
      const pageSize = 50;
      const maxScan = 250;
      let scanOffset = 0;
      let found: Record<string, unknown> | undefined;
      while (scanOffset < maxScan) {
        const listed = await client.listTransactions({
          accountId: input.accountId,
          status: input.status,
          from: input.from,
          to: input.to,
          limit: pageSize,
          offset: scanOffset,
        });
        if (!toolsUsed.includes("list_transactions")) toolsUsed.push("list_transactions");
        const rawPage = Array.isArray(listed.data) ? listed.data : [];
        const pageTotal = typeof listed.total === "number" && Number.isFinite(listed.total) ? listed.total : rawPage.length;
        found = rawPage.find((tx) => tx.id === input.transactionId);
        if (found) {
          transactions = [found];
          total = pageTotal;
          break;
        }
        scanOffset += rawPage.length;
        if (rawPage.length < pageSize || scanOffset >= pageTotal) break;
        if (scanOffset >= maxScan) someUnread = true;
      }
    } else {
      const listed = await client.listTransactions({
        accountId: input.accountId,
        status: input.status,
        from: input.from,
        to: input.to,
        limit,
        offset,
      });
      toolsUsed.push("list_transactions");
      transactions = Array.isArray(listed.data) ? listed.data : [];
      total = typeof listed.total === "number" && Number.isFinite(listed.total) ? listed.total : transactions.length;
    }
  } catch (err) {
    const classified = classifyMcpAppClientError(err, locale);
    return emptyOrErrorEnvelope({
      locale,
      state: classified.state,
      error: classified.error,
      source,
      toolsUsed: [...toolsUsed, "list_transactions"],
      fetchedAt,
      staleAfterSeconds,
      workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
      limit,
      offset,
      query,
    });
  }

  const docIndex = new Map<string, string>();
  const enrichOptionalDocs = async () => {
    const [invRes, expRes] = await Promise.allSettled([
      client.listInvoices({ limit: 50 }),
      client.listExpenses({ limit: 50 }),
    ]);
    if (invRes.status === "fulfilled" && Array.isArray(invRes.value.data)) {
      toolsUsed.push("list_invoices");
      for (const inv of invRes.value.data) {
        if (typeof inv.id !== "string") continue;
        const num = typeof inv.documentNumber === "string" && inv.documentNumber.trim() ? inv.documentNumber.trim() : inv.id;
        const clientName = truncateBoundedText(inv.clientName, 40);
        docIndex.set(`invoice:${inv.id}`, clientName ? `${num} (${clientName})` : num);
      }
    }
    if (expRes.status === "fulfilled" && Array.isArray(expRes.value.data)) {
      toolsUsed.push("list_expenses");
      for (const exp of expRes.value.data) {
        if (typeof exp.id !== "string") continue;
        const desc = truncateBoundedText(exp.description ?? exp.vendor ?? exp.vendorName, 40);
        if (desc) docIndex.set(`expense:${exp.id}`, `${exp.id} (${desc})`);
      }
    }
  };

  let detail: ReconciliationReviewDetail | null = null;
  let rows: ReconciliationReviewRow[] = [];
  let suggestionsUnavailableCount = 0;

  if (input.transactionId) {
    const matchedTx = transactions.find((tx) => tx.id === input.transactionId);
    if (!matchedTx) {
      return emptyOrErrorEnvelope({
        locale,
        state: "error",
        error: {
          code: "not_found",
          message: trLocale(locale, someUnread ? {
            es: "El movimiento no está entre los leídos. Puede existir: solo se leen los que cumplen los filtros, y como máximo 250.",
            en: "The transaction is not among the ones read. It can still exist: only those that match the filters are read, and 250 at most.",
            sv: "Transaktionen finns inte bland dem som lästes. Den kan ändå finnas: bara de som matchar filtren läses, och högst 250.",
          } : {
            es: "Movimiento bancario no encontrado en el espacio de trabajo autorizado.",
            en: "Bank transaction not found in the authorized workspace.",
            sv: "Banktransaktionen hittades inte i den auktoriserade arbetsytan.",
          }),
          remediation: trLocale(locale, someUnread ? {
            es: "Repite sin filtros, o con filtros que lo incluyan, como su cuenta y sus fechas.",
            en: "Repeat without filters, or with filters that include it, such as its account and its dates.",
            sv: "Försök igen utan filter, eller med filter som omfattar den, till exempel dess konto och datum.",
          } : {
            es: "Lista de nuevo los movimientos autorizados antes de inspeccionar candidatos.",
            en: "Refresh the authorized transaction list before inspecting candidates.",
            sv: "Ladda om de auktoriserade transaktionerna innan du granskar förslag.",
          }),
        },
        source,
        toolsUsed,
        fetchedAt,
        staleAfterSeconds,
        workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
        limit,
        offset,
        query,
      });
    }

    let suggestionsRes: BankTransactionSuggestions | null = null;
    let suggestionsErrorNote: string | undefined;

    if (!isTransactionMatched(matchedTx)) try {
      const candidateRes = await client.getBankingTransactionSuggestions(input.transactionId, { limit: 10 });
      toolsUsed.push("get_banking_transaction_suggestions");
      if (candidateRes.transactionId !== input.transactionId) {
        return emptyOrErrorEnvelope({
          locale,
          state: "error",
          error: {
            code: "error",
            message: trLocale(locale, {
              es: "Las sugerencias devueltas no corresponden al identificador de movimiento solicitado.",
              en: "Returned suggestions failed transactionId parity verification.",
              sv: "Returnerade förslag matchade inte begärt transaktions-ID.",
            }),
            remediation: trLocale(locale, {
              es: "Se descartó la respuesta por seguridad; reintenta sobre el movimiento seleccionado.",
              en: "Response discarded for safety; retry on the selected transaction.",
              sv: "Svaret avvisades av säkerhetsskäl; försök igen på vald transaktion.",
            }),
          },
          source,
          toolsUsed,
          fetchedAt,
          staleAfterSeconds,
          workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
          limit,
          offset,
          query,
        });
      }
      suggestionsRes = candidateRes;
      await enrichOptionalDocs();
    } catch (err) {
      toolsUsed.push("get_banking_transaction_suggestions");
      const classified = classifyMcpAppClientError(err, locale);
      if (classified.state === "expired" || classified.state === "denied") {
        return emptyOrErrorEnvelope({
          locale,
          state: classified.state,
          error: classified.error,
          source,
          toolsUsed,
          fetchedAt,
          staleAfterSeconds,
          workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
          limit,
          offset,
          query,
        });
      }
      suggestionsUnavailableCount += 1;
      suggestionsErrorNote = `${classified.error.message} ${classified.error.remediation}`;
    }

    detail = buildDetailBlock(matchedTx, suggestionsRes, workspaceCurrency, locale, docIndex, suggestionsErrorNote);
    rows = [
      projectTransactionRow(matchedTx, workspaceCurrency, locale, {
        count: suggestionsRes ? suggestionsRes.suggestions.length : null,
        topConfidence: finiteNumberOrNull(suggestionsRes?.suggestions[0]?.confidence),
        note: suggestionsUnavailableCount > 0 ? trLocale(locale, { es: "No disponible", en: "Unavailable", sv: "Ej tillgängliga" }) : undefined,
      }),
    ];
    total = 1;
  } else {
    const inspectTargets = transactions
      .filter((tx) => typeof tx.id === "string" && !isTransactionMatched(tx) && tx.status !== "excluded")
      .slice(0, 5);

    const suggestionMap = new Map<string, { count: number | null; topConfidence: number | null; note?: string }>();
    if (inspectTargets.length > 0) {
      const results = await Promise.allSettled(
        inspectTargets.map(async (tx) => {
          const id = String(tx.id);
          const res = await client.getBankingTransactionSuggestions(id, { limit: 5 });
          return { requestedId: id, res };
        }),
      );
      toolsUsed.push("get_banking_transaction_suggestions");
      for (const r of results) {
        if (r.status === "fulfilled") {
          if (r.value.res.transactionId === r.value.requestedId) {
            const list = Array.isArray(r.value.res.suggestions) ? r.value.res.suggestions : [];
            suggestionMap.set(r.value.requestedId, {
              count: list.length,
              topConfidence: finiteNumberOrNull(list[0]?.confidence),
            });
          } else {
            suggestionsUnavailableCount += 1;
            suggestionMap.set(r.value.requestedId, {
              count: null,
              topConfidence: null,
              note: trLocale(locale, { es: "Desajuste ID", en: "ID mismatch", sv: "ID-avvikelse" }),
            });
          }
        } else {
          suggestionsUnavailableCount += 1;
          const classified = classifyMcpAppClientError(r.reason, locale);
          if (classified.state === "expired" || classified.state === "denied") {
            return emptyOrErrorEnvelope({
              locale,
              state: classified.state,
              error: classified.error,
              source,
              toolsUsed,
              fetchedAt,
              staleAfterSeconds,
              workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
              limit,
              offset,
              query,
            });
          }
        }
      }
    }

    rows = transactions.map((tx) => {
      const id = typeof tx.id === "string" ? tx.id : "";
      return projectTransactionRow(tx, workspaceCurrency, locale, suggestionMap.get(id));
    });
  }

  const state: McpAppStateKind = rows.length === 0 && !detail ? "empty" : "ready";
  const totalsByCurrency = accumulateCurrencyBuckets(rows.map((r) => ({ triState: r.amount })));
  const formatBucketLine = (buckets: ReturnType<typeof accumulateCurrencyBuckets>) => {
    const entries = Object.values(buckets);
    if (entries.length === 0) return trLocale(locale, { es: "Sin importes disponibles", en: "No amounts available", sv: "Inga belopp tillgängliga" });
    return entries.map((b) => formatCurrencyScalar(b.amount, b.currency, locale)).join(" · ");
  };

  const unmatchedCount = transactions.filter((tx) => !isTransactionMatched(tx) && tx.status !== "excluded").length;
  const withCandidatesCount = rows.filter((r) => (r.candidateCount ?? 0) > 0).length;
  const coverageComplete = input.transactionId ? true : offset + rows.length >= total;

  const cards = [
    {
      label: trLocale(locale, { es: "Movimientos mostrados", en: "Transactions shown", sv: "Visade transaktioner" }),
      value: `${rows.length} / ${total}`,
      note: coverageComplete
        ? trLocale(locale, { es: "Cobertura completa", en: "Full coverage", sv: "Fullständig täckning" })
        : trLocale(locale, { es: "Página parcial (usar paginación)", en: "Partial page (use pagination)", sv: "Delvy (använd sidvisning)" }),
    },
    {
      label: trLocale(locale, { es: "Pendientes de conciliar", en: "Unmatched", sv: "Ej avstämda" }),
      value: String(unmatchedCount),
      note: trLocale(locale, {
        es: `${withCandidatesCount} con candidatos revisables`,
        en: `${withCandidatesCount} with reviewable candidates`,
        sv: `${withCandidatesCount} med granskningsbara förslag`,
      }),
    },
    {
      label: trLocale(locale, { es: "Flujo neto listado", en: "Net flow shown", sv: "Visat nettoflöde" }),
      value: formatBucketLine(totalsByCurrency),
      note: trLocale(locale, { es: "Divisas separadas sin conversión", en: "Separate currencies, unconverted", sv: "Valutor åtskilda utan omräkning" }),
    },
    {
      label: trLocale(locale, { es: "Selección automática", en: "Auto-selection", sv: "Automatval" }),
      value: trLocale(locale, { es: "Desactivada", en: "Off", sv: "Avstängt" }),
      note: suggestionsUnavailableCount > 0
        ? trLocale(locale, {
            es: `${suggestionsUnavailableCount} consulta(s) de sugerencias no disponibles`,
            en: `${suggestionsUnavailableCount} suggestion lookup(s) unavailable`,
            sv: `${suggestionsUnavailableCount} ${suggestionsUnavailableCount === 1 ? "förslagsuppslagning ej tillgänglig" : "förslagsuppslagningar ej tillgängliga"}`,
          })
        : trLocale(locale, { es: "0 escrituras ejecutadas", en: "0 writes executed", sv: "0 ändringar utförda" }),
    },
  ];

  const note = (state === "empty" ? unknownStatusNote(locale, input.status, source) : undefined) ?? trLocale(locale, {
    es: "Vista comparativa de conciliación bancaria en solo lectura: muestra candidatos, puntuación y diferencias para revisión humana sin confirmar ni aplicar emparejamientos automáticamente.",
    en: "Read-only bank reconciliation review surface: surfaces candidate matches, scores, and diffs for human inspection without auto-selecting or applying any match.",
    sv: "Skrivskyddad bankavstämningsvy: visar kandidatmatchningar, poäng och avvikelser för manuell granskning utan att välja eller spara något automatiskt.",
  });

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "reconciliation-review",
    state,
    locale,
    title: trLocale(locale, { es: "Revisión de conciliación bancaria", en: "Bank Reconciliation Review", sv: "Bankavstämning" }),
    subtitle: workspaceName
      ? `${workspaceName} · ${workspaceCurrency}${workspaceZone ? ` · ${workspaceZone}` : ""}`
      : workspaceCurrency,
    provenance: {
      source,
      tools: Array.from(new Set(toolsUsed)),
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
      hasMore: !input.transactionId && offset + rows.length < total,
    },
    ...(Object.keys(query).length > 0 ? { query } : {}),
    data: {
      cards,
      columns: columnsForLocale(locale),
      rows,
      detail,
      totalsByCurrency,
      autoSelected: null,
      mutationsExecuted: 0,
      suggestionsUnavailableCount,
      note,
    },
  };
}

function emptyOrErrorEnvelope(params: {
  locale: McpAppLocale;
  state: "expired" | "denied" | "error";
  error: McpAppEnvelopeBase<"reconciliation-review", ReconciliationReviewPayload>["error"];
  source: "demo_fixture" | "live_api";
  toolsUsed: string[];
  fetchedAt: string;
  staleAfterSeconds: number;
  workspace: McpAppEnvelopeBase<"reconciliation-review", ReconciliationReviewPayload>["workspace"];
  limit: number;
  offset: number;
  query?: Record<string, unknown>;
}): ReconciliationReviewViewModel {
  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "reconciliation-review",
    state: params.state,
    locale: params.locale,
    title: trLocale(params.locale, { es: "Revisión de conciliación bancaria", en: "Bank Reconciliation Review", sv: "Bankavstämning" }),
    subtitle: params.workspace.name ?? params.workspace.currency,
    provenance: {
      source: params.source,
      tools: Array.from(new Set(params.toolsUsed)),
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
      autoSelected: null,
      mutationsExecuted: 0,
      suggestionsUnavailableCount: 0,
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
export function formatReconciliationReviewText(model: ReconciliationReviewViewModel): string {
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
        es: "_Sin movimientos bancarios para los filtros actuales._",
        en: "_No bank transactions match the current filter._",
        sv: "_Inga banktransaktioner matchar aktuellt filter._",
      }),
      ...[unknownStatusNote(model.locale, model.query?.status, model.provenance.source)].filter((line) => line !== undefined),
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
    if (d.candidates.length > 0) {
      bodyLines.push(`**${trLocale(model.locale, { es: "Candidatos alternativos (sin selección automática)", en: "Candidate alternatives (zero auto-selection)", sv: "Alternativa förslag (inget automatiskt val)" })}:**`);
      for (const c of d.candidates) {
        bodyLines.push(`- ${c.documentLabel} | conf=${formatConfidencePercent(c.confidence, trLocale(model.locale, { es: "Sin dato", en: "Missing", sv: "Saknas" }))} | diff=${c.amountDiff ?? "?"} | ${c.reasons.join(", ")}`);
      }
    } else {
      bodyLines.push(trLocale(model.locale, {
        es: "_Sin candidatos sugeridos._",
        en: "_No candidate matches suggested._",
        sv: "_Inga matchningsförslag hittades._",
      }));
    }
  } else {
    bodyLines.push(`### ${trLocale(model.locale, { es: "Movimientos", en: "Transactions", sv: "Transaktioner" })} (${model.pagination.returned}/${model.pagination.total})`);
    for (const row of model.data.rows) {
      bodyLines.push(`- **${row.cells.date}** · ${row.cells.description} | ${row.status} | **${row.cells.amount}** | cand=${row.cells.candidates}`);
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
