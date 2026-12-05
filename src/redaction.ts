/**
 * Shared PII / credential redaction policy for the Frihet MCP server.
 *
 * Single source of truth for the set of field names that must never leave the
 * process in cleartext — government IDs (NIF/CIF/VAT), banking identifiers,
 * identity documents, internal trace/user identifiers, webhook signing secrets,
 * and auth tokens.
 *
 * Consumers:
 *   - server-composition.ts — applies the narrower policy subset
 *     (redactPolicyOutput: tax ids, bank identifiers, secrets, credentials) to
 *     every tool and resource result in EVERY profile, default included.
 *   - openai-profile.ts / google-profile.ts / muse-profile.ts /
 *     claude-output-privacy.ts — additionally strip the full list below from
 *     tool I/O on the reviewed profiles.
 *   - observability.ts  — redacts these from every Langfuse trace payload
 *     (non-mutating CLONE) so an external observability service never stores a
 *     taxId / secret / IBAN, regardless of profile mode.
 *
 * Zero runtime deps — safe in both Node.js (stdio) and Cloudflare Workers (edge).
 */

/** Sentinel left in place of a redacted value in cloned (tracing) payloads. */
export const REDACTED = "[redacted]";

/** Opaque backend correlation id (publicApi `meta.requestId` / `X-Request-Id`). */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Return a backend request id only when it is a short opaque token that is
 * safe to echo to an agent (no whitespace, no prose, no instructions).
 */
export function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value) ? value : undefined;
}

