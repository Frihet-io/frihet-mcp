/**
 * Frihet Care — read-only contextual diagnostic contract (FRI-275).
 *
 * Explains why one case (an "expediente": a document id plus its kind) is blocked,
 * with the user's explicit consent for exactly that case and company, and without
 * changing anything. Contract: docs/care-diagnostic-contract.md.
 *
 * NOT registered as an MCP tool on any profile. Pure library: no logging, no
 * `node:*` import, Worker-compatible.
 *
 * Guarantees (each pinned by src/__tests__/care-diagnostic.test.ts):
 * - Read-only by type: the client parameter is `Pick<IFrihetClient, CareReadMethod>`,
 *   and every method in that set backs an MCP tool advertised `readOnlyHint: true`
 *   (`CARE_DIAGNOSTIC_READS`).
 * - Consent and session company are re-read before EVERY read and once more before
 *   answering; any change stops the diagnosis and no further data is read.
 * - The output is built only from the static tables below. No string from a record
 *   (notes, names, amounts, ids) is ever copied into it.
 * - A cause is `verified` only when the record data proves the condition; anything
 *   the public API cannot observe is `unknown` with a human route — never a guess.
 */

import type { IFrihetClient } from "./client-interface.js";
import { classifyToolRecovery } from "./recovery-ladder.js";

// ---------------------------------------------------------------- input

export type CareCaseKind = "invoice_correction_blocked" | "imported_invoice_history";

export interface CareCaseRef {
  readonly kind: CareCaseKind;
  /** Id of the document the case is about (for both kinds: an invoice id). */
  readonly documentId: string;
}

export interface CareConsent {
  readonly companyId: string;
  readonly caseRef: CareCaseRef;
  /** Anything other than "granted" is treated as revoked (fail closed). */
  readonly status: "granted" | "revoked";
}

export interface CareDiagnosticInput {
  /** Live read of the session's company. Re-read before every data read. */
  readonly sessionCompanyId: () => string | undefined;
  readonly caseRef: CareCaseRef;
  /** Live read of the consent object. `undefined` = withdrawn. Re-read before every data read. */
  readonly consent: () => CareConsent | undefined;
}

/** The only client methods the diagnostic may call, and the MCP tool each one backs. */
export const CARE_DIAGNOSTIC_READS = {
  getInvoice: "get_invoice",
  listSeries: "list_series",
} as const;

export type CareReadMethod = keyof typeof CARE_DIAGNOSTIC_READS;
export type CareReadClient = Pick<IFrihetClient, CareReadMethod>;

// ---------------------------------------------------------------- output

export type CareCauseCode =
  // invoice_correction_blocked
  | "original_not_eligible"
  | "complete_invoice_declaration_missing"
  | "correction_series_missing"
  | "activation_not_observable"
  // imported_invoice_history
  | "import_source_identity_missing"
  | "import_source_system_unknown"
  | "import_status_invalid"
  | "import_balance_inconsistent"
  | "no_import_finding"
  // any case
  | "not_evaluable"
  | "read_failed"
  | "stopped";

export type CareStopReason =
  | "case_invalid"
  | "consent_revoked"
  | "consent_out_of_scope"
  | "company_switched"
  | "session_expired"
  | "backend_unavailable";

export type CareNextStepCode =
  | "review_original_invoice"
  | "request_fiscal_review_keep_draft"
  | "configure_correction_series"
  | "keep_draft_contact_support"
  | "keep_record_do_not_reimport"
  | "retry_later"
  | "general_help";

export type CareHumanRouteCode = "workspace_admin" | "frihet_support";

export interface CareCopy {
  readonly es: string;
  readonly en: string;
}

export interface CareDiagnosis {
  readonly cause: { readonly status: "verified" | "unknown"; readonly code: CareCauseCode; readonly explanation: CareCopy };
  /** "current" = the fix is already available to the user today; otherwise "unknown". Never a guessed version. */
  readonly availableVersion: "current" | "unknown";
  readonly nextSafeStep: { readonly code: CareNextStepCode } & CareCopy;
  readonly humanRoute: { readonly code: CareHumanRouteCode } & CareCopy;
  readonly stopped?: { readonly reason: CareStopReason } & CareCopy;
}

// ---------------------------------------------------------------- copy (one voice: calm, no blame)

