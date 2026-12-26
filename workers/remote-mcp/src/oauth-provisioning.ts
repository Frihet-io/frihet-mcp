import { rejectRedirectResponse } from "../../../src/fetch-no-redirect.js";
import {
  CLAUDE_OAUTH_API_KEY_PROVISIONING_URL,
  FULL_OAUTH_API_KEY_PROVISIONING_URL,
  OAUTH_API_KEY_PROVISIONING_URL,
} from "./api-url.js";

type FetchImplementation = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const OAUTH_LIFECYCLE_TIMEOUT_MS = 10_000;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/**
 * Cross-repo golden shared with the ERP provisioning authority.
 *
 * Keep this literal byte-for-byte aligned with ERP's exported golden. Runtime
 * checks below consume its response/lifetime/key-id fields so a contract edit
 * cannot turn this into inert documentation.
 */
export const OAUTH_PROVISIONING_CONTRACT = {
  contractVersion: "2026-09-04",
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
  keyIdPattern: "^[A-Za-z0-9]{20}$",
  bindings: {
    openai: "https://openai-mcp.frihet.io",
  },
  /**
   * Baseline permissions written to legacy (1.16.x-compatible) keys and to the
   * server-derived OpenAI candidate profile.
   * Pinned by a local test (oauth-url.test.ts); nothing here compares it
   * with the backend.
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

/**
 * Byte mirror of ERP FULL_OAUTH_PROVISIONING_CONTRACT
 * (functions/src/oauthApiKey.ts, ERP origin/main
 * f89a5c973e6aa388916169e47027508b39bdcf7e; introduced in 810f322d).
 * Entry point: functions/src/fullOAuthApiKeyProvisioning.ts, which binds only
 * the FRIHET_FULL_OAUTH_API_KEY secret. Same request/response shape as the
 * OpenAI and Claude candidates: POST `{ uid, correlationId }` with a Firebase
 * Bearer and `x-frihet-oauth-key`; `{ apiKey, expiresAt, keyId }` back.
 */
export const FULL_OAUTH_PROVISIONING_CONTRACT = {
  contractVersion: "2026-11-21",
  accessProfile: "full",
  oauthResource: "https://mcp.frihet.io",
  authorityUrl: "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/fullOAuthApiKeyProvisioning",
  permissions: ["read", "write"],
  candidateLifetimeDays: 30,
  correlationNamespace: "full-",
} as const;

/** The only Worker binding the Full authority may use. A name, never a value. */
export const FULL_OAUTH_CREDENTIAL_NAME = "FRIHET_FULL_OAUTH_API_KEY";

/**
 * Is full-oauth-release-contract.json releasing this exact authority? Stricter
 * than the release workflow's preflight: that one accepts any https authority
 * and any credential name other than OpenAI's, here they must be
 * FULL_OAUTH_API_KEY_PROVISIONING_URL and FULL_OAUTH_CREDENTIAL_NAME. A
 * contract can therefore pass the preflight and leave the Worker closed.
 * Anything else, `hold` included, is false.
 */
export function isFullOAuthReleaseReady(release: unknown): boolean {
  return isRecord(release)
    && release.schemaVersion === 1
    && release.status === "ready"
    && release.accessProfile === FULL_OAUTH_PROVISIONING_CONTRACT.accessProfile
    && release.oauthResource === FULL_OAUTH_PROVISIONING_CONTRACT.oauthResource
    && release.authorityUrl === FULL_OAUTH_API_KEY_PROVISIONING_URL
    && release.credentialName === FULL_OAUTH_CREDENTIAL_NAME
    && release.sharedOpenAiCredentialAllowed === false;
}

export type OAuthAuthorityEndpoint = "provision" | "revoke" | "renew";
export type OAuthAuthorityAction = "stop" | "retry" | "reconnect";
type OAuthAuthorityProfile = "openai" | "claude" | "full";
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
 * - `renew` exists in the table only: this Worker has no renewal call site.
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
 * full: a new authority with no pre-R3 history. Only its entry point's 404,
 * 405 and missing-header 401 carry no code, and those are all `stop`.
 */
export const OAUTH_REQUIRE_CODE: Readonly<Record<OAuthAuthorityProfile, boolean>> = Object.freeze({
  openai: false,
  claude: false,
  full: true,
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
  full: true,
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
      oauthResource: typeof FULL_OAUTH_PROVISIONING_CONTRACT.oauthResource;
    }
);

type OAuthServiceSecrets = {
  FRIHET_OAUTH_API_KEY?: string;
  FRIHET_CLAUDE_OAUTH_API_KEY?: string;
  FRIHET_FULL_OAUTH_API_KEY?: string;
};

export function resolveOAuthServiceSecret(
  env: OAuthServiceSecrets,
  accessProfile: "openai" | "claude" | "full",
): string {
  let secret: string | undefined;
  if (accessProfile === "openai") secret = env.FRIHET_OAUTH_API_KEY;
  else if (accessProfile === "claude") secret = env.FRIHET_CLAUDE_OAUTH_API_KEY;
  else if (accessProfile === "full") secret = env[FULL_OAUTH_CREDENTIAL_NAME];
  else throw new Error("OAuth API-key authority is unavailable for this profile");
  if (accessProfile === "claude" && secret !== undefined && secret === env.FRIHET_OAUTH_API_KEY) {
    throw new Error("Claude OAuth API-key service authentication must be separate from OpenAI");
  }
  // sharedOpenAiCredentialAllowed: false. Never the OpenAI or Claude value.
  if (
    accessProfile === "full"
    && secret !== undefined
    && (secret === env.FRIHET_OAUTH_API_KEY || secret === env.FRIHET_CLAUDE_OAUTH_API_KEY)
  ) {
    throw new Error("Full OAuth API-key service authentication must be separate from OpenAI and Claude");
  }
  if (!isValidOAuthServiceSecret(secret)) {
    throw new Error("OAuth API-key service authentication is not configured");
  }
  return secret;
}

export type ProvisionedOAuthApiKey = OAuthProvisioningBinding & {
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
  if (accessProfile === "full") return value === FULL_OAUTH_API_KEY_PROVISIONING_URL;
  return false;
}

function isExactCandidateBinding(binding: OAuthProvisioningBinding): boolean {
  return (binding.accessProfile === "openai"
    && binding.oauthResource === OAUTH_PROVISIONING_CONTRACT.bindings.openai)
    || (binding.accessProfile === "claude"
      && binding.oauthResource === CLAUDE_OAUTH_PROVISIONING_CONTRACT.oauthResource);
}

function isProvisionableCandidateBinding(binding: OAuthProvisioningBinding): boolean {
  return isExactCandidateBinding(binding)
    || (binding.accessProfile === "full"
      && binding.oauthResource === FULL_OAUTH_PROVISIONING_CONTRACT.oauthResource);
}

function candidateLifetimeDays(binding: OAuthProvisioningBinding): number {
  if (binding.accessProfile === "claude") return CLAUDE_OAUTH_PROVISIONING_CONTRACT.candidateLifetimeDays;
  if (binding.accessProfile === "full") return FULL_OAUTH_PROVISIONING_CONTRACT.candidateLifetimeDays;
  return OAUTH_PROVISIONING_CONTRACT.candidateLifetimeDays;
}

/** Accept only the exact one-time credential tuple issued by Frihet. */
export function parseProvisionedOAuthApiKey(
  payload: unknown,
  binding: OAuthProvisioningBinding,
): ProvisionedOAuthApiKey | undefined {
  if (!isRecord(payload) || !isProvisionableCandidateBinding(binding)) return undefined;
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
    || remainingMs > (candidateLifetimeDays(binding) + 1) * 24 * 60 * 60 * 1000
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
  if (!isProvisionableCandidateBinding(binding)) {
    return "OAuth API-key provisioning requires an exact OpenAI, Claude or Full profile binding";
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
  if (!isProvisionableCandidateBinding(binding)) {
    throw new Error("OAuth API-key revocation requires an exact OpenAI, Claude or Full profile binding");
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
  if (!isProvisionableCandidateBinding(binding)) {
    throw new Error("OAuth API-key revocation requires an exact OpenAI, Claude or Full profile binding");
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
