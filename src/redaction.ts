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
 *     Explicit scope exception: `get_invoice_einvoice` and `einvoice_export`
 *     (exposed only on unreviewed/full profiles; excluded from reviewed
 *     profiles) intentionally return raw e-invoice XML or Factur-X PDF
 *     artifacts, which legally require seller/buyer tax IDs and payment IBANs
 *     unredacted.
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
 * Explicit scope exception: `get_invoice_einvoice` and `einvoice_export`
 * (exposed only on the default/full profiles and excluded from OpenAI, Claude,
 * Google, and Muse reviewed profiles) return raw e-invoice XML or Factur-X
 * PDF artifacts, where seller/buyer tax identifiers and bank identifiers are
 * legally mandated for e-invoice interchange and left intact.
 *
 * Keys match on their trailing words, case- and separator-insensitive, so
 * `clientTaxId`, `VAT_NUMBER`, `buyer-nif`, `apiKeySecret` and `pfxPassword`
 * are covered while `ibanLast4`, `taxRate` or `vatPayable` are not.
 */
const POLICY_TAX_ID_SUFFIXES = new Set([
  "taxid", "taxidnormalized", "vatnumber", "vatid", "vatno", "nif", "cif", "nie", "dni",
  "ssn", "socialsecuritynumber",
  // A Spanish national identity document number is the holder's NIF.
  "iddocument", "nationalid",
]);
const POLICY_BANK_SUFFIXES = new Set(["iban", "accountnumber", "bankaccount"]);
const POLICY_CREDENTIAL_SUFFIXES = new Set([
  "secret", "secrets", "password", "apikey", "accesstoken", "refreshtoken", "idtoken",
  "privatekey", "authorization", "otp",
]);

type PolicyCategory = "remove" | "mask" | undefined;
type PolicyKind = "tax" | "credential" | "bank" | undefined;

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function policyKind(key: string): PolicyKind {
  const words = keyWords(key);
  for (let i = 0; i < words.length; i++) {
    const suffix = words.slice(i).join("");
    if (POLICY_BANK_SUFFIXES.has(suffix)) return "bank";
    if (POLICY_TAX_ID_SUFFIXES.has(suffix)) return "tax";
    if (POLICY_CREDENTIAL_SUFFIXES.has(suffix)) return "credential";
  }
  return undefined;
}

/** Classify an output key: removed (tax id / credential), masked (bank) or kept. */
export function policyOutputCategory(key: string): PolicyCategory {
  const kind = policyKind(key);
  return kind === "bank" ? "mask" : kind ? "remove" : undefined;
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

interface NormalizedCopy {
  readonly form: string;
  readonly replacement: string;
  readonly kind: Exclude<PolicyKind, undefined>;
}

/** Withheld values collected for free-text scrubbing. */
interface Copies {
  /** Exact / lowercased forms containing non-separator punctuation (e.g. `_`). */
  readonly exact: Map<string, string>;
  /** Separator-free lowercased alphanumeric forms (plus prefix-stripped forms). */
  readonly normalized: Map<string, NormalizedCopy>;
}

interface PreparedExactCopy {
  readonly copy: string;
  readonly replacement: string;
  readonly startsAlnum: boolean;
  readonly endsAlnum: boolean;
}

interface PreparedCopies {
  readonly exact: readonly PreparedExactCopy[];
  readonly normalized: readonly NormalizedCopy[];
}

function prepareCopies(copies: Copies): PreparedCopies {
  const exact: PreparedExactCopy[] = [...copies.exact]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([copy, replacement]) => ({
      copy,
      replacement,
      startsAlnum: isAlnumCode(copy.charCodeAt(0)),
      endsAlnum: isAlnumCode(copy.charCodeAt(copy.length - 1)),
    }));
  const normalized: NormalizedCopy[] = [...copies.normalized.values()].sort(
    (a, b) => b.form.length - a.form.length,
  );
  return { exact, normalized };
}

function createCopies(): Copies {
  return { exact: new Map(), normalized: new Map() };
}

function isAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isFormattingSeparatorCode(code: number): boolean {
  // Space, tab, NBSP, hyphen, dot.
  return code === 32 || code === 9 || code === 160 || code === 45 || code === 46;
}

function addNormalizedCopy(
  copies: Copies,
  form: string,
  kind: Exclude<PolicyKind, undefined>,
  replacement: string,
): void {
  if (form.length < MIN_SCRUB_LENGTH) return;
  if (!copies.normalized.has(form)) {
    copies.normalized.set(form, { form, replacement, kind });
  }
}

