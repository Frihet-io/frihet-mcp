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
  | "today-summary";

export type McpAppStateKind =
  | "ready"
  | "empty"
  | "error"
  | "denied"
  | "expired"
  | "stale";

export type McpAppLocale = "es" | "en";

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
    return locale === "es" ? "Sin dato" : "Missing";
  }
  if (triState.kind === "unavailable") {
    return locale === "es" ? "No disponible" : "Unavailable";
  }
  return formatCurrencyScalar(triState.amount, triState.currency, locale);
}

export function formatCurrencyScalar(amount: number, currency: string, locale: McpAppLocale): string {
  try {
    return new Intl.NumberFormat(locale === "es" ? "es-ES" : "en-US", {
      style: "currency",
      currency: currency || "EUR",
      maximumFractionDigits: 2,
      minimumFractionDigits: 2,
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
        message: locale === "es"
          ? "La sesión ha caducado o la credencial fue revocada."
          : "Session expired or credentials were revoked.",
        remediation: locale === "es"
          ? "Vuelve a autenticar o renueva la API key de Frihet antes de reintentar."
          : "Reconnect or refresh your Frihet credential before retrying.",
      },
    };
  }
  if (status === 403 || code === "FORBIDDEN") {
    return {
      state: "denied",
      error: {
        code: "denied",
        message: locale === "es"
          ? "Permisos insuficientes o recurso fuera del espacio de trabajo autorizado."
          : "Insufficient workspace permissions or plan scope for this resource.",
        remediation: locale === "es"
          ? "Comprueba el workspace activo y los permisos del usuario; no reintentes en bucle."
          : "Verify your active workspace and role permissions; do not retry in a loop.",
      },
    };
  }
  if (status === 404 || code === "NOT_FOUND") {
    return {
      state: "error",
      error: {
        code: "not_found",
        message: locale === "es"
          ? "Registro no encontrado en el espacio de trabajo autorizado."
          : "Record not found in the authorized workspace.",
        remediation: locale === "es"
          ? "Verifica el identificador o lista de nuevo los registros disponibles."
          : "Verify the identifier or refresh the authorized list.",
      },
    };
  }
  if (status === 501 || code === "NOT_DEPLOYED" || /not deployed/iu.test(msg)) {
    return {
      state: "error",
      error: {
        code: "unavailable",
        message: locale === "es"
          ? "Este servicio o módulo no está disponible en el entorno conectado."
          : "This capability is not deployed or enabled for this workspace.",
        remediation: locale === "es"
          ? "Revisa si el módulo está activo en Frihet antes de consultarlo."
          : "Verify workspace enablement in Frihet before querying again.",
      },
    };
  }
  return {
    state: "error",
    error: {
      code: "error",
      message: locale === "es"
        ? "No se pudo cargar la vista desde Frihet en este momento."
        : "Unable to load this Frihet view right now.",
      remediation: locale === "es"
        ? "Reintenta una vez más o consulta la herramienta de lectura correspondiente."
        : "Retry once or inspect the underlying read-only tool.",
    },
  };
}
