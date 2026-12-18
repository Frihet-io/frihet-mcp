/**
 * `today-summary` («Hoy») MCP App data builder and text fallback formatter (#351 Slice 3).
 *
 * Wraps the existing read-only `generateDailyOperationalBrief` workflow into the
 * shared SEP-1865 view-model envelope: separates draft vs issued activity, marks
 * unpaid nominal totals honestly, surfaces `knownUnknowns`, and executes zero writes.
 */

import type { IFrihetClient } from "../client-interface.js";
import {
  formatProvenancedAmount,
  generateDailyOperationalBrief,
  type BriefPriorityItem,
  type DailyOperationalBrief,
  type ProvenancedAmount,
} from "../workflows/daily-operational-brief.js";
import { getCachedBusinessContext } from "./cached-context.js";
import {
  classifyMcpAppClientError,
  DEFAULT_STALE_AFTER_SECONDS,
  formatCurrencyScalar,
  isDemoClientInstance,
  MCP_APP_VIEW_MODEL_VERSION,
  normalizeMcpAppLocale,
  trLocale,
  truncateBoundedText,
  type McpAppEnvelopeBase,
  type McpAppLocale,
  type McpAppStateKind,
  type TriStateAmount,
} from "./view-model.js";

export const TODAY_SUMMARY_RESOURCE_URI = "ui://frihet/today-summary.html" as const;

export interface TodaySummaryInput {
  readonly itemId?: string;
  readonly limit?: number;
  readonly staleAfterDays?: number;
  readonly locale?: McpAppLocale;
  readonly staleAfterSeconds?: number;
  readonly nowIso?: string;
}

export interface TodaySummaryRow {
  readonly id: string;
  readonly detailArgs: { readonly itemId: string };
  readonly cells: Record<string, string>;
  readonly status: string;
  readonly priority: "high" | "medium" | "low";
  readonly category: BriefPriorityItem["category"];
  readonly title: string;
  readonly why: string;
  readonly recommendedTool: string;
  readonly requiresConfirmation: boolean;
  readonly autoExecuted: false;
  readonly amount: TriStateAmount | null;
}

export interface TodaySummaryDetail {
  readonly id: string;
  readonly heading: string;
  readonly subheading: string;
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly itemColumns: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly items: ReadonlyArray<Record<string, string>>;
  readonly mutationsExecuted: 0;
}

export interface TodaySummaryPayload {
  readonly cards: ReadonlyArray<{ readonly label: string; readonly value: string; readonly note?: string }>;
  readonly columns: ReadonlyArray<{ readonly key: string; readonly label: string; readonly numeric?: boolean; readonly badge?: boolean }>;
  readonly rows: readonly TodaySummaryRow[];
  readonly detail: TodaySummaryDetail | null;
  readonly knownUnknowns: readonly string[];
  readonly mutationsExecuted: 0;
  readonly isPartialCoverage: boolean;
  readonly realOutstandingBalanceDeterminable: false;
  readonly note: string;
}

export type TodaySummaryViewModel = McpAppEnvelopeBase<"today-summary", TodaySummaryPayload>;

function columnsForLocale(locale: McpAppLocale) {
  return trLocale(locale, {
    es: [
      { key: "priority", label: "Prioridad", badge: true },
      { key: "category", label: "Área" },
      { key: "title", label: "Qué revisar" },
      { key: "amount", label: "Importe", numeric: true },
      { key: "nextAction", label: "Siguiente paso" },
    ],
    en: [
      { key: "priority", label: "Priority", badge: true },
      { key: "category", label: "Area" },
      { key: "title", label: "Review item" },
      { key: "amount", label: "Amount", numeric: true },
      { key: "nextAction", label: "Suggested next step" },
    ],
    sv: [
      { key: "priority", label: "Prioritet", badge: true },
      { key: "category", label: "Område" },
      { key: "title", label: "Att granska" },
      { key: "amount", label: "Belopp", numeric: true },
      { key: "nextAction", label: "Nästa steg" },
    ],
  });
}

function provenancedToTriState(p?: ProvenancedAmount): TriStateAmount | null {
  if (!p) return null;
  if (p.amount === null || p.provenance === "unavailable") {
    return {
      kind: "unavailable",
      amount: null,
      currency: p.currency || null,
      provenance: "unavailable",
      sourceField: p.fieldOrFormula,
    };
  }
  return {
    kind: "value",
    amount: p.amount,
    currency: p.currency,
    provenance: p.provenance,
    sourceField: p.fieldOrFormula,
  };
}

