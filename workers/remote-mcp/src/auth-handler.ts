/**
 * Hono app handling the OAuth authorization flow and public endpoints.
 *
 * Routes:
 *   GET  /           — Server info JSON
 *   GET  /health     — Health check
 *   GET  /authorize  — OAuth authorize: show Firebase login page
 *   POST /callback   — Lease state, verify Firebase ID token, provision API key, complete + commit OAuth
 */

import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import fullOAuthReleaseContract from "../full-oauth-release-contract.json";
import {
  classifyOAuthAuthorityFailure,
  isFullOAuthReleaseReady,
  OAUTH_AUTHORITY_CODES,
  OAUTH_HONOR_CODES,
  OAUTH_REQUIRE_CODE,
  oauthProvisioningPreflightError,
  parseProvisionedOAuthApiKey,
  provisionOAuthApiKey,
  readOAuthAuthorityErrorBody,
  reconcileOAuthApiKeyCorrelation,
  resolveOAuthServiceSecret,
  type OAuthAuthorityAction,
  type OAuthProvisioningBinding,
} from "./oauth-provisioning.js";
import { resolveOAuthApiKeyUrl } from "./api-url.js";
import { getLoginPage } from "./login-page.js";
import {
  armOAuthStateAttempt,
  commitOAuthState,
  releaseOAuthState,
  reserveOAuthState,
  storeOAuthState,
  type OAuthStateCommitResult,
  type OAuthStateReleaseOutcome,
  type OAuthStateReservation,
} from "./oauth-state-store.js";
import { isOAuthAccessTokenFamilyActive } from "./oauth-token-family.js";
import {
  BoundedRequestBodyError,
  readBoundedTextRequest,
} from "./bounded-request-body.js";
import { log } from "../../../src/logger.js";
import { OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED } from "../../../src/oauth-callback-errors.js";
import {
  MCP_SERVER_VERSION,
  FULL_REMOTE_PROMPT_COUNT,
  FULL_REMOTE_RESOURCE_COUNT,
  FULL_REMOTE_TOOL_COUNT,
  FULL_TOOL_COUNT,
  FISCAL_ALIAS_TOOL_COUNT,
} from "./server-meta.js";
import { GROUPED_META_TOOL_COUNT } from "../../../src/tool-exposure.js";
import {
  buildOpenAIUnauthorizedChallenge,
  buildOpenAIUserInfo,
  FRIHET_CONNECTOR_SCOPE,
  FULL_MCP_ORIGIN,
  isValidPKCECodeVerifier,
  isVerifiedOpenAIIdentity,
  isValidS256CodeChallenge,
  OPENAI_REVIEW_OAUTH_SCOPES,
  OPENAI_REVIEW_ORIGIN,
  validateOAuthBoundary,
} from "../../../src/openai-review-oauth.js";
import { boundOAuthProfile, CLAUDE_ORIGIN, claudeAdmissionUnavailableResponse, isClaudeIdentityAdmitted, isVerifiedClaudeIdentity, resolveWorkerAccessProfile } from "./oauth-profile.js";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };
/** Set only by createAuthHandler; unset (the bare app) reads as hold. */
type AuthVariables = { fullOAuthReady: boolean };
type AuthApp = { Bindings: AuthEnv; Variables: AuthVariables };
const OAUTH_CALLBACK_MAX_BODY_BYTES = 20 * 1024;

const app = new Hono<AuthApp>();

