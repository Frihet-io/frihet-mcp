/**
 * HTTP client wrapping the Frihet ERP REST API.
 *
 * Handles authentication, pagination, rate-limit retries, and error mapping.
 *
 * Pagination convention: every `list*`/`search*` method below that can page by
 * cursor keeps `after` as its caller-facing param name (tools/*.ts and other callers pass
 * `{ after }` unchanged — it's a naming alias only), but the wire query
 * built for `requestPaginated` always sends it under the `cursor` key
 * (`cursor: apiCursor(params?.after)`) — the query param the backend actually reads
 * (`req.query.cursor`, functions/src/publicApi.ts in Frihet-ERP). `after`
 * is never sent on the wire. Eight more tools declare `after` although their
 * routes read no cursor: they refuse it (`cursorUnsupportedResult`), and their
 * methods here take none. See src/__tests__/pagination-cursor-param.test.ts.
 */

import { rejectRedirectResponse } from "./fetch-no-redirect.js";
import type { IFrihetClient } from "./client-interface.js";
import type {
  BankTransactionSuggestions,
  ApiError,
  CreateWebhookInput,
  CreateWebhookResult,
  PaginatedResponse,
  UpdateWebhookInput,
  Webhook,
} from "./types.js";
import { safeRequestId, sanitizeServerRemediation } from "./redaction.js";
import { ENVELOPE_PROMOTED_CODES } from "./error-code-remediation.js";
import { logApiCall, logRetry } from "./logger.js";
import { parseRetryAfter } from "./retry-after.js";
import { fiscalModeloQuery } from "./fiscal-period.js";
import { normalizeApplyDepositBody, normalizeDepositBody } from "./deposit-contract.js";

const BASE_URL = "https://api.frihet.io/v1";

const MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 30000;
/** Total time one logical call may spend sleeping on 429s before it is deferred to the caller. */
const RETRY_BUDGET_MS = 30000;
/** setTimeout fires immediately above this (32-bit signed); a larger wait must defer, never sleep. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Hard size caps for document responses. Enforced TWICE: precheck on
 * `Content-Length` (so an honest server doesn't waste bandwidth) and after
 * streaming (so a missing/lying `Content-Length` still can't trigger an
 * unbounded allocation).
 *
 *  - PDF: 25 MiB — generous for any ERP-issued invoice PDF, including
 *    embedded logos, Facturae XML attachments, and stamp signatures.
 *  - XML:  5 MiB — UBL / Facturae / PEPPOL documents stay well under 1 MiB
 *    in practice; 5 MiB absorbs any historical / annex-laden outlier.
 *
 * Anything larger is rejected with `413 payload_too_large` BEFORE we allocate
 * — the user sees a clean error, the worker doesn't OOM.
 */
export const MAX_PDF_BYTES = 25 * 1024 * 1024;
export const MAX_XML_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * Bounded binary document response. Always base64-encoded because MCP
 * `structuredContent` is JSON-only — raw `Uint8Array` would coerce to a
 * sparse object on the wire.
 */
export interface BinaryDocument {
  /** Echoed document id from the request, so callers can correlate. */
  id: string;
  /** Verbatim `Content-Type` from the response (e.g. `application/pdf`). */
  contentType: string;
  /** Byte length of the decoded body. Equal to the decoded base64 byte length. */
  sizeBytes: number;
  /** Base64-encoded bytes. */
  base64: string;
  /** Filename hint parsed from `Content-Disposition`, when present. */
  filename?: string;
}

/**
 * Bounded XML document response (UBL / CII / Facturae / PEPPOL / FatturaPA /
 * XRechnung — anything declared `application/xml` or `text/xml`).
 */
export interface XmlDocument {
  /** Echoed id from the request (invoice id). */
  id: string;
  /** Strictly decoded UTF-8 XML text. */
  xml: string;
  /** Verbatim `Content-Type` from the response. */
  contentType: string;
  /** Byte length of the decoded UTF-8 body. */
  sizeBytes: number;
  /** Filename hint parsed from `Content-Disposition`, when present. */
  filename?: string;
}

/** `/invoices/:id/xml` serves XML or a Factur-X PDF, depending on storage MIME. */
export type EInvoiceDocument = XmlDocument | BinaryDocument;

/** Ergonomic values accepted by the MCP `einvoice_export` tool. This is
 * deliberately narrower than the asynchronous dispatch/validation format
 * family: the public export API exposes only the EN16931 Factur-X profile. */
export type McpEInvoiceExportFormat =
  | "facturae"
  | "xrechnung-cii"
  | "xrechnung-ubl"
  | "facturx-en16931"
  | "fatturapa"
  | "peppol-bis-3"
  | "fa-2-ksef"
  | "ubl"
  | "cii";

/** Exact, case-sensitive enum accepted by the ERP export endpoint. */
export type ApiEInvoiceExportFormat =
  | "Facturae"
  | "XRechnung-CII"
  | "XRechnung-UBL"
  | "Factur-X"
  | "FatturaPA"
  | "PEPPOL-BIS-3"
  | "FA-2-KSeF"
  | "UBL"
  | "CII";

export interface EInvoiceExportResult {
  xml: string;
  contentType: string;
  filename: string;
  signed: boolean;
  format: ApiEInvoiceExportFormat;
}

/** One exhaustive translation at the HTTP boundary. Never send the MCP's
 * lowercase convenience values to the strict API. Factur-X Extended, Basic
 * and Minimum are intentionally absent: collapsing them to EN16931 would lie
 * about the generated profile. */
const E_INVOICE_EXPORT_API_FORMAT: Readonly<
  Record<McpEInvoiceExportFormat, ApiEInvoiceExportFormat>
> = {
  facturae: "Facturae",
  "xrechnung-cii": "XRechnung-CII",
  "xrechnung-ubl": "XRechnung-UBL",
  "facturx-en16931": "Factur-X",
  fatturapa: "FatturaPA",
  "peppol-bis-3": "PEPPOL-BIS-3",
  "fa-2-ksef": "FA-2-KSeF",
  ubl: "UBL",
  cii: "CII",
};

// Only the existing guards below can attest that a request was never sent.
// Provider error codes, copied errors and public properties cannot forge this
// process-local provenance. Both runtimes use this fetch-only client.
const LOCAL_VALIDATION_ERRORS = new WeakSet<object>();

/** Code of the local refusal of an `after` that is not a cursor. */
export const UNREADABLE_CURSOR = "unreadable_cursor";

export function isLocalInputValidationError(error: unknown): boolean {
  return typeof error === "object" && error !== null && LOCAL_VALIDATION_ERRORS.has(error);
}

export function toApiEInvoiceExportFormat(format: string): ApiEInvoiceExportFormat {
  if (!Object.hasOwn(E_INVOICE_EXPORT_API_FORMAT, format)) {
    const error = new FrihetApiError(
      400,
      "unsupported_einvoice_export_format",
      "Unsupported e-invoice export format. Factur-X export supports the EN16931 profile only.",
    );
    LOCAL_VALIDATION_ERRORS.add(error);
    throw error;
  }
  return E_INVOICE_EXPORT_API_FORMAT[format as McpEInvoiceExportFormat];
}

/**
 * Encode one caller-supplied path segment. `encodeURIComponent` leaves "." and
 * ".." unchanged and URL parsing resolves them as dot-segments, so either value
 * would change the route a request reaches; an empty value would drop the
 * segment. Every id interpolated into a request path goes through here, and
 * those three values are refused before any request is sent.
 */
function pathSegment(value: string): string {
  const segment = String(value);
  if (segment === "" || segment === "." || segment === "..") {
    const error = new FrihetApiError(
      400,
      "invalid_path_segment",
      'Invalid identifier: an id cannot be empty, "." or "..".',
    );
    LOCAL_VALIDATION_ERRORS.add(error);
    throw error;
  }
  return encodeURIComponent(segment);
}

/**
 * The cursor to send. A blank one is none. One that is not base64url JSON, such
 * as a document ID, is refused: the API would ignore it, in most lists `offset`
 * with it, and return the first page as if it were the next one.
 */
function apiCursor(after: string | undefined): string | undefined {
  const cursor = after?.trim();
  if (!cursor) return undefined;
  try {
    // Read as the API does, which skips what is not base64 ("'eyJ…'" with its quotes is still the cursor). `atob` and
    // not `Buffer`: this file also runs in the Worker.
    const base64 = cursor.split("=")[0]!.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
    const decoded: unknown = JSON.parse(atob(base64.length % 4 === 1 ? base64.slice(0, -1) : base64));
    if (typeof decoded === "object" && decoded !== null) return cursor;
  } catch {
    // Not a cursor of the API.
  }
  const error = new FrihetApiError(400, UNREADABLE_CURSOR, "'after' is not a cursor returned by the API.");
  LOCAL_VALIDATION_ERRORS.add(error);
  throw error;
}