const CAUSE_COPY: Readonly<Record<CareCauseCode, CareCopy>> = {
  original_not_eligible: {
    es: "Esta factura no puede rectificarse: no es una factura original emitida y vigente.",
    en: "This invoice can't be corrected: it isn't an original issued invoice that is still in force.",
  },
  complete_invoice_declaration_missing: {
    es: "La factura original no quedó registrada como factura completa al emitirse, y la rectificación la necesita.",
    en: "The original invoice wasn't recorded as a complete invoice when it was issued, and the correction needs that.",
  },
  correction_series_missing: {
    es: "Falta una serie de rectificativas para facturas completas.",
    en: "There's no correction series for complete invoices yet.",
  },
  activation_not_observable: {
    es: "Todo lo que podemos comprobar está en orden. La causa restante no es visible desde aquí.",
    en: "Everything we can check is in order. The remaining cause isn't visible from here.",
  },
  import_source_identity_missing: {
    es: "Esta factura importada no conserva de qué sistema viene.",
    en: "This imported invoice doesn't keep a record of the system it came from.",
  },
  import_source_system_unknown: {
    es: "Esta factura importada indica un sistema de origen que no reconocemos.",
    en: "This imported invoice names a source system we don't recognise.",
  },
  import_status_invalid: {
    es: "El estado de esta factura importada no es uno de los estados de Frihet.",
    en: "This imported invoice's status isn't one of Frihet's statuses.",
  },
  import_balance_inconsistent: {
    es: "El estado y los importes cobrados o pendientes de esta factura importada no cuadran entre sí.",
    en: "This imported invoice's status and its paid or outstanding amounts don't match each other.",
  },
  no_import_finding: {
    es: "No vemos ningún problema de origen, estado o saldo en este registro.",
    en: "We don't see any source, status or balance issue in this record.",
  },
  not_evaluable: {
    es: "Faltan datos para comprobar este caso con seguridad.",
    en: "Some data is missing, so we can't check this case safely.",
  },
  read_failed: {
    es: "No hemos podido leer los datos de este caso ahora mismo.",
    en: "We couldn't read this case's data just now.",
  },
  stopped: {
    es: "El diagnóstico se ha detenido.",
    en: "The diagnosis stopped.",
  },
};

const NEXT_STEP_COPY: Readonly<Record<CareNextStepCode, CareCopy>> = {
  review_original_invoice: {
    es: "Comprueba que estás rectificando la factura original emitida. Un borrador se edita directamente, sin rectificativa.",
    en: "Check that you're correcting the original issued invoice. A draft can be edited directly, without a correction.",
  },
  request_fiscal_review_keep_draft: {
    es: "Conserva tu borrador y pide una revisión fiscal. No crees otro para reintentar.",
    en: "Keep your draft and ask for a fiscal review. There's no need to create another one to retry.",
  },
  configure_correction_series: {
    es: "Configura una serie de rectificativas para facturas completas en Ajustes → Facturación y selecciónala.",
    en: "Set up a correction series for complete invoices in Settings → Billing, then select it.",
  },
  keep_draft_contact_support: {
    es: "Conserva tu borrador tal como está y escribe a soporte. No crees otro para reintentar.",
    en: "Keep your draft as it is and contact support. There's no need to create another one to retry.",
  },
  keep_record_do_not_reimport: {
    es: "Deja el registro como está y no vuelvas a importar el archivo: duplicaría el histórico. Escribe a soporte.",
    en: "Leave the record as it is and don't import the file again: it would duplicate your history. Contact support.",
  },
  retry_later: {
    es: "Tu trabajo está a salvo. Vuelve a intentarlo en unos minutos.",
    en: "Your work is safe. Try again in a few minutes.",
  },
  general_help: {
    es: "Tu trabajo está a salvo y no hemos cambiado nada. Si lo necesitas, el centro de ayuda y soporte siguen disponibles.",
    en: "Your work is safe and nothing was changed. The help centre and support are still there if you need them.",
  },
};

const ROUTE_COPY: Readonly<Record<CareHumanRouteCode, CareCopy>> = {
  workspace_admin: {
    es: "La persona que gestiona los ajustes de facturación de tu empresa.",
    en: "Whoever manages your company's billing settings.",
  },
  frihet_support: {
    es: "Soporte de Frihet, desde la ayuda de la aplicación.",
    en: "Frihet support, from the in-app help.",
  },
};