const MAX_SERVER_REMEDIATION_CHARS = 500;
const SERVER_REMEDIATION_PROSE_ALPHABET = /^[\p{L}\p{N} .,;:!?'"()_/*+\-]+$/u;
const LIVE_EINVOICE_SCOPE_REMEDIATION =
  "This API key requires the einvoice:read or einvoice:write scope to access e-invoicing endpoints. Add the scope when creating or updating the key.";
const OWNER_ACCESS_REMEDIATION = /^(?:Ask (?:a|the|your) workspace owner to (?:grant (?:you )?access to (?:this|the) (?:resource|feature|action)|grant (?:the )?required (?:scope|permission))|Contact (?:a|the|your) workspace owner to request access to (?:this|the) (?:resource|feature|action))\.$/iu;
const GENERIC_REMEDIATION_MESSAGES = new Set([
  "forbidden",
  "access denied",
  "access forbidden",
  "authorization failed",
  "not authorized",
]);

/**
 * Allowlist short, single-line human remediation prose for agent display.
 *
 * Server text is omitted unless it matches one of two explicit semantics: an
 * API-key scope instruction matching the ERP contract, or a conservative
 * workspace-owner access instruction. A small character alphabet and the
 * structural checks below are defense in depth. Rejection is intentional: an
 * omitted hint is safer than attempting to redact arbitrary backend prose.
 */
export function sanitizeServerRemediation(
  value: unknown,
  errorCode = "",
): string | undefined {
  if (typeof value !== "string") return undefined;
  const remediation = value.trim();
  if (!remediation || remediation.length > MAX_SERVER_REMEDIATION_CHARS) return undefined;
  if (!SERVER_REMEDIATION_PROSE_ALPHABET.test(remediation)) return undefined;

  const normalized = remediation.toLowerCase();
  if (
    normalized === errorCode.trim().toLowerCase()
    || GENERIC_REMEDIATION_MESSAGES.has(normalized)
  ) {
    return undefined;
  }
  if (
    remediation !== LIVE_EINVOICE_SCOPE_REMEDIATION
    && !OWNER_ACCESS_REMEDIATION.test(remediation)
  ) {
    return undefined;
  }

  const credentialOrInternalShape = [
    // Frihet API keys are `fri_` plus 32 random bytes encoded base64url (43 chars).
    /\bfri_[A-Za-z0-9_-]{32,128}(?=$|[^A-Za-z0-9_-])/u,
    // Header name is not required for a leaked bearer/basic credential to be dangerous.
    /\b(?:bearer|basic)\s+[A-Za-z0-9+/_-]{8,}={0,2}(?:\s|[.,;!?]|$)/iu,
    /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|client[_ -]?secret|password)\s*(?::|=|\bis\b|\bwas\b)\s*["']?\S+/iu,
    /\b(?:whsec_[A-Za-z0-9_-]+|ya29\.[A-Za-z0-9._-]+)\b/u,
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u,
    /(?:^|\s)at\s+(?:async\s+)?[^\s]+\s*\([^)]*:\d+(?::\d+)?\)/u,
    // Any whitespace-delimited absolute path is outside the remediation contract.
    /(?:^|[\s("'])\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/u,
    /(?:^|[\s("'])[A-Za-z]:\\/u,
    // Relative application/source paths (for example `src/auth.ts`).
    /(?:^|\s)(?:(?:\.\.?\/)?(?:src|lib|dist|build|node_modules|functions|workers)\/)[A-Za-z0-9_./-]+/iu,
    /\b[A-Za-z0-9_./-]+\.(?:c|m)?(?:j|t)sx?(?::\d+(?::\d+)?)?\b/u,
    /\b(?:node_modules|file:\/\/)/iu,
  ];
  if (credentialOrInternalShape.some((pattern) => pattern.test(remediation))) return undefined;
  return remediation;
}

/**
 * Field names whose VALUES must never appear in logs, traces, or any surface
 * outside the process boundary. Includes snake_case + locale synonyms because
 * the Frihet API may return any of them via `.passthrough()` schemas.
 */
export const SENSITIVE_FIELD_NAMES: readonly string[] = [
  "taxId", "tax_id",              // Primary field name + snake_case variant
  "taxIdNormalized", "tax_id_normalized", // Search-normalized government tax ID
  "clientTaxId", "client_tax_id", // Per-document client government tax ID
  "nif", "cif", "vatNumber",      // Spanish/EU synonyms for government tax ID
  "vat_number", "vatId", "vat_id",
  "secret",                       // Webhook signing credential
  "iban", "bankAccount",          // Banking identifiers
  "bank_account", "accountNumber",
  "idDocument", "documentNumber", // Guest/customer government document fields
  "passport", "passportNumber",
  "dni", "nationalId", "national_id",
  "ssn", "socialSecurityNumber", "social_security_number",
  "apiKey", "api_key",
  "accessToken", "access_token", "refreshToken", "refresh_token",
  "password", "mfa", "otp",
  "requestId", "request_id", "traceId", "trace_id",
  "sessionId", "session_id", "userId", "user_id",
  "verifactuHash", "verifactu_hash",
  // Raw Firestore records can contain nested fiscal-submission state and
  // capability/payment identifiers that are not part of any public response
  // contract. Redact the parent objects so future nested fields fail closed.
  "verifactu", "verifactuAnulacion", "verifactu_anulacion",
  "verifactuSubmission", "verifactu_submission",
  "paymentDetails", "payment_details",
  "paymentUrl", "payment_url", "paymentLink", "payment_link",
  "paymentIntentId", "payment_intent_id", "stripePaymentIntentId",
  "publicHash", "public_hash",
  "bankTransactionId", "bank_transaction_id",
  "bankIncomeAuthority", "bank_income_authority",
  // Backend search indexes can embed normalized names, email addresses and
  // government identifiers even when the canonical fields are removed.
  "searchTokens", "search_tokens",
];

/* ------------------------------------------------------------------ */
/*  Output policy boundary — applied to EVERY server profile           */
/* ------------------------------------------------------------------ */

/**
 * Categories the published privacy policy withholds from MCP clients in every
 * profile: government tax identifiers, bank account identifiers, signing
 * secrets and authentication credentials. Narrower than SENSITIVE_FIELD_NAMES
 * on purpose: payment links, request ids and document numbers stay available
 * on the full profile.
 *
 * Keys match on their trailing words, case- and separator-insensitive, so
 * `clientTaxId`, `VAT_NUMBER`, `buyer-nif`, `apiKeySecret` and `pfxPassword`
 * are covered while `ibanLast4`, `taxRate` or `vatPayable` are not.
 */
const POLICY_TAX_ID_SUFFIXES = new Set([
  "taxid", "taxidnormalized", "vatnumber", "vatid", "vatno", "nif", "cif", "nie", "dni",
  // A Spanish national identity document number is the holder's NIF.
  "iddocument", "nationalid",
]);
const POLICY_BANK_SUFFIXES = new Set(["iban", "accountnumber", "bankaccount"]);
const POLICY_CREDENTIAL_SUFFIXES = new Set([
  "secret", "secrets", "password", "apikey", "accesstoken", "refreshtoken", "idtoken",
  "privatekey", "authorization", "otp",
]);

type PolicyCategory = "remove" | "mask" | undefined;

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

/** Classify an output key: removed (tax id / credential), masked (bank) or kept. */
export function policyOutputCategory(key: string): PolicyCategory {
  const words = keyWords(key);
  for (let i = 0; i < words.length; i++) {
    const suffix = words.slice(i).join("");
    if (POLICY_BANK_SUFFIXES.has(suffix)) return "mask";
    if (POLICY_TAX_ID_SUFFIXES.has(suffix) || POLICY_CREDENTIAL_SUFFIXES.has(suffix)) return "remove";
  }
  return undefined;
}

/** Bank identifiers keep only their last 4 alphanumeric characters. */
export function maskBankIdentifier(value: string | number): string {
  const tail = String(value).replace(/[^A-Za-z0-9]/gu, "").slice(-4);
  return `****${tail}`;
}

/** Minimum length for scrubbing a withheld value out of other strings: tax ids
 * and IBANs are longer; shorter values are still removed from their own key. */
const MIN_SCRUB_LENGTH = 8;
const MAX_POLICY_DEPTH = 32;

/** Withheld value → replacement, in raw, lower-case and alphanumeric forms. */
type Copies = Map<string, string>;

function addCopy(copies: Copies, value: string | number, replacement: string): void {
  const raw = String(value);
  for (const form of [raw, raw.toLowerCase(), raw.replace(/[^A-Za-z0-9]/gu, ""), raw.replace(/[^A-Za-z0-9]/gu, "").toLowerCase()]) {
    if (form.length >= MIN_SCRUB_LENGTH && !copies.has(form)) copies.set(form, replacement);
  }
}

function collectCopies(value: unknown, copies: Copies, mode: PolicyCategory, depth: number): void {
  if (depth > MAX_POLICY_DEPTH) return;
  if (typeof value === "string") {
    if (mode) addCopy(copies, value, mode === "mask" ? maskBankIdentifier(value) : REDACTED);
    const parsed = parseEmbeddedJson(value);
    if (parsed !== undefined) collectCopies(parsed, copies, mode, depth + 1);
    return;
  }
  if (typeof value === "number") {
    if (mode) addCopy(copies, value, mode === "mask" ? maskBankIdentifier(value) : REDACTED);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectCopies(item, copies, mode, depth + 1);
    return;
  }
  // A bank key masks its scalar value only; an object under it is classified
  // by its own keys (`bankAccount: { iban, holder }` keeps the holder).
  const inherited = mode === "mask" ? undefined : mode;
  for (const [key, item] of Object.entries(value)) {
    collectCopies(item, copies, inherited ?? policyOutputCategory(key), depth + 1);
  }
}

function parseEmbeddedJson(value: string): unknown {
  const trimmed = value.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// No leading `\s*`: it re-scans every whitespace run from each start position (quadratic).
const JSON_SCALAR_PAIR = /"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(\s*,)?/gu;

/** Remove/mask JSON-looking `"key": scalar` pairs, then scrub withheld copies. */
function scrubText(text: string, copies: Copies): string {
  let removed = false;
  let result = text.replace(JSON_SCALAR_PAIR, (match, key: string, colon: string, raw: string, comma = "") => {
    const category = policyOutputCategory(key);
    if (!category) return match;
    if (category === "remove") {
      removed = true;
      return "";
    }
    let scalar: string | number = raw;
    try { scalar = JSON.parse(raw) as string | number; } catch { /* keep raw */ }
    return `"${key}"${colon}${JSON.stringify(maskBankIdentifier(scalar))}${comma}`;
  });
  if (removed) result = result.replace(/,(\s*[}\]])/gu, "$1");
  // Longest first so a value is not partially replaced by one of its substrings.
  for (const [copy, replacement] of [...copies].sort((a, b) => b[0].length - a[0].length)) {
    if (result.includes(copy)) result = result.split(copy).join(replacement);
  }
  return result;
}

function redactPolicyValue(value: unknown, copies: Copies, mode: PolicyCategory, depth: number): unknown {
  if (depth > MAX_POLICY_DEPTH) return REDACTED;
  if (typeof value === "string") {
    if (mode === "mask") return maskBankIdentifier(value);
    const parsed = parseEmbeddedJson(value);
    if (parsed !== undefined) {
      const redacted = redactPolicyValue(parsed, copies, mode, depth + 1);
      // Re-serialize only when something was withheld: an untouched string
      // stays byte-identical (number formatting, big integers, spacing).
      if (JSON.stringify(redacted) !== JSON.stringify(parsed)) {
        return JSON.stringify(redacted, null, value.includes("\n") ? 2 : undefined);
      }
    }
    return scrubText(value, copies);
  }
  if (typeof value === "number") return mode === "mask" ? maskBankIdentifier(value) : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactPolicyValue(item, copies, mode, depth + 1));
  const out: Record<string, unknown> = {};
  const inherited = mode === "mask" ? undefined : mode;
  for (const [key, item] of Object.entries(value)) {
    const category = inherited ?? policyOutputCategory(key);
    // Booleans and null carry no identifier (`hasSecret: true`, `iban: null`).
    if (category === "remove" && item !== null && typeof item !== "boolean") continue;
    out[key] = redactPolicyValue(item, copies, category, depth + 1);
  }
  return out;
}

/**
 * Returns a redacted CLONE of an MCP tool or resource result: withheld keys
 * are removed (bank identifiers are masked to their last 4 characters, which
 * keeps output schemas that require the field valid), and copies of a withheld
 * value in its raw, lower-case or separator-free form are scrubbed from text
 * blocks and other string fields. Other spellings (for example a spaced IBAN
 * in free text) are not detected.
 */
export function redactPolicyOutput<T>(result: T): T {
  if (result === null || typeof result !== "object") return result;
  const copies: Copies = new Map();
  collectCopies(result, copies, undefined, 0);
  return redactPolicyValue(result, copies, undefined, 0) as T;
}

/** Recursively removes named fields from an object/array tree, IN PLACE. */
export function deepRedact(obj: unknown, fields: readonly string[] = SENSITIVE_FIELD_NAMES): void {
  if (obj === null || typeof obj !== "object") return;

  if (Array.isArray(obj)) {
    for (const item of obj) deepRedact(item, fields);
    return;
  }

  const record = obj as Record<string, unknown>;
  for (const field of fields) {
    if (field in record) delete record[field];
  }
  for (const value of Object.values(record)) {
    deepRedact(value, fields);
  }
}

/** Best-effort redaction of JSON field patterns from display / serialized text. */
export function redactText(text: string, fields: readonly string[] = SENSITIVE_FIELD_NAMES): string {
  let result = text;
  for (const field of fields) {
    // Remove "field": "value", or "field": value patterns
    result = result.replace(
      new RegExp(
        `\\s*"${field}"\\s*:\\s*(?:"[^"]*"|null|true|false|\\d+(?:\\.\\d+)?)\\s*,?`,
        "g",
      ),
      "",
    );
  }
  // Clean up trailing commas before } or ] left by removals
  return result.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * Returns a deep CLONE of `value` with sensitive field values replaced by the
 * REDACTED sentinel (objects/arrays) and JSON field patterns stripped from any
 * string leaf (covers the serialized MCP `content[].text` block).
 *
 * Unlike {@link deepRedact} this never mutates its argument — required for
 * tracing, where the original object is the live response returned to the
 * caller. A depth guard bounds pathological / cyclic structures.
 */
export function redactClone(
  value: unknown,
  fields: readonly string[] = SENSITIVE_FIELD_NAMES,
  depth = 0,
): unknown {
  if (depth > 16) return REDACTED; // cycle / pathological-depth guard
  if (typeof value === "string") return redactText(value, fields);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactClone(v, fields, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = fields.includes(k) ? REDACTED : redactClone(v, fields, depth + 1);
  }
  return out;
}
