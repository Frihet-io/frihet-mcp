/**
 * Frihet Care — read-only contextual diagnostic contract (FRI-275).
 *
 * Explains why one case (an "expediente": a document id plus its kind) is blocked,
 * with the user's explicit consent for exactly that case and company, and without
 * changing anything. Contract: docs/care-diagnostic-contract.md.
 *
 * NOT registered as an MCP tool on any profile. Pure library: no logging, no
 * `node:*` import, Worker-compatible. It is compiled into dist/, so it ships in the
 * npm tarball and can be deep-imported; nothing in the package imports it.
 *
 * Guarantees (each pinned by src/__tests__/care-diagnostic.test.ts):
 * - Read-only by type: the client parameter is `Pick<IFrihetClient, CareReadMethod>`,
 *   and every method in that set backs an MCP tool advertised `readOnlyHint: true`
 *   (`CARE_DIAGNOSTIC_READS`).
 * - One network attempt per read: the client must report `maxRetries === 0`
 *   (FrihetClientOptions.maxRetries), otherwise the diagnosis stops before reading.
 *   This is a PRECONDITION checked on the client object passed in, not a property of
 *   the transport: a wrapper that reports 0 and retries underneath is not detected.
 *   When it holds, consent and company, re-read before EVERY read and once more
 *   before answering, are checked before every request that goes on the wire.
 * - The output is built only from copies of the static tables below. No string from
 *   a record (notes, names, emails, amounts, ids) is ever copied into it.
 * - A cause is `verified` only when the record data proves the condition; anything
 *   the public API cannot observe is `unknown` with a human route — never a guess.
 *   Every top-level record field read is pinned as exposed by the ERP public API in
 *   src/__tests__/fixtures/care-diagnostic-exposed-fields.json.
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
  /**
   * The company whose API credential the integrator used to build `client`.
   * INTEGRATOR PRECONDITION, not verifiable here: the public API exposes no company
   * identity (ERP functions/src/publicApi.ts `GET /v1/context` returns a business
   * name and tax id, no id), so the library can only compare this declared value
   * with the session and the consent. A client built with another company's key
   * would read that company's data.
   */
  readonly clientCompanyId: string;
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
/** `maxRetries` must be 0 at run time (`new FrihetClient(key, url, { maxRetries: 0 })`). */
export type CareReadClient = Pick<IFrihetClient, CareReadMethod> & { readonly maxRetries: number };

// ---------------------------------------------------------------- output

export type CareCauseCode =
  // invoice_correction_blocked
  | "original_not_eligible"
  | "original_is_simplified"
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
  | "choose_issued_original_contact_support"
  | "request_fiscal_review_keep_draft"
  | "configure_series_and_contact_support"
  | "keep_draft_contact_support"
  | "keep_record_do_not_reimport"
  | "retry_later"
  | "general_help";