const STOP_COPY: Readonly<Record<CareStopReason, CareCopy>> = {
  case_invalid: {
    es: "No reconocemos la referencia de este caso.",
    en: "We don't recognise this case reference.",
  },
  consent_revoked: {
    es: "Ya no tenemos tu permiso para revisar este caso, así que paramos aquí.",
    en: "We no longer have your permission to look at this case, so we've stopped here.",
  },
  consent_out_of_scope: {
    es: "El permiso concedido no cubre este caso, así que no lo revisamos.",
    en: "The permission you gave doesn't cover this case, so we haven't looked at it.",
  },
  company_switched: {
    es: "La empresa activa ha cambiado, así que paramos aquí.",
    en: "The active company changed, so we've stopped here.",
  },
  session_expired: {
    es: "Tu sesión ha caducado. Vuelve a iniciar sesión cuando quieras.",
    en: "Your session has expired. Sign in again whenever you're ready.",
  },
  backend_unavailable: {
    es: "Esta comprobación no está disponible ahora mismo.",
    en: "This check isn't available right now.",
  },
};

// ---------------------------------------------------------------- builders

function answer(
  status: "verified" | "unknown",
  code: CareCauseCode,
  availableVersion: "current" | "unknown",
  step: CareNextStepCode,
  route: CareHumanRouteCode,
): CareDiagnosis {
  return {
    cause: { status, code, explanation: CAUSE_COPY[code] },
    availableVersion,
    nextSafeStep: { code: step, ...NEXT_STEP_COPY[step] },
    humanRoute: { code: route, ...ROUTE_COPY[route] },
  };
}

function stop(reason: CareStopReason): CareDiagnosis {
  return { ...answer("unknown", "stopped", "unknown", "general_help", "frihet_support"), stopped: { reason, ...STOP_COPY[reason] } };
}

// ---------------------------------------------------------------- guards

const DOCUMENT_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const CASE_KINDS: ReadonlySet<string> = new Set<CareCaseKind>(["invoice_correction_blocked", "imported_invoice_history"]);

/** Consent + company check. Returns the stop reason, or null when reading may continue. */
function guard(input: CareDiagnosticInput, startCompanyId: string): CareStopReason | null {
  const consent = input.consent();
  if (!consent || consent.status !== "granted") return "consent_revoked";
  const session = input.sessionCompanyId();
  if (session !== startCompanyId || consent.companyId !== startCompanyId) return "company_switched";
  if (consent.caseRef?.kind !== input.caseRef.kind || consent.caseRef?.documentId !== input.caseRef.documentId) {
    return "consent_out_of_scope";
  }
  return null;
}

class Stop extends Error {
  constructor(readonly reason: CareStopReason) {
    super(reason);
  }
}

function statusOf(error: unknown): number | undefined {
  const code = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === "number" ? code : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { errorCode?: unknown } | null)?.errorCode;
  return typeof code === "string" ? code : undefined;
}

// ---------------------------------------------------------------- entry point

export async function runCareDiagnostic(client: CareReadClient, input: CareDiagnosticInput): Promise<CareDiagnosis> {
  const { caseRef } = input;
  if (!caseRef || !CASE_KINDS.has(caseRef.kind) || typeof caseRef.documentId !== "string" || !DOCUMENT_ID.test(caseRef.documentId)) {
    return stop("case_invalid");
  }
  const startCompanyId = input.sessionCompanyId();
  if (typeof startCompanyId !== "string" || startCompanyId.trim() === "") return stop("session_expired");
  const initial = guard(input, startCompanyId);
  if (initial) return stop(initial);

  /** Every read goes through here: guard first, then the read, mapping stop-class errors. */
  const read = async <T>(fn: () => Promise<T>): Promise<T> => {
    const reason = guard(input, startCompanyId);
    if (reason) throw new Stop(reason);
    try {
      return await fn();
    } catch (error) {
      const status = statusOf(error);
      if (status === 401) throw new Stop("session_expired");
      if (status === 404 || status === 405) throw new Stop("backend_unavailable");
      throw error;
    }
  };

  let result: CareDiagnosis;
  try {
    result =
      caseRef.kind === "invoice_correction_blocked"
        ? await diagnoseCorrectionBlocked(client, read, caseRef.documentId)
        : await diagnoseImportedHistory(client, read, caseRef.documentId);
  } catch (error) {
    if (error instanceof Stop) return stop(error.reason);
    const recovery = classifyToolRecovery({ statusCode: statusOf(error), errorCode: errorCodeOf(error) });
    return answer("unknown", "read_failed", "unknown", recovery.retryable ? "retry_later" : "general_help", "frihet_support");
  }
  // Consent or company may have changed during the last read: never answer from data read under a lost consent.
  const late = guard(input, startCompanyId);
  return late ? stop(late) : result;
}

