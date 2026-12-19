/**
 * Shared versioned view-model contract and tri-state epistemic helpers for
 * Frihet MCP Apps surfaces (#351).
 *
 * Guarantees:
 * - Zero conflation between explicit `0`, `missing`, and `unavailable` amounts.
 * - Cross-currency totals are never summed across distinct currencies.
 * - Explicit state & provenance across `live_api` and `demo_fixture`.
 * - Sanitized error mapping (`expired`, `denied`, `error`) with zero secret echo.
 */

import {
  resolveDocumentAmount,
  type CurrencyBucketAmount,
  type ProvenancedAmount,
} from "../workflows/daily-operational-brief.js";

export const MCP_APP_VIEW_MODEL_VERSION = 1 as const;
export const DEFAULT_STALE_AFTER_SECONDS = 300;
export const MAX_VIEW_MODEL_TEXT_LENGTH = 280;

export type McpAppSurfaceId =
  | "invoice-review"
  | "reconciliation-review"
  | "expense-review"
  | "today-summary"
  | "monthly-billing-review";

export type McpAppStateKind =
  | "ready"
  | "empty"
  | "error"
  | "denied"
  | "expired"
  | "stale";

export const MCP_APP_LOCALES = [
  "es",
  "en",
  "sv",
  "pt-BR",
  "fr",
  "de",
  "it",
  "nb",
  "da",
  "fi",
  "nl",
  "tr",
  "pl",
  "ro",
  "el",
  "hu",
  "ja",
] as const;

export type McpAppLocale = (typeof MCP_APP_LOCALES)[number];

const BCP47_LOCALE_TAGS: Readonly<Record<McpAppLocale, string>> = {
  es: "es-ES",
  en: "en-US",
  sv: "sv-SE",
  "pt-BR": "pt-BR",
  fr: "fr-FR",
  de: "de-DE",
  it: "it-IT",
  nb: "nb-NO",
  da: "da-DK",
  fi: "fi-FI",
  nl: "nl-NL",
  tr: "tr-TR",
  pl: "pl-PL",
  ro: "ro-RO",
  el: "el-GR",
  hu: "hu-HU",
  ja: "ja-JP",
};

export function normalizeMcpAppLocale(raw: unknown): McpAppLocale {
  if (typeof raw !== "string") return "es";
  const trimmed = raw.trim();
  if ((MCP_APP_LOCALES as readonly string[]).includes(trimmed)) {
    return trimmed as McpAppLocale;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("pt")) return "pt-BR";
  if (lower === "no" || lower.startsWith("nb") || lower.startsWith("nn")) return "nb";
  const short = lower.split("-")[0] ?? "";
  if ((MCP_APP_LOCALES as readonly string[]).includes(short)) {
    return short as McpAppLocale;
  }
  return "es";
}

export function trLocale<T>(
  locale: McpAppLocale,
  copy: { readonly es: T; readonly en: T; readonly sv: T } & Partial<Record<McpAppLocale, T>>,
): T {
  const override = copy[locale];
  return override !== undefined ? override : copy.en;
}

export type TriStateAmount =
  | {
      readonly kind: "value";
      readonly amount: number;
      readonly currency: string;
      readonly provenance: string;
      readonly sourceField: string;
      readonly semantics?: string;
    }
  | {
      readonly kind: "missing";
      readonly amount: null;
      readonly currency: string | null;
      readonly provenance: "missing";
      readonly sourceField: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "unavailable";
      readonly amount: null;
      readonly currency: string | null;
      readonly provenance: "unavailable";
      readonly sourceField: string;
      readonly reason?: string;
    };

export interface McpAppProvenance {
  readonly source: "live_api" | "demo_fixture";
  readonly tools: readonly string[];
  readonly fetchedAt: string;
  readonly staleAfterSeconds: number;
  readonly freshness: "fresh" | "stale";
  readonly coverageComplete: boolean;
  readonly demoNotice?: string;
}

export interface McpAppPagination {
  readonly limit: number;
  readonly offset: number;
  readonly returned: number;
  readonly total: number;
  readonly hasMore: boolean;
}

export interface McpAppWorkspaceMeta {
  readonly name: string | null;
  readonly currency: string;
  readonly fiscalZone: string | null;
  readonly language: McpAppLocale;
}