export type CareHumanRouteCode = "frihet_support";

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
  original_is_simplified: {
    es: "La factura original es simplificada, y este tipo de rectificación solo admite facturas completas.",
    en: "The original is a simplified invoice, and this kind of correction only accepts complete invoices.",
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

/**
 * Issuing a correction is refused first of all when it is not switched on for the
 * workspace (ERP rectificativaNumberingAuthority.ts:153, RECTIFICATION_NOT_ACTIVATED),
 * and that switch is not readable through the public API. Every next step that leads
 * to issuing a correction says so and hands over to support.
 */
const ACTIVATION_UNVERIFIABLE: CareCopy = {
  es: " No podemos comprobar desde aquí si la emisión de rectificativas está activada en tu espacio, y es lo primero que se comprueba al emitirla: escribe a soporte antes de reintentar.",
  en: " We can't check from here whether issuing corrections is switched on for your workspace, and that is checked first when you issue one: contact support before you try again.",
};

const NEXT_STEP_COPY: Readonly<Record<CareNextStepCode, CareCopy>> = {
  review_original_invoice: {
    es: "Es un borrador: edítalo directamente, sin rectificativa.",
    en: "It's a draft: edit it directly, without a correction.",
  },
  choose_issued_original_contact_support: {
    es: "Comprueba que estás rectificando la factura original emitida y vigente." + ACTIVATION_UNVERIFIABLE.es,
    en: "Check that you're correcting the original issued invoice that is still in force." + ACTIVATION_UNVERIFIABLE.en,
  },
  request_fiscal_review_keep_draft: {
    es: "Conserva tu borrador y pide una revisión fiscal. No crees otro para reintentar." + ACTIVATION_UNVERIFIABLE.es,
    en: "Keep your draft and ask for a fiscal review. There's no need to create another one to retry." + ACTIVATION_UNVERIFIABLE.en,
  },
  configure_series_and_contact_support: {
    es: "Quien gestiona la facturación puede configurar una serie de rectificativas para facturas completas en Ajustes → Facturación. Puede no bastar." + ACTIVATION_UNVERIFIABLE.es,
    en: "Whoever manages billing can set up a correction series for complete invoices in Settings → Billing. That may not be enough." + ACTIVATION_UNVERIFIABLE.en,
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
  frihet_support: {
    es: "Soporte de Frihet, desde la ayuda de la aplicación.",
    en: "Frihet support, from the in-app help.",
  },
};

const STOP_COPY: Readonly<Record<CareStopReason, CareCopy>> = {
  case_invalid: {
    es: "No podemos identificar con seguridad el registro de este caso.",
    en: "We can't safely identify the record for this case.",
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
  // Copies, never the table objects: a caller mutating its output must not change the next one.
  return {
    cause: { status, code, explanation: { ...CAUSE_COPY[code] } },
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
  // Each one against the company at start: switching session and consent together is still a switch.
  if (session !== startCompanyId || consent.companyId !== startCompanyId || input.clientCompanyId !== startCompanyId) {
    return "company_switched";
  }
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
  // A retrying client would send requests the guard never sees (FrihetClient retries 429s inside
  // one call). Refuse it before reading anything.
  if (client?.maxRetries !== 0) return stop("backend_unavailable");
  const startCompanyId = input.sessionCompanyId();
  if (typeof startCompanyId !== "string" || startCompanyId.trim() === "") return stop("session_expired");
  const initial = guard(input, startCompanyId);
  if (initial) return stop(initial);

  /** Every read goes through here: guard first, then ONE request, mapping stop-class errors. */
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

/** GET /invoices/{id}. A record for another id than the consented one is never diagnosed. */
async function readInvoice(client: CareReadClient, read: Read, invoiceId: string): Promise<Row> {
  const invoice = record(await read(() => client.getInvoice(invoiceId)));
  if (invoice.id !== invoiceId) throw new Stop("case_invalid");
  return invoice;
}

// ---------------------------------------------------------------- case 1: correction blocked

/**
 * Mirror of Frihet-ERP `apps/erp/shared/rectificativaAuthorityContract.ts:127`
 * `hasCompleteInvoiceNatureProof`. The proof is written at issuance when the
 * "I declare this document is a complete invoice" checkbox was ticked.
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

/**
 * Server order (ERP functions/src/rectificativaNumberingAuthority.ts `issueDifferenceRectificativa`):
 * activation :153 (unobservable) → … → original invalid :182 → nature :185 → issuer :197 → jurisdiction
 * :199 → … → series :308. Only a draft ORIGINAL (no `rectificativa`, not a POS document) is answered
 * without the activation caveat: it is edited, no correction is issued. Every other finding is a verified condition the server refuses on,
 * but never "the whole answer": `availableVersion` stays unknown and the route is support.
 */
async function diagnoseCorrectionBlocked(client: CareReadClient, read: Read, invoiceId: string): Promise<CareDiagnosis> {
  const invoice = await readInvoice(client, read, invoiceId);
  if (!filled(invoice.status)) return answer("unknown", "not_evaluable", "unknown", "keep_draft_contact_support", "frihet_support");

  // RECTIFICATION_ORIGINAL_INVALID (:179-182), the conditions readable from the record itself. A draft
  // that is itself a correction or a POS document is not an original: it falls here, never "current".
  const notOriginal = invoice.rectificativa != null || invoice.source === "pos" || invoice.type === "pos_receipt";
  if (invoice.status === "draft" && !notOriginal) {
    return answer("verified", "original_not_eligible", "current", "review_original_invoice", "frihet_support");
  }
  if (invoice.status === "draft" || invoice.status === "cancelled" || notOriginal) {
    return answer("verified", "original_not_eligible", "unknown", "choose_issued_original_contact_support", "frihet_support");
  }
  // :184-185 — DOCUMENT_NATURE_UNSUPPORTED for a simplified original, else RECTIFICATION_ORIGINAL_NATURE_REQUIRED.
  // The checkbox lives on the issuance form; it cannot be ticked after the fact.
  if (!hasCompleteInvoiceNatureProof(invoice)) {
    return invoice.documentNature === "simplified"
      ? answer("verified", "original_is_simplified", "unknown", "keep_draft_contact_support", "frihet_support")
      : answer("verified", "complete_invoice_declaration_missing", "unknown", "request_fiscal_review_keep_draft", "frihet_support");
  }

  // RECTIFICATION_SERIES_REQUIRED (:304-308); same filter as RectificativaCreationDialog.tsx:249-251.
  const series = await read(() => client.listSeries());
  const rows = Array.isArray(series?.data) ? series.data : null;
  if (rows === null) return answer("unknown", "not_evaluable", "unknown", "keep_draft_contact_support", "frihet_support");
  const hasCorrectionSeries = rows.some((row) => {
    const entry = record(row);
    return entry.purpose === "rectificativa" && entry.documentFamily === "complete";
  });
  if (!hasCorrectionSeries) {
    return answer("verified", "correction_series_missing", "unknown", "configure_series_and_contact_support", "frihet_support");
  }

  // Activation (users/{uid}/featureFlags/difference_rectificative_v1, Admin-only) and the issuer /
  // jurisdiction / payment-state gates need data this contract does not read: never claimed.
  return answer("unknown", "activation_not_observable", "unknown", "keep_draft_contact_support", "frihet_support");
}

// ---------------------------------------------------------------- case 2: imported history

/** Frihet-ERP `apps/erp/shared/historicalImportBatchContract.ts:34` HistoricalImportSourceSystem. */
const IMPORT_SOURCE_SYSTEMS: ReadonlySet<string> = new Set(["csv", "holded", "google_sheets"]);
/** Frihet-ERP `apps/erp/lib/accounting/receivableOpenAmount.ts:133` INVOICE_STATUSES. */
const INVOICE_STATUSES: ReadonlySet<string> = new Set(["draft", "sent", "partial", "paid", "overdue", "cancelled"]);
/** receivableOpenAmount.ts:144 POS_SETTLED_METHODS. */
const POS_SETTLED_METHODS: ReadonlySet<string> = new Set(["cash", "card", "card_external", "stripe_terminal"]);
/** receivableOpenAmount.ts:145 KITCHEN_SETTLED_METHODS. */
const KITCHEN_SETTLED_METHODS: ReadonlySet<string> = new Set(["cash", "card"]);
/** `apps/erp/lib/accounting/legacyPaymentSettlement.ts:37` SETTLEMENT_TOLERANCE (0.01) in cents. */
const TOLERANCE_CENTS = 1;
const ISO_CURRENCY = /^[A-Z]{3}$/u;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const absent = (value: unknown): boolean => value === undefined || value === null;
const percentage = (value: unknown): boolean => finite(value) && value >= 0 && value <= 100;
const optionalPercentage = (value: unknown): boolean => absent(value) || percentage(value);
const optionalMoney = (value: unknown): boolean => absent(value) || finite(value);
const cents = (value: number): number => Math.round(value * 100);

/** receivableOpenAmount.ts:250 hasOnlyCreditLines (R5a), condition for condition. */
function hasOnlyCreditLines(doc: Row): boolean {
  const items = doc.items;
  if (!Array.isArray(items) || items.length === 0) return false;
  let anyNegative = false;
  for (const raw of items) {
    const item = record(raw);
    if (raw !== item || !finite(item.quantity) || !finite(item.unitPrice)) return false;
    if (!optionalPercentage(item.taxRate) || !optionalPercentage(item.discount)) return false;
    const line = item.quantity * item.unitPrice;
    if (line > 0) return false;
    if (line < 0) anyNegative = true;
  }
  if (!anyNegative) return false;
  if (!optionalPercentage(doc.taxRate) || !optionalPercentage(doc.irpfRate ?? doc.withholdingRate)) return false;
  if (!optionalPercentage(doc.discountRate) || !optionalPercentage(doc.equivalenceSurchargeRate)) return false;
  if (!absent(doc.pricesIncludeTax) && typeof doc.pricesIncludeTax !== "boolean") return false;
  if (!absent(doc.compoundTaxes)) {
    if (!Array.isArray(doc.compoundTaxes)) return false;
    for (const tax of doc.compoundTaxes) if (record(tax) !== tax || !percentage(record(tax).rate)) return false;
  }
  return true;
}

/** receivableOpenAmount.ts:196 hasSoundCalculationInput (R5), condition for condition. */
function hasSoundCalculationInput(doc: Row): boolean {
  const items = doc.items;
  if (!Array.isArray(items) || items.length === 0) return false;
  if (!percentage(doc.taxRate) || !optionalPercentage(doc.irpfRate ?? doc.withholdingRate)) return false;
  if (!optionalPercentage(doc.discountRate) || !optionalPercentage(doc.equivalenceSurchargeRate)) return false;
  if (!absent(doc.pricesIncludeTax) && typeof doc.pricesIncludeTax !== "boolean") return false;
  for (const raw of items) {
    const item = record(raw);
    if (raw !== item || !finite(item.quantity) || !finite(item.unitPrice)) return false;
    if (!optionalPercentage(item.taxRate) || !optionalPercentage(item.discount)) return false;
  }
  if (!absent(doc.compoundTaxes)) {
    if (!Array.isArray(doc.compoundTaxes)) return false;
    for (const raw of doc.compoundTaxes) {
      const tax = record(raw);
      if (
        raw !== tax ||
        !filled(tax.name) ||
        !percentage(tax.rate) ||
        !finite(tax.order) ||
        !Number.isInteger(tax.order) ||
        tax.order < 0 ||
        typeof tax.isCompound !== "boolean"
      ) {
        return false;
      }
    }
  }
  return optionalMoney(doc.prepayment) && optionalMoney(doc.amountPaid) && optionalMoney(doc.outstandingAmount);
}

/**
 * Status/balance consistency against ERP `invoiceReceivable` (receivableOpenAmount.ts:321), whose rules
 * R1–R14 run in order and the first match wins. The rules that make a record "not a receivable" or
 * "UNKNOWN" for lack of sound input are mirrored BEFORE any inconsistency is reported: R1, R2, R3
 * (:348, POS refund credit notes — every `type: 'credit_note'` — and till-settled POS / kitchen
 * documents), R4 (:354), R5a/R5 (:357, credit-lines-only, zero-line cache, sound input, currency),
 * R6 and R9. R7, R10, R12 and R13 are also UNKNOWN in the ERP (it gives no open amount) and R11 is
 * PENDING: those, and R14's cache disagreement, are what is reported here as inconsistent.
 * ponytail: R6's gross is the engine recomputation from the lines (legacyPaymentSettlement.ts:185);
 * here it is the stored `total`. Inputs are R5-sound by then, but a stored total that disagrees with
 * its lines is not detected (contract doc, "Deliberately excluded"). A non-zero `prepayment` is
 * refused (null) because whether `total` is net or gross of it is not established here.
 * Returns true (inconsistent), false (not a receivable or consistent) or null (cannot tell).
 */
function balanceInconsistent(invoice: Row): boolean | null {
  const status = invoice.status as string;
  if (status === "draft" || status === "cancelled") return false; // R1
  if (record(invoice.rectificativa).tipo === "S") return false; // R2
  // R3: a POS refund credit note (:235), then the till (:275).
  if (invoice.type === "credit_note" || (invoice.source === "pos" && filled(invoice.originalSaleId))) return false;
  const method = typeof invoice.paymentMethod === "string" ? invoice.paymentMethod : "";
  if (invoice.source === "pos" || invoice.type === "pos_receipt") {
    return invoice.source === "pos" && invoice.type === "pos_receipt" && POS_SETTLED_METHODS.has(method) ? false : null;
  }
  if (invoice.source === "kitchen") return KITCHEN_SETTLED_METHODS.has(method) ? false : null;
  if (!absent(invoice.paymentAuthorityVersion)) return null; // R4
  // R5a, then R5.
  if (!absent(invoice.items) && !Array.isArray(invoice.items)) return null;
  if (hasOnlyCreditLines(invoice)) return false;
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const allZero = items.every((raw) => {
    const item = record(raw);
    return (finite(item.quantity) ? item.quantity : 0) * (finite(item.unitPrice) ? item.unitPrice : 0) === 0;
  });
  if (allZero && (!absent(invoice.amountPaid) || !absent(invoice.outstandingAmount))) return null; // zero_line_legacy_total
  if (!hasSoundCalculationInput(invoice)) return null;
  // The workspace default currency (used when the invoice has none) is not read here: absent = cannot tell.
  if (typeof invoice.currency !== "string" || !ISO_CURRENCY.test(invoice.currency.trim().toUpperCase())) return null;
  if (!absent(invoice.prepayment) && invoice.prepayment !== 0) return null;
  // R6 (stored total, see above)
  if (!finite(invoice.total)) return null;
  const gross = cents(invoice.total);
  if (gross < 0) return false;
  // R7: paidBasis (legacyPaymentSettlement.ts:120) = amountPaid ?? prepayment ?? 0; prepayment is 0 or absent here.
  const basis: unknown = invoice.amountPaid ?? 0;
  if (!finite(basis) || basis < 0) return true; // invalid_paid_basis
  const paid = cents(basis);
  // R8 cannot fire: prepayment is 0 or absent.
  const deposits = invoice.depositSettlements;
  if (!absent(deposits) && !(Array.isArray(deposits) && deposits.length === 0)) return null; // R9
  if (paid > gross + TOLERANCE_CENTS) return true; // R10 overpaid
  if (status === "paid" && paid < gross - TOLERANCE_CENTS) return true; // R11 paid_by_status_amount_unrecorded
  if ((status === "sent" || status === "overdue") && finite(invoice.amountPaid) && paid > 0 && paid >= gross - TOLERANCE_CENTS) {
    return true; // R12 reopened_with_full_paid_basis
  }
  if (status === "partial" && paid <= 0) return true; // R13 partial_without_paid_amount
  const open = status === "paid" ? 0 : Math.max(0, gross - paid); // R14
  if (finite(invoice.outstandingAmount) && Math.abs(cents(invoice.outstandingAmount) - open) > TOLERANCE_CENTS) {
    return true; // cacheDisagrees
  }
  return false;
}

async function diagnoseImportedHistory(client: CareReadClient, read: Read, invoiceId: string): Promise<CareDiagnosis> {
  const invoice = await readInvoice(client, read, invoiceId);
  const importedAtSet = filled(invoice.importedAt);
  const sourceSet = filled(invoice.source);

  // historicalImportBatchContract.ts:45 getHistoricalImportIssuanceIssue → IMPORTED_INVOICE_PROVENANCE_UNRESOLVED.
  // The ERP rule needs `importedAt` to be a string; the API turns a stored Timestamp into one too
  // (publicApi.ts:685), so for a Timestamp this finding can appear where the ERP rule would not fire.
  // The finding stated here (imported, no source recorded) holds either way.
  if (!sourceSet && importedAtSet && invoice.documentNumberFinal !== true) {
    return answer("verified", "import_source_identity_missing", "unknown", "keep_record_do_not_reimport", "frihet_support");
  }
  const imported = invoice.source === "historical_import" || importedAtSet;
  if (!imported) return answer("unknown", "no_import_finding", "unknown", "general_help", "frihet_support");

  // Only a source system that is present and outside the ERP type; an absent one is not a finding.
  if (invoice.source === "historical_import" && filled(invoice.sourceSystem) && !IMPORT_SOURCE_SYSTEMS.has(invoice.sourceSystem as string)) {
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