function addCopy(
  copies: Copies,
  value: string | number,
  kind: Exclude<PolicyKind, undefined>,
  replacement: string,
): void {
  const raw = String(value);
  if (/[^A-Za-z0-9 .\-\t\u00a0]/u.test(raw)) {
    for (const form of [raw, raw.toLowerCase()]) {
      if (form.length >= MIN_SCRUB_LENGTH && !copies.exact.has(form)) {
        copies.exact.set(form, replacement);
      }
    }
  }
  const alnum = raw.replace(/[^A-Za-z0-9]/gu, "").toLowerCase();
  addNormalizedCopy(copies, alnum, kind, replacement);
  if (kind === "tax") {
    // Strip optional 2-letter ISO country prefix (e.g. ESB99887766 -> b99887766)
    // when the remaining domestic tax identifier still meets MIN_SCRUB_LENGTH.
    const vatBody = /^[a-z]{2}([a-z0-9]+)$/u.exec(alnum);
    if (vatBody) addNormalizedCopy(copies, vatBody[1]!, kind, replacement);
  } else if (kind === "bank") {
    // Strip IBAN country + 2 check digits (e.g. ES912100... -> 2100...) so
    // domestic account bodies appearing without the IBAN prefix are masked.
    const ibanBody = /^[a-z]{2}\d{2}([a-z0-9]+)$/u.exec(alnum);
    if (ibanBody) addNormalizedCopy(copies, ibanBody[1]!, kind, replacement);
  }
}