function formatPriorityAmount(p: ProvenancedAmount | undefined, locale: McpAppLocale): string {
  if (!p) return "-";
  if (p.amount === null || p.provenance === "unavailable") {
    return trLocale(locale, { es: "No disponible", en: "Unavailable", sv: "Ej tillgängligt" });
  }
  if (p.provenance === "mixed_currency_unconverted") {
    return formatProvenancedAmount(p);
  }
  return formatCurrencyScalar(p.amount, p.currency, locale);
}

function priorityItemId(item: BriefPriorityItem, index: number): string {
  const firstRef = item.recordRefs[0]?.id;
  return firstRef ? `${item.category}:${firstRef}` : `item_${index}`;
}

interface PriorityText {
  readonly title: string;
  readonly why: string;
  readonly nextAction: string;
}

/** The brief ends the label of an expense or a document with a Spanish placeholder, or nothing, when the name is missing. */
function refLabel({ type, id, label }: BriefPriorityItem["recordRefs"][number], locale: McpAppLocale): string {
  if (locale === "es") return label;
  if (type === "plan_quota") return label.replace(/^[^:]+/u, trLocale(locale, {
    es: "",
    en: id === "expenses" ? "expense scans" : id === "aiMessages" ? "AI messages" : "invoices",
    sv: id === "expenses" ? "utgiftsskanningar" : id === "aiMessages" ? "AI-meddelanden" : "fakturor",
  }));
  if (type === "expense") return label.replace(/\((?:sin proveedor)?\)$/u, `(${trLocale(locale, { es: "", en: "no vendor", sv: "ingen leverantör" })})`);
  if (type === "invoice" || type === "quote") return label.replace(/\(Cliente sin nombre\)$/u, `(${trLocale(locale, { es: "", en: "unnamed customer", sv: "namnlös kund" })})`);
  return label;
}

