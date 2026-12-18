import { rejectRedirectResponse } from "../../../src/fetch-no-redirect.js";
import {
  CLAUDE_OAUTH_API_KEY_PROVISIONING_URL,
  OAUTH_API_KEY_PROVISIONING_URL,
} from "./api-url.js";

type FetchImplementation = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const OAUTH_LIFECYCLE_TIMEOUT_MS = 10_000;
// Renewal runs while the 60 s token-family lease is held; stay far below it.
const OAUTH_RENEWAL_TIMEOUT_MS = 5_000;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const FULL_MCP_OAUTH_RESOURCE = "https://mcp.frihet.io";

/**
 * Cross-repo golden shared with the ERP provisioning authority.
 *
 * Keep this literal byte-for-byte aligned with ERP's exported golden. Runtime
 * checks below consume its response/lifetime/key-id fields so a contract edit
 * cannot turn this into inert documentation.
 */
export const OAUTH_PROVISIONING_CONTRACT = {
  contractVersion: "2026-12-01",
  candidateRequestKeys: ["correlationId", "uid"],
  recoveryRequestKeys: [
    "correlationId",
    "identityEmail",
    "operation",
    "runId",
    "uid",
  ],
  legacyRequestKeys: ["uid"],
  responseKeys: ["apiKey", "expiresAt", "keyId"],
  candidateLifetimeDays: 30,
  legacyLifetimeDays: 365,
  renewMethod: "PATCH",
  renewRequestKeys: ["keyId", "uid"],
  renewResponseKeys: ["expiresAt", "keyId"],
  renewSlidingDays: 30,
  renewAbsoluteCapDays: 365,
  keyIdPattern: "^[A-Za-z0-9]{20}$",
  bindings: {
    openai: "https://openai-mcp.frihet.io",
  },
  /**
   * Baseline permissions written to legacy (1.16.x-compatible) keys and to the
   * server-derived OpenAI candidate profile.
   * Mirror of ERP @berthelius/Frihet-ERP OAUTH_PROVISIONING_CONTRACT — keep
   * byte-for-byte identical.
   */
  permissions: ["read", "write"],
  /**
   * Profile-keyed permission matrix for candidate keys. The MCP side does
   * NOT consume this at runtime (the ERP is the authority on persisted
   * scope), but the literal is mirrored so the cross-repo test pins
   * byte-for-byte parity.
   */
  permissionsByProfile: {
    openai: ["read", "write"],
  },
  cleanupVerification: {
    deleteResponseIsIndependentProof: false,
    liveCanaryProbe: {
      requiredWhenRawKeyAvailable: true,
      method: "GET",
      path: "/api/v1/permissions/me",
      expectedActiveStatus: 200,
      expectedRevokedStatus: 401,
    },
    crashRecovery: {
      rawKeyMayBeUnavailable: true,
      evidence: "correlation-tombstone-plus-zero-active-keys",
      rollbackBlockedOnResidue: true,
    },
  },
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Hard ceiling on a connection's life, from authorization (flag
 * OAUTH_SLIDING_RENEWAL ON only, see oauth-sliding-renewal.ts). The
 * grant (KV) and token family (DO) are fixed to it at code exchange; refresh
 * cannot extend them (library 0.3.0 rejects `refreshTokenTTL` on refresh).
 * Only the ERP key slides, as the idle clock. Keep <= the DO init bound of
 * 366 days.
 */
export const OAUTH_GRANT_ABSOLUTE_CAP_SECONDS =
  OAUTH_PROVISIONING_CONTRACT.renewAbsoluteCapDays * 24 * 60 * 60;

/**
 * Renew only when the key has less than this left. A key renewed at t lasts to
 * t + 30 d and is not renewed again before t + 1 d, so the HAPPY path costs at
 * most one PATCH per day of activity. Failures are bounded separately by
 * `renewalBackoffUntil` (see slideOAuthApiKey): at most one attempt per
 * OAUTH_RENEWAL_BACKOFF_MS after a transient failure, none after a definitive
 * one for the rest of that key's life.
 */
const OAUTH_RENEWAL_REMAINING_MS = 29 * DAY_MS;
/** Back-off after a transient renewal failure (5xx, 405, 401, network, timeout, odd body). */
export const OAUTH_RENEWAL_BACKOFF_MS = DAY_MS;
/**
 * The furthest expiry parseRenewedOAuthApiKey accepts: one sliding window plus
 * one day of clock tolerance. The gate requires the grant to outlast it.
 */