/**
 * HTTP methods for which the backend treats the request as a mutation and
 * therefore accepts (and for some endpoints REQUIRES) an `Idempotency-Key`
 * header. `POST /v1/invoices/:id/credit-note` rejects a keyless request with
 * `400 IDEMPOTENCY_KEY_REQUIRED`, so a client that never sends one fails 100%
 * of the time — see src/__tests__/idempotency-key-contract.test.ts.
 */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Origin marker sent on every request so the backend can tell an MCP-driven
 * create apart from a direct-API one.
 *
 * The backend classifier (`detectApiInvoiceSource`, Frihet-ERP
 * functions/src/publicApi.ts) matches `mcp` / `frihet-mcp` / `@frihet/mcp`
 * across three headers: `x-frihet-source`, `x-frihet-client` and `user-agent`.
 * We send TWO markers because they survive different network paths:
 *
 *  - `X-Frihet-Source: mcp` is the explicit, documented marker. It reaches the
 *    backend when the client talks to the Cloud Function directly (custom
 *    `baseUrl`, self-hosted proxy).
 *  - `User-Agent` is what actually reaches the backend on the DEFAULT baseUrl:
 *    `api.frihet.io` is fronted by workers/api-proxy/worker.js, whose
 *    `ALLOWED_REQUEST_HEADERS` allowlist forwards `user-agent` but drops
 *    `x-frihet-source` (verified live: /agents.json answers 200 at
 *    api.frihet.io and 401 at the Cloud Function, so the Worker is in path).
 *    Without the UA the source header is a phantom — set, then stripped at the
 *    edge, and every MCP invoice still lands as `source: 'api'`.
 *
 * Deliberately carries no version: the version lives in package.json only
 * (see src/index.ts PKG_VERSION) and a second hardcoded copy is exactly the
 * drift `scripts/audit-mcp-refs.mjs` exists to catch.
 *
 * Pinned on the wire by src/__tests__/source-header-contract.test.ts.
 */
const SOURCE_MARKER = "mcp";
const SOURCE_USER_AGENT = "frihet-mcp-server";

/**
 * Fresh idempotency key, always a syntactically valid UUID v4.
 *
 * `crypto.randomUUID` is global on Cloudflare Workers and the supported Node
 * runtime. The fallback remains defense in depth for constrained embedders and
 * tests that intentionally remove the global; it must still produce a UUID,
 * not an ad-hoc string. The backend recommends UUID v4 and the contract test
 * asserts the shape.
 */
function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === "function") {
    return c.randomUUID();
  }
  // RFC 4122 v4 layout from Math.random. Weaker entropy than the CSPRNG, but
  // the key only has to be unique per caller, never unguessable.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * A caller-supplied key counts only if it carries a value. An empty or
 * whitespace-only string is what an LLM client emits for "I have nothing to
 * put here" on an optional string param — treating it as PRESENT would leave
 * the request keyless and reproduce the very `400 IDEMPOTENCY_KEY_REQUIRED`
 * this client exists to prevent.
 */
function normalizeIdempotencyKey(key: string | undefined): string | undefined {
  const trimmed = key?.trim();
  if (!trimmed) return undefined;
  if (!isSendableIdempotencyKey(trimmed)) {
    const error = new FrihetApiError(
      400,
      "invalid_idempotency_key",
      "idempotencyKey must use printable Latin-1 characters and cannot be \".\", \"..\", contain \"/\", or use the reserved \"__*__\" form.",
    );
    LOCAL_VALIDATION_ERRORS.add(error);
    throw error;
  }
  return trimmed;
}

/**
 * Mirrors the API's `isValidIdempotencyKey` (no control characters, no "/",
 * not "." / "..", not "__*__") plus fetch's header rule (every character
 * <= U+00FF). A key either side would refuse is refused here, before anything
 * is sent, instead of surfacing as an "outcome unknown" network failure.
 */
function isSendableIdempotencyKey(key: string): boolean {
  for (const ch of key) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code > 0xff) return false;
  }
  if (key.includes("/") || key === "." || key === "..") return false;
  return !/^__.*__$/.test(key);
}

function normalizedContentType(contentType: string): string {
  return contentType.split(";", 1)[0]!.trim().toLowerCase();
}

function isXmlContentType(contentType: string): boolean {
  const normalized = normalizedContentType(contentType);
  return normalized === "application/xml" || normalized === "text/xml" || normalized.endsWith("+xml");
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d;
}

function attachmentFilename(contentDisposition: string | null): string | undefined {
  if (!contentDisposition) return undefined;
  const encoded = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const quoted = contentDisposition.match(/filename="([^"]+)"/i)?.[1];
  const plain = contentDisposition.match(/filename=([^;]+)/i)?.[1];
  const candidate = (encoded ?? quoted ?? plain)?.trim();
  if (!candidate) return undefined;
  try {
    return decodeURIComponent(candidate).split(/[\\/]/).pop();
  } catch {
    return candidate.split(/[\\/]/).pop();
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new FrihetApiError(200, "invalid_response", `${label} is not valid UTF-8`);
  }
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encode bytes without relying on Node's Buffer in browser/Worker runtimes. */
function encodeBase64(bytes: Uint8Array): string {
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const hasSecond = index + 1 < bytes.length;
    const hasThird = index + 2 < bytes.length;
    const second = hasSecond ? bytes[index + 1]! : 0;
    const third = hasThird ? bytes[index + 2]! : 0;
    const chunk = (first << 16) | (second << 8) | third;

    encoded += BASE64_ALPHABET[(chunk >>> 18) & 0x3f];
    encoded += BASE64_ALPHABET[(chunk >>> 12) & 0x3f];
    encoded += hasSecond ? BASE64_ALPHABET[(chunk >>> 6) & 0x3f] : "=";
    encoded += hasThird ? BASE64_ALPHABET[chunk & 0x3f] : "=";
  }
  return encoded;
}

export class FrihetApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message?: string,
    public readonly detail?: string,
    /** Backend correlation id (`meta.requestId` or `X-Request-Id`); carried for diagnostics, never echoed to agents. */
    public readonly requestId?: string,
  ) {
    super(
      statusCode === 403
        ? sanitizeServerRemediation(message, errorCode) ?? errorCode
        : message ?? errorCode,
    );
    this.name = "FrihetApiError";
  }
}

/**
 * Enforce the webhook secret's one-time write echo and normalize the one
 * Firestore Timestamp that the ERP webhook route currently emits without its
 * usual serializer. Invalid timestamp objects are preserved so the strict MCP
 * output schema fails closed instead of fabricating a value.
 */
function normalizeWebhookRecord(
  webhook: Record<string, unknown>,
  allowedSecret?: string,
): Record<string, unknown> {
  const normalized = { ...webhook };

  if (
    typeof allowedSecret !== "string" ||
    typeof normalized.secret !== "string" ||
    normalized.secret !== allowedSecret
  ) {
    delete normalized.secret;
  }

  const lastTriggeredAt = normalized.lastTriggeredAt;
  if (
    lastTriggeredAt !== null &&
    typeof lastTriggeredAt === "object" &&
    !Array.isArray(lastTriggeredAt)
  ) {
    const timestamp = lastTriggeredAt as Record<string, unknown>;
    const seconds = timestamp._seconds;
    const nanoseconds = timestamp._nanoseconds;
    if (
      typeof seconds === "number" &&
      Number.isInteger(seconds) &&
      Number.isFinite(seconds) &&
      typeof nanoseconds === "number" &&
      Number.isInteger(nanoseconds) &&
      nanoseconds >= 0 &&
      nanoseconds < 1_000_000_000
    ) {
      const date = new Date(seconds * 1000 + Math.floor(nanoseconds / 1_000_000));
      if (Number.isFinite(date.getTime())) {
        normalized.lastTriggeredAt = date.toISOString();
      }
    }
  }

  return normalized;
}