export interface McpAppErrorInfo {
  readonly code: "expired" | "denied" | "not_found" | "unavailable" | "error";
  readonly message: string;
  readonly remediation: string;
}

export interface McpAppEnvelopeBase<
  TSurface extends McpAppSurfaceId,
  TPayload,
> {
  readonly schemaVersion: typeof MCP_APP_VIEW_MODEL_VERSION;
  readonly surface: TSurface;
  readonly state: McpAppStateKind;
  readonly locale: McpAppLocale;
  readonly title: string;
  readonly subtitle: string;
  readonly provenance: McpAppProvenance;
  readonly workspace: McpAppWorkspaceMeta;
  readonly pagination: McpAppPagination;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly error?: McpAppErrorInfo;
  readonly data: TPayload;
}

export function truncateBoundedText(value: unknown, maxLen = MAX_VIEW_MODEL_TEXT_LENGTH): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Parse a numeric money scalar strictly: `0` stays `kind: "value"` (`0`),
 * `undefined`/`null` on optional fields become `missing`, and corrupt non-numeric
 * values become `unavailable`.
 */
export function parseTriStateScalar(
  raw: unknown,
  currency: string | null,
  sourceField: string,
  options?: { readonly missingWhenAbsent?: boolean; readonly semantics?: string },
): TriStateAmount {
  if (raw === undefined || raw === null || raw === "") {
    if (options?.missingWhenAbsent !== false) {
      return {
        kind: "missing",
        amount: null,
        currency,
        provenance: "missing",
        sourceField,
      };
    }
    return {
      kind: "unavailable",
      amount: null,
      currency,
      provenance: "unavailable",
      sourceField,
    };
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return {
      kind: "value",
      amount: Math.round(raw * 100) / 100,
      currency: currency ?? "EUR",
      provenance: "stored_field",
      sourceField,
      ...(options?.semantics ? { semantics: options.semantics } : {}),
    };
  }
  return {
    kind: "unavailable",
    amount: null,
    currency,
    provenance: "unavailable",
    sourceField,
    reason: "non_numeric_or_corrupt_value",
  };
}

/**
 * Resolve a document total reusing canonical `resolveDocumentAmount`, returning
 * an explicit TriStateAmount without ever collapsing missing/corrupt data to `0`.
 */
export function resolveTriStateDocumentTotal(
  doc: Record<string, unknown>,
  defaultCurrency: string,
): TriStateAmount {
  const resolved: ProvenancedAmount = resolveDocumentAmount(doc, defaultCurrency);
  if (resolved.amount !== null && Number.isFinite(resolved.amount)) {
    return {
      kind: "value",
      amount: resolved.amount,
      currency: resolved.currency,
      provenance: resolved.provenance,
      sourceField: resolved.fieldOrFormula,
    };
  }
  return {
    kind: "unavailable",
    amount: null,
    currency: typeof doc.currency === "string" ? doc.currency : defaultCurrency,
    provenance: "unavailable",
    sourceField: resolved.fieldOrFormula,
    reason: "missing_or_uncalculable_total",
  };
}

/** Group valid finite document amounts by ISO currency without summing cross-currency. */
export function accumulateCurrencyBuckets(
  entries: ReadonlyArray<{ readonly triState: TriStateAmount }>,
): Record<string, CurrencyBucketAmount> {
  const buckets: Record<string, { amount: number; count: number; provenance: "stored_field" | "derived_from_items" }> = {};
  for (const { triState } of entries) {
    if (triState.kind !== "value") continue;
    const prev = buckets[triState.currency] ?? {
      amount: 0,
      count: 0,
      provenance: triState.provenance === "derived_from_items" ? "derived_from_items" : "stored_field",
    };
    buckets[triState.currency] = {
      amount: Math.round((prev.amount + triState.amount) * 100) / 100,
      count: prev.count + 1,
      provenance: triState.provenance === "derived_from_items" ? "derived_from_items" : prev.provenance,
    };
  }
  return Object.fromEntries(
    Object.entries(buckets).map(([currency, bucket]) => [
      currency,
      {
        amount: bucket.amount,
        currency,
        provenance: bucket.provenance,
        documentCount: bucket.count,
      },
    ]),
  );
}