const OAUTH_RENEWAL_MAX_AHEAD_MS = (OAUTH_PROVISIONING_CONTRACT.renewSlidingDays + 1) * DAY_MS;

/**
 * Pure renewal gate.
 *
 * "The key never outlives its grant" is enforced on two sides: here, the
 * Worker asks only while the grant covers the furthest expiry it would accept
 * (OAUTH_RENEWAL_MAX_AHEAD_MS, 31 d), and parseRenewedOAuthApiKey rejects any
 * answer beyond it. The Worker cannot stop the ERP extending the key further
 * on its side; that bound is the ERP's own `min(now + 30 d, createdAt + 365 d)`.
 * An unknown grant expiry means no renewal (fail closed). A `backoffUntil` in
 * the future means no renewal; a non-number is ignored.
 */
export function shouldRenewOAuthApiKey(
  keyExpiresAt: string,
  grantExpiresAtMs: number | undefined,
  backoffUntil: unknown,
  now = Date.now(),
): boolean {
  const keyMs = Date.parse(keyExpiresAt);
  if (!Number.isFinite(keyMs) || grantExpiresAtMs === undefined) return false;
  if (typeof backoffUntil === "number" && Number.isFinite(backoffUntil) && now < backoffUntil) return false;
  return keyMs - now < OAUTH_RENEWAL_REMAINING_MS
    && grantExpiresAtMs - now >= OAUTH_RENEWAL_MAX_AHEAD_MS;
}

function logOAuthRenewal(
  binding: { keyId: string; accessProfile: string },
  outcome: "renewed" | "transient" | "rejected" | "reconnect",
  detail: { reason: string; status?: number },
): void {
  // Class and status only: never the secret, the raw key or a full keyId.
  (outcome === "renewed" ? console.info : console.error)(JSON.stringify({
    component: "oauth-renewal",
    outcome,
    profile: binding.accessProfile,
    keyIdPrefix: String(binding.keyId).slice(0, 4),
    ...detail,
  }));
}

/** Separate authority golden; the OpenAI contract above stays unchanged. */
export const CLAUDE_OAUTH_PROVISIONING_CONTRACT = {
  contractVersion: "2026-10-10",
  accessProfile: "claude",
  oauthResource: "https://claude-mcp.frihet.io",
  authorityUrl: "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/claudeOAuthApiKeyProvisioning",
  permissions: ["read", "write"],
  candidateLifetimeDays: 30,
  correlationNamespace: "claude-",
} as const;

export type OAuthAuthorityEndpoint = "provision" | "revoke" | "renew";
export type OAuthAuthorityAction = "stop" | "retry" | "reconnect";
type OAuthAuthorityProfile = "openai" | "claude";
type OAuthAuthorityEntry = {
  status: number;
  endpoints: readonly OAuthAuthorityEndpoint[];
  profiles?: readonly string[];
  action: OAuthAuthorityAction;
};

/**
 * R3 closed authority error-code table (ERP 12-dic-2026): code -> HTTP status,
 * endpoints where it occurs and Worker action. Closed: a code that is not
 * listed, arrives on another status, endpoint or profile than listed, is
 * `stop`. Never retry on a code this table does not vouch for.
 *
 * - `stop`: terminal, the existing answer. `retry`: surface a retryable error;
 *   the Worker never re-sends (a provisioning correlation is single-use) and
 *   background cleanup keeps its existing alarm backoff. `reconnect`: the
 *   client must sign in again.
 * - `profiles` narrows a code to the profile whose authority emits it.
 * - `renew` rows are NOT consulted at run time: renewOAuthApiKeyBestEffort
 *   classifies by status (404 = rejected for the key's life, 409 = reconnect:
 *   the refresh revokes the token family, anything else = transient, 24 h
 *   back-off) and never reads the body. Every `renew` row
 *   agrees with that except the three `stop` rows on 405/401/400, which the
 *   renewal backs off and retries daily instead (405 is the pre-ERP state; a
 *   key that is never renewed just expires). oauth-renewal.test.ts pins this
 *   row by row.
 * Deliberately outside the byte-mirrored contract literals above.
 */