function collectCopies(value: unknown, copies: Copies, kind: PolicyKind, depth: number): void {
  if (depth > MAX_POLICY_DEPTH) return;
  if (typeof value === "string") {
    if (kind) addCopy(copies, value, kind, kind === "bank" ? maskBankIdentifier(value) : REDACTED);
    const parsed = parseEmbeddedJson(value);
    if (parsed !== undefined) collectCopies(parsed, copies, kind, depth + 1);
    return;
  }
  if (typeof value === "number") {
    if (kind) addCopy(copies, value, kind, kind === "bank" ? maskBankIdentifier(value) : REDACTED);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectCopies(item, copies, kind, depth + 1);
    return;
  }
  // A bank key masks its scalar value only; an object under it is classified
  // by its own keys (`bankAccount: { iban, holder }` keeps the holder).
  const inherited = kind === "bank" ? undefined : kind;
  for (const [key, item] of Object.entries(value)) {
    collectCopies(item, copies, inherited ?? policyKind(key), depth + 1);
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

interface SpanReplacement {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function overlapsExisting(ranges: readonly SpanReplacement[], start: number, end: number): boolean {
  for (const r of ranges) {
    if (start < r.end && end > r.start) return true;
  }
  return false;
}

/**
 * Determine the original start offset for a normalized match inside a chunk,
 * enforcing token boundaries and allowing an attached 2-letter ISO country
 * prefix (for tax IDs) or 4-char IBAN header (for bank accounts) when the
 * stored withheld value omitted that prefix.
 */
function resolveMatchStart(
  result: string,
  origIndices: readonly number[],
  matchNormStart: number,
  kind: Exclude<PolicyKind, undefined>,
): number | undefined {
  const directStart = origIndices[matchNormStart]!;
  if (kind === "tax" && matchNormStart >= 2) {
    const p0 = origIndices[matchNormStart - 2]!;
    const p1 = origIndices[matchNormStart - 1]!;
    const beforePrefixOk = p0 === 0 || !isAlnumCode(result.charCodeAt(p0 - 1));
    if (
      beforePrefixOk
      && isAsciiLetterCode(result.charCodeAt(p0))
      && isAsciiLetterCode(result.charCodeAt(p1))
    ) {
      const gap = result.slice(p1 + 1, directStart);
      // Include glued ISO prefix (ESB99887766) or hyphen/dot-joined uppercase
      // ISO prefix (ES-B-99.887.766) without consuming prose words like "to ".
      if (
        gap === ""
        || (
          (gap === "-" || gap === ".")
          && result.charCodeAt(p0) >= 65 && result.charCodeAt(p0) <= 90
          && result.charCodeAt(p1) >= 65 && result.charCodeAt(p1) <= 90
        )
      ) {
        return p0;
      }
    }
  }
  if (kind === "bank" && matchNormStart >= 4) {
    const p0 = origIndices[matchNormStart - 4]!;
    const p1 = origIndices[matchNormStart - 3]!;
    const p2 = origIndices[matchNormStart - 2]!;
    const p3 = origIndices[matchNormStart - 1]!;
    const beforePrefixOk = p0 === 0 || !isAlnumCode(result.charCodeAt(p0 - 1));
    if (
      beforePrefixOk
      && isAsciiLetterCode(result.charCodeAt(p0))
      && isAsciiLetterCode(result.charCodeAt(p1))
      && isDigitCode(result.charCodeAt(p2))
      && isDigitCode(result.charCodeAt(p3))
    ) {
      const gap = result.slice(p3 + 1, directStart);
      if (gap.length <= 2) return p0;
    }
  }
  if (directStart === 0 || !isAlnumCode(result.charCodeAt(directStart - 1))) {
    return directStart;
  }
  return undefined;
}

/** Remove/mask JSON-looking `"key": scalar` pairs, then scrub withheld copies. */
function scrubText(text: string, prepared: PreparedCopies): string {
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
  if (prepared.exact.length === 0 && prepared.normalized.length === 0) return result;

  const replacements: SpanReplacement[] = [];

  // 1. Exact / punctuated secrets (longest first, pre-sorted once) with alphanumeric boundaries.
  for (const { copy, replacement, startsAlnum, endsAlnum } of prepared.exact) {
    let from = 0;
    while (from <= result.length - copy.length) {
      const idx = result.indexOf(copy, from);
      if (idx === -1) break;
      const end = idx + copy.length;
      from = idx + 1;
      if (startsAlnum && idx > 0 && isAlnumCode(result.charCodeAt(idx - 1))) continue;
      if (endsAlnum && end < result.length && isAlnumCode(result.charCodeAt(end))) continue;
      if (!overlapsExisting(replacements, idx, end)) {
        replacements.push({ start: idx, end, replacement });
      }
    }
  }

  // 2. Separator-tolerant, case-folded, prefix-aware normalized scan per chunk.
  if (prepared.normalized.length > 0) {
    const n = result.length;
    let i = 0;
    while (i < n) {
      if (!isAlnumCode(result.charCodeAt(i))) {
        i++;
        continue;
      }
      const chars: string[] = [];
      const origIndices: number[] = [];
      while (i < n) {
        const code = result.charCodeAt(i);
        if (isAlnumCode(code)) {
          chars.push(result[i]!.toLowerCase());
          origIndices.push(i);
          i++;
        } else if (isFormattingSeparatorCode(code)) {
          i++;
        } else {
          break;
        }
      }
      if (chars.length < MIN_SCRUB_LENGTH) continue;
      const norm = chars.join("");
      for (const entry of prepared.normalized) {
        if (entry.form.length > norm.length) continue;
        let from = 0;
        while (from <= norm.length - entry.form.length) {
          const matchStart = norm.indexOf(entry.form, from);
          if (matchStart === -1) break;
          from = matchStart + 1;
          const matchLast = matchStart + entry.form.length - 1;
          const endIdx = origIndices[matchLast]! + 1;
          if (endIdx < n && isAlnumCode(result.charCodeAt(endIdx))) continue;
          const startIdx = resolveMatchStart(result, origIndices, matchStart, entry.kind);
          if (startIdx === undefined) continue;
          if (!overlapsExisting(replacements, startIdx, endIdx)) {
            replacements.push({ start: startIdx, end: endIdx, replacement: entry.replacement });
          }
        }
      }
    }
  }

  if (replacements.length === 0) return result;
  replacements.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const r of replacements) {
    out += result.slice(cursor, r.start) + r.replacement;
    cursor = r.end;
  }
  return out + result.slice(cursor);
}

function redactPolicyValue(value: unknown, prepared: PreparedCopies, mode: PolicyCategory, depth: number): unknown {
  if (depth > MAX_POLICY_DEPTH) return REDACTED;
  if (typeof value === "string") {
    if (mode === "mask") return maskBankIdentifier(value);
    const parsed = parseEmbeddedJson(value);
    if (parsed !== undefined) {
      const redacted = redactPolicyValue(parsed, prepared, mode, depth + 1);
      // Re-serialize only when something was withheld: an untouched string
      // stays byte-identical (number formatting, big integers, spacing).
      if (JSON.stringify(redacted) !== JSON.stringify(parsed)) {
        return JSON.stringify(redacted, null, value.includes("\n") ? 2 : undefined);
      }
    }
    return scrubText(value, prepared);
  }
  if (typeof value === "number") return mode === "mask" ? maskBankIdentifier(value) : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactPolicyValue(item, prepared, mode, depth + 1));
  const out: Record<string, unknown> = {};
  const inherited = mode === "mask" ? undefined : mode;
  for (const [key, item] of Object.entries(value)) {
    const category = inherited ?? policyOutputCategory(key);
    // Booleans and null carry no identifier (`hasSecret: true`, `iban: null`).
    if (category === "remove" && item !== null && typeof item !== "boolean") continue;
    out[key] = redactPolicyValue(item, prepared, category, depth + 1);
  }
  return out;
}

/**
 * Returns a redacted CLONE of an MCP tool or resource result: withheld keys
 * are removed (bank identifiers are masked to their last 4 characters, which
 * keeps output schemas that require the field valid), and copies of a withheld
 * value — including case-folded, separator-formatted (spaces, hyphens, dots),
 * country-prefix-stripped tax IDs, and IBAN domestic bodies — are scrubbed from
 * text blocks and other string fields. `get_invoice_einvoice` and
 * `einvoice_export` are intentionally exempt from withholding seller/buyer
 * tax IDs and IBANs inside their raw e-invoice XML or Factur-X PDF artifacts
 * (and are excluded from reviewed profiles).
 */
export function redactPolicyOutput<T>(result: T): T {
  if (result === null || typeof result !== "object") return result;
  const copies = createCopies();
  collectCopies(result, copies, undefined, 0);
  return redactPolicyValue(result, prepareCopies(copies), undefined, 0) as T;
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