function normalizeApiError(
  value: unknown,
  statusCode: number,
  statusText: string,
): ApiError & { requestId?: string } {
  const fallbackError = `http_${statusCode}`;
  const record = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
  // publicApi error envelopes carry `meta: { requestId }` (Frihet-ERP
  // functions/src/publicApi.ts, e.g. the 401/404 branches).
  const meta = typeof record?.meta === "object" && record.meta !== null
    ? record.meta as Record<string, unknown>
    : undefined;
  const requestId = safeRequestId(meta?.requestId);
  const rawError = typeof record?.error === "string" && record.error.trim()
    ? record.error
    : fallbackError;
  // Some envelopes carry prose in `error` and the machine code in `code`
  // (OpenAPI `Error`); the code is what static remediation is keyed on.
  // Only codes that carry static remediation are promoted: every other envelope keeps its
  // historical `error` (e.g. a prose 404 with code NOT_FOUND stays prose, see withBackendGuard).
  const machineCode = typeof record?.code === "string" && ENVELOPE_PROMOTED_CODES.has(record.code)
    ? record.code
    : undefined;
  const error = machineCode && /\s/.test(rawError) ? machineCode : rawError;
  const message = typeof record?.message === "string"
    ? record.message
    : (rawError !== fallbackError ? rawError : statusText || fallbackError);
  return {
    error,
    message,
    ...(typeof record?.detail === "string" ? { detail: record.detail } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

export interface FrihetClientOptions {
  /**
   * Per-request timeout in milliseconds. Defaults to 30000.
   * Cloudflare Workers should pass ≤25000 to leave margin under the ~30s limit.
   */
  timeoutMs?: number;
  /**
   * Cumulative time one call may sleep across 429 retries. A server-requested
   * wait that does not fit is never shortened: the call fails with a
   * `rate_limit_deferred` error carrying the wait to honor. Defaults to 30000.
   */
  retryBudgetMs?: number;
  /**
   * How many times one call may be re-sent after a 429. An integer 0–3; anything
   * else falls back to 3. `0` = one network attempt per call, never a retry
   * (the Care diagnostic requires it: src/care-diagnostic.ts).
   */
  maxRetries?: number;
  /** Test seams: timer and wall clock used for 429 waits. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class FrihetClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retryBudgetMs: number;
  /** Re-sends allowed after a 429 (FrihetClientOptions.maxRetries). */
  readonly maxRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  constructor(apiKey: string, baseUrl?: string, options?: FrihetClientOptions) {
    if (!apiKey) {
      throw new Error(
        "FRIHET_API_KEY is required. Set it as an environment variable or pass it to the constructor.",
      );
    }
    const resolvedBaseUrl = baseUrl ?? BASE_URL;
    this.apiKey = apiKey;
    this.baseUrl = resolvedBaseUrl;
    this.timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const budget = options?.retryBudgetMs;
    // NaN/negative would make every `> budget` comparison pass or fail silently.
    this.retryBudgetMs =
      typeof budget === "number" && Number.isFinite(budget) && budget >= 0
        ? Math.min(budget, MAX_TIMER_MS)
        : RETRY_BUDGET_MS;
    const retries = options?.maxRetries;
    this.maxRetries =
      typeof retries === "number" && Number.isInteger(retries) && retries >= 0 && retries <= MAX_RETRIES
        ? retries
        : MAX_RETRIES;
    this.sleepFn = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = options?.now ?? Date.now;
  }

  // ------------------------------------------------------------------ HTTP
  // ------------------------------------------------------------------

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    retryCount = 0,
    idempotencyKey?: string,
    waitedMs = 0,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);

    // Resolved once, at the top of the call chain: a caller-supplied key wins,
    // otherwise mutations get a freshly minted one. The resolved value is then
    // threaded through the 429 recursion below so a retry replays the SAME key
    // — retrying with a new key is exactly the duplicate the key exists to
    // prevent (a retried credit-note would create a second draft).
    const resolvedIdempotencyKey =
      normalizeIdempotencyKey(idempotencyKey) ??
      (MUTATING_METHODS.has(method) ? newIdempotencyKey() : undefined);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      "X-API-Key": this.apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Frihet-Source": SOURCE_MARKER,
      "User-Agent": SOURCE_USER_AGENT,
    };

    if (resolvedIdempotencyKey) {
      headers["Idempotency-Key"] = resolvedIdempotencyKey;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    const startTime = Date.now();
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method,
        redirect: "manual",
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      }).then(rejectRedirectResponse);
    } catch (error) {
      clearTimeout(timeoutId);
      const durationMs = Math.round(Date.now() - startTime);
      if (error instanceof Error && error.name === "AbortError") {
        logApiCall(method, path, 408, durationMs);
        throw new FrihetApiError(
          408,
          "request_timeout",
          `Request timed out after ${this.timeoutMs / 1000} seconds`,
        );
      }
      logApiCall(method, path, 0, durationMs);
      throw new FrihetApiError(
        503,
        "network_error",
        "The network request failed before Frihet could confirm its outcome.",
      );
    }

    const durationMs = Math.round(Date.now() - startTime);

    // Rate limit handling
    if (response.status === 429) {
      clearTimeout(timeoutId);
      logApiCall(method, path, 429, durationMs);

      if (retryCount >= this.maxRetries) {
        throw new FrihetApiError(
          429,
          "rate_limit_exceeded",
          "Rate limit exceeded after multiple retries. Please try again later.",
        );
      }

      // Release the discarded 429 body before waiting so the socket is freed.
      // (requestDocument has already drained it in readBoundedBody.)
      await response.body?.cancel().catch(() => undefined);

      const delayMs = this.rateLimitDelayMs(
        response.headers.get("Retry-After"),
        retryCount,
        waitedMs,
        method,
        path,
      );
      await this.sleepFn(delayMs);
      return this.request<T>(
        method,
        path,
        body,
        query,
        retryCount + 1,
        resolvedIdempotencyKey,
        waitedMs + delayMs,
      );
    }

    // Error responses
    if (!response.ok) {
      logApiCall(method, path, response.status, durationMs);
      let errorBody: ApiError & { requestId?: string };
      try {
        errorBody = normalizeApiError(
          await response.json(),
          response.status,
          response.statusText,
        );
      } catch {
        errorBody = normalizeApiError(undefined, response.status, response.statusText);
      }
      clearTimeout(timeoutId);
      throw new FrihetApiError(
        response.status,
        errorBody.error,
        errorBody.message ?? errorBody.error,
        typeof errorBody.detail === "string" ? errorBody.detail : undefined,
        errorBody.requestId ?? safeRequestId(response.headers.get("x-request-id")),
      );
    }

    logApiCall(method, path, response.status, durationMs);

    // 204 No Content (e.g. DELETE)
    if (response.status === 204) {
      clearTimeout(timeoutId);
      return undefined as T;
    }

    let data: unknown;
    try {
      // Keep the request AbortSignal live through body consumption. A server
      // can send 2xx headers after committing a write and then stall or truncate
      // the JSON body; clearing the timer at headers would let this hang forever
      // and make a committed mutation look safely retryable.
      data = await response.json();
    } catch (error) {
      clearTimeout(timeoutId);
      const timedOut = error instanceof Error && error.name === "AbortError";
      throw new FrihetApiError(
        timedOut ? 408 : response.status,
        timedOut ? "response_timeout" : "invalid_response_after_success",
        timedOut
          ? `Response body timed out after ${this.timeoutMs / 1000} seconds`
          : "Frihet returned an unreadable success response after processing the request.",
      );
    }
    clearTimeout(timeoutId);

    // Basic response validation
    if (data === null || data === undefined) {
      throw new FrihetApiError(
        response.status,
        "invalid_response_after_success",
        "Frihet returned an empty success response after processing the request.",
      );
    }

    return data as T;
  }

  /** Fetch a raw response. The caller owns timeout and body consumption. */
  private async fetchRaw(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const resolvedIdempotencyKey =
      normalizeIdempotencyKey(idempotencyKey) ??
      (MUTATING_METHODS.has(method) ? newIdempotencyKey() : undefined);

    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = {
      "X-API-Key": this.apiKey,
      "Content-Type": "application/json",
      // CRITICAL: do NOT set `Accept: application/json` here. The PDF / XML
      // endpoints must be allowed to return their native content type;
      // forcing `Accept: application/json` would make the server negotiate
      // an error envelope instead of the document bytes.
      Accept: "*/*",
      "X-Frihet-Source": SOURCE_MARKER,
      "User-Agent": SOURCE_USER_AGENT,
    };
    if (resolvedIdempotencyKey) {
      headers["Idempotency-Key"] = resolvedIdempotencyKey;
    }

    return fetch(url.toString(), {
      method,
      redirect: "manual",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    }).then(rejectRedirectResponse);
  }

  /** Consume one response body without ever retaining more than `maxBytes`. */
  private async readBoundedBody(
    response: Response,
    maxBytes: number,
    controller: AbortController,
  ): Promise<Uint8Array> {
    const declaredLengthRaw = response.headers.get("content-length")?.trim();
    const declaredLength = declaredLengthRaw && /^\d+$/.test(declaredLengthRaw)
      ? Number(declaredLengthRaw)
      : Number.NaN;

    if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
      controller.abort();
      try { await response.body?.cancel(); } catch { /* best effort */ }
      throw new FrihetApiError(
        413,
        "payload_too_large",
        `Document response exceeds ${maxBytes} bytes (Content-Length: ${declaredLength})`,
      );
    }

    if (!response.body) {
      throw new FrihetApiError(response.status, "invalid_response", "Response body is null");
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort();
          try { await reader.cancel("document response exceeded size limit"); } catch { /* best effort */ }
          throw new FrihetApiError(
            413,
            "payload_too_large",
            `Document response exceeds ${maxBytes} bytes during streaming`,
          );
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof FrihetApiError || isAbortError(error)) throw error;
      try { await reader.cancel("document stream failed"); } catch { /* best effort */ }
      controller.abort();
      throw new FrihetApiError(
        response.status,
        "stream_failed",
        `Failed while reading document response: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      reader.releaseLock();
    }

    const flat = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      flat.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return flat;
  }

  /**
   * Bounded document fetch — ONE call, ONE Response, dispatch on Content-Type.
   *
   * Success and error bodies use the same bounded reader. The abort timer stays
   * active until the body is complete, and a normal success performs one GET.
   * A 429 may retry, matching the generic JSON client path.
   */
  private async requestDocument(
    method: string,
    path: string,
    body: unknown,
    query: Record<string, string | number | undefined> | undefined,
    idempotencyKey: string | undefined,
    maxBytesForContentType: (contentType: string) => number,
    retryCount = 0,
    waitedMs = 0,
  ): Promise<{ contentType: string; bytes: Uint8Array; sizeBytes: number; filename?: string }> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    const startedAt = Date.now();

    try {
      const response = await this.fetchRaw(
        method,
        path,
        body,
        query,
        idempotencyKey,
        controller.signal,
      );
      const contentType = response.headers.get("content-type") ?? "application/octet-stream";
      const maxBytes = response.ok ? maxBytesForContentType(contentType) : MAX_ERROR_BYTES;
      const bytes = await this.readBoundedBody(response, maxBytes, controller);
      const durationMs = Math.round(Date.now() - startedAt);

      if (response.status === 429) {
        logApiCall(method, path, 429, durationMs);
        if (retryCount >= this.maxRetries) {
          throw new FrihetApiError(
            429,
            "rate_limit_exceeded",
            "Rate limit exceeded after multiple retries. Please try again later.",
          );
        }
        clearTimeout(timeoutId);
        const delayMs = this.rateLimitDelayMs(
          response.headers.get("Retry-After"),
          retryCount,
          waitedMs,
          method,
          path,
        );
        await this.sleepFn(delayMs);
        return this.requestDocument(
          method,
          path,
          body,
          query,
          idempotencyKey,
          maxBytesForContentType,
          retryCount + 1,
          waitedMs + delayMs,
        );
      }

      if (!response.ok) {
        logApiCall(method, path, response.status, durationMs);
        let errorBody = normalizeApiError(undefined, response.status, response.statusText);
        try {
          errorBody = normalizeApiError(
            JSON.parse(decodeUtf8(bytes, "API error response")),
            response.status,
            response.statusText,
          );
        } catch (error) {
          if (error instanceof FrihetApiError && error.errorCode !== "invalid_response") throw error;
        }
        throw new FrihetApiError(
          response.status,
          errorBody.error,
          errorBody.message ?? errorBody.error,
          typeof errorBody.detail === "string" ? errorBody.detail : undefined,
          errorBody.requestId ?? safeRequestId(response.headers.get("x-request-id")),
        );
      }

      logApiCall(method, path, response.status, durationMs);
      const filename = attachmentFilename(response.headers.get("content-disposition"));
      return {
        contentType,
        bytes,
        sizeBytes: bytes.byteLength,
        ...(filename ? { filename } : {}),
      };
    } catch (error) {
      if (isAbortError(error)) {
        const durationMs = Math.round(Date.now() - startedAt);
        logApiCall(method, path, 408, durationMs);
        throw new FrihetApiError(
          408,
          "request_timeout",
          `Request timed out after ${this.timeoutMs / 1000} seconds`,
        );
      }
      if (error instanceof FrihetApiError) throw error;
      const durationMs = Math.round(Date.now() - startedAt);
      logApiCall(method, path, 0, durationMs);
      throw new FrihetApiError(
        503,
        "network_error",
        "The network request failed before Frihet could confirm its outcome.",
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Wait before the next 429 retry: the server's `Retry-After` when it parses
   * (RFC 9110 §10.2.3), otherwise exponential backoff. Either wait that does
   * not fit the remaining cumulative budget is deferred to the caller; a server
   * wait is never shortened into an early retry.
   */
  private rateLimitDelayMs(
    retryAfter: string | null,
    retryCount: number,
    waitedMs: number,
    method: string,
    path: string,
  ): number {
    const serverMs = parseRetryAfter(retryAfter, this.nowFn());
    const delayMs = serverMs ?? DEFAULT_RETRY_DELAY_MS * Math.pow(2, retryCount);
    if (waitedMs + delayMs > this.retryBudgetMs) {
      throw new FrihetApiError(
        429,
        "rate_limit_deferred",
        serverMs !== null
          ? `Rate limited: the server asks to wait ${Math.ceil(serverMs / 1000)} seconds, which exceeds this operation's retry budget. Retry after that time; nothing was retried early.`
          : "Rate limited: the next backoff wait exceeds this operation's retry budget. Retry later.",
      );
    }
    logRetry(method, path, retryCount, delayMs, serverMs === null ? "backoff" : "retry_after");
    return delayMs;
  }

  /**
   * Wrapper for endpoints whose backend wraps the payload in a `{ data, meta }`
   * envelope. This is the UNIFORM convention across the Frihet `/v1` REST API:
   *   - single-object GET reads (`getResource` → `{ data: <item>, meta }`),
   *   - create/update mutations (201 / PUT / PATCH → `{ data: <resource>, meta }`,
   *     publicApi.ts response block), AND
   *   - action POSTs (`/invoices/:id/paid`, `/send`, `/credit-note`, deposit
   *     apply/refund, etc. → `{ data: <actionResult>, meta }`, publicApi.ts
   *     `actionResponse = { data: actionResult, meta }`).
   *
   * Passing that envelope straight into a tool's `structuredContent` surfaces
   * `{ data, meta }` instead of the resource/action result, breaking the tool's
   * output schema (id/clientName/items/success all read as `undefined`). This
   * unwraps to `body.data`. Every create/update/action mutation routes through
   * here for exactly this reason; single-object reads (`getInvoice`/…) have since
   * #64. Most `deleteX` methods keep `request` (they return `void` — the tool
   * discards the body and synthesizes `{ success, id }`, so there is nothing to
   * unwrap). `deleteInvoice`/`deleteQuote` are the EXCEPTION and route through
   * here: their backend answers 204 for a real delete but 200 + `{ data, meta }`
   * when it soft-CANCELS a non-draft document instead (see those methods).
   * Only unwraps a non-array-object `data` (see guard below), so an
   * array-`data` list envelope and any non-enveloped body pass through unchanged.
   * A 204 yields `undefined` from `request`, which falls through untouched — that
   * `undefined` is what tells the delete tools "destroyed, not cancelled".
   *
   * Only unwraps when the body is an object carrying a `data` property that is
   * itself a (non-array) object — i.e. a genuine single-object envelope. It is
   * deliberately distinct from {@link requestPaginated}, which keeps the
   * list rows and pagination fields while omitting transport metadata. If the body is
   * not an envelope (legacy endpoints that return the item directly), it is
   * returned unchanged so existing callers keep working.
   */
  private async requestUnwrapped<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    idempotencyKey?: string,
  ): Promise<T> {
    const raw = await this.request<unknown>(method, path, body, query, 0, idempotencyKey);

    if (
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      "data" in raw
    ) {
      const inner = (raw as { data: unknown }).data;
      // Single-object envelope only. An array `data` belongs to a paginated
      // response — never reachable here (those go through requestPaginated),
      // but guard anyway so we never silently strip a list.
      if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) {
        return inner as T;
      }
    }

    return raw as T;
  }

  /** Validate list rows and emit only the declared MCP pagination envelope. */
  private async requestPaginated<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
  ): Promise<PaginatedResponse<T>> {
    const result = await this.request<PaginatedResponse<T>>(method, path, body, query);

    if (!result || !Array.isArray(result.data)) {
      throw new FrihetApiError(
        200,
        'invalid_response',
        'API returned invalid paginated response',
      );
    }

    // API transport metadata is not part of the closed MCP page contract.
    // Keep rows untouched and preserve every declared pagination field.
    return {
      data: result.data,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    };
  }

  // ---------------------------------------------------------------- Public
  // ----------------------------------------------------------------

  // ---------------------------------------------------------------- Invoices
  // ----------------------------------------------------------------

  async listInvoices(
    params?: { limit?: number; offset?: number; after?: string; fields?: string; status?: string; from?: string; to?: string; clientId?: string; seriesId?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/invoices", undefined, {
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      status: params?.status,
      from: params?.from,
      to: params?.to,
      clientId: params?.clientId,
      seriesId: params?.seriesId,
    });
  }

  async getInvoice(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/invoices/${pathSegment(id)}`);
  }

  async createInvoice(
    data: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/invoices", data, undefined, idempotencyKey);
  }

  async updateInvoice(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/invoices/${pathSegment(id)}`, data);
  }

  /**
   * DELETE /invoices/{id} — NOT an unconditional destroy.
   *
   * The backend refuses to destroy a non-draft invoice (VeriFactu hash-chain
   * integrity) and soft-CANCELS it instead, and it distinguishes the two
   * outcomes on the wire (`publicApi.ts` DELETE branch):
   *   - 204 No Content            → the draft row was really removed
   *   - 200 + `{ data: { id, status: 'cancelled', previousStatus,
   *     cancelledVia }, meta }` → the document still exists, now cancelled
   *
   * This used to be typed `Promise<void>` and the body was thrown away, so the
   * tool reported "deleted successfully" for a document that was still there.
   * Resolves to the unwrapped soft-cancel payload on 200, `undefined` on 204.
   */
  async deleteInvoice(id: string): Promise<Record<string, unknown> | undefined> {
    return this.requestUnwrapped("DELETE", `/invoices/${pathSegment(id)}`);
  }

  async searchInvoices(
    query: string,
    params?: { limit?: number; offset?: number; after?: string; fields?: string; status?: string; from?: string; to?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/invoices", undefined, {
      q: query,
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      status: params?.status,
      from: params?.from,
      to: params?.to,
    });
  }

  // ---------------------------------------------------------------- Expenses
  // ----------------------------------------------------------------

  async listExpenses(
    params?: { limit?: number; offset?: number; after?: string; fields?: string; from?: string; to?: string; vendorId?: string; category?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/expenses", undefined, {
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      from: params?.from,
      to: params?.to,
      vendorId: params?.vendorId,
      category: params?.category,
    });
  }

  async getExpense(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/expenses/${pathSegment(id)}`);
  }

  async createExpense(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/expenses", data);
  }

  async updateExpense(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/expenses/${pathSegment(id)}`, data);
  }

  async deleteExpense(id: string): Promise<void> {
    return this.request("DELETE", `/expenses/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Clients
  // ----------------------------------------------------------------

  async listClients(
    params?: { limit?: number; offset?: number; after?: string; fields?: string; q?: string; stage?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/clients", undefined, {
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      q: params?.q,
      stage: params?.stage,
    });
  }

  async getClient(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/clients/${pathSegment(id)}`);
  }

  async createClient(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/clients", data);
  }

  async updateClient(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/clients/${pathSegment(id)}`, data);
  }

  async deleteClient(id: string): Promise<void> {
    return this.request("DELETE", `/clients/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Products
  // ----------------------------------------------------------------

  async listProducts(
    params?: { limit?: number; offset?: number; after?: string; fields?: string; q?: string; isActive?: boolean },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/products", undefined, {
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      q: params?.q,
      // Public API accepts the literal strings "true"/"false". Numeric 1/0
      // makes `isActive=true` evaluate as false in the backend parser.
      isActive: params?.isActive !== undefined ? String(params.isActive) : undefined,
    });
  }

  async getProduct(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/products/${pathSegment(id)}`);
  }

  async createProduct(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/products", data);
  }

  async updateProduct(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/products/${pathSegment(id)}`, data);
  }

  async deleteProduct(id: string): Promise<void> {
    return this.request("DELETE", `/products/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Quotes
  // ----------------------------------------------------------------

  async listQuotes(
    params?: { limit?: number; offset?: number; after?: string; fields?: string; status?: string; from?: string; to?: string; clientId?: string; seriesId?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/quotes", undefined, {
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      status: params?.status,
      from: params?.from,
      to: params?.to,
      clientId: params?.clientId,
      seriesId: params?.seriesId,
    });
  }

  async getQuote(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/quotes/${pathSegment(id)}`);
  }

  async createQuote(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/quotes", data);
  }

  async updateQuote(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/quotes/${pathSegment(id)}`, data);
  }

  /**
   * DELETE /quotes/{id} — same two-outcome contract as {@link deleteInvoice}:
   * the backend soft-CANCELS a non-draft quote (200 + body), destroys only a
   * clean draft with no delivery/response/attachment/conversion evidence (204),
   * and refuses a protected draft with 409.
   */
  async deleteQuote(id: string): Promise<Record<string, unknown> | undefined> {
    return this.requestUnwrapped("DELETE", `/quotes/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Vendors
  // ----------------------------------------------------------------

  async listVendors(
    params?: { q?: string; limit?: number; offset?: number; after?: string; fields?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/vendors", undefined, {
      q: params?.q,
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
    });
  }

  async getVendor(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/vendors/${pathSegment(id)}`);
  }

  async createVendor(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/vendors", data);
  }

  async updateVendor(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/vendors/${pathSegment(id)}`, data);
  }

  async deleteVendor(id: string): Promise<void> {
    return this.request("DELETE", `/vendors/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Purchase Orders
  // ----------------------------------------------------------------
  // ADR 0027 S2, server-owned lifecycle. Routes are read-only here; the
  // write surface (create draft, send, confirm, cancel, receive,
  // reverse-receipt, bill) is deliberately not exposed by the MCP server.

  async listPurchaseOrders(
    params?: { status?: string; vendorId?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/purchase-orders", undefined, {
      status: params?.status,
      vendorId: params?.vendorId,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getPurchaseOrder(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/purchase-orders/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Invoice Actions
  // ----------------------------------------------------------------

  async getInvoicePaymentLink(id: string): Promise<import("./invoice-payment-link.js").UpstreamInvoicePaymentLinkResponse> {
    return this.requestUnwrapped("GET", `/invoices/${pathSegment(id)}/payment-link`);
  }

  async issueInvoice(id: string, idempotencyKey?: string): Promise<Record<string, unknown>> {
    // The fiscal status URL is a sibling of data, not part of data. Keep it
    // while dropping transport metadata; requestUnwrapped would lose it.
    const result = await this.request<{
      data: Record<string, unknown>;
      fiscal: { verifactuStatusUrl: string };
    }>("POST", `/invoices/${pathSegment(id)}/issue`, undefined, undefined, 0, idempotencyKey);
    return { ...result.data, fiscal: result.fiscal };
  }

  async listSeries(): Promise<{ data: Record<string, unknown>[] }> {
    // This is a complete configuration list, with no pagination contract.
    const result = await this.request<{ data: Record<string, unknown>[] }>("GET", "/series");
    return { data: result.data };
  }

  async sendInvoice(id: string, to?: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped(
      "POST",
      `/invoices/${pathSegment(id)}/send`,
      to ? { recipientEmail: to } : undefined,
    );
  }

  async markInvoicePaid(id: string, paidDate?: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/invoices/${pathSegment(id)}/paid`, paidDate ? { paidDate } : undefined);
  }

  async getInvoicePdf(id: string): Promise<BinaryDocument> {
    return this.getDocumentPdf(id, `/invoices/${pathSegment(id)}/pdf`, "Invoice");
  }

  private async getDocumentPdf(id: string, path: string, label: "Invoice" | "Quote"): Promise<BinaryDocument> {
    // One fetch, one Response: validate MIME and signature only after the
    // bounded stream completes. The ERP endpoint has always returned raw bytes
    // (functions/src/publicApi.ts:6149-6167); there is no pre-signed-URL or JSON
    // success contract to emulate.
    const doc = await this.requestDocument(
      "GET",
      path,
      undefined,
      undefined,
      undefined,
      (contentType) => {
        const norm = normalizedContentType(contentType);
        return norm === "application/pdf"
          || norm === "application/octet-stream"
          || norm === "binary/octet-stream"
          ? MAX_PDF_BYTES
          : MAX_ERROR_BYTES;
      },
    );

    const normType = normalizedContentType(doc.contentType);
    if (normType !== "application/pdf" && normType !== "application/octet-stream" && normType !== "binary/octet-stream") {
      throw new FrihetApiError(
        200,
        "invalid_response",
        `${label} PDF endpoint returned unexpected Content-Type: ${doc.contentType}`,
      );
    }

    if (!hasPdfSignature(doc.bytes)) {
      throw new FrihetApiError(200, "invalid_response", `${label} PDF response is malformed`);
    }

    if (doc.sizeBytes > MAX_PDF_BYTES) {
      throw new FrihetApiError(
        413,
        "payload_too_large",
        `${label} PDF exceeds maximum allowed size of ${MAX_PDF_BYTES} bytes`,
      );
    }

    return {
      id,
      contentType: "application/pdf",
      sizeBytes: doc.sizeBytes,
      base64: encodeBase64(doc.bytes),
      ...(doc.filename ? { filename: doc.filename } : {}),
    };
  }

  async getInvoiceEInvoice(invoiceId: string): Promise<EInvoiceDocument> {
    // Stored e-invoices are either XML or Factur-X PDF. Select the size cap
    // from the actual MIME before reading and preserve the request identity.
    const url = `/invoices/${pathSegment(invoiceId)}/xml`;
    const doc = await this.requestDocument(
      "GET",
      url,
      undefined,
      undefined,
      undefined,
      (contentType) => {
        const normalized = normalizedContentType(contentType);
        if (normalized === "application/pdf") return MAX_PDF_BYTES;
        if (isXmlContentType(contentType)) return MAX_XML_BYTES;
        return MAX_ERROR_BYTES;
      },
    );
    const normalized = normalizedContentType(doc.contentType);

    if (normalized === "application/pdf") {
      if (!hasPdfSignature(doc.bytes)) {
        throw new FrihetApiError(200, "invalid_response", "Factur-X PDF response is malformed");
      }
      return {
        id: invoiceId,
        contentType: doc.contentType,
        sizeBytes: doc.sizeBytes,
        base64: encodeBase64(doc.bytes),
        ...(doc.filename ? { filename: doc.filename } : {}),
      };
    }

    if (!isXmlContentType(doc.contentType)) {
      throw new FrihetApiError(
        200,
        "invalid_response",
        `E-invoice endpoint returned unexpected Content-Type: ${doc.contentType}`,
      );
    }
    const xmlText = decodeUtf8(doc.bytes, "E-invoice XML response");
    if (!xmlText.trimStart().startsWith("<")) {
      throw new FrihetApiError(200, "invalid_response", "E-invoice XML response is malformed");
    }
    return {
      id: invoiceId,
      contentType: doc.contentType,
      xml: xmlText,
      sizeBytes: doc.sizeBytes,
      ...(doc.filename ? { filename: doc.filename } : {}),
    };
  }

  /**
   * `POST /v1/invoices/:id/credit-note` — creates a rectificativa DRAFT.
   *
   * The backend REQUIRES an `Idempotency-Key` header (`400
   * IDEMPOTENCY_KEY_REQUIRED` without it). `request` mints one for every
   * mutation, so passing `idempotencyKey` is optional: supply it to make a
   * caller-driven retry replay the stored 201 instead of creating a second
   * draft. The backend marks that replay with `X-Idempotent-Replayed: true`,
   * but this client reads no response headers, so the replayed 201 and the
   * original are indistinguishable to the caller — both are the same draft,
   * which is the property that matters here.
   */
  async createCreditNote(
    invoiceId: string,
    data: { reason: string; reasonDescription?: string; fullCredit?: boolean; issueDate?: string },
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped(
      "POST",
      `/invoices/${pathSegment(invoiceId)}/credit-note`,
      data,
      undefined,
      idempotencyKey,
    );
  }

  async applyLateFee(invoiceId: string, data?: { amount?: number; daysOverdue?: number }): Promise<any> {
    return this.requestUnwrapped("POST", `/invoices/${pathSegment(invoiceId)}/late-fee`, data ?? {});
  }

  // ---------------------------------------------------------------- Quote Actions
  // ----------------------------------------------------------------

  async getQuotePdf(id: string): Promise<BinaryDocument> {
    return this.getDocumentPdf(id, `/quotes/${pathSegment(id)}/pdf`, "Quote");
  }

  async sendQuote(id: string, to?: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped(
      "POST",
      `/quotes/${pathSegment(id)}/send`,
      to ? { recipientEmail: to } : undefined,
    );
  }

  // ---------------------------------------------------------------- Webhooks
  // ----------------------------------------------------------------

  async listWebhooks(): Promise<{ data: Webhook[]; total: number }> {
    const result = await this.request<unknown>("GET", "/webhooks");
    if (
      result === null ||
      typeof result !== "object" ||
      !("data" in result) ||
      !("total" in result) ||
      !Array.isArray((result as { data: unknown }).data) ||
      typeof (result as { total: unknown }).total !== "number"
    ) {
      throw new FrihetApiError(
        200,
        "invalid_response",
        "API returned invalid webhook list response",
      );
    }

    // `/webhooks` is deliberately unpaginated. Keep its `{ data, total }`
    // contract and discard only the transport-level `meta` sibling.
    return {
      data: (result as { data: Record<string, unknown>[] }).data.map((webhook) =>
        normalizeWebhookRecord(webhook) as unknown as Webhook
      ),
      total: (result as { total: number }).total,
    };
  }

  async getWebhook(id: string): Promise<Webhook> {
    const result = await this.requestUnwrapped<Record<string, unknown>>(
      "GET",
      `/webhooks/${pathSegment(id)}`,
    );
    return normalizeWebhookRecord(result) as unknown as Webhook;
  }

  async createWebhook(data: CreateWebhookInput): Promise<CreateWebhookResult> {
    const result = await this.requestUnwrapped<Record<string, unknown>>(
      "POST",
      "/webhooks",
      data,
    );
    return normalizeWebhookRecord(
      result,
      typeof data.secret === "string" ? data.secret : undefined,
    ) as unknown as CreateWebhookResult;
  }

  async updateWebhook(
    id: string,
    data: UpdateWebhookInput,
  ): Promise<Webhook> {
    const result = await this.requestUnwrapped<Record<string, unknown>>(
      "PATCH",
      `/webhooks/${pathSegment(id)}`,
      data,
    );
    return normalizeWebhookRecord(result) as unknown as Webhook;
  }

  async deleteWebhook(id: string): Promise<void> {
    return this.request("DELETE", `/webhooks/${pathSegment(id)}`);
  }

  // ---------------------------------------------------------------- Cross-resource search
  // ----------------------------------------------------------------
  //
  // GET /v1/search/global?q=<term>&types=a,b,c&limit=&offset=  (publicApi.ts:4476)
  //
  // Read-only fan-out across invoices / expenses / vendors / clients / products.
  // All five collections are workspace-scoped via users/{userId}/..., so the
  // tenant boundary is preserved by Firestore subcollection paths — same as
  // every other list/search endpoint on the server. No mutation counterpart;
  // no auth boundary different from any other read tool.

  async globalSearch(params: {
    q: string;
    types?: ReadonlyArray<"invoices" | "expenses" | "vendors" | "clients" | "products">;
    limit?: number;
    offset?: number;
  }): Promise<{
    data: Record<string, unknown>[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
    query: string;
    types: ReadonlyArray<"invoices" | "expenses" | "vendors" | "clients" | "products">;
    truncated?: boolean;
  }> {
    const typesCsv = params.types && params.types.length > 0 ? params.types.join(",") : undefined;
    const result = await this.request<{
      data: Record<string, unknown>[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
      query: string;
      types: string[];
      truncated?: boolean;
    }>("GET", "/search/global", undefined, {
      q: params.q,
      types: typesCsv,
      limit: params.limit,
      offset: params.offset,
    });
    return {
      data: result.data,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
      hasMore: result.hasMore,
      query: result.query,
      types: result.types as ReadonlyArray<"invoices" | "expenses" | "vendors" | "clients" | "products">,
      ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
    };
  }

  // ---------------------------------------------------------------- CRM: Contacts
  // ----------------------------------------------------------------

  async listClientContacts(
    clientId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", `/clients/${pathSegment(clientId)}/contacts`, undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async createClientContact(clientId: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/clients/${pathSegment(clientId)}/contacts`, data);
  }

  async deleteClientContact(clientId: string, contactId: string): Promise<void> {
    return this.request("DELETE", `/clients/${pathSegment(clientId)}/contacts/${pathSegment(contactId)}`);
  }

  // ---------------------------------------------------------------- CRM: Activities
  // ----------------------------------------------------------------

  async listClientActivities(
    clientId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", `/clients/${pathSegment(clientId)}/activities`, undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async logClientActivity(clientId: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/clients/${pathSegment(clientId)}/activities`, data);
  }

  // ---------------------------------------------------------------- CRM: Notes
  // ----------------------------------------------------------------

  async listClientNotes(
    clientId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", `/clients/${pathSegment(clientId)}/notes`, undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async createClientNote(clientId: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/clients/${pathSegment(clientId)}/notes`, data);
  }

  async deleteClientNote(clientId: string, noteId: string): Promise<void> {
    return this.request("DELETE", `/clients/${pathSegment(clientId)}/notes/${pathSegment(noteId)}`);
  }

  // ---------------------------------------------------------------- Deposits
  // ----------------------------------------------------------------

  async listDeposits(
    params?: { limit?: number; offset?: number; after?: string; fields?: string; from?: string; to?: string; clientId?: string; status?: string },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/deposits", undefined, {
      limit: params?.limit,
      offset: params?.offset,
      cursor: apiCursor(params?.after),
      fields: params?.fields,
      from: params?.from,
      to: params?.to,
      clientId: params?.clientId,
      status: params?.status,
    });
  }

  async getDeposit(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/deposits/${pathSegment(id)}`);
  }

  async createDeposit(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/deposits", normalizeDepositBody(data, false));
  }

  async updateDeposit(
    id: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/deposits/${pathSegment(id)}`, normalizeDepositBody(data, true));
  }

  async deleteDeposit(id: string): Promise<void> {
    return this.request("DELETE", `/deposits/${pathSegment(id)}`);
  }

  async applyDeposit(id: string, data?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/deposits/${pathSegment(id)}/apply`, normalizeApplyDepositBody(data));
  }

  async refundDeposit(id: string, data?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/deposits/${pathSegment(id)}/refund`, data ?? {});
  }

  // ---------------------------------------------------------------- E-Invoicing
  // ----------------------------------------------------------------

  async sendEInvoice(params: {
    invoiceId: string;
    format: string;
    dispatchMode: string;
  }): Promise<{ workflowRunId: string; status: "queued"; estimatedCompletionSec: number }> {
    return this.requestUnwrapped("POST", "/einvoice/send", params);
  }

  async getEInvoiceStatus(workflowRunId: string): Promise<{
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    step: string;
    error?: string;
    ackId?: string;
    pdfA3Url?: string;
    xmlUrl?: string;
  }> {
    // get_einvoice_status's outputSchema (eInvoiceStatusOutput) expects the
    // flat status object, same single-object envelope convention as the rest
    // of the /v1 REST surface.
    return this.requestUnwrapped("GET", `/einvoice/status/${pathSegment(workflowRunId)}`);
  }

  async validateEInvoiceXml(params: {
    xml: string;
    format: string;
  }): Promise<{
    valid: boolean;
    errors: Array<{ severity: string; location: string; message: string; rule: string }>;
    validator: "kosit" | "mustang" | "xsd" | "schematron";
    durationMs: number;
  }> {
    return this.requestUnwrapped("POST", "/einvoice/validate", params);
  }

  async exportDatev(params: {
    periodStart: string;
    periodEnd: string;
    format: string;
  }): Promise<{
    fileUrl: string;
    filename: string;
    rowCount: number;
    fiscalPeriod: string;
    encoding: "cp1252";
  }> {
    return this.requestUnwrapped("POST", "/einvoice/export-datev", params);
  }

  // ---------------------------------------------------------------- E-Invoice Day 4 (PR #414 + FACe PR #411 + TicketBAI PR #356)
  // ----------------------------------------------------------------
  // New per-invoice endpoints: /v1/invoices/:id/einvoice/export, /face/*, /ticketbai/*
  // 404 responses propagate to tool handlers which fall back to stub responses.

  async exportEInvoice(params: {
    invoiceId: string;
    format: McpEInvoiceExportFormat;
    signed?: boolean;
    senderParticipantId?: string;
    receiverParticipantId?: string;
    buyerReference?: string;
    purchaseOrderReference?: string;
  }): Promise<EInvoiceExportResult> {
    const { invoiceId, format, signed, senderParticipantId, receiverParticipantId, buyerReference, purchaseOrderReference } = params;
    const body = {
      format: toApiEInvoiceExportFormat(format),
      ...(signed === undefined ? {} : { signed }),
      ...(senderParticipantId === undefined ? {} : { senderParticipantId }),
      ...(receiverParticipantId === undefined ? {} : { receiverParticipantId }),
      ...(buyerReference === undefined ? {} : { buyerReference }),
      ...(purchaseOrderReference === undefined ? {} : { purchaseOrderReference }),
    };
    return this.requestUnwrapped("POST", `/invoices/${pathSegment(invoiceId)}/einvoice/export`, body);
  }

  async faceSubmit(params: {
    invoiceId: string;
    mode: "mock" | "sandbox" | "production";
  }): ReturnType<IFrihetClient["faceSubmit"]> {
    const { invoiceId, mode } = params;
    return this.requestUnwrapped("POST", `/invoices/${pathSegment(invoiceId)}/face/submit`, { mode });
  }

  async faceStatus(params: {
    invoiceId: string;
  }): ReturnType<IFrihetClient["faceStatus"]> {
    return this.requestUnwrapped("GET", `/invoices/${pathSegment(params.invoiceId)}/face/status`);
  }

  async ticketbaiSubmit(params: {
    invoiceId: string;
    sandbox: boolean;
  }): Promise<{
    tbaiId: string;
    territory: "bizkaia" | "gipuzkoa" | "araba";
    status: "submitted" | "accepted" | "rejected" | "error";
    sandbox: boolean;
    qrUrl?: string;
  }> {
    const { invoiceId, sandbox } = params;
    return this.requestUnwrapped("POST", `/invoices/${pathSegment(invoiceId)}/ticketbai/submit`, { sandbox });
  }

  async ticketbaiStatus(params: {
    invoiceId: string;
  }): Promise<{
    tbaiId: string;
    territory: "bizkaia" | "gipuzkoa" | "araba";
    status: "submitted" | "accepted" | "rejected" | "error";
    rejectionReason?: string;
    error?: string;
  }> {
    return this.request("GET", `/invoices/${pathSegment(params.invoiceId)}/ticketbai/status`);
  }

  // kSeFSubmit intentionally omitted — ksef_submit tool is always-stub (public KSeF endpoint not yet exposed; transport infra-ready in Frihet-ERP).

  // ---------------------------------------------------------------- Stay (Vacation Rental)
  // ----------------------------------------------------------------
  // NOTE: ERP backend endpoints /v1/stay/* land in Frihet-ERP S2 sprint.
  // These methods target the documented v1 surface; 404 responses will
  // propagate as FrihetApiError(404) to tool handlers.

  async listReservations(
    params?: { propertyId?: string; status?: string; checkInFrom?: string; checkInTo?: string; fields?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/stay/reservations", undefined, {
      propertyId: params?.propertyId,
      status: params?.status,
      checkInFrom: params?.checkInFrom,
      checkInTo: params?.checkInTo,
      fields: params?.fields,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getReservation(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/stay/reservations/${pathSegment(id)}`);
  }

  async createReservation(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/stay/reservations", data);
  }

  async listProperties(
    params?: { q?: string; isActive?: boolean; fields?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/stay/properties", undefined, {
      q: params?.q,
      isActive: params?.isActive !== undefined ? (params.isActive ? 1 : 0) : undefined,
      fields: params?.fields,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async syncChannel(channelId: string, direction: "pull" | "push" | "both"): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/stay/channels/${pathSegment(channelId)}/sync`, { direction });
  }

  // ---------------------------------------------------------------- POS (Point of Sale)
  // ----------------------------------------------------------------
  // NOTE: ERP backend endpoints /v1/pos/* land in Frihet-ERP S2 sprint.

  async listTerminals(
    params?: { locationId?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/pos/terminals", undefined, {
      locationId: params?.locationId,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getSale(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/pos/sales/${pathSegment(id)}`);
  }

  async listSales(
    params?: { terminalId?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/pos/sales", undefined, {
      terminalId: params?.terminalId,
      status: params?.status,
      from: params?.from,
      to: params?.to,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async refundSale(id: string, data?: { amountCents?: number; reason?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/pos/sales/${pathSegment(id)}/refund`, data ?? {});
  }

  // ---------------------------------------------------------------- Kitchen (KDS)
  // ----------------------------------------------------------------
  // NOTE: ERP backend endpoints /v1/kitchen/* target the live kitchen display system.

  async listKitchenTickets(
    params?: { status?: string; stationId?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/kitchen/tickets", undefined, {
      status: params?.status,
      stationId: params?.stationId,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getKitchenTicket(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/kitchen/tickets/${pathSegment(id)}`);
  }

  async updateKitchenTicket(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    // The public tool accepts one station; the strict REST contract stores an array.
    const { stationId, ...patch } = data;
    const body = stationId === undefined ? patch : { ...patch, stationIds: [stationId] };
    return this.requestUnwrapped("PATCH", `/kitchen/tickets/${pathSegment(id)}`, body);
  }

  async listKitchenStations(
    params?: { limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/kitchen/stations", undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async listMenuItems(
    params?: { q?: string; isActive?: boolean; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/kitchen/menuItems", undefined, {
      q: params?.q,
      isActive: params?.isActive !== undefined ? (params.isActive ? 1 : 0) : undefined,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  // ---------------------------------------------------------------- Intelligence
  // ----------------------------------------------------------------

  async getBusinessContext(): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/context");
  }

  async getMonthlySummary(month?: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/monthly", undefined, {
      month,
    });
  }

  async getQuarterlyTaxes(quarter?: string): Promise<Record<string, unknown>> {
    return this.request("GET", "/quarterly", undefined, {
      quarter,
    });
  }

  // ---------------------------------------------------------------- Banking
  // /v1/banking/* endpoints are LIVE in Frihet-ERP (#848): accounts list/get,
  // transactions list/suggestions/categorize/match. Paths below match the shipped server
  // actions verbatim. Client contract smoke: src/__tests__/banking-client-contract.test.ts.

  async listBankAccounts(
    params?: { limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/banking/accounts", undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getBankAccount(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/banking/accounts/${pathSegment(id)}`);
  }

  async listTransactions(
    params?: { accountId?: string; from?: string; to?: string; status?: string; category?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/banking/transactions", undefined, {
      accountId: params?.accountId,
      from: params?.from,
      to: params?.to,
      status: params?.status,
      category: params?.category,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getBankingTransactionSuggestions(transactionId: string, params?: { limit?: number }): Promise<BankTransactionSuggestions> {
    return this.requestUnwrapped("GET", `/banking/transactions/${pathSegment(transactionId)}/suggestions`, undefined, {
      limit: params?.limit,
    });
  }

  async categorizeTransaction(
    id: string,
    data: { category: string; notes?: string },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/banking/transactions/${pathSegment(id)}/categorize`, data);
  }

  async matchTransactionToDocument(
    transactionId: string,
    data: { documentId: string; documentType: "invoice" | "expense"; notes?: string },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/banking/transactions/${pathSegment(transactionId)}/match`, data);
  }

  // ---------------------------------------------------------------- Fiscal
  // RESOLVED (was: "planned — 404 propagates until backend ships"). The
  // /v1/fiscal/modelo/:code summary backend (Modelo 303/130/390 READ-ONLY)
  // has SHIPPED in Frihet-ERP (publicApi.ts). The CF wraps the single-object
  // summary in a `{ data, meta }` envelope, so this read MUST unwrap to
  // `body.data` — otherwise the tool's structuredContent is the envelope, not
  // the modelo summary. See requestUnwrapped().
  // NOTE: /v1/fiscal/verifactu/* + /ticketbai/* below remain pending and 404
  // until those backends ship (they keep the raw `request` path for now).

  async getFiscalModeloSummary(
    modeloCode: string,
    period?: string,
  ): Promise<Record<string, unknown>> {
    // The backend reads `?quarter=` (303/130) or `?year=` (390/347) and
    // silently answers the CURRENT period for any other param, so the param
    // name comes from the shared rule table, never a generic `?period=`.
    return this.requestUnwrapped(
      "GET",
      `/fiscal/modelo/${pathSegment(modeloCode)}`,
      undefined,
      fiscalModeloQuery(modeloCode, period),
    );
  }

  async getVerifactuStatus(invoiceId: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/fiscal/verifactu/${pathSegment(invoiceId)}/status`);
  }

  async resubmitVerifactu(invoiceId: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/fiscal/verifactu/${pathSegment(invoiceId)}/resubmit`, {});
  }

  async getTicketbaiStatus(invoiceId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/fiscal/ticketbai/${pathSegment(invoiceId)}/status`);
  }

  // ---------------------------------------------------------------- Time Tracking
  // Backend: /v1/time/* endpoints live as of Wave 4-A (Frihet-ERP functions/src/publicApi.ts).

  async listTimeEntries(
    params?: { userId?: string; projectId?: string; from?: string; to?: string; billable?: boolean; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/time/entries", undefined, {
      userId: params?.userId,
      projectId: params?.projectId,
      from: params?.from,
      to: params?.to,
      billable: params?.billable !== undefined ? (params.billable ? 1 : 0) : undefined,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getTimeEntry(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/time/entries/${pathSegment(id)}`);
  }

  async createTimeEntry(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/time/entries", data);
  }

  async updateTimeEntry(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/time/entries/${pathSegment(id)}`, data);
  }

  async deleteTimeEntry(id: string): Promise<void> {
    return this.request("DELETE", `/time/entries/${pathSegment(id)}`);
  }

  async getTimeSummary(
    params: { from: string; to: string; userId?: string; projectId?: string; groupBy?: string },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/time/summary", undefined, {
      from: params.from,
      to: params.to,
      userId: params?.userId,
      projectId: params?.projectId,
      groupBy: params?.groupBy,
    });
  }

  // ---------------------------------------------------------------- Recurring Invoices
  // Backend: /v1/recurring/* endpoints live as of Wave 4-A (Frihet-ERP functions/src/publicApi.ts).

  async listRecurringInvoices(
    params?: { status?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/recurring/invoices", undefined, {
      status: params?.status,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async getRecurringInvoice(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", `/recurring/invoices/${pathSegment(id)}`);
  }

  async createRecurringInvoice(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/recurring/invoices", data);
  }

  async updateRecurringInvoice(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/recurring/invoices/${pathSegment(id)}`, data);
  }

  async pauseRecurringInvoice(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/recurring/invoices/${pathSegment(id)}/pause`, {});
  }

  async resumeRecurringInvoice(id: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/recurring/invoices/${pathSegment(id)}/resume`, {});
  }

  async deleteRecurringInvoice(id: string): Promise<void> {
    return this.request("DELETE", `/recurring/invoices/${pathSegment(id)}`);
  }

  async runRecurringNow(
    templateId: string,
    options?: { draftOnly?: boolean },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/recurring/invoices/${pathSegment(templateId)}/run`, {
      draftOnly: options?.draftOnly ?? true,
    });
  }

  // ---------------------------------------------------------------- Team Management
  // Backend: /v1/team/* endpoints live as of Wave 4-A (Frihet-ERP functions/src/publicApi.ts).

  async listTeamMembers(
    params?: { role?: string; status?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/team/members", undefined, {
      role: params?.role,
      status: params?.status,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async inviteTeamMember(data: { email: string; role: string; name?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/team/members/invite", data);
  }

  async updateTeamMemberRole(memberId: string, role: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/team/members/${pathSegment(memberId)}/role`, { role });
  }

  async removeTeamMember(memberId: string): Promise<void> {
    return this.request("DELETE", `/team/members/${pathSegment(memberId)}`);
  }

  // ---------------------------------------------------------------- Gestoria (Wave Fase 1)
  // Backend: /v1/gestoria/* endpoints land with Frihet-ERP Wave Fase 1 closure.
  // PRs: #383 gestoriaBulkSendRequests callable (live), #384 aging consolidated,
  // #385 contextual messaging. REST shell proxies the callables + Firestore reads.
  // Tools surface 404 until backend ships.

  async sendGestoriaMessage(data: {
    workspaceId: string;
    parentType: "documentRequest" | "filingItem" | "obligation";
    parentId: string;
    body: string;
  }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/gestoria/messages", data);
  }

  async listGestoriaMessages(params: {
    workspaceId: string;
    parentType: "documentRequest" | "filingItem" | "obligation";
    parentId: string;
    limit?: number;
    before?: string;
  }): Promise<{ messages: Array<Record<string, unknown>>; hasMore: boolean }> {
    return this.request("GET", "/gestoria/messages", undefined, {
      workspaceId: params.workspaceId,
      parentType: params.parentType,
      parentId: params.parentId,
      limit: params.limit,
      before: params.before,
    });
  }

  async createGestoriaTemplate(data: {
    name: string;
    title: string;
    description: string;
    dueDateOffsetDays: number;
    attachmentRequired?: boolean;
    variables?: Array<{ key: string; label?: string; defaultValue?: string }>;
  }): Promise<{ templateId: string }> {
    return this.requestUnwrapped("POST", "/gestoria/templates", data);
  }

  async bulkSendGestoriaTemplate(data: {
    templateId: string;
    clientWorkspaceIds: string[];
    periodOverrides?: { quarter?: string | number; year?: string | number; month?: string | number };
  }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/gestoria/templates/bulk-send", data);
  }

  async getGestoriaAgingConsolidated(params?: { workspaceIds?: string[]; asOf?: string; bustCache?: boolean }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/gestoria/aging", {
      workspaceIds: params?.workspaceIds,
      asOf: params?.asOf,
      bustCache: params?.bustCache,
    });
  }

  // ---------------------------------------------------------------- Audit GL
  // NOTE: /v1/gl/* endpoints proxy Firebase callables (PR #395). 404 until REST shell ships.

  async approveGLEntry(entryId: string, notes?: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/gl/entries/${pathSegment(entryId)}/approve`, { notes });
  }

  async rejectGLEntry(entryId: string, note: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/gl/entries/${pathSegment(entryId)}/reject`, { note });
  }

  async getGLEntryAuditLog(entryId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/gl/entries/${pathSegment(entryId)}/audit-log`);
  }

  // ---------------------------------------------------------------- White-label Portal Domain
  // NOTE: /v1/portal/domain/* endpoints proxy Firebase callables (PR #397). 404 until REST shell ships.

  async addCustomPortalDomain(data: { domain: string; workspaceId?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/portal/domain", data);
  }

  async verifyCustomPortalDomain(data: { domain: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/portal/domain/${pathSegment(data.domain)}/verify`, {});
  }

  async removeCustomPortalDomain(data: { domain: string }): Promise<Record<string, unknown>> {
    return this.request("DELETE", `/portal/domain/${pathSegment(data.domain)}`);
  }

  // ---------------------------------------------------------------- Self-onboard + VIES
  // NOTE: /v1/portal/onboard/* endpoints proxy Firebase callables (PR #398). 404 until REST shell ships.

  async generatePortalOnboardLink(data: { email: string; name?: string; expiresInHours?: number; workspaceId?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/portal/onboard/link", data);
  }

  async lookupTaxIdViaVIES(data: { vatNumber: string; countryCode: string }): Promise<Record<string, unknown>> {
    return this.request("GET", "/tax/vies/lookup", undefined, {
      vatNumber: data.vatNumber,
      countryCode: data.countryCode,
    });
  }

  // ---------------------------------------------------------------- IGIC (Canary Islands)
  // NOTE: /v1/igic/* endpoints (PR #390). 404 until REST shell ships.

  async getIgicModeloSummary(modeloCode: string, params?: { year?: string; period?: string }): Promise<Record<string, unknown>> {
    return this.request("GET", `/igic/modelo/${pathSegment(modeloCode)}`, undefined, {
      year: params?.year,
      period: params?.period,
    });
  }

  async calculateAiem(data: { ncCode: string; amount: number; description?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/igic/aiem/calculate", data);
  }

  // ---------------------------------------------------------------- Impuesto Sociedades (IS)
  // NOTE: /v1/is/* endpoints (PR #392). 404 until REST shell ships.

  async getISSummary(modeloCode: string, params?: { year?: string; installment?: string }): Promise<Record<string, unknown>> {
    return this.request("GET", `/is/modelo/${pathSegment(modeloCode)}`, undefined, {
      year: params?.year,
      installment: params?.installment,
    });
  }

  // ---------------------------------------------------------------- Bank Rules
  // NOTE: /v1/banking/rules Q3-flagged (PR #394). 404 until callable wrapper ships.

  async listBankRules(params?: { isActive?: boolean; limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/banking/rules", undefined, {
      isActive: params?.isActive !== undefined ? String(params.isActive) : undefined,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async createBankRule(data: {
    name: string;
    bankConditions: Array<{ field: string; operator: string; value: string }>;
    action: string;
    actionConfig: Record<string, unknown>;
    isActive?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/banking/rules", data);
  }

  // ---------------------------------------------------------------- HR (Leaves + Attendance + Anomalies)
  // The ERP routes are live. Single-object family reports use the standard
  // `{ data, meta }` response envelope and must be unwrapped exactly once.

  async listLeaves(
    params?: { employeeId?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/leaves", undefined, {
      employeeId: params?.employeeId,
      status: params?.status,
      from: params?.from,
      to: params?.to,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async createLeaveRequest(
    data: { employeeId: string; type: string; startDate: string; endDate: string; reason?: string },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/leaves", data);
  }

  async approveLeave(leaveId: string, data?: { reason?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/leaves/${pathSegment(leaveId)}/approve`, data ?? {});
  }

  async rejectLeave(leaveId: string, data: { reason: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/leaves/${pathSegment(leaveId)}/reject`, data);
  }

  async cancelLeave(leaveId: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/leaves/${pathSegment(leaveId)}/cancel`, {});
  }

  async attendanceClockIn(
    data: { employeeId: string; mood?: string; location?: string },
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/time-entries/clock-in", data, undefined, idempotencyKey);
  }

  async attendanceClockOut(entryId: string, idempotencyKey?: string): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("PATCH", `/time-entries/${pathSegment(entryId)}/clock-out`, {}, undefined, idempotencyKey);
  }

  async getOvertimeReport(
    params: { period: string; employeeId?: string },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/time-entries/overtime", undefined, {
      period: params.period,
      employeeId: params.employeeId,
    });
  }

  async listAnomalies(
    params?: { type?: string; severity?: string; from?: string; to?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Record<string, unknown>>> {
    return this.requestPaginated("GET", "/anomalies", undefined, {
      type: params?.type,
      severity: params?.severity,
      from: params?.from,
      to: params?.to,
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  // ---------------------------------------------------------------- Webhook Trust-Area Extensions
  // NOTE: /v1/webhooks/:id/test — D4-A parallel deploy. 404 propagates until backend ships.

  async testWebhook(id: string, data?: { eventType?: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/webhooks/${pathSegment(id)}/test`, data ?? {});
  }

  // ---------------------------------------------------------------- Payroll
  // These live read routes return normalized payroll-preparation records in
  // the standard single-object `{ data, meta }` envelope.

  async exportPayroll(
    params: { format: "a3" | "contasol" | "sage" | "siltra"; month: string },
  ): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/payroll/prep/export", undefined, {
      format: params.format,
      month: params.month,
    });
  }

  async getPayrollChecklist(params: { month: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/payroll/prep/employees", undefined, {
      month: params.month,
    });
  }

  // ---------------------------------------------------------------- Permissions
  // These are standard ERP family responses: unwrap their single-object
  // `{ data, meta }` envelope before handing the payload to MCP output schemas.
  //
  // Note: /v1/onboarding/* methods (getOnboardingStatus, setOnboardingPersona)
  // were removed when the onboarding family was withdrawn via issue #124.
  // See src/tools/igic.ts for the rationale and the inline-stub precedent.

  async getPermissionsMatrix(): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/permissions/matrix");
  }

  async getMyPermissions(): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("GET", "/permissions/me");
  }

  // ---------------------------------------------------------------- Period Close
  // Period reads are live and enveloped. Fiscal close/reopen writes remain
  // honest ERP 501 responses and are intentionally unchanged here.

  async getCurrentPeriod(params?: { fiscalYear?: string }): Promise<Record<string, unknown>> {
    if (params?.fiscalYear) {
      return this.requestUnwrapped("GET", `/periods/${pathSegment(params.fiscalYear)}`);
    }
    return this.requestUnwrapped("GET", "/periods/current");
  }

  async closePeriod(data: { type: "monthly" | "quarterly" }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", "/periods/close", data);
  }

  async reopenPeriod(data: { periodId: string; reason: string }): Promise<Record<string, unknown>> {
    return this.requestUnwrapped("POST", `/periods/${pathSegment(data.periodId)}/reopen`, { reason: data.reason });
  }
}