export const OAUTH_AUTHORITY_CODES = Object.freeze({
  OAUTH_METHOD_NOT_ALLOWED: { status: 405, endpoints: ["provision", "revoke", "renew"], action: "stop" },
  OAUTH_SERVICE_UNAVAILABLE: { status: 503, endpoints: ["provision", "revoke", "renew"], action: "retry" },
  OAUTH_SERVICE_UNAUTHORIZED: { status: 401, endpoints: ["provision", "revoke", "renew"], action: "stop" },
  FIREBASE_TOKEN_REQUIRED: { status: 401, endpoints: ["provision"], action: "reconnect" },
  FIREBASE_TOKEN_INVALID: { status: 401, endpoints: ["provision"], action: "reconnect" },
  FIREBASE_TOKEN_REVOKED: { status: 401, endpoints: ["provision"], action: "reconnect" },
  FIREBASE_TOKEN_EXPIRED: { status: 401, endpoints: ["provision"], action: "reconnect" },
  FIREBASE_USER_DISABLED: { status: 401, endpoints: ["provision"], action: "stop" },
  FIREBASE_USER_UNAVAILABLE: { status: 401, endpoints: ["provision"], action: "stop" },
  FIREBASE_AUTH_UNAVAILABLE: { status: 503, endpoints: ["provision", "renew"], action: "retry" },
  OAUTH_REQUEST_INVALID: { status: 400, endpoints: ["provision"], action: "stop" },
  OAUTH_USER_BINDING_MISMATCH: { status: 403, endpoints: ["provision"], action: "stop" },
  OAUTH_CORRELATION_INVALID: { status: 400, endpoints: ["provision"], action: "stop" },
  OAUTH_REVOCATION_REQUEST_INVALID: { status: 400, endpoints: ["revoke"], action: "stop" },
  OAUTH_RENEWAL_REQUEST_INVALID: { status: 400, endpoints: ["renew"], action: "stop" },
  CLAUDE_QA_UNAVAILABLE: { status: 503, endpoints: ["provision", "renew"], profiles: ["claude"], action: "retry" },
  CLAUDE_QA_UNAUTHORIZED: { status: 403, endpoints: ["provision"], profiles: ["claude"], action: "stop" },
  FULL_OAUTH_EMAIL_UNVERIFIED: { status: 403, endpoints: ["provision"], profiles: ["full"], action: "reconnect" },
  OAUTH_CORRELATION_CONSUMED: { status: 409, endpoints: ["provision"], action: "stop" },
  OAUTH_KEY_NOT_FOUND: { status: 404, endpoints: ["revoke", "renew"], action: "stop" },
  OAUTH_KEY_NOT_RENEWABLE: { status: 409, endpoints: ["renew"], action: "reconnect" },
  OAUTH_PROVISION_FAILED: { status: 500, endpoints: ["provision"], action: "retry" },
  OAUTH_REVOKE_FAILED: { status: 500, endpoints: ["revoke"], action: "retry" },
  OAUTH_RENEW_FAILED: { status: 500, endpoints: ["renew"], action: "retry" },
} as const satisfies Record<string, OAuthAuthorityEntry>);

type OAuthAuthorityCode = keyof typeof OAUTH_AUTHORITY_CODES;

/**
 * Per-profile `requireCode`: when true, an authority failure WITHOUT a known
 * code is `stop` (pre-R3 handlers answer 404 "Not found", 405 and 401 with no
 * code); when false it keeps the behaviour that predates R3, byte for byte.
 *
 * openai: its function ships R3 codes; flip to true in a one-line follow-up
 * once the ERP confirms its verify. claude: its backend is frozen and returns
 * NO code until a separately reviewed re-admission, so this stays false.
 */
export const OAUTH_REQUIRE_CODE: Readonly<Record<OAuthAuthorityProfile, boolean>> = Object.freeze({
  openai: false,
  claude: false,
});

/**
 * Per-profile `honorCodes`: when false the code table is bypassed ENTIRELY and
 * the profile's paths run the pre-R3 logic without even reading the body, so a
 * body that happens to carry a `code` (`{"code":404}`, `{"code":null}`, ...)
 * cannot change anything. claude: its function is frozen under directory
 * review; its re-admission flips this in its own reviewed PR.
 */
export const OAUTH_HONOR_CODES: Readonly<Record<OAuthAuthorityProfile, boolean>> = Object.freeze({
  openai: true,
  claude: false,
});

export type OAuthAuthorityVerdict =
  | { kind: "legacy" }
  | { kind: "decided"; action: OAuthAuthorityAction; code?: OAuthAuthorityCode };

const STOP: OAuthAuthorityVerdict = Object.freeze({ kind: "decided", action: "stop" });
const LEGACY: OAuthAuthorityVerdict = Object.freeze({ kind: "legacy" });

/**
 * Decide what an authority FAILURE means. Pure; `requireCode` has no default so
 * no caller can silently skip the per-profile policy.
 *
 * `legacy` = no `code` and not required: the caller runs the pre-R3 code
 * untouched. Everything else is decided from the closed table: exact,
 * case-sensitive string match on an own property; known code AND exact status
 * AND listed endpoint AND listed profile, otherwise stop.
 */