/** "expense scans: 4/5" -> 80 */
function quotaPercent(label: string): number {
  const [, used, limit] = /(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/u.exec(label) ?? [];
  return Math.round((Number(used) / Number(limit)) * 100);
}

type TextInput = { readonly n: number; readonly refs: string; readonly first: string; readonly second: string; readonly asOfDate: string };

/**
 * The brief (also returned by get_daily_operational_brief) is written in Spanish. In any other language this app writes
 * the same facts from the structured fields. Typed by category: a new one does not compile without its text.
 */
const PRIORITY_TEXT: Record<BriefPriorityItem["category"], Record<"en" | "sv", (i: TextInput) => PriorityText>> = {
  overdue_invoice: {
    en: ({ n, refs, asOfDate }) => ({
      title: n === 1 ? "1 issued invoice overdue or past due" : `${n} issued invoices overdue or past due`,
      why: `Due before ${asOfDate} or marked overdue: ${refs}. Nominal amounts; partial payments are not known.`,
      nextAction: "Open the invoice with get_invoice. Ask for confirmation before you log the follow-up with log_client_activity.",
    }),
    sv: ({ n, refs, asOfDate }) => ({
      title: n === 1 ? "1 förfallen utfärdad faktura" : `${n} förfallna utfärdade fakturor`,
      why: `Förfallodag före ${asOfDate} eller markering som förfallen: ${refs}. Nominella belopp; delbetalningar är inte kända.`,
      nextAction: "Öppna fakturan med get_invoice. Be om bekräftelse innan du registrerar uppföljningen med log_client_activity.",
    }),
  },
  draft_invoice: {
    en: ({ n, refs }) => ({
      title: n === 1 ? "1 draft invoice to review" : `${n} draft invoices to review`,
      why: `Already numbered but not issued or sent: ${refs}.`,
      nextAction: "Check lines and amounts with get_invoice before you decide to issue in the Frihet web app.",
    }),
    sv: ({ n, refs }) => ({
      title: `${n} fakturautkast att granska`,
      why: `Har redan ett nummer men har varken utfärdats eller skickats: ${refs}.`,
      nextAction: "Kontrollera rader och belopp med get_invoice innan du bestämmer dig för att utfärda fakturan i Frihets webbapp.",
    }),
  },
  draft_or_expiring_quote: {
    en: ({ n, refs }) => ({
      title: n === 1 ? "1 quote to review" : `${n} quotes to review`,
      why: `Draft or close to expiry: ${refs}.`,
      nextAction: "Open the quote with get_quote before you decide the next step.",
    }),
    sv: ({ n, refs }) => ({
      title: n === 1 ? "1 offert att granska" : `${n} offerter att granska`,
      why: `Är utkast eller går snart ut: ${refs}.`,
      nextAction: "Öppna offerten med get_quote innan du bestämmer nästa steg.",
    }),
  },
  expense_review: {
    en: ({ n, refs }) => ({
      title: `${n} ${n === 1 ? "expense" : "expenses"} with missing data (vendor, category or deductibility)`,
      why: `No vendor, no category or deductibility not set: ${refs}. Complete expenses marked as not deductible are not listed.`,
      nextAction: "Check each expense with get_expense. Ask for confirmation before you complete it with update_expense.",
    }),
    sv: ({ n, refs }) => ({
      title: `${n} ${n === 1 ? "utgift" : "utgifter"} med ofullständiga uppgifter (leverantör, kategori eller avdragsrätt)`,
      why: `Saknar leverantör, kategori eller uppgift om avdragsrätt: ${refs}. Fullständiga utgifter som är markerade som ej avdragsgilla visas inte.`,
      nextAction: "Kontrollera varje utgift med get_expense. Be om bekräftelse innan du kompletterar den med update_expense.",
    }),
  },
  client_followup: {
    en: ({ first, second }) => ({
      title: `Activity logged with ${first}`,
      why: `Latest activity: ${second}. Check if it needs a reply, a quote or a follow-up note.`,
      nextAction: "Read the notes and contacts with list_client_notes / list_client_contacts. Ask for confirmation before you log a new activity.",
    }),
    sv: ({ first, second }) => ({
      title: `Registrerad aktivitet med ${first}`,
      why: `Senaste aktivitet: ${second}. Kontrollera om den kräver svar, offert eller en uppföljande anteckning.`,
      nextAction: "Läs anteckningar och kontakter med list_client_notes / list_client_contacts. Be om bekräftelse innan du registrerar en ny aktivitet.",
    }),
  },
  plan_quota: {
    en: ({ first }) => ({
      title: `Monthly quota at ${quotaPercent(first)}% · ${first}`,
      why: `get_business_context reports this monthly usage: ${first}.`,
      nextAction: "Avoid test records that use up the monthly quota before the period closes.",
    }),
    sv: ({ first }) => ({
      title: `Månadskvoten förbrukad till ${quotaPercent(first)} % · ${first}`,
      why: `get_business_context rapporterar denna månadsanvändning: ${first}.`,
      nextAction: "Undvik testposter som förbrukar månadskvoten innan perioden stängs.",
    }),
  },
};

function priorityText(item: BriefPriorityItem, locale: McpAppLocale, asOfDate: string): PriorityText {
  if (locale === "es") return { title: item.title, why: item.why, nextAction: item.suggestedNextAction.description };
  const labels = item.recordRefs.map((r) => refLabel(r, locale));
  return PRIORITY_TEXT[item.category][locale === "sv" ? "sv" : "en"]({
    n: labels.length,
    refs: labels.join(", "),
    first: labels[0] ?? "",
    second: labels[1] ?? "",
    asOfDate,
  });
}

/** Same list and order as `brief.knownUnknowns`. */
function knownUnknownTexts(brief: DailyOperationalBrief, locale: McpAppLocale): string[] {
  if (locale === "es") return brief.knownUnknowns;
  const partial = Object.values(brief.coverage.resources)
    .filter((r) => !r.complete)
    .map((r) => `${r.collection} (${r.inspected}/${r.total}, ${r.sourceTool})`)
    .join(", ");
  return [
    ...(brief.coverage.isPartial
      ? [trLocale(locale, {
          es: "",
          en: `Partial coverage: only one page was read in ${partial}. Totals cover the records read, not the full history.`,
          sv: `Delvis täckning: endast en sida lästes i ${partial}. Summorna gäller bara lästa poster, inte hela historiken.`,
        })]
      : []),
    trLocale(locale, {
      es: "",
      en: "Bank balance and cash position: this summary does not read bank tools, and an invoice does not mean the money has arrived.",
      sv: "Banksaldo och likviditet: översikten läser inga bankverktyg, och en faktura betyder inte att pengarna har kommit in.",
    }),
    trLocale(locale, {
      es: "",
      en: "Outstanding balances and partial payments: only full nominal amounts and document statuses are read, so unpaid invoices show a gross nominal amount, not a reconciled balance.",
      sv: "Utestående belopp och delbetalningar: endast fullständiga nominella belopp och dokumentstatus läses, så obetalda fakturor visar ett nominellt bruttobelopp, inte ett avstämt saldo.",
    }),
  ];
}

function priorityLabel(priority: BriefPriorityItem["priority"], locale: McpAppLocale): string {
  if (locale === "es") return priority === "high" ? "alta" : priority === "medium" ? "media" : "baja";
  if (locale === "sv") return priority === "high" ? "hög" : priority === "medium" ? "medel" : "låg";
  return priority;
}

function projectPriorityRow(
  item: BriefPriorityItem,
  index: number,
  locale: McpAppLocale,
  asOfDate: string,
): TodaySummaryRow {
  const id = priorityItemId(item, index);
  const text = priorityText(item, locale, asOfDate);

  return {
    id,
    detailArgs: { itemId: id },
    cells: {
      priority: priorityLabel(item.priority, locale),
      category: item.category,
      title: truncateBoundedText(text.title, 76),
      amount: formatPriorityAmount(item.amount, locale),
      nextAction: `${item.suggestedNextAction.recommendedTool} (${trLocale(locale, { es: "0 escrituras", en: "0 writes", sv: "0 ändringar" })})`,
    },
    status: item.priority,
    priority: item.priority,
    category: item.category,
    title: truncateBoundedText(text.title, 120),
    why: truncateBoundedText(text.why, 240),
    recommendedTool: item.suggestedNextAction.recommendedTool,
    requiresConfirmation: item.suggestedNextAction.requiresConfirmation,
    autoExecuted: false,
    amount: provenancedToTriState(item.amount),
  };
}

function buildDetailBlock(
  item: BriefPriorityItem,
  id: string,
  knownUnknowns: readonly string[],
  locale: McpAppLocale,
  asOfDate: string,
): TodaySummaryDetail {
  const text = priorityText(item, locale, asOfDate);
  const fields: Array<{ readonly label: string; readonly value: string }> = [
    { label: trLocale(locale, { es: "Prioridad", en: "Priority", sv: "Prioritet" }), value: priorityLabel(item.priority, locale) },
    { label: trLocale(locale, { es: "Por qué hoy", en: "Why prioritized", sv: "Orsak till prioritering" }), value: truncateBoundedText(text.why, 240) },
    {
      label: trLocale(locale, { es: "Importe asociado", en: "Associated amount", sv: "Kopplat belopp" }),
      value: formatPriorityAmount(item.amount, locale),
    },
    {
      label: trLocale(locale, { es: "Acción sugerida", en: "Suggested next action", sv: "Föreslaget nästa steg" }),
      value: truncateBoundedText(text.nextAction, 200),
    },
    {
      label: trLocale(locale, { es: "Herramienta recomendada", en: "Recommended tool", sv: "Rekommenderat verktyg" }),
      value: `${item.suggestedNextAction.recommendedTool} (requiresConfirmation=${String(item.suggestedNextAction.requiresConfirmation)}, autoExecuted=false)`,
    },
    {
      label: trLocale(locale, { es: "Escrituras ejecutadas", en: "Mutations executed", sv: "Utförda ändringar" }),
      value: "0",
    },
  ];

  const items: Array<Record<string, string>> = [
    ...item.recordRefs.map((ref) => ({
      kind: ref.type,
      reference: ref.id,
      detail: truncateBoundedText(refLabel(ref, locale), 120),
    })),
    ...knownUnknowns.slice(0, 4).map((u, idx) => ({
      kind: locale === "es" ? `incógnita_${idx + 1}` : locale === "sv" ? `lucka_${idx + 1}` : `unknown_${idx + 1}`,
      reference: "knownUnknown",
      detail: truncateBoundedText(u, 140),
    })),
  ];

  return {
    id,
    heading: truncateBoundedText(text.title, 120),
    subheading: trLocale(locale, {
      es: `${item.recordRefs.length} referencia(s) respaldadas · ${knownUnknowns.length} incógnita(s) declaradas`,
      en: `${item.recordRefs.length} record ref(s) · ${knownUnknowns.length} declared unknown(s)`,
      sv: `${item.recordRefs.length} ${item.recordRefs.length === 1 ? "postreferens" : "postreferenser"} · ${knownUnknowns.length} kända luckor`,
    }),
    fields,
    itemColumns: [
      { key: "kind", label: trLocale(locale, { es: "Tipo", en: "Type", sv: "Typ" }) },
      { key: "reference", label: trLocale(locale, { es: "Referencia", en: "Reference", sv: "Referens" }) },
      { key: "detail", label: trLocale(locale, { es: "Detalle / límite", en: "Detail / limit", sv: "Detalj / begränsning" }) },
    ],
    items,
    mutationsExecuted: 0,
  };
}

/**
 * Execute read-only Frihet daily brief synthesis for «Hoy» review UI & text fallback.
 */
export async function buildTodaySummary(
  client: IFrihetClient,
  input: TodaySummaryInput = {},
): Promise<TodaySummaryViewModel> {
  const locale: McpAppLocale = normalizeMcpAppLocale(input.locale);
  const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 15)));
  const staleAfterSeconds = typeof input.staleAfterDays === "number" && Number.isFinite(input.staleAfterDays)
    ? Math.max(60, Math.trunc(input.staleAfterDays * 86_400))
    : Math.max(1, Math.trunc(input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS));
  const fetchedAt = input.nowIso ?? new Date().toISOString();
  const asOfDate = fetchedAt.slice(0, 10);
  const demo = isDemoClientInstance(client);
  const source: "demo_fixture" | "live_api" = demo ? "demo_fixture" : "live_api";

  const query: Record<string, unknown> = {
    ...(input.itemId ? { itemId: input.itemId } : {}),
    ...(input.staleAfterDays !== undefined ? { staleAfterDays: input.staleAfterDays } : {}),
  };

  let workspaceCurrency = "EUR";
  let workspaceName: string | null = null;
  let workspaceZone: string | null = null;

  try {
    const ctx = await getCachedBusinessContext(client);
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

  let brief: DailyOperationalBrief;
  try {
    brief = await generateDailyOperationalBrief(client, {
      asOfDate,
      pageLimit: Math.max(limit, 20),
    });
  } catch (err) {
    const classified = classifyMcpAppClientError(err, locale);
    return emptyOrErrorEnvelope({
      locale,
      state: classified.state,
      error: classified.error,
      source,
      toolsUsed: ["get_business_context", "list_invoices", "list_quotes", "list_expenses", "list_clients"],
      fetchedAt,
      staleAfterSeconds,
      workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
      limit,
      query,
    });
  }

  const toolsUsed = Array.from(
    new Set([
      "get_business_context",
      ...Object.values(brief.coverage.resources).map((r) => r.sourceTool),
    ]),
  );

  const boundedPriorities = brief.priorities.slice(0, limit);
  const rows = boundedPriorities.map((item, idx) => projectPriorityRow(item, idx, locale, asOfDate));
  const unknownTexts = knownUnknownTexts(brief, locale);

  let detail: TodaySummaryDetail | null = null;
  let visibleRows = rows;

  if (input.itemId) {
    const idx = rows.findIndex((r) => r.id === input.itemId);
    if (idx === -1) {
      return emptyOrErrorEnvelope({
        locale,
        state: "error",
        error: {
          code: "not_found",
          message: trLocale(locale, {
            es: "Elemento prioritario no encontrado en el resumen «Hoy» actual.",
            en: "Priority item not found in current Today summary.",
            sv: "Prioriterad post hittades inte i den aktuella «Idag»-översikten.",
          }),
          remediation: trLocale(locale, {
            es: "Actualiza la vista de «Hoy» para ver los elementos vigentes.",
            en: "Refresh the Today summary view to inspect active priority items.",
            sv: "Uppdatera «Idag»-vyn för att visa aktuella prioriteringar.",
          }),
        },
        source,
        toolsUsed,
        fetchedAt,
        staleAfterSeconds,
        workspace: { name: workspaceName, currency: workspaceCurrency, fiscalZone: workspaceZone, language: locale },
        limit,
        query,
      });
    }
    detail = buildDetailBlock(boundedPriorities[idx], rows[idx].id, unknownTexts, locale, asOfDate);
    visibleRows = [rows[idx]];
  }

  const state: McpAppStateKind = visibleRows.length === 0 && !detail ? "empty" : "ready";
  const sep = brief.activitySeparation;
  const knownUnknowns = unknownTexts.map((u) => truncateBoundedText(u, 220));

  const cards = [
    {
      label: trLocale(locale, { es: "Prioridades hoy", en: "Today priorities", sv: "Dagens prioriteringar" }),
      value: `${visibleRows.length} / ${brief.priorities.length}`,
      note: brief.coverage.isPartial
        ? trLocale(locale, { es: "Muestra parcial (paginar)", en: "Partial sample (paginated)", sv: "Delurval (sidindelat)" })
        : trLocale(locale, { es: `Cobertura completa (${asOfDate})`, en: `Full coverage (${asOfDate})`, sv: `Fullständig täckning (${asOfDate})` }),
    },
    {
      label: trLocale(locale, { es: "Emitidas pendientes (nominal)", en: "Unpaid issued (nominal)", sv: "Obetalda utfärdade fakturor (nominellt)" }),
      value: formatPriorityAmount(sep.issuedActivity.unpaidNominalTotal, locale),
      note: trLocale(locale, {
        es: `${sep.issuedActivity.overdueNominalInvoicesCount} vencida(s) · sin cobros parciales`,
        en: `${sep.issuedActivity.overdueNominalInvoicesCount} overdue · partial payments unknown`,
        sv: `${sep.issuedActivity.overdueNominalInvoicesCount} ${sep.issuedActivity.overdueNominalInvoicesCount === 1 ? "förfallen" : "förfallna"} · delbetalningar ej kända`,
      }),
    },
    {
      label: trLocale(locale, { es: "Borradores (separados)", en: "Drafts (separated)", sv: "Utkast (separat)" }),
      value: locale === "sv"
        ? `${sep.draftActivity.invoiceDraftsCount} fakt. · ${sep.draftActivity.quoteDraftsCount} off.`
        : locale === "es"
          ? `${sep.draftActivity.invoiceDraftsCount} fact. · ${sep.draftActivity.quoteDraftsCount} pres.`
          : `${sep.draftActivity.invoiceDraftsCount} inv. · ${sep.draftActivity.quoteDraftsCount} quo.`,
      note: formatPriorityAmount(sep.draftActivity.invoiceDraftsTotal, locale),
    },
    {
      label: trLocale(locale, { es: "Gastos e incógnitas", en: "Expenses & unknowns", sv: "Utgifter och kända luckor" }),
      value: formatPriorityAmount(sep.recordedExpenses.expensesTotal, locale),
      note: trLocale(locale, {
        es: `${knownUnknowns.length} incógnita(s) · ${sep.recordedExpenses.pendingReviewCount} gasto(s) por revisar`,
        en: `${knownUnknowns.length} unknown(s) · ${sep.recordedExpenses.pendingReviewCount} expense(s) to review`,
        sv: `${knownUnknowns.length} kända luckor · ${sep.recordedExpenses.pendingReviewCount} ${sep.recordedExpenses.pendingReviewCount === 1 ? "utgift" : "utgifter"} att granska`,
      }),
    },
  ];

  const note = trLocale(locale, {
    es: "Resumen operativo «Hoy» en solo lectura: separa borradores de actividad emitida, muestra nominales sin asumir cobros parciales no consultados y declara incógnitas conocidas (0 escrituras).",
    en: "Read-only «Today» operational summary: separates drafts from issued activity, labels nominal unpaid balances without assuming unseen partial payments, and lists known unknowns (0 writes).",
    sv: "Skrivskyddad «Idag»-översikt: skiljer utkast från utfärdade fakturor, visar nominella utestående belopp utan att förutsätta delbetalningar som inte syns och redovisar kända luckor (0 ändringar).",
  });

  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "today-summary",
    state,
    locale,
    title: trLocale(locale, { es: "Resumen operativo «Hoy»", en: "Today Operational Summary", sv: "Daglig översikt «Idag»" }),
    subtitle: workspaceName
      ? `${workspaceName} · ${workspaceCurrency} · ${asOfDate}`
      : `${workspaceCurrency} · ${asOfDate}`,
    provenance: {
      source,
      tools: toolsUsed,
      fetchedAt,
      staleAfterSeconds,
      freshness: "fresh",
      coverageComplete: !brief.coverage.isPartial,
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
      total: brief.priorities.length,
      hasMore: false,
    },
    ...(Object.keys(query).length > 0 ? { query } : {}),
    data: {
      cards,
      columns: columnsForLocale(locale),
      rows: visibleRows,
      detail,
      knownUnknowns,
      mutationsExecuted: 0,
      isPartialCoverage: brief.coverage.isPartial,
      realOutstandingBalanceDeterminable: false,
      note,
    },
  };
}