export function formatMoneyTriState(triState: TriStateAmount, locale: McpAppLocale): string {
  if (triState.kind === "missing") {
    if (triState.reason === "draft_not_issued") {
      return trLocale(locale, {
        es: "No aplica",
        en: "Not applicable",
        sv: "Ej tillämpligt",
        "pt-BR": "Não aplicável",
        fr: "Non applicable",
        de: "Nicht zutreffend",
        it: "Non applicabile",
        nb: "Ikke aktuelt",
        da: "Ikke relevant",
        fi: "Ei sovellu",
        nl: "Niet van toepassing",
        tr: "Geçerli değil",
        pl: "Nie dotyczy",
        ro: "Nu se aplică",
        el: "Δεν ισχύει",
        hu: "Nem alkalmazható",
        ja: "対象外",
      });
    }
    return trLocale(locale, {
      es: "Sin dato",
      en: "Missing",
      sv: "Saknas",
      "pt-BR": "Ausente",
      fr: "Manquant",
      de: "Fehlend",
      it: "Mancante",
      nb: "Mangler",
      da: "Mangler",
      fi: "Puuttuu",
      nl: "Ontbreekt",
      tr: "Eksik",
      pl: "Brak",
      ro: "Lipsă",
      el: "Λείπει",
      hu: "Hiányzik",
      ja: "未入力",
    });
  }
  if (triState.kind === "unavailable") {
    if (triState.reason === "partial_paid_amount_unknown") {
      return trLocale(locale, {
        es: "Saldo parcial sin importe",
        en: "Partial balance unknown",
        sv: "Delsaldo okänt",
        "pt-BR": "Saldo parcial desconhecido",
        fr: "Solde partiel inconnu",
        de: "Teilbetrag unbekannt",
        it: "Saldo parziale sconosciuto",
        nb: "Delbetaling ukjent",
        da: "Delbetaling ukendt",
        fi: "Osamaksu tuntematon",
        nl: "Deelsaldo onbekend",
        tr: "Kısmi bakiye bilinmiyor",
        pl: "Nieznane saldo częściowe",
        ro: "Sold parțial necunoscut",
        el: "Άγνωστο μερικό υπόλοιπο",
        hu: "Részösszeg ismeretlen",
        ja: "一部入金残高不明",
      });
    }
    return trLocale(locale, {
      es: "No disponible",
      en: "Unavailable",
      sv: "Ej tillgängligt",
      "pt-BR": "Indisponível",
      fr: "Indisponible",
      de: "Nicht verfügbar",
      it: "Non disponibile",
      nb: "Utilgjengelig",
      da: "Ikke tilgængelig",
      fi: "Ei saatavilla",
      nl: "Niet beschikbaar",
      tr: "Kullanılamıyor",
      pl: "Niedostępne",
      ro: "Indisponibil",
      el: "Μη διαθέσιμο",
      hu: "Nem elérhető",
      ja: "利用不可",
    });
  }
  return formatCurrencyScalar(triState.amount, triState.currency, locale);
}