export function classifyOAuthAuthorityFailure(
  profile: OAuthAuthorityProfile,
  endpoint: OAuthAuthorityEndpoint,
  status: number,
  body: unknown,
  requireCode: boolean,
): OAuthAuthorityVerdict {
  if (!isRecord(body) || !Object.hasOwn(body, "code")) {
    return requireCode ? STOP : LEGACY;
  }
  const code = body.code;
  if (typeof code !== "string" || !Object.hasOwn(OAUTH_AUTHORITY_CODES, code)) return STOP;
  const entry: OAuthAuthorityEntry = OAUTH_AUTHORITY_CODES[code as OAuthAuthorityCode];
  if (
    entry.status !== status
    || !entry.endpoints.includes(endpoint)
    || (entry.profiles !== undefined && !entry.profiles.includes(profile))
  ) {
    return STOP;
  }
  return { kind: "decided", action: entry.action, code: code as OAuthAuthorityCode };
}

const AUTHORITY_ERROR_BODY_MAX_BYTES = 4096;
const AUTHORITY_ERROR_BODY_TIMEOUT_MS = 2_000;

/**
 * Parse an authority failure body, bounded in bytes and time. Resolves
 * undefined for anything unusable (no body, non-UTF-8, non-JSON, oversized,
 * stalled, already consumed or locked): the caller then sees "no code". Never
 * throws, and cancels the stream it stopped reading.
 */
export async function readOAuthAuthorityErrorBody(response: Response): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    reader = response.body?.getReader();
    if (!reader) return undefined;
    const activeReader = reader;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), AUTHORITY_ERROR_BODY_TIMEOUT_MS);
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const next = await Promise.race([activeReader.read(), deadline]);
      if (next === "timeout") return undefined;
      if (next.done) break;
      total += next.value.byteLength;
      if (total > AUTHORITY_ERROR_BODY_MAX_BYTES) return undefined;
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Not awaited: cancelling a stalled stream must not delay the answer.
    reader?.cancel().catch(() => undefined);
  }
}

/**
 * Did a keyId revocation reach "the key is gone"? Without `honorCodes` this is
 * main's `ok || 404`, body never read. With it: 2xx always; a 404 whose body
 * says `OAUTH_KEY_NOT_FOUND` always; a code-less 404 still counts as gone,
 * exactly as on main, while `requireCode` is false. Once `requireCode` flips
 * (openai only) OAUTH_KEY_NOT_FOUND is the only 404 that counts, because a
 * pre-R3 handler also answers "Not found" for a wrong route. Everything else
 * is not-done and stays with the cleanup outbox's existing alarm backoff.
 */
export async function isOAuthKeyAlreadyRevoked(
  response: Response,
  profile: OAuthAuthorityProfile,
  honorCodes: boolean,
  requireCode: boolean,
): Promise<boolean> {
  if (response.ok) return true;
  if (response.status !== 404) return false;
  if (!honorCodes) return true;
  const verdict = classifyOAuthAuthorityFailure(
    profile,
    "revoke",
    response.status,
    await readOAuthAuthorityErrorBody(response),
    requireCode,
  );
  return verdict.kind === "legacy" || verdict.code === "OAUTH_KEY_NOT_FOUND";
}

export type OAuthProvisioningBinding = { uid: string } & (
  | {
      accessProfile: "openai";
      oauthResource: (typeof OAUTH_PROVISIONING_CONTRACT.bindings)["openai"];
    }
  | {
      accessProfile: "claude";
      oauthResource: typeof CLAUDE_OAUTH_PROVISIONING_CONTRACT.oauthResource;
    }
  | {
      accessProfile: "full";
      oauthResource: typeof FULL_MCP_OAUTH_RESOURCE;
    }
);

type OAuthServiceSecrets = {
  FRIHET_OAUTH_API_KEY?: string;
  FRIHET_CLAUDE_OAUTH_API_KEY?: string;
};

export function resolveOAuthServiceSecret(
  env: OAuthServiceSecrets,
  accessProfile: "openai" | "claude" | "full",
): string {
  let secret: string | undefined;
  if (accessProfile === "openai") secret = env.FRIHET_OAUTH_API_KEY;
  else if (accessProfile === "claude") secret = env.FRIHET_CLAUDE_OAUTH_API_KEY;
  else throw new Error("OAuth API-key authority is unavailable for this profile");
  if (accessProfile === "claude" && secret !== undefined && secret === env.FRIHET_OAUTH_API_KEY) {
    throw new Error("Claude OAuth API-key service authentication must be separate from OpenAI");
  }
  if (!isValidOAuthServiceSecret(secret)) {
    throw new Error("OAuth API-key service authentication is not configured");
  }
  return secret;
}