type Read = <T>(fn: () => Promise<T>) => Promise<T>;
type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
const filled = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

// ---------------------------------------------------------------- case 1: correction blocked

/**
 * Mirror of Frihet-ERP `apps/erp/shared/rectificativaAuthorityContract.ts`
 * `hasCompleteInvoiceNatureProof` (origin/main). The proof is written at issuance
 * when the "I declare this document is a complete invoice" checkbox was ticked.
 */
function hasCompleteInvoiceNatureProof(invoice: Row): boolean {
  const proof = record(invoice.documentNatureFinal);
  return (
    invoice.documentNature === "complete" &&
    invoice.documentNumberFinal === true &&
    filled(invoice.documentNumber) &&
    proof.version === 1 &&
    proof.nature === "complete" &&
    proof.authority === "numbering-v1" &&
    proof.documentNumber === invoice.documentNumber
  );
}


async function diagnoseCorrectionBlocked(client: CareReadClient, read: Read, invoiceId: string): Promise<CareDiagnosis> {
  const invoice = record(await read(() => client.getInvoice(invoiceId)));
  if (!filled(invoice.status)) return answer("unknown", "not_evaluable", "unknown", "keep_draft_contact_support", "frihet_support");

  // Server: RECTIFICATION_ORIGINAL_INVALID (functions/src/rectificativaNumberingAuthority.ts).
  if (
    invoice.status === "draft" ||
    invoice.status === "cancelled" ||
    invoice.rectificativa != null ||
    invoice.source === "pos" ||
    invoice.type === "pos_receipt"
  ) {
    return answer("verified", "original_not_eligible", "current", "review_original_invoice", "frihet_support");
  }
  // Server: RECTIFICATION_ORIGINAL_NATURE_REQUIRED. The checkbox lives on the issuance form;
  // it cannot be ticked after the fact, so the safe step is a fiscal review.
  if (!hasCompleteInvoiceNatureProof(invoice)) {
    return answer("verified", "complete_invoice_declaration_missing", "unknown", "request_fiscal_review_keep_draft", "frihet_support");
  }

  // ERP dialog (RectificativaCreationDialog.tsx): a series with purpose "rectificativa" and
  // documentFamily "complete" must exist. Server: RECTIFICATION_SERIES_REQUIRED.
  const series = await read(() => client.listSeries());
  const rows = Array.isArray(series?.data) ? series.data : null;
  if (rows === null) return answer("unknown", "not_evaluable", "unknown", "keep_draft_contact_support", "frihet_support");
  const hasCorrectionSeries = rows.some((row) => {
    const entry = record(row);
    return entry.purpose === "rectificativa" && entry.documentFamily === "complete";
  });
  if (!hasCorrectionSeries) {
    return answer("verified", "correction_series_missing", "current", "configure_correction_series", "workspace_admin");
  }

  // Remaining server gate: users/{uid}/featureFlags/difference_rectificative_v1 (Admin-only,
  // RECTIFICATION_NOT_ACTIVATED). Not readable through the public API, so we never claim it.
  return answer("unknown", "activation_not_observable", "unknown", "keep_draft_contact_support", "frihet_support");
}

// ---------------------------------------------------------------- case 2: imported history

/** Frihet-ERP `apps/erp/shared/historicalImportBatchContract.ts` HistoricalImportSourceSystem. */
const IMPORT_SOURCE_SYSTEMS: ReadonlySet<string> = new Set(["csv", "holded", "google_sheets"]);
/** Frihet-ERP `apps/erp/lib/accounting/receivableOpenAmount.ts` INVOICE_STATUSES. */
const INVOICE_STATUSES: ReadonlySet<string> = new Set(["draft", "sent", "partial", "paid", "overdue", "cancelled"]);
/** Frihet-ERP `legacyPaymentSettlement.ts` SETTLEMENT_TOLERANCE (0.01) in cents. */
const TOLERANCE_CENTS = 1;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const cents = (value: number): number => Math.round(value * 100);