// full-oauth-release-contract.json holds new full-profile grants until their
// own credential authority is released. Disclose that before login or consent:
// showing broad read/write consent for a request for `read` cannot fix it.
function fullOAuthUnavailableResponse(): Response {
  return Response.json({
    error: "temporarily_unavailable",
    error_description: "New OAuth connections to the general Frihet MCP are temporarily unavailable. No permissions have been granted. A read-only request will not be upgraded to read/write access.",
  }, {
    status: 503,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}

function isFullOAuthHeld(c: { get(key: "fullOAuthReady"): boolean | undefined }): boolean {
  return c.get("fullOAuthReady") !== true;
}

/**
 * Every full-profile key is read+write (ERP FULL_OAUTH_PROVISIONING_CONTRACT
 * permissions), so the full host grants exactly `read write` and refuses any
 * other request at /authorize, /callback and /token: a read-only request is
 * never upgraded, and a read+write key never gets a narrower token label.
 */
export function isExactFullScope(scope: unknown): boolean {
  return Array.isArray(scope)
    && scope.length === 2
    && scope.includes("read")
    && scope.includes("write");
}

function fullScopeRejectedResponse(
  remedy = "Request scope \"read write\". No permissions have been granted.",
): Response {
  return Response.json({
    error: "invalid_scope",
    error_description: `The general Frihet MCP grants read and write access together. ${remedy}`,
  }, {
    status: 400,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}

/**
 * RFC 8707 identifiers of the full host. Its protected-resource metadata
 * publishes the first. Clients send that text, its URL-normalised form
 * (trailing slash) or the connector URL, and older ones send none. All of them
 * name this one server, so every grant is stored under the first.
 */
const FULL_OAUTH_RESOURCES: readonly string[] = [
  FULL_MCP_ORIGIN,
  `${FULL_MCP_ORIGIN}/`,
  `${FULL_MCP_ORIGIN}/mcp`,
];

/** The provider reads an empty `resource` as absent, and so does this. */
function isFullOAuthResource(resource: unknown): boolean {
  return resource === undefined
    || resource === null
    || resource === ""
    || (typeof resource === "string" && FULL_OAUTH_RESOURCES.includes(resource));
}

function fullResourceRejectedResponse(): Response {
  return Response.json({
    error: "invalid_target",
    error_description: `The OAuth resource must be ${FULL_MCP_ORIGIN}, or omitted.`,
  }, {
    status: 400,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}

export const OAUTH_FULL_TOKEN_MAX_BODY_BYTES = 16 * 1024;

/**
 * Full-host POST /token ingress guard.
 *
 * - Always bounds streamed form bytes to 16 KiB (no unbounded `formData()`),
 *   requires `application/x-www-form-urlencoded`, rejects duplicate critical
 *   OAuth parameters, and enforces a single 43..128-char RFC 7636 PKCE
 *   `code_verifier` on `authorization_code` exchanges.
 * - Enforces the `read write` scope-narrowing refusal only once the release
 *   contract is `ready`, so legacy held refresh grants in `OAUTH_KV` are not
 *   stranded while `full-oauth-release-contract.json` remains on `hold`.
 * - Refuses a foreign RFC 8707 `resource` under the same `ready` condition, and
 *   before the provider runs: the provider compares it only after it has spent
 *   the code or refresh token.
 *
 * An accepted request also returns its parsed form and whether the contract is
 * `ready`, for the token-family guard in index.ts.
 */
export async function guardFullTokenRequest(
  request: Request,
  release: unknown = fullOAuthReleaseContract,
): Promise<
  | { response: Response; request: Request }
  | { response?: undefined; request: Request; form: URLSearchParams; ready: boolean }
> {
  const ready = isFullOAuthReleaseReady(release);
  const noStoreHeaders = { "Cache-Control": "no-store", Pragma: "no-cache" };
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const mediaType = contentType.split(";", 1)[0]?.trim();
  if (mediaType !== "application/x-www-form-urlencoded") {
    return {
      request,
      response: Response.json(
        {
          error: "invalid_request",
          error_description: "OAuth token requests must use form encoding.",
        },
        { status: 400, headers: noStoreHeaders },
      ),
    };
  }
  let bounded;
  try {
    bounded = await readBoundedTextRequest(request, OAUTH_FULL_TOKEN_MAX_BODY_BYTES);
  } catch (error) {
    const tooLarge = error instanceof BoundedRequestBodyError && error.code === "too_large";
    const reason = error instanceof BoundedRequestBodyError ? error.code : "body_read_failed";
    return {
      request,
      response: Response.json(
        {
          error: "invalid_request",
          error_description: `OAuth token request body is invalid (${reason}).`,
        },
        { status: tooLarge ? 413 : 400, headers: noStoreHeaders },
      ),
    };
  }
  const form = new URLSearchParams(bounded.text);
  let providerRequest = bounded.request;
  const grantTypes = form.getAll("grant_type");
  if (grantTypes.length > 1) {
    return {
      request: bounded.request,
      response: Response.json(
        {
          error: "invalid_request",
          error_description: "OAuth parameter grant_type must appear at most once.",
        },
        { status: 400, headers: noStoreHeaders },
      ),
    };
  }
  const grantType = grantTypes.length === 1 ? grantTypes[0] : undefined;
  if (grantType === "authorization_code" || grantType === "refresh_token") {
    const duplicateCritical = [
      "grant_type",
      "client_id",
      "client_secret",
      "code",
      "code_verifier",
      "refresh_token",
      "resource",
      "scope",
    ].find((key) => form.getAll(key).length > 1);
    if (duplicateCritical) {
      return {
        request: bounded.request,
        response: Response.json(
          {
            error: "invalid_request",
            error_description: `OAuth parameter ${duplicateCritical} must appear at most once.`,
          },
          { status: 400, headers: noStoreHeaders },
        ),
      };
    }
    if (grantType === "authorization_code") {
      const verifiers = form.getAll("code_verifier");
      if (verifiers.length !== 1 || !isValidPKCECodeVerifier(verifiers[0] ?? "")) {
        return {
          request: bounded.request,
          response: Response.json(
            {
              error: "invalid_grant",
              error_description:
                "PKCE code_verifier must appear exactly once and contain 43 to 128 RFC 7636 unreserved characters.",
            },
            { status: 400, headers: noStoreHeaders },
          ),
        };
      }
    }
    const resource = form.get("resource");
    if (!isFullOAuthResource(resource)) {
      if (ready) return { request: bounded.request, response: fullResourceRejectedResponse() };
    } else if (resource) {
      // Let the provider inherit the grant's own resource. It compares text, so
      // another spelling of this server would cost the client its credential.
      form.delete("resource");
      providerRequest = new Request(bounded.request, { body: form.toString() });
    }
    if (ready) {
      const scopes = form.getAll("scope");
      const [scope] = scopes;
      const unchanged = scopes.length === 0 || (
        scopes.length === 1
        && (scope === "" || isExactFullScope(scope!.split(" ").filter(Boolean)))
      );
      if (!unchanged) {
        return {
          request: bounded.request,
          response: fullScopeRejectedResponse("Request scope \"read write\" or omit it. No token was issued."),
        };
      }
    }
  }
  return { request: providerRequest, form, ready };
}

/**
 * The client-facing answer for an R3 authority action. `stop` has none: the
 * existing terminal answer stands. Fixed text only: never the authority body,
 * its code, or any identifier.
 */
function authorityActionResponse(action: OAuthAuthorityAction): Response | undefined {
  // login-page.ts prints `error` verbatim and never `error_description`, so
  // `error` carries the human text, like "Invalid Firebase token" does.
  const headers = { "Cache-Control": "no-store", Pragma: "no-cache" };
  if (action === "retry") {
    return Response.json({ error: "Frihet is temporarily unavailable. Please try again in a moment." }, { status: 503, headers });
  }
  if (action === "reconnect") {
    return Response.json({ error: "Your sign-in expired. Please sign in again." }, { status: 401, headers });
  }
  return undefined;
}

/** Grants the user already holds for this client, listed before a new one exists. */
async function listClientGrantIds(
  helpers: OAuthHelpers,
  userId: string,
  clientId: string,
): Promise<string[]> {
  const grantIds: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await helpers.listUserGrants(userId, cursor ? { cursor } : undefined);
    for (const grant of page.items) {
      if (grant.clientId === clientId) grantIds.push(grant.id);
    }
    cursor = page.cursor;
  } while (cursor);
  return grantIds;
}

function validateAuthorizeQuery(
  request: Request,
  options: { requireResource: boolean },
): string | undefined {
  const params = new URL(request.url).searchParams;
  const critical = [
    "response_type",
    "client_id",
    "redirect_uri",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
  ];
  if (options.requireResource) critical.push("resource");
  const duplicate = critical.find((key) => params.getAll(key).length !== 1);
  if (duplicate) return `OAuth parameter ${duplicate} must appear exactly once.`;
  if (!options.requireResource && params.getAll("resource").length > 1) {
    return "OAuth parameter resource must appear at most once.";
  }
  if (!(params.get("state") ?? "").trim()) {
    return "OAuth parameter state must be non-empty.";
  }
  if (params.get("response_type") !== "code") {
    return "Only the OAuth authorization code response type is supported.";
  }
  if (params.get("code_challenge_method") !== "S256") {
    return "PKCE code_challenge_method must be S256.";
  }
  const challenge = params.get("code_challenge") ?? "";
  if (!isValidS256CodeChallenge(challenge)) {
    return "PKCE S256 code_challenge must be exactly 43 base64url characters.";
  }
  return undefined;
}

function validateStoredFullAuthorizeRequest(oauthReq: Partial<AuthRequest>): string | undefined {
  if (typeof oauthReq.state !== "string" || !oauthReq.state.trim()) {
    return "OAuth parameter state must be non-empty.";
  }
  if (oauthReq.responseType !== "code") {
    return "Only the OAuth authorization code response type is supported.";
  }
  if (oauthReq.codeChallengeMethod !== "S256") {
    return "PKCE code_challenge_method must be S256.";
  }
  if (typeof oauthReq.codeChallenge !== "string" || !isValidS256CodeChallenge(oauthReq.codeChallenge)) {
    return "PKCE S256 code_challenge must be exactly 43 base64url characters.";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public endpoints
// ---------------------------------------------------------------------------

// The reviewed (ChatGPT-connector) host intercepts "GET /" before the request
// ever reaches OAuthProvider's default handler — see the static
// AI-discoverability block in index.ts. This handler is therefore only ever
// reached on the full host. It still refuses explicitly on the reviewed
// profile rather than relying on that upstream routing alone: if a future
// change ever forwards a reviewed-host request here in error, it must not
// fall through to the full catalogue below.
app.get("/", (c) => {
  if (resolveWorkerAccessProfile(c.env) !== "full") {
    return c.json({ error: "Not found" }, 404);
  }
  return c.json({
    name: "Frihet MCP Server",
    version: MCP_SERVER_VERSION,
    description:
      "AI-native business management — invoices, expenses, clients, products, quotes",
    docs: "https://docs.frihet.io/desarrolladores/mcp-server",
    openapi: "https://api.frihet.io/openapi.yaml",
    mcp: `${FULL_MCP_ORIGIN}/mcp`,
    status: "https://status.frihet.io",
    auth: {
      type: "oauth2",
      authorization_server: `${FULL_MCP_ORIGIN}/.well-known/oauth-authorization-server`,
    },
    tools: FULL_REMOTE_TOOL_COUNT,
    catalogueOperations: FULL_TOOL_COUNT,
    aliasNames: FISCAL_ALIAS_TOOL_COUNT,
    capabilityMetadata: "io.frihet/capability",
    discoveryNames: GROUPED_META_TOOL_COUNT,
    resources: FULL_REMOTE_RESOURCE_COUNT,
    prompts: FULL_REMOTE_PROMPT_COUNT,
  });
});

app.get("/health", (c) =>
  c.json({ status: "ok", timestamp: new Date().toISOString() }),
);

app.get("/userinfo", async (c) => {
  const accessProfile = resolveWorkerAccessProfile(c.env);
  if (accessProfile === "full") {
    return c.json({ error: "Not found" }, 404);
  }
  const authorization = c.req.header("authorization");
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : undefined;
  let userInfo;
  try {
    userInfo = token
      ? buildOpenAIUserInfo(await c.env.OAUTH_PROVIDER.unwrapToken(token), undefined, boundOAuthProfile(accessProfile))
      : undefined;
    if (
      userInfo
      && !await isOAuthAccessTokenFamilyActive(
        c.env.OAUTH_STATE,
        c.req.raw,
        userInfo.sub,
      )
    ) {
      userInfo = undefined;
    }
  } catch {
    userInfo = undefined;
  }
  if (!userInfo) {
    return c.json(
      { error: "invalid_token" },
      401,
      {
        "WWW-Authenticate": buildOpenAIUnauthorizedChallenge(boundOAuthProfile(accessProfile).origin),
        "Cache-Control": "no-store",
        Pragma: "no-cache",
      },
    );
  }
  return c.json(userInfo, 200, {
    "Cache-Control": "no-store",
    Pragma: "no-cache",
  });
});


// ---------------------------------------------------------------------------
// OAuth: Authorization — show Firebase login page
// ---------------------------------------------------------------------------

app.get("/authorize", async (c) => {
  const accessProfile = resolveWorkerAccessProfile(c.env);
  if (accessProfile === "full" && isFullOAuthHeld(c)) return fullOAuthUnavailableResponse();
  const boundaryProfile = accessProfile === "full" ? undefined : boundOAuthProfile(accessProfile);
  const queryError = validateAuthorizeQuery(c.req.raw, { requireResource: Boolean(boundaryProfile) });
  if (queryError) {
    return c.json({ error: "invalid_request", error_description: queryError }, 400);
  }
  if (accessProfile === "full" && !isFullOAuthResource(new URL(c.req.url).searchParams.get("resource"))) {
    return fullResourceRejectedResponse();
  }
  let oauthReq;
  try {
    oauthReq = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (err) {
    log({
      level: "warn",
      message: "Invalid OAuth authorize request",
      operation: "oauth_authorize",
      error: { message: err instanceof Error ? err.message : String(err) },
    });
    return c.text(
      "Invalid OAuth request. Ensure client_id is registered via /register first.",
      400,
    );
  }
  if (!oauthReq) {
    log({
      level: "warn",
      message: "OAuth authorize request parsed to null",
      operation: "oauth_authorize",
    });
    return c.text("Invalid OAuth request", 400);
  }

  if (boundaryProfile) {
    const boundary = validateOAuthBoundary(
      {
        resource: oauthReq.resource,
        scope: oauthReq.scope,
        requireResource: true,
        requireScope: true,
      },
      boundaryProfile.acceptedResources,
    );
    if (!boundary.ok) {
      log({
        level: "warn",
        message: "OAuth authorize request rejected by host boundary",
        operation: "oauth_authorize",
        metadata: { error: boundary.error },
      });
      return c.json(
        { error: boundary.error, error_description: boundary.description },
        400,
      );
    }
  }
  if (accessProfile === "full" && !isExactFullScope(oauthReq.scope)) {
    return fullScopeRejectedResponse();
  }

  log({
    level: "info",
    message: `OAuth authorize started for client ${oauthReq.clientId}`,
    operation: "oauth_authorize",
    metadata: { clientId: oauthReq.clientId },
  });

  // Resolve the registered client before allocating one-time state. Besides
  // grounding the consent screen in the registered name/callback, this avoids
  // giving unknown client IDs a state-allocation primitive.
  let clientInfo;
  try {
    clientInfo = await c.env.OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
  } catch (err) {
    log({
      level: "warn",
      message: "OAuth client lookup failed",
      operation: "oauth_authorize",
      error: { message: err instanceof Error ? err.message : String(err) },
    });
    return c.json({ error: "invalid_client" }, 400);
  }
  if (!clientInfo) {
    return c.json({ error: "invalid_client" }, 400);
  }

  // Store the request in a single-use Durable Object. KV cannot atomically
  // get-and-delete, which lets concurrent callbacks replay one state value.
  const stateKey = crypto.randomUUID();
  await storeOAuthState(c.env.OAUTH_STATE, stateKey, JSON.stringify(oauthReq));

  return c.html(
    getLoginPage({
      stateKey,
      clientId: oauthReq.clientId,
      firebaseProjectId: c.env.FIREBASE_PROJECT_ID,
      accessProfile,
      clientName: clientInfo?.clientName,
      redirectUri: oauthReq.redirectUri,
    }),
  );
});

// ---------------------------------------------------------------------------
// OAuth: Callback — after Firebase auth, receive ID token via POST
// ---------------------------------------------------------------------------

app.post("/callback", async (c) => {
  if (resolveWorkerAccessProfile(c.env) === "full") {
    if (isFullOAuthHeld(c)) return fullOAuthUnavailableResponse();
    // A missing, short or shared FRIHET_FULL_OAUTH_API_KEY is answered as the
    // authority's own OAUTH_SERVICE_UNAVAILABLE (retry), before a login attempt
    // is leased or a token verified. Never with another profile's credential.
    try {
      resolveOAuthServiceSecret(c.env, "full");
    } catch {
      log({
        level: "error",
        message: "OAuth callback: Full API-key lifecycle credential is unavailable",
        operation: "oauth_callback",
      });
      return authorityActionResponse(OAUTH_AUTHORITY_CODES.OAUTH_SERVICE_UNAVAILABLE.action)!;
    }
  }
  let body: {
    stateKey: string;
    idToken: string;
    locale?: string;
  };
  try {
    const bounded = await readBoundedTextRequest(
      c.req.raw,
      OAUTH_CALLBACK_MAX_BODY_BYTES,
    );
    const parsed: unknown = JSON.parse(bounded.text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SyntaxError("Callback body must be an object");
    }
    body = parsed as typeof body;
  } catch (error) {
    if (
      error instanceof BoundedRequestBodyError
      && error.code === "too_large"
    ) {
      return c.json({ error: "Callback body is too large" }, 413);
    }
    return c.json({ error: "Invalid callback body" }, 400);
  }
  if (
    typeof body.stateKey !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(body.stateKey)
    || typeof body.idToken !== "string"
    || body.idToken.length === 0
    || body.idToken.length > 16_384
    || (
      body.locale !== undefined
      && (typeof body.locale !== "string" || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/u.test(body.locale))
    )
  ) {
    return c.json({ error: "Invalid callback body" }, 400);
  }

  // Lease the original request instead of consuming it before I/O: a failed
  // attempt releases the lease so the same login can retry, while the Durable
  // Object still guarantees one live attempt and at most one committed grant.
  let reservation: OAuthStateReservation<AuthRequest>;
  try {
    reservation = await reserveOAuthState<AuthRequest>(c.env.OAUTH_STATE, body.stateKey);
  } catch (error) {
    log({
      level: "error",
      message: "OAuth callback: authorization state is unavailable",
      operation: "oauth_callback",
      error: { message: error instanceof Error ? error.name : typeof error },
    });
    return c.json({ error: "Authorization state is temporarily unavailable" }, 503);
  }
  if (reservation.outcome !== "reserved") {
    log({
      level: "warn",
      message: `OAuth callback state is not reservable (${reservation.outcome})`,
      operation: "oauth_callback",
    });
    if (reservation.outcome === "busy") {
      return c.json({ error: "Authorization is already in progress" }, 409);
    }
    if (reservation.outcome === "exhausted") {
      return c.json({ error: "Too many attempts for this authorization request" }, 429);
    }
    // Missing, expired and already-committed (replayed) states look the same.
    return c.json({ error: "Invalid or expired state" }, 400);
  }
  const lease = reservation;
  const progress = { sent: false };

  // Runs one attempt under the lease. Every exit says how the lease settles:
  // "clean" = this attempt left no active credential (never sent, rejected
  // before any write, or revocation by correlation proven); "unknown" = a
  // credential may exist and the attempt must stay recorded until proven.
  const runAttempt = async (): Promise<{
    settlement: "committed" | OAuthStateReleaseOutcome;
    response: Response;
  }> => {
    const oauthReq = lease.request;
    const accessProfile = resolveWorkerAccessProfile(c.env);
    const boundaryProfile = accessProfile === "full" ? undefined : boundOAuthProfile(accessProfile);
    if (boundaryProfile) {
      const boundary = validateOAuthBoundary(
        {
          resource: oauthReq.resource,
          scope: oauthReq.scope,
          requireResource: true,
          requireScope: true,
        },
        boundaryProfile.acceptedResources,
      );
      if (!boundary.ok) {
        log({
          level: "warn",
          message: "OAuth callback state rejected by host boundary",
          operation: "oauth_callback",
          metadata: { error: boundary.error },
        });
        return {
          settlement: "clean",
          response: c.json(
            { error: boundary.error, error_description: boundary.description },
            400,
          ),
        };
      }
    }
    if (accessProfile === "full" && !isExactFullScope(oauthReq.scope)) {
      return { settlement: "clean", response: fullScopeRejectedResponse() };
    }
    if (accessProfile === "full" && !isFullOAuthResource(oauthReq.resource)) {
      return { settlement: "clean", response: fullResourceRejectedResponse() };
    }
    if (accessProfile === "full") {
      const storedError = validateStoredFullAuthorizeRequest(oauthReq);
      if (storedError) {
        return {
          settlement: "clean",
          response: c.json({ error: "invalid_request", error_description: storedError }, 400),
        };
      }
    }
    // Verify Firebase ID token using firebase-auth-cloudflare-workers
    const { Auth, WorkersKVStoreSingle } = await import(
      "firebase-auth-cloudflare-workers"
    );
    const keyStore = WorkersKVStoreSingle.getOrInitialize(
      "firebase-public-keys",
      c.env.OAUTH_KV,
    );
    const auth = Auth.getOrInitialize(c.env.FIREBASE_PROJECT_ID, keyStore);

    let decoded: {
      uid: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
    };
    try {
      decoded = await auth.verifyIdToken(body.idToken);
    } catch (err) {
      log({
        level: "warn",
        message: "OAuth callback: invalid Firebase token",
        operation: "oauth_callback",
        error: { message: err instanceof Error ? err.message : String(err) },
      });
      return {
        settlement: "clean",
        response: c.json({ error: "Invalid Firebase token" }, 401),
      };
    }

    const verifiedIdentity = {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: decoded.email_verified,
    };
    if (
      boundaryProfile
      && (
        !isVerifiedOpenAIIdentity(verifiedIdentity)
        || (accessProfile === "claude" && !isVerifiedClaudeIdentity(verifiedIdentity))
      )
    ) {
      log({
        level: "warn",
        message: "OAuth callback: verified email claim is unavailable",
        operation: "oauth_callback",
      });
      return {
        settlement: "clean",
        response: c.json({ error: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED }, 403),
      };
    }

    // Admission comes only from the verified Firebase identity, before the
    // state is armed or any backend credential can be provisioned.
    if (accessProfile === "claude" && !isClaudeIdentityAdmitted(c.env, verifiedIdentity)) {
      return {
        settlement: "clean",
        response: claudeAdmissionUnavailableResponse({ stage: "callback", env: c.env }),
      };
    }

    let oauthServiceSecret: string | undefined;
    try {
      oauthServiceSecret = resolveOAuthServiceSecret(c.env, accessProfile);
    } catch {
      return { settlement: "clean", response: c.json({ error: "OAuth credential lifecycle is unavailable" }, 503) };
    }
    if (
      typeof oauthServiceSecret !== "string"
      || new TextEncoder().encode(oauthServiceSecret).byteLength < 32
    ) {
      log({
        level: "error",
        message: "OAuth callback: API-key lifecycle authentication is unavailable",
        operation: "oauth_callback",
      });
      return {
        settlement: "clean",
        response: c.json({ error: "OAuth credential lifecycle is unavailable" }, 503),
      };
    }

    const provisioningUrl = resolveOAuthApiKeyUrl(c.env.FRIHET_API_BASE, accessProfile);
    const provisioningBinding: OAuthProvisioningBinding = accessProfile === "claude"
      ? { uid: decoded.uid, accessProfile, oauthResource: CLAUDE_ORIGIN }
      : accessProfile === "openai"
        ? { uid: decoded.uid, accessProfile, oauthResource: OPENAI_REVIEW_ORIGIN }
        : { uid: decoded.uid, accessProfile, oauthResource: FULL_MCP_ORIGIN };

    // Refuse here what the provisioning leaf would refuse, before the attempt
    // is recorded as possibly sent (an armed attempt must be reconcilable).
    if (
      oauthProvisioningPreflightError(
        provisioningUrl,
        oauthServiceSecret,
        provisioningBinding,
        lease.correlationId,
      )
    ) {
      log({
        level: "error",
        message: "OAuth callback: API-key provisioning was refused before sending",
        operation: "oauth_callback",
      });
      return {
        settlement: "clean",
        response: c.json({ error: "Failed to provision API key" }, 502),
      };
    }

    // An earlier attempt of this state whose outcome is unknown may still hold
    // an active key. Prove each one revoked before this attempt may send, so
    // one authorization never leaves two live backend credentials.
    const reconciled: string[] = [];
    for (const previous of lease.reconcile) {
      const proven = await reconcileOAuthApiKeyCorrelation(
        provisioningUrl,
        oauthServiceSecret,
        {
          ...provisioningBinding,
          uid: previous.uid,
          correlationId: previous.correlationId,
        },
      );
      if (!proven) {
        log({
          level: "error",
          message: "OAuth callback: an earlier attempt could not be reconciled",
          operation: "oauth_callback",
          metadata: { retryCount: lease.attempt - 1 },
        });
        return {
          settlement: "clean",
          response: c.json({ error: "Failed to provision API key" }, 503),
        };
      }
      reconciled.push(previous.correlationId);
    }

    const armed = await armOAuthStateAttempt(
      c.env.OAUTH_STATE,
      body.stateKey,
      lease.leaseId,
      decoded.uid,
      reconciled,
    );
    if (armed === "expired") {
      return {
        settlement: "clean",
        response: c.json({ error: "Invalid or expired state" }, 400),
      };
    }
    if (armed !== "armed") {
      log({
        level: "warn",
        message: `OAuth callback: lease could not be armed (${armed})`,
        operation: "oauth_callback",
      });
      return {
        settlement: "clean",
        response: c.json({ error: "Authorization is already in progress" }, 409),
      };
    }

    // Provision an API key through the profile's exact dedicated lifecycle function.
    // resolveOAuthApiKeyUrl validates FRIHET_API_BASE but never derives the
    // credential-bearing destination from it, so neither the publicApi function
    // nor the api.frihet.io proxy can become a fallback authority. Each attempt
    // sends its own fresh correlation: the authority accepts a correlation once.
    let pendingProvisioning: Promise<Response>;
    try {
      pendingProvisioning = provisionOAuthApiKey(
        provisioningUrl,
        body.idToken,
        oauthServiceSecret,
        provisioningBinding,
        lease.correlationId,
      );
    } catch (error) {
      // The leaf refused before sending anything (profile/authority/secret).
      log({
        level: "error",
        message: "OAuth callback: API-key provisioning was refused before sending",
        operation: "oauth_callback",
        error: { message: error instanceof Error ? error.name : typeof error },
      });
      return {
        settlement: "clean",
        response: c.json({ error: "Failed to provision API key" }, 502),
      };
    }
    progress.sent = true;

    const reconcileThisAttempt = async (): Promise<OAuthStateReleaseOutcome> =>
      await reconcileOAuthApiKeyCorrelation(
        provisioningUrl,
        oauthServiceSecret,
        { ...provisioningBinding, correlationId: lease.correlationId },
      )
        ? "clean"
        : "unknown";

    let apiKeyResponse: Response;
    try {
      apiKeyResponse = await pendingProvisioning;
    } catch (error) {
      // Timeout or lost response: the key may exist. Revoke by correlation
      // (which also fences a delayed POST) before the lease is released.
      // Never log the Firebase token or request URL.
      const settlement = await reconcileThisAttempt();
      log({
        level: "error",
        message: "OAuth callback: API-key provisioning transport failed",
        operation: "oauth_callback",
        error: { message: error instanceof Error ? error.name : typeof error },
        metadata: { success: settlement === "clean", retryCount: lease.attempt - 1 },
      });
      return {
        settlement,
        response: c.json({ error: "Failed to provision API key" }, 502),
      };
    }

    if (!apiKeyResponse.ok) {
      const upstreamStatus = apiKeyResponse.status;
      // Do NOT log the upstream response body: it is unmasked and could carry PII
      // (the PII policy in this worker forbids it). The provisioning CF logs its own
      // error detail; the status code is enough to correlate here.
      log({
        level: "error",
        message: "OAuth callback: failed to provision API key",
        operation: "oauth_callback",
        error: {
          message: `API key provisioning returned ${upstreamStatus}`,
          statusCode: upstreamStatus,
        },
        metadata: { retryCount: lease.attempt - 1 },
      });
      // R3: a known code may change only the client-facing answer, never the
      // settlement below, which stays driven by the status. No code (and
      // requireCode false) is `legacy`: the answers below are untouched.
      // honorCodes=false (claude) skips this entirely: no body read, main's logic.
      const verdict = OAUTH_HONOR_CODES[accessProfile]
        ? classifyOAuthAuthorityFailure(
          accessProfile,
          "provision",
          upstreamStatus,
          await readOAuthAuthorityErrorBody(apiKeyResponse),
          OAUTH_REQUIRE_CODE[accessProfile],
        )
        : undefined;
      const coded = verdict?.kind === "decided" ? authorityActionResponse(verdict.action) : undefined;
      // The authority rejects 400/401/403 before any credential write, and a
      // 429 never reaches it: those attempts are clean and keep their status.
      if (
        upstreamStatus === 400
        || upstreamStatus === 401
        || upstreamStatus === 403
        || upstreamStatus === 429
      ) {
        return {
          settlement: "clean",
          response: coded ?? c.json(
            { error: "Failed to provision API key", upstreamStatus },
            upstreamStatus,
          ),
        };
      }
      // 409 (correlation already used), 410, 5xx and anything else: a key may
      // exist under this correlation. Reconcile; never retry the same POST.
      return {
        settlement: await reconcileThisAttempt(),
        response: coded ?? c.json({ error: "Failed to provision API key", upstreamStatus }, 502),
      };
    }

    let provisionedPayload: unknown;
    try {
      provisionedPayload = await apiKeyResponse.json();
    } catch {
      log({
        level: "error",
        message: "OAuth callback: API key provisioning returned invalid JSON",
        operation: "oauth_callback",
        error: { message: "Invalid provisioning response" },
      });
      return {
        settlement: await reconcileThisAttempt(),
        response: c.json({ error: "Failed to provision API key" }, 502),
      };
    }
    const provisioned = parseProvisionedOAuthApiKey(
      provisionedPayload,
      provisioningBinding,
    );
    if (!provisioned) {
      // Never log the payload: even a malformed response could still contain a
      // raw credential or user data. The authority answered 200, so a key
      // exists: revoke it by correlation.
      log({
        level: "error",
        message: "OAuth callback: API key provisioning response failed validation",
        operation: "oauth_callback",
        error: { message: "Invalid provisioning response" },
      });
      return {
        settlement: await reconcileThisAttempt(),
        response: c.json({ error: "Failed to provision API key" }, 502),
      };
    }

    // Complete OAuth authorization. The raw API key never leaves encrypted grant
    // props; its opaque keyId is retained so refresh-family replay or explicit
    // grant revocation can disable the exact backend credential later.
    // Earlier grants for this user+client are replaced only by a commit: a
    // holder that loses its lease never revokes the winner's grant.
    let redirectTo: string;
    let replacedGrantIds: string[];
    try {
      replacedGrantIds = await listClientGrantIds(
        c.env.OAUTH_PROVIDER,
        decoded.uid,
        oauthReq.clientId,
      );
      ({ redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
        request: accessProfile === "full" ? { ...oauthReq, resource: FULL_MCP_ORIGIN } : oauthReq,
        userId: decoded.uid,
        revokeExistingGrants: false,
        metadata: {
          label: decoded.email || decoded.uid,
        },
        scope: oauthReq.scope,
        props: boundaryProfile
          ? {
              apiKey: provisioned.apiKey,
              keyId: provisioned.keyId,
              ...(accessProfile === "claude" ? { correlationId: lease.correlationId } : {}),
              apiKeyExpiresAt: provisioned.expiresAt,
              userId: decoded.uid,
              email: verifiedIdentity.email,
              emailVerified: true,
              accessProfile,
              oauthScope: FRIHET_CONNECTOR_SCOPE,
              oauthScopes: [...OPENAI_REVIEW_OAUTH_SCOPES],
              oauthIssuer: boundaryProfile.origin,
              oauthAudience: oauthReq.resource,
              oauthResource: boundaryProfile.origin,
              authMethod: "oauth",
            }
          : {
              apiKey: provisioned.apiKey,
              keyId: provisioned.keyId,
              correlationId: lease.correlationId,
              apiKeyExpiresAt: provisioned.expiresAt,
              locale: body.locale || "es",
              userId: decoded.uid,
              email: decoded.email,
              name: decoded.name,
              accessProfile,
              oauthResource: FULL_MCP_ORIGIN,
              authMethod: "oauth",
            },
      }));
    } catch (error) {
      const settlement = await reconcileThisAttempt();
      log({
        level: "error",
        message: "OAuth callback: authorization completion failed after provisioning",
        operation: "oauth_callback",
        error: { message: error instanceof Error ? error.name : typeof error },
        metadata: { success: settlement === "clean" },
      });
      return {
        settlement,
        response: c.json({ error: "Failed to complete OAuth authorization" }, 502),
      };
    }

    // Commit is idempotent per lease, so one retry covers a lost response.
    let committed: OAuthStateCommitResult | undefined;
    for (let round = 0; round < 2 && committed === undefined; round += 1) {
      try {
        committed = await commitOAuthState(c.env.OAUTH_STATE, body.stateKey, lease.leaseId, replacedGrantIds);
      } catch {
        committed = undefined;
      }
    }
    if (committed !== "committed") {
      // This lease no longer owns the state (taken over after its TTL or state
      // expired), or both commit reads failed (`commit_unavailable`). Withhold
      // the code, revoke the unredeemed grant in KV, and revoke this attempt's
      // backend credential; `/release` disarms the replacement outbox if the
      // first commit landed before its responses were lost (#221 M1).
      const abortedGrantId = new URL(redirectTo).searchParams.get("code")?.split(":")[1];
      const [settlement] = await Promise.all([
        reconcileThisAttempt(),
        abortedGrantId
          ? c.env.OAUTH_PROVIDER.revokeGrant(abortedGrantId, decoded.uid).catch(() => undefined)
          : Promise.resolve(),
      ]);
      log({
        level: "error",
        message: "OAuth callback: authorization state could not be committed",
        operation: "oauth_callback",
        error: { message: committed ?? "commit_unavailable" },
        metadata: { success: settlement === "clean" },
      });
      return {
        settlement,
        response: c.json(
          { error: "Failed to complete OAuth authorization" },
          committed === "lease_lost" ? 409 : 503,
        ),
      };
    }

    // Fast path only. The commit queued these grants (up to its cap) in the
    // state's durable outbox, whose alarm tombstones each family and revokes
    // its backend key; a failure here only delays a queued grant's replacement.
    const replaced = await Promise.allSettled(
      replacedGrantIds.map(async (grantId) =>
        c.env.OAUTH_PROVIDER.revokeGrant(grantId, decoded.uid)),
    );
    if (replaced.some((result) => result.status === "rejected")) {
      log({
        level: "warn",
        message: "OAuth callback: an earlier grant could not be replaced inline; the state outbox retries it",
        operation: "oauth_callback",
      });
    }

    log({
      level: "info",
      message: "OAuth callback: success",
      operation: "oauth_callback",
      metadata: { retryCount: lease.attempt - 1 },
    });
    return { settlement: "committed", response: c.json({ redirectTo }) };
  };

  let attempt: Awaited<ReturnType<typeof runAttempt>>;
  try {
    attempt = await runAttempt();
  } catch (error) {
    log({
      level: "error",
      message: "OAuth callback: attempt failed unexpectedly",
      operation: "oauth_callback",
      error: { message: error instanceof Error ? error.name : typeof error },
    });
    attempt = {
      settlement: progress.sent ? "unknown" : "clean",
      response: c.json({ error: "Failed to complete OAuth authorization" }, 502),
    };
  }
  if (attempt.settlement !== "committed") {
    try {
      await releaseOAuthState(
        c.env.OAUTH_STATE,
        body.stateKey,
        lease.leaseId,
        attempt.settlement,
      );
    } catch (error) {
      // The lease then expires on its own; an armed attempt is reconciled by
      // the next reservation or by the state alarm.
      log({
        level: "error",
        message: "OAuth callback: lease release failed",
        operation: "oauth_callback",
        error: { message: error instanceof Error ? error.name : typeof error },
      });
    }
  }
  return attempt.response;
});

/**
 * `release` is full-oauth-release-contract.json. Only a contract that
 * isFullOAuthReleaseReady opens the full-profile /authorize and /callback;
 * the reviewed profiles never consult it.
 */
export function createAuthHandler(release: unknown): Hono<AuthApp> {
  const fullOAuthReady = isFullOAuthReleaseReady(release);
  const handler = new Hono<AuthApp>();
  handler.use("*", async (c, next) => {
    c.set("fullOAuthReady", fullOAuthReady);
    await next();
  });
  handler.route("/", app);
  return handler;
}

export const authHandler = createAuthHandler(fullOAuthReleaseContract);