type CandidateProvisioningBinding = Exclude<OAuthProvisioningBinding, { accessProfile: "full" }>;

export type ProvisionedOAuthApiKey = CandidateProvisioningBinding & {
  apiKey: string;
  keyId: string;
  expiresAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidOAuthServiceSecret(value: unknown): value is string {
  return typeof value === "string"
    && new TextEncoder().encode(value).byteLength >= 32
    && !/[\r\n\0]/u.test(value);
}

/**
 * Leaf-level authority check for requests carrying Firebase/service secrets.
 * Keep this exact rather than suffix-based: URL credentials, ports, queries,
 * fragments, alternate paths, and lookalike hosts must all fail closed.
 */
export function isTrustedOAuthApiKeyUrl(
  value: string,
  accessProfile: "openai" | "claude" | "full" = "openai",
): boolean {
  if (accessProfile === "openai") return value === OAUTH_API_KEY_PROVISIONING_URL;
  if (accessProfile === "claude") return value === CLAUDE_OAUTH_API_KEY_PROVISIONING_URL;
  return false;
}

function isExactCandidateBinding(
  binding: OAuthProvisioningBinding,
): binding is CandidateProvisioningBinding {
  return (binding.accessProfile === "openai"
    && binding.oauthResource === OAUTH_PROVISIONING_CONTRACT.bindings.openai)
    || (binding.accessProfile === "claude"
      && binding.oauthResource === CLAUDE_OAUTH_PROVISIONING_CONTRACT.oauthResource);
}

/** Accept only the exact one-time credential tuple issued by Frihet. */
export function parseProvisionedOAuthApiKey(
  payload: unknown,
  binding: OAuthProvisioningBinding,
): ProvisionedOAuthApiKey | undefined {
  if (!isRecord(payload) || !isExactCandidateBinding(binding)) return undefined;
  const payloadKeys = Object.keys(payload).sort();
  if (
    payloadKeys.length !== OAUTH_PROVISIONING_CONTRACT.responseKeys.length
    || payloadKeys.some((key, index) => key !== OAUTH_PROVISIONING_CONTRACT.responseKeys[index])
  ) {
    return undefined;
  }
  const { apiKey, keyId, expiresAt } = payload;
  const expiresAtMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  const remainingMs = expiresAtMs - Date.now();
  if (
    typeof apiKey !== "string"
    || !/^fri_[A-Za-z0-9_-]{43}$/u.test(apiKey)
    || typeof keyId !== "string"
    || !new RegExp(OAUTH_PROVISIONING_CONTRACT.keyIdPattern, "u").test(keyId)
    || typeof expiresAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(expiresAt)
    || !Number.isFinite(expiresAtMs)
    || new Date(expiresAtMs).toISOString() !== expiresAt
    || remainingMs <= 60_000
    || remainingMs > ((binding.accessProfile === "claude"
      ? CLAUDE_OAUTH_PROVISIONING_CONTRACT.candidateLifetimeDays
      : OAUTH_PROVISIONING_CONTRACT.candidateLifetimeDays) + 1) * 24 * 60 * 60 * 1000
  ) {
    return undefined;
  }
  return { apiKey, keyId, expiresAt, ...binding };
}

/**
 * Every check `provisionOAuthApiKey` applies before sending, without sending.
 * Callers run it before recording an attempt, so a request this leaf would
 * refuse is never recorded as possibly sent.
 */
export function oauthProvisioningPreflightError(
  provisioningUrl: string,
  serviceSecret: string,
  binding: OAuthProvisioningBinding,
  correlationId: string,
): string | undefined {
  if (!isExactCandidateBinding(binding)) {
    return "OAuth API-key provisioning requires an exact OpenAI or Claude profile binding";
  }
  if (!isTrustedOAuthApiKeyUrl(provisioningUrl, binding.accessProfile)) {
    return "OAuth API-key lifecycle authority is not trusted";
  }
  if (!isValidOAuthServiceSecret(serviceSecret)) {
    return "OAuth API-key service authentication is not configured";
  }
  if (!UUID_V4_PATTERN.test(correlationId)) {
    return "OAuth API-key correlation is invalid";
  }
  return undefined;
}

/**
 * Credential-bearing OAuth provisioning request.
 *
 * URL authorization is resolved before this leaf is called. Redirects are
 * disabled here, at the fetch that owns the Firebase Bearer header, so a
 * second origin never receives the request.
 */
export function provisionOAuthApiKey(
  provisioningUrl: string,
  idToken: string,
  serviceSecret: string,
  binding: OAuthProvisioningBinding,
  correlationId: string,
  fetchImpl: FetchImplementation = globalThis.fetch,
): Promise<Response> {
  const preflightError = oauthProvisioningPreflightError(
    provisioningUrl,
    serviceSecret,
    binding,
    correlationId,
  );
  if (preflightError) throw new Error(preflightError);
  return fetchImpl(provisioningUrl, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(OAUTH_LIFECYCLE_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
      "x-frihet-oauth-key": serviceSecret,
    },
    body: JSON.stringify({ uid: binding.uid, correlationId }),
  }).then(rejectRedirectResponse);
}