/**
 * Status/balance consistency, a subset of ERP `invoiceReceivable` (receivableOpenAmount.ts).
 * Mirrors R1, R2, R4, R6–R14 (R-numbers as in that file).
 * ponytail: gross = the stored `total`; the ERP recomputes it from the lines, and R3 (POS till)
 * and R5 (line-level input checks) are not mirrored. Out of scope here (contract doc, "Excluded").
 * Returns true (inconsistent), false (consistent) or null (cannot tell).
 */
function balanceInconsistent(invoice: Row): boolean | null {
  const status = invoice.status as string;
  if (status === "draft" || status === "cancelled") return false; // R1: not a receivable
  if (record(invoice.rectificativa).tipo === "S") return false; // R2: substitution formal zero
  if (invoice.paymentAuthorityVersion !== undefined && invoice.paymentAuthorityVersion !== null) return null; // R4
  if (!finite(invoice.total)) return null;
  const gross = cents(invoice.total);
  if (gross < 0) return false; // R6: negative total (credit) is not a receivable
  const basis: unknown = invoice.amountPaid ?? invoice.prepayment ?? 0;
  if (!finite(basis) || basis < 0) return true; // R7 invalid_paid_basis
  const paid = cents(basis);
  if (finite(invoice.amountPaid) && finite(invoice.prepayment) && cents(invoice.amountPaid) < cents(invoice.prepayment) - TOLERANCE_CENTS) {
    return null; // R8 paid_basis_below_prepayment
  }
  const deposits = invoice.depositSettlements;
  if (deposits !== undefined && deposits !== null && !(Array.isArray(deposits) && deposits.length === 0)) return null; // R9
  if (paid > gross + TOLERANCE_CENTS) return true; // overpaid
  if (status === "paid" && paid < gross - TOLERANCE_CENTS) return true; // paid_by_status_amount_unrecorded
  if ((status === "sent" || status === "overdue") && finite(invoice.amountPaid) && paid > 0 && paid >= gross - TOLERANCE_CENTS) {
    return true; // reopened_with_full_paid_basis
  }
  if (status === "partial" && paid <= 0) return true; // partial_without_paid_amount
  const open = status === "paid" ? 0 : Math.max(0, gross - paid);
  if (invoice.outstandingAmount !== undefined && invoice.outstandingAmount !== null) {
    if (!finite(invoice.outstandingAmount)) return true; // corrupt cache
    if (Math.abs(cents(invoice.outstandingAmount) - open) > TOLERANCE_CENTS) return true; // cacheDisagrees
  }
  return false;
}

async function diagnoseImportedHistory(client: CareReadClient, read: Read, invoiceId: string): Promise<CareDiagnosis> {
  const invoice = record(await read(() => client.getInvoice(invoiceId)));
  const importedAtSet = filled(invoice.importedAt);
  const sourceSet = filled(invoice.source);

  // ERP getHistoricalImportIssuanceIssue → IMPORTED_INVOICE_PROVENANCE_UNRESOLVED.
  if (!sourceSet && importedAtSet && invoice.documentNumberFinal !== true) {
    return answer("verified", "import_source_identity_missing", "unknown", "keep_record_do_not_reimport", "frihet_support");
  }
  const imported = invoice.source === "historical_import" || importedAtSet;
  if (!imported) return answer("unknown", "no_import_finding", "unknown", "general_help", "frihet_support");

  if (invoice.source === "historical_import" && !(typeof invoice.sourceSystem === "string" && IMPORT_SOURCE_SYSTEMS.has(invoice.sourceSystem))) {
    return answer("verified", "import_source_system_unknown", "unknown", "keep_record_do_not_reimport", "frihet_support");
  }
  if (typeof invoice.status !== "string" || !INVOICE_STATUSES.has(invoice.status)) {
    return answer("verified", "import_status_invalid", "unknown", "keep_record_do_not_reimport", "frihet_support");
  }
  const balance = balanceInconsistent(invoice);
  if (balance === null) return answer("unknown", "not_evaluable", "unknown", "keep_record_do_not_reimport", "frihet_support");
  if (balance) {
    return answer("verified", "import_balance_inconsistent", "unknown", "keep_record_do_not_reimport", "frihet_support");
  }
  return answer("unknown", "no_import_finding", "unknown", "general_help", "frihet_support");
}