export function formatCurrencyScalar(amount: number, currency: string, locale: McpAppLocale): string {
  try {
    const bcp47 = BCP47_LOCALE_TAGS[locale] ?? "en-US";
    return new Intl.NumberFormat(bcp47, {
      style: "currency",
      currency: currency || "EUR",
      maximumFractionDigits: 2,
      minimumFractionDigits: 2,
      useGrouping: "always" as unknown as boolean,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency || "EUR"}`;
  }
}

export function daysOverdueFrom(dueDate: string | null | undefined, asOfDate: string): number | null {
  if (!dueDate || typeof dueDate !== "string") return null;
  const dueMs = Date.parse(dueDate.slice(0, 10));
  const refMs = Date.parse(asOfDate.slice(0, 10));
  if (!Number.isFinite(dueMs) || !Number.isFinite(refMs)) return null;
  const diff = Math.floor((refMs - dueMs) / 86_400_000);
  return diff > 0 ? diff : 0;
}

export function isDemoClientInstance(client: unknown): boolean {
  if (!client || typeof client !== "object") return false;
  const candidate = client as { isDemoClient?: unknown; constructor?: { name?: string } };
  return candidate.isDemoClient === true || candidate.constructor?.name === "DemoFrihetClient";
}

/**
 * Sanitized classification of upstream API / auth failures into MCP App view states.
 */
export function classifyMcpAppClientError(
  error: unknown,
  locale: McpAppLocale,
): { readonly state: "expired" | "denied" | "error"; readonly error: McpAppErrorInfo } {
  const errObj = typeof error === "object" && error !== null
    ? (error as {
        statusCode?: unknown;
        status?: unknown;
        code?: unknown;
        errorCode?: unknown;
        message?: unknown;
      })
    : undefined;
  const status = typeof errObj?.statusCode === "number"
    ? errObj.statusCode
    : typeof errObj?.status === "number"
      ? errObj.status
      : undefined;
  const code = typeof errObj?.code === "string"
    ? errObj.code
    : typeof errObj?.errorCode === "string"
      ? errObj.errorCode
      : "";
  const msg = error instanceof Error ? error.message : String(error ?? "");

  if (status === 401 || code === "UNAUTHORIZED") {
    return {
      state: "expired",
      error: {
        code: "expired",
        message: trLocale(locale, {
          es: "La sesión ha caducado o la credencial fue revocada.",
          en: "Session expired or credentials were revoked.",
          sv: "Sessionen har gått ut eller så har autentiseringsuppgiften återkallats.",
        }),
        remediation: trLocale(locale, {
          es: "Vuelve a autenticar o renueva la API key de Frihet antes de reintentar.",
          en: "Reconnect or refresh your Frihet credential before retrying.",
          sv: "Logga in igen eller förnya din Frihet-autentisering innan du försöker igen.",
        }),
      },
    };
  }
  if (status === 403 || code === "FORBIDDEN") {
    return {
      state: "denied",
      error: {
        code: "denied",
        message: trLocale(locale, {
          es: "Permisos insuficientes o recurso fuera del espacio de trabajo autorizado.",
          en: "Insufficient workspace permissions or plan scope for this resource.",
          sv: "Otillräckliga behörigheter eller resurs utanför auktoriserad arbetsyta.",
        }),
        remediation: trLocale(locale, {
          es: "Comprueba el workspace activo y los permisos del usuario; no reintentes en bucle.",
          en: "Verify your active workspace and role permissions; do not retry in a loop.",
          sv: "Kontrollera aktiv arbetsyta och användarbehörighet; undvik upprepade försök i loop.",
        }),
      },
    };
  }
  if (status === 404 || code === "NOT_FOUND") {
    return {
      state: "error",
      error: {
        code: "not_found",
        message: trLocale(locale, {
          es: "Registro no encontrado en el espacio de trabajo autorizado.",
          en: "Record not found in the authorized workspace.",
          sv: "Posten hittades inte i den auktoriserade arbetsytan.",
        }),
        remediation: trLocale(locale, {
          es: "Verifica el identificador o lista de nuevo los registros disponibles.",
          en: "Verify the identifier or refresh the authorized list.",
          sv: "Kontrollera ID:t eller ladda om listan med tillgängliga poster.",
        }),
      },
    };
  }
  if (status === 501 || code === "NOT_DEPLOYED" || /not deployed/iu.test(msg)) {
    return {
      state: "error",
      error: {
        code: "unavailable",
        message: trLocale(locale, {
          es: "Este servicio o módulo no está disponible en el entorno conectado.",
          en: "This capability is not deployed or enabled for this workspace.",
          sv: "Den här funktionen är inte driftsatt eller aktiverad för arbetsytan.",
        }),
        remediation: trLocale(locale, {
          es: "Revisa si el módulo está activo en Frihet antes de consultarlo.",
          en: "Verify workspace enablement in Frihet before querying again.",
          sv: "Kontrollera att modulen är aktiverad i Frihet innan du försöker igen.",
        }),
      },
    };
  }
  return {
    state: "error",
    error: {
      code: "error",
      message: trLocale(locale, {
        es: "No se pudo cargar la vista desde Frihet en este momento.",
        en: "Unable to load this Frihet view right now.",
        sv: "Kunde inte läsa in den här Frihet-vyn just nu.",
      }),
      remediation: trLocale(locale, {
        es: "Reintenta una vez más o consulta la herramienta de lectura correspondiente.",
        en: "Retry once or inspect the underlying read-only tool.",
        sv: "Försök igen en gång eller kontrollera motsvarande skrivskyddade verktyg.",
      }),
    },
  };
}