/** Revoke one exact bound key without ever retransmitting its raw credential. */
export function revokeOAuthApiKey(
  provisioningUrl: string,
  serviceSecret: string,
  binding: OAuthProvisioningBinding & { keyId: string },
  fetchImpl: FetchImplementation = globalThis.fetch,
): Promise<Response> {
  if (!isExactCandidateBinding(binding)) {
    throw new Error("OAuth API-key revocation requires an exact OpenAI or Claude profile binding");
  }
  if (!isTrustedOAuthApiKeyUrl(provisioningUrl, binding.accessProfile)) {
    throw new Error("OAuth API-key lifecycle authority is not trusted");
  }
  if (!isValidOAuthServiceSecret(serviceSecret)) {
    throw new Error("OAuth API-key service authentication is not configured");
  }
  if (!new RegExp(OAUTH_PROVISIONING_CONTRACT.keyIdPattern, "u").test(binding.keyId)) {
    throw new Error("OAuth API-key identifier is invalid");
  }
  return fetchImpl(provisioningUrl, {
    method: "DELETE",
    redirect: "manual",
    signal: AbortSignal.timeout(OAUTH_LIFECYCLE_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "x-frihet-oauth-key": serviceSecret,
    },
    body: JSON.stringify({ uid: binding.uid, keyId: binding.keyId }),
  }).then(rejectRedirectResponse);
}

/**
 * Renew one exact bound key's idle window (PATCH, service secret only, like
 * DELETE). The authority extends the SAME key; it never mints, so the raw
 * credential is neither sent nor returned. The timeout sits far below the
 * 60 s token-family in-flight lease: a hung authority must not outlive it.
 */
export function renewOAuthApiKey(
  provisioningUrl: string,
  serviceSecret: string,
  binding: OAuthProvisioningBinding & { keyId: string; correlationId?: string },
  fetchImpl: FetchImplementation = globalThis.fetch,
): Promise<Response> {
  if (!isExactCandidateBinding(binding)) {
    throw new Error("OAuth API-key renewal requires an exact OpenAI or Claude profile binding");
  }
  if (!isTrustedOAuthApiKeyUrl(provisioningUrl, binding.accessProfile)) {
    throw new Error("OAuth API-key lifecycle authority is not trusted");
  }
  if (!isValidOAuthServiceSecret(serviceSecret)) {
    throw new Error("OAuth API-key service authentication is not configured");
  }
  if (!new RegExp(OAUTH_PROVISIONING_CONTRACT.keyIdPattern, "u").test(binding.keyId)) {
    throw new Error("OAuth API-key identifier is invalid");
  }
  return fetchImpl(provisioningUrl, {
    method: OAUTH_PROVISIONING_CONTRACT.renewMethod,
    redirect: "manual",
    signal: AbortSignal.timeout(OAUTH_RENEWAL_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "x-frihet-oauth-key": serviceSecret,
    },
    // Exactly renewRequestKeys for EVERY profile (the ERP rejects any other
    // key set); the endpoint, not the body, selects the profile.
    body: JSON.stringify({ keyId: binding.keyId, uid: binding.uid }),
  }).then(rejectRedirectResponse);
}

/**
 * Accept only the authority's exact renewal tuple: same keyId, a well-formed
 * expiry that never moves backwards, is at most one sliding window ahead and
 * still leaves a usable credential.
 */