function emptyOrErrorEnvelope(params: {
  locale: McpAppLocale;
  state: "expired" | "denied" | "error";
  error: McpAppEnvelopeBase<"today-summary", TodaySummaryPayload>["error"];
  source: "demo_fixture" | "live_api";
  toolsUsed: string[];
  fetchedAt: string;
  staleAfterSeconds: number;
  workspace: McpAppEnvelopeBase<"today-summary", TodaySummaryPayload>["workspace"];
  limit: number;
  query?: Record<string, unknown>;
}): TodaySummaryViewModel {
  return {
    schemaVersion: MCP_APP_VIEW_MODEL_VERSION,
    surface: "today-summary",
    state: params.state,
    locale: params.locale,
    title: trLocale(params.locale, { es: "Resumen operativo «Hoy»", en: "Today Operational Summary", sv: "Daglig översikt «Idag»" }),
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
    ...(params.query && Object.keys(params.query).length > 0 ? { query: params.query } : {}),
    error: params.error,
    data: {
      cards: [],
      columns: columnsForLocale(params.locale),
      rows: [],
      detail: null,
      knownUnknowns: [],
      mutationsExecuted: 0,
      isPartialCoverage: true,
      realOutstandingBalanceDeterminable: false,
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
export function formatTodaySummaryText(model: TodaySummaryViewModel): string {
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

  headerLines.push("", `### ${trLocale(model.locale, { es: "KPIs operativos", en: "Operational KPIs", sv: "Operativa nyckeltal" })}`);
  for (const card of model.data.cards) {
    headerLines.push(`- **${card.label}:** ${card.value}${card.note ? ` (${card.note})` : ""}`);
  }

  const bodyLines: string[] = [""];
  if (model.data.detail) {
    const d = model.data.detail;
    bodyLines.push(`### ${d.heading}`, `_${d.subheading}_`);
    for (const f of d.fields) bodyLines.push(`- **${f.label}:** ${f.value}`);
    if (d.items.length > 0) {
      bodyLines.push(`**${trLocale(model.locale, { es: "Referencias y límites", en: "References & limits", sv: "Referenser och begränsningar" })}:**`);
      for (const it of d.items) bodyLines.push(`- [${it.kind}] \`${it.reference}\`: ${it.detail}`);
    }
  } else if (model.data.rows.length > 0) {
    bodyLines.push(`### ${trLocale(model.locale, { es: "Prioridades", en: "Priorities", sv: "Prioriteringar" })} (${model.pagination.returned}/${model.pagination.total})`);
    for (const row of model.data.rows) {
      bodyLines.push(`- **[${row.cells.priority}]** ${row.cells.title} · ${row.cells.amount} → \`${row.cells.nextAction}\``);
    }
  } else {
    bodyLines.push(trLocale(model.locale, {
      es: "_Sin alertas prioritarias hoy._",
      en: "_No priority alerts for today._",
      sv: "_Inga prioriterade aviseringar idag._",
    }));
  }

  const footerLines: string[] = [];
  if (model.data.knownUnknowns.length > 0) {
    footerLines.push(`**${trLocale(model.locale, { es: "Incógnitas declaradas", en: "Known unknowns", sv: "Kända luckor" })}:**`);
    for (const u of model.data.knownUnknowns.slice(0, 3)) {
      footerLines.push(`- ${truncateBoundedText(u, 180)}`);
    }
  }
  footerLines.push(model.data.note, `Provenance: ${model.provenance.tools.join(", ")} @ ${model.provenance.fetchedAt}`);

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