export function parseRenewedOAuthApiKey(
  payload: unknown,
  binding: { keyId: string },
  currentExpiresAt: string,
): string | undefined {
  if (!isRecord(payload)) return undefined;
  const keys = Object.keys(payload).sort();
  if (
    keys.length !== OAUTH_PROVISIONING_CONTRACT.renewResponseKeys.length
    || keys.some((key, index) => key !== OAUTH_PROVISIONING_CONTRACT.renewResponseKeys[index])
  ) {
    return undefined;
  }
  const { keyId, expiresAt } = payload;
  const expiresAtMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  const currentMs = Date.parse(currentExpiresAt);
  const remainingMs = expiresAtMs - Date.now();
  if (
    keyId !== binding.keyId
    || typeof expiresAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(expiresAt)
    || !Number.isFinite(expiresAtMs)
    || new Date(expiresAtMs).toISOString() !== expiresAt
    || !Number.isFinite(currentMs)
    || expiresAtMs < currentMs
    || remainingMs <= 60_000
    || remainingMs > (OAUTH_PROVISIONING_CONTRACT.renewSlidingDays + 1) * 24 * 60 * 60 * 1000
  ) {
    return undefined;
  }
  return expiresAt;
}

export type OAuthRenewalResult =
  | { outcome: "renewed"; expiresAt: string }
  /** Worth one more try after OAUTH_RENEWAL_BACKOFF_MS. */
  | { outcome: "transient" }
  /** The authority refused this key; it will not change its mind before the key expires. */
  | { outcome: "rejected" }
  /** 409 (R3 OAUTH_KEY_NOT_RENEWABLE, action `reconnect`): the connection must end now. */
  | { outcome: "reconnect" };

/**
 * Best-effort sliding renewal for a refresh that already holds its lease.
 *
 * NEVER throws: the token-family guard revokes the whole connection when the
 * token callback throws after `reserve`, so any authority failure must degrade
 * to "keep the current key", not to a dead connection. Callers invoke it only
 * after `reserve`, so a replayed refresh never reaches the authority.
 *
 * Classification (status only; error bodies are never read, so the 5 s fetch
 * timeout is the whole cost while the lease is held):
 * - 409: `reconnect` (disabled account, password reset, inactive or expired
 *   key, withdrawn Claude admission); the caller revokes the token family.
 * - 404 or a 200 naming another keyId: `rejected`.
 * - any other non-200, network error, timeout, missing config or a malformed
 *   200: `transient`.
 */
export async function renewOAuthApiKeyBestEffort(
  env: OAuthServiceSecrets & { FRIHET_API_BASE?: string },
  binding: OAuthProvisioningBinding & { keyId: string; correlationId?: string },
  currentExpiresAt: string,
): Promise<OAuthRenewalResult> {
  try {
    if (binding.accessProfile === "full") return { outcome: "rejected" };
    const { resolveOAuthApiKeyUrl } = await import("./api-url.js");
    const response = await renewOAuthApiKey(
      resolveOAuthApiKeyUrl(env.FRIHET_API_BASE, binding.accessProfile),
      resolveOAuthServiceSecret(env, binding.accessProfile),
      binding,
    );
    if (response.status !== 200) {
      const outcome = response.status === 409 ? "reconnect" : response.status === 404 ? "rejected" : "transient";
      logOAuthRenewal(binding, outcome, { reason: "http_status", status: response.status });
      return { outcome };
    }
    const payload: unknown = await response.json();
    if (isRecord(payload) && typeof payload.keyId === "string" && payload.keyId !== binding.keyId) {
      logOAuthRenewal(binding, "rejected", { reason: "foreign_key_id", status: 200 });
      return { outcome: "rejected" };
    }
    const renewed = parseRenewedOAuthApiKey(payload, binding, currentExpiresAt);
    if (renewed === undefined) {
      logOAuthRenewal(binding, "transient", { reason: "invalid_response", status: 200 });
      return { outcome: "transient" };
    }
    logOAuthRenewal(binding, "renewed", { reason: "ok", status: 200 });
    return { outcome: "renewed", expiresAt: renewed };
  } catch (error) {
    logOAuthRenewal(binding, "transient", {
      reason: error instanceof Error ? error.name : "unknown_error",
    });
    return { outcome: "transient" };
  }
}

/**
 * The whole flag-ON refresh step, after `reserve`: decide, call the authority
 * at most once, and return the props to persist. Never throws (see
 * renewOAuthApiKeyBestEffort). The returned props always drop the previous
 * `renewalBackoffUntil` and set a new one when:
 * - the attempt was transient: now + OAUTH_RENEWAL_BACKOFF_MS;
 * - it was rejected, or a success still left the key inside the renewal
 *   window (the authority's 365-day cap): the key's expiry, i.e. no further
 *   attempt for the rest of that key's life.
 * With the PATCH always failing and an hourly refresh this gives at most one
 * attempt per day of the key's life (<= 31), instead of one per refresh.
 * Returns the SAME object when no attempt is due, and "reconnect" when the
 * authority answered 409: the caller then throws while it holds the lease, so
 * the token-family guard revokes the family (grant and backend key) and the
 * client gets 400 invalid_grant "reconnect Frihet" on this very refresh.
 */
export async function slideOAuthApiKey<P extends { apiKeyExpiresAt: string; renewalBackoffUntil?: number }>(
  env: OAuthServiceSecrets & { FRIHET_API_BASE?: string },
  binding: OAuthProvisioningBinding & { keyId: string; correlationId?: string },
  props: P,
  grantExpiresAtMs: number | undefined,
): Promise<P | "reconnect"> {
  if (!shouldRenewOAuthApiKey(props.apiKeyExpiresAt, grantExpiresAtMs, props.renewalBackoffUntil)) {
    return props;
  }
  const result = await renewOAuthApiKeyBestEffort(env, binding, props.apiKeyExpiresAt);
  if (result.outcome === "reconnect") return "reconnect";
  const now = Date.now();
  const apiKeyExpiresAt = result.outcome === "renewed" ? result.expiresAt : props.apiKeyExpiresAt;
  const keyMs = Date.parse(apiKeyExpiresAt);
  const backoffUntil = result.outcome === "transient"
    ? now + OAUTH_RENEWAL_BACKOFF_MS
    : result.outcome === "rejected" || keyMs - now < OAUTH_RENEWAL_REMAINING_MS
      ? keyMs
      : undefined;
  const { renewalBackoffUntil: _previous, ...rest } = props;
  return {
    ...rest,
    apiKeyExpiresAt,
    ...(backoffUntil === undefined ? {} : { renewalBackoffUntil: backoffUntil }),
  } as P;
}

/**
 * Revoke every key minted under one provisioning correlation. The authority
 * also tombstones the correlation, even before any key exists, so a delayed
 * POST that still carries it can no longer mint a credential.
 */
export function revokeOAuthApiKeyCorrelation(
  provisioningUrl: string,
  serviceSecret: string,
  binding: OAuthProvisioningBinding & { correlationId: string },
  fetchImpl: FetchImplementation = globalThis.fetch,
): Promise<Response> {
  if (!isExactCandidateBinding(binding)) {
    throw new Error("OAuth API-key revocation requires an exact OpenAI or Claude profile binding");
  }
  if (!isTrustedOAuthApiKeyUrl(provisioningUrl, binding.accessProfile)) {
    throw new Error("OAuth API-key lifecycle authority is not trusted");
  }
  if (!isValidOAuthServiceSecret(serviceSecret)) {
    throw new Error("OAuth API-key service authentication is not configured");
  }
  if (!UUID_V4_PATTERN.test(binding.correlationId)) {
    throw new Error("OAuth API-key correlation is invalid");
  }
  return fetchImpl(provisioningUrl, {
    method: "DELETE",
    redirect: "manual",
    signal: AbortSignal.timeout(OAUTH_LIFECYCLE_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "x-frihet-oauth-key": serviceSecret,
    },
    body: JSON.stringify({ uid: binding.uid, correlationId: binding.correlationId }),
  }).then(rejectRedirectResponse);
}

/**
 * Accept only the authority's exact strongly-consistent readback: the
 * correlation is tombstoned and holds zero active keys.
 */
export function isOAuthCorrelationRevocationProof(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const keys = Object.keys(payload).sort();
  return keys.length === 4
    && keys[0] === "activeKeys"
    && keys[1] === "alreadyRevoked"
    && keys[2] === "correlationTombstoned"
    && keys[3] === "revoked"
    && payload.revoked === true
    && typeof payload.alreadyRevoked === "boolean"
    && payload.correlationTombstoned === true
    && payload.activeKeys === 0;
}

/**
 * Reconcile one attempt whose provisioning outcome is unknown. Resolves true
 * only with a revocation proof; every transport, status or shape failure
 * resolves false and the attempt must stay unreconciled.
 */
export async function reconcileOAuthApiKeyCorrelation(
  provisioningUrl: string,
  serviceSecret: string,
  binding: OAuthProvisioningBinding & { correlationId: string },
): Promise<boolean> {
  try {
    const response = await revokeOAuthApiKeyCorrelation(
      provisioningUrl,
      serviceSecret,
      binding,
    );
    if (response.status !== 200) return false;
    return isOAuthCorrelationRevocationProof(await response.json());
  } catch {
    return false;
  }
}
