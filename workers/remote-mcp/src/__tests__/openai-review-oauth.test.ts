import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildOpenAIReviewOAuthContract,
  buildOpenAIUnauthorizedChallenge,
  buildOpenAIUserInfo,
  FRIHET_CONNECTOR_SCOPE,
  hasExactOpenAIReviewScopes,
  isVerifiedOpenAIIdentity,
  isValidPKCECodeVerifier,
  isValidS256CodeChallenge,
  OAUTH_PROVIDER_REVIEW_OPTIONS,
  OPENAI_REVIEW_MCP_RESOURCE,
  OPENAI_REVIEW_MCP_RESOURCE_METADATA_PATH,
  OPENAI_REVIEW_OAUTH_RESOURCES,
  OPENAI_REVIEW_OAUTH_SCOPES,
  OPENAI_REVIEW_ORIGIN,
  validateOAuthBoundary,
} from "../../../../src/openai-review-oauth.ts";
import { authHandler } from "../auth-handler.ts";

const snapshot = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        "../../../../src/__tests__/fixtures/openai-review-descriptor.snapshot.json",
        import.meta.url,
      ),
    ),
    "utf8",
  ),
) as { oauth: Record<string, unknown> };

const workerLock = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../package-lock.json", import.meta.url)),
    "utf8",
  ),
) as { packages?: Record<string, { version?: string }> };

const workerSource = readFileSync(
  fileURLToPath(new URL("../index.ts", import.meta.url)),
  "utf8",
);
const authSource = readFileSync(
  fileURLToPath(new URL("../auth-handler.ts", import.meta.url)),
  "utf8",
);
const wranglerSource = readFileSync(
  fileURLToPath(new URL("../../wrangler.toml", import.meta.url)),
  "utf8",
);

test("real Worker OAuth options remain byte-compatible with the reviewed routes", () => {
  assert.deepEqual(OAUTH_PROVIDER_REVIEW_OPTIONS, {
    apiRoute: "/mcp",
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: [...OPENAI_REVIEW_OAUTH_SCOPES],
    accessTokenTTL: 3600,
    refreshTokenTTL: 2592000,
    allowPlainPKCE: false,
    resourceMetadata: {
      resource: OPENAI_REVIEW_ORIGIN,
      authorization_servers: [OPENAI_REVIEW_ORIGIN],
      scopes_supported: [...OPENAI_REVIEW_OAUTH_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Frihet reviewed connector",
    },
  });
});

test("OAuth boundary accepts only this Worker's resources and exact OIDC connector scopes", () => {
  assert.equal(OPENAI_REVIEW_MCP_RESOURCE, "https://openai-mcp.frihet.io/mcp");
  assert.deepEqual(
    [...OPENAI_REVIEW_OAUTH_RESOURCES],
    [OPENAI_REVIEW_MCP_RESOURCE, OPENAI_REVIEW_ORIGIN],
    "canonical MCP endpoint first, legacy origin kept so existing clients do not break",
  );
  assert.equal(Object.isFrozen(OPENAI_REVIEW_OAUTH_RESOURCES), true);

  for (const resource of OPENAI_REVIEW_OAUTH_RESOURCES) {
    assert.deepEqual(
      validateOAuthBoundary(
        {
          resource,
          scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
          requireResource: true,
          requireScope: true,
        },
        OPENAI_REVIEW_OAUTH_RESOURCES,
      ),
      { ok: true },
      resource,
    );
  }
  assert.equal(
    hasExactOpenAIReviewScopes([
      FRIHET_CONNECTOR_SCOPE,
      "email",
      "openid",
    ]),
    true,
    "scope order is not authorization semantics",
  );

  for (const resource of [
    undefined,
    "",
    "https://mcp.frihet.io",
    "https://mcp.frihet.io/mcp",
    `${OPENAI_REVIEW_ORIGIN}/`,
    `${OPENAI_REVIEW_ORIGIN}/mcp/`,
    `${OPENAI_REVIEW_ORIGIN}/MCP`,
    `${OPENAI_REVIEW_ORIGIN}/mcp?x=1`,
    `${OPENAI_REVIEW_ORIGIN}/mcp#x`,
    `${OPENAI_REVIEW_ORIGIN}/mcpx`,
    `${OPENAI_REVIEW_ORIGIN}/authorize`,
    "HTTPS://OPENAI-MCP.FRIHET.IO/mcp",
    "http://openai-mcp.frihet.io/mcp",
    "https://openai-mcp.frihet.io:443/mcp",
    [OPENAI_REVIEW_ORIGIN],
    [OPENAI_REVIEW_MCP_RESOURCE],
    [OPENAI_REVIEW_MCP_RESOURCE, OPENAI_REVIEW_ORIGIN],
  ]) {
    const result = validateOAuthBoundary(
      {
        resource,
        scope: OPENAI_REVIEW_OAUTH_SCOPES.join(" "),
        requireResource: true,
        requireScope: true,
      },
      OPENAI_REVIEW_OAUTH_RESOURCES,
    );
    assert.equal(result.ok, false, JSON.stringify(resource));
    if (!result.ok) assert.equal(result.error, "invalid_target");
  }

  assert.equal(
    validateOAuthBoundary(
      {
        resource: OPENAI_REVIEW_MCP_RESOURCE,
        scope: OPENAI_REVIEW_OAUTH_SCOPES.join(" "),
        requireResource: true,
        requireScope: true,
      },
      [],
    ).ok,
    false,
    "an empty accepted set fails closed",
  );

  for (const scope of [
    undefined,
    "",
    FRIHET_CONNECTOR_SCOPE,
    "openid email",
    "openid email offline_access",
    [...OPENAI_REVIEW_OAUTH_SCOPES, "read"],
    ["openid", "email", "email", FRIHET_CONNECTOR_SCOPE],
  ]) {
    const result = validateOAuthBoundary(
      {
        resource: OPENAI_REVIEW_MCP_RESOURCE,
        scope,
        requireResource: true,
        requireScope: true,
      },
      OPENAI_REVIEW_OAUTH_RESOURCES,
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, "invalid_scope");
  }

  assert.deepEqual(
    validateOAuthBoundary(
      {
        resource: OPENAI_REVIEW_ORIGIN,
        requireResource: false,
        requireScope: false,
      },
      OPENAI_REVIEW_OAUTH_RESOURCES,
    ),
    { ok: true },
    "refresh/token requests may omit scope only after the grant was validated",
  );

  assert.deepEqual(
    validateOAuthBoundary(
      { requireResource: false, requireScope: false },
      OPENAI_REVIEW_OAUTH_RESOURCES,
    ),
    { ok: true },
    "token exchange and refresh may inherit resource and scope from the validated grant",
  );
});

test("the 401 challenge points at RFC 9728 path-inserted metadata naming the exact MCP URL", () => {
  const contract = buildOpenAIReviewOAuthContract();
  assert.equal(OPENAI_REVIEW_MCP_RESOURCE_METADATA_PATH, "/.well-known/oauth-protected-resource/mcp");
  // RFC 9728 section 3.1: insert the well-known suffix between the host and
  // the resource path. Claude additionally requires `resource` to equal the
  // connector URL a user enters, including its path.
  const resourceUrl = new URL(contract.protectedResourceMcp.resource);
  assert.equal(
    contract.wwwAuthenticate.resourceMetadataUrl,
    `${resourceUrl.origin}/.well-known/oauth-protected-resource${resourceUrl.pathname}`,
  );
  assert.equal(contract.protectedResourceMcp.resource, OPENAI_REVIEW_MCP_RESOURCE);
  assert.ok(
    contract.wwwAuthenticate.missingTokenHeader.includes(
      `resource_metadata="${OPENAI_REVIEW_ORIGIN}${OPENAI_REVIEW_MCP_RESOURCE_METADATA_PATH}"`,
    ),
  );
  assert.ok(OPENAI_REVIEW_OAUTH_RESOURCES.includes(contract.protectedResourceMcp.resource));
  assert.ok(OPENAI_REVIEW_OAUTH_RESOURCES.includes(contract.protectedResource.resource));

  // Both documents describe the same authorization server, scope and bearer
  // method; only the resource identifier differs.
  const { resource: legacyResource, ...legacyRest } = contract.protectedResource;
  const { resource: mcpResource, ...mcpRest } = contract.protectedResourceMcp;
  assert.equal(legacyResource, OPENAI_REVIEW_ORIGIN);
  assert.equal(mcpResource, OPENAI_REVIEW_MCP_RESOURCE);
  assert.deepEqual(mcpRest, legacyRest);
  assert.deepEqual(mcpRest.authorization_servers, [contract.authorizationServer.issuer]);
});

test("OpenID discovery advertises verified-email UserInfo without claiming RFC 9207 iss support", () => {
  const discovery = buildOpenAIReviewOAuthContract().openidConfiguration;
  assert.equal(discovery.issuer, OPENAI_REVIEW_ORIGIN);
  assert.equal(discovery.userinfo_endpoint, `${OPENAI_REVIEW_ORIGIN}/userinfo`);
  assert.deepEqual(discovery.scopes_supported, [...OPENAI_REVIEW_OAUTH_SCOPES]);
  assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"]);
  assert.equal(
    "authorization_response_iss_parameter_supported" in discovery,
    false,
    "the pinned provider does not emit iss on every success and error redirect",
  );
});

test("UserInfo fails closed across expiry, audience, issuer, scopes and verified email", () => {
  const now = 2_000_000_000;
  const valid = {
    userId: "firebase-reviewer",
    expiresAt: now + 60,
    audience: OPENAI_REVIEW_MCP_RESOURCE,
    scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
    grant: {
      scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
      props: {
        userId: "firebase-reviewer",
        email: "reviewer@example.com",
        emailVerified: true,
        accessProfile: "openai",
        authMethod: "oauth",
        oauthIssuer: OPENAI_REVIEW_ORIGIN,
        oauthAudience: OPENAI_REVIEW_MCP_RESOURCE,
        oauthResource: OPENAI_REVIEW_ORIGIN,
        oauthScope: FRIHET_CONNECTOR_SCOPE,
        oauthScopes: [...OPENAI_REVIEW_OAUTH_SCOPES],
      },
    },
  };
  assert.deepEqual(buildOpenAIUserInfo(valid, now), {
    sub: "firebase-reviewer",
    email: "reviewer@example.com",
    email_verified: true,
  });
  assert.deepEqual(Object.keys(buildOpenAIUserInfo(valid, now)!).sort(), [
    "email",
    "email_verified",
    "sub",
  ]);

  const hostile: Array<[string, (candidate: typeof valid) => void]> = [
    ["expired", (candidate) => { candidate.expiresAt = now; }],
    ["wrong audience", (candidate) => { candidate.audience = "https://mcp.frihet.io/mcp"; }],
    ["wrong issuer", (candidate) => { candidate.grant.props.oauthIssuer = "https://issuer.invalid"; }],
    ["resource mismatch", (candidate) => { candidate.grant.props.oauthAudience = OPENAI_REVIEW_ORIGIN; }],
    ["missing openid", (candidate) => { candidate.scope = ["email", FRIHET_CONNECTOR_SCOPE]; }],
    ["grant scope inflation", (candidate) => { candidate.grant.scope.push("offline_access"); }],
    ["props scope drift", (candidate) => { candidate.grant.props.oauthScopes = [FRIHET_CONNECTOR_SCOPE]; }],
    ["unverified email", (candidate) => { candidate.grant.props.emailVerified = false; }],
    ["missing email", (candidate) => { candidate.grant.props.email = ""; }],
    ["cross tenant", (candidate) => { candidate.grant.props.userId = "another-user"; }],
  ];
  for (const [name, mutate] of hostile) {
    const candidate = structuredClone(valid);
    mutate(candidate);
    assert.equal(buildOpenAIUserInfo(candidate, now), undefined, name);
  }
  assert.equal(
    isVerifiedOpenAIIdentity({
      uid: "firebase-reviewer",
      email: "reviewer@example.com",
      emailVerified: false,
    }),
    false,
  );
});

test("UserInfo HTTP surface is protected and emits only the reviewed claims", async () => {
  const tokenSummary = {
    userId: "firebase-reviewer",
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    audience: OPENAI_REVIEW_MCP_RESOURCE,
    scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
    grant: {
      scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
      props: {
        userId: "firebase-reviewer",
        email: "reviewer@example.com",
        emailVerified: true,
        accessProfile: "openai",
        authMethod: "oauth",
        oauthIssuer: OPENAI_REVIEW_ORIGIN,
        oauthAudience: OPENAI_REVIEW_MCP_RESOURCE,
        oauthResource: OPENAI_REVIEW_ORIGIN,
        oauthScope: FRIHET_CONNECTOR_SCOPE,
        oauthScopes: [...OPENAI_REVIEW_OAUTH_SCOPES],
      },
    },
  };
  const env = {
    FRIHET_OPENAI_MODE: "true",
    OAUTH_PROVIDER: {
      unwrapToken: async (token: string) => token.endsWith(`:${"s".repeat(32)}`)
        ? tokenSummary
        : null,
    },
    OAUTH_STATE: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => new Response(JSON.stringify({ outcome: "active" })),
      }),
    },
  };

  const missing = await authHandler.fetch(
    new Request(`${OPENAI_REVIEW_ORIGIN}/userinfo`),
    env as never,
  );
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.equal(missing.headers.get("www-authenticate"), buildOpenAIUnauthorizedChallenge());
  assert.deepEqual(await missing.json(), { error: "invalid_token" });

  const valid = await authHandler.fetch(
    new Request(`${OPENAI_REVIEW_ORIGIN}/userinfo`, {
      headers: {
        Authorization: `Bearer firebase-reviewer:${"g".repeat(16)}:${"s".repeat(32)}`,
      },
    }),
    env as never,
  );
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get("cache-control"), "no-store");
  assert.deepEqual(await valid.json(), {
    sub: "firebase-reviewer",
    email: "reviewer@example.com",
    email_verified: true,
  });
});

test("pinned provider audience matching accepts both resource identifiers only for /mcp", () => {
  // Token audience is the RFC 8707 resource stored on the grant. Evaluate the
  // exact function shipped in the locked provider rather than restating it.
  const providerSource = readFileSync(
    fileURLToPath(
      new URL(
        "../../node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js",
        import.meta.url,
      ),
    ),
    "utf8",
  );
  const body = providerSource.match(
    /function audienceMatches\(resourceServerUrl, audienceValue\) \{[\s\S]*?\n\}\n/u,
  )?.[0];
  assert.ok(body, "locked provider must still define audienceMatches");
  const audienceMatches = new Function(`${body}; return audienceMatches;`)() as (
    resourceServerUrl: string,
    audienceValue: string,
  ) => boolean;
  const mcpRoute = `${OPENAI_REVIEW_ORIGIN}${OAUTH_PROVIDER_REVIEW_OPTIONS.apiRoute}`;
  for (const audience of OPENAI_REVIEW_OAUTH_RESOURCES) {
    assert.equal(audienceMatches(mcpRoute, audience), true, audience);
    assert.equal(audienceMatches("https://mcp.frihet.io/mcp", audience), false, audience);
  }
  assert.equal(audienceMatches(`${OPENAI_REVIEW_ORIGIN}/mcpx`, OPENAI_REVIEW_MCP_RESOURCE), false);
});

test("reviewed PKCE accepts only exact S256 challenges and RFC 7636 verifiers", () => {
  assert.equal(isValidS256CodeChallenge("A".repeat(43)), true);
  assert.equal(isValidS256CodeChallenge("A".repeat(42)), false);
  assert.equal(isValidS256CodeChallenge("A".repeat(44)), false);
  assert.equal(isValidS256CodeChallenge(`${"A".repeat(42)}.`), false);

  assert.equal(isValidPKCECodeVerifier("a".repeat(43)), true);
  assert.equal(isValidPKCECodeVerifier(`${"a".repeat(42)}~`), true);
  assert.equal(isValidPKCECodeVerifier("a".repeat(42)), false);
  assert.equal(isValidPKCECodeVerifier("a".repeat(129)), false);
  assert.equal(isValidPKCECodeVerifier(`${"a".repeat(42)}+`), false);
});

test("runtime bearer challenge is single-sourced from the frozen OAuth contract", () => {
  assert.equal(
    buildOpenAIUnauthorizedChallenge(),
    buildOpenAIReviewOAuthContract().wwwAuthenticate.missingTokenHeader,
  );
});

test("OAuth discovery, protected resource and WWW-Authenticate metadata match the freeze", () => {
  const { providerPackageVersion, ...expectedMetadata } = snapshot.oauth;
  assert.deepEqual(
    buildOpenAIReviewOAuthContract(OPENAI_REVIEW_ORIGIN),
    expectedMetadata,
  );

  const resolvedVersion = workerLock.packages?.[
    "node_modules/@cloudflare/workers-oauth-provider"
  ]?.version;
  assert.equal(resolvedVersion, providerPackageVersion);
});

test("reviewed Worker uses a distinct OAuth store and a non-preview canonical route", () => {
  const fullKv = wranglerSource.match(
    /\[\[kv_namespaces\]\][\s\S]*?binding\s*=\s*"OAUTH_KV"[\s\S]*?id\s*=\s*"([a-f0-9]+)"/u,
  )?.[1];
  const reviewedKv = wranglerSource.match(
    /\[\[env\.openai\.kv_namespaces\]\][\s\S]*?binding\s*=\s*"OAUTH_KV"[\s\S]*?id\s*=\s*"([a-f0-9]+)"/u,
  )?.[1];

  assert.ok(fullKv);
  assert.ok(reviewedKv);
  assert.notEqual(reviewedKv, fullKv);
  const openAIConfig = wranglerSource.match(
    /^\[env\.openai\]\s*$[\s\S]*?^\[env\.openai\.vars\]\s*$/mu,
  )?.[0];
  assert.ok(openAIConfig);
  assert.match(openAIConfig, /workers_dev\s*=\s*false/u);
  assert.match(openAIConfig, /preview_urls\s*=\s*false/u);
});

test("reviewed provider cannot resolve direct API keys or cross host/scope/auth grants", () => {
  const options = workerSource.match(
    /const openAIProviderOptions:[\s\S]*?\n\};\n/u,
  )?.[0];
  assert.ok(options);
  assert.doesNotMatch(options, /resolveExternalToken/u);
  assert.match(options, /validateReviewedTokenExchange\(options\)/u);
  assert.match(workerSource, /profile: "openai" \| "claude" = "openai"/u);
  assert.match(workerSource, /const boundaryProfile = boundOAuthProfile\(profile\)/u);
  assert.match(workerSource, /reviewedProps\?\.accessProfile !== profile/u);
  assert.match(workerSource, /reviewedProps\.oauthResource !== boundaryProfile\.origin/u);
  assert.match(workerSource, /reviewedProps\.oauthScope !== FRIHET_CONNECTOR_SCOPE/u);
  assert.match(workerSource, /!hasExactOpenAIReviewScopes\(reviewedProps\.oauthScopes\)/u);
  assert.match(workerSource, /reviewedProps\.oauthIssuer !== boundaryProfile\.origin/u);
  assert.match(workerSource, /!boundaryProfile\.acceptedResources\.includes\(reviewedProps\.oauthAudience\)/u);
  assert.match(workerSource, /reviewedProps\.authMethod !== "oauth"/u);
  assert.match(workerSource, /reviewedProps\.apiKeyExpiresAt/u);
  assert.match(workerSource, /refreshTokenTTL: credentialTtlSeconds/u);
  assert.match(workerSource, /function createGuardedOpenAIProvider/u);
  assert.match(workerSource, /await exchange\.reserve\(options, apiKeyBinding\)/u);
  assert.match(workerSource, /selectedProvider\.fetch\(providerRequest, env, ctx\)/u);
  assert.match(workerSource, /tokenFamilyExchange\.settle\(response\)/u);
});

test("reviewed authorize/callback source enforces exact state, PKCE, client lookup and a leased state lifecycle", () => {
  assert.match(authSource, /params\.getAll\(key\)\.length !== 1/u);
  assert.match(authSource, /OAuth parameter state must be non-empty/u);
  assert.match(authSource, /code_challenge_method"\) !== "S256"/u);
  assert.match(authSource, /isValidS256CodeChallenge\(challenge\)/u);
  const lookupIndex = authSource.indexOf("lookupClient(oauthReq.clientId)");
  const storeIndex = authSource.indexOf("storeOAuthState(c.env.OAUTH_STATE");
  const reserveIndex = authSource.indexOf("reserveOAuthState<AuthRequest>");
  const verifyIndex = authSource.indexOf("auth.verifyIdToken(body.idToken)");
  const armIndex = authSource.indexOf("armOAuthStateAttempt(");
  const provisionIndex = authSource.indexOf("provisionOAuthApiKey(\n");
  const completeIndex = authSource.indexOf("OAUTH_PROVIDER.completeAuthorization(");
  const commitIndex = authSource.indexOf("commitOAuthState(c.env.OAUTH_STATE");
  assert.ok(lookupIndex >= 0 && lookupIndex < storeIndex);
  // Lease before any I/O, arm right before the credential request, and commit
  // only after the authorization code exists (never consume-before-I/O).
  assert.ok(reserveIndex >= 0 && reserveIndex < verifyIndex);
  assert.ok(verifyIndex < armIndex && armIndex < provisionIndex);
  assert.ok(provisionIndex < completeIndex && completeIndex < commitIndex);
  assert.doesNotMatch(authSource, /consumeOAuthState/u);
  assert.match(authSource, /!isVerifiedOpenAIIdentity\(verifiedIdentity\)/u);
  assert.match(authSource, /oauthIssuer: boundaryProfile\.origin/u);
  assert.match(authSource, /oauthAudience: oauthReq\.resource/u);
});

test("OAuth secrets are non-cacheable and Bearer challenge is limited to the MCP route", () => {
  assert.match(
    workerSource,
    /const OAUTH_SENSITIVE_PATHS = new Set\(\[[\s\S]*?"\/userinfo",[\s\S]*?\]\)/u,
  );
  assert.match(workerSource, /headers\.set\("Cache-Control", "no-store"\)/u);
  assert.match(workerSource, /headers\.set\("Pragma", "no-cache"\)/u);
  assert.match(
    workerSource,
    /url\.pathname === OAUTH_PROVIDER_REVIEW_OPTIONS\.apiRoute && response\.status === 401/u,
  );
  assert.equal(
    (
      workerSource.match(
        /headers\.set\("WWW-Authenticate", buildOpenAIUnauthorizedChallenge\(boundaryProfile!\.origin\)\)/gu,
      ) ?? []
    ).length,
    1,
  );
  assert.doesNotMatch(workerSource, /if\s*\(\s*response\.status === 401\s*\)/u);
});

test("reviewed Worker serves OIDC discovery and protects UserInfo", () => {
  const discoveryIndex = workerSource.indexOf('url.pathname === "/.well-known/openid-configuration"');
  const headIndex = workerSource.indexOf('if (request.method === "HEAD"');
  const providerIndex = workerSource.indexOf("selectedProvider.fetch(providerRequest, env, ctx)");
  assert.ok(discoveryIndex > 0 && discoveryIndex < headIndex && headIndex < providerIndex);
  assert.match(workerSource, /buildOpenAIReviewOAuthContract\(boundaryProfile!\.origin\)\.openidConfiguration/u);
  assert.match(authSource, /app\.get\("\/userinfo"/u);
  assert.match(authSource, /OAUTH_PROVIDER\.unwrapToken\(token\)/u);
  assert.match(authSource, /buildOpenAIUserInfo/u);
  assert.match(authSource, /"WWW-Authenticate": buildOpenAIUnauthorizedChallenge\(boundOAuthProfile\(accessProfile\)\.origin\)/u);
  assert.doesNotMatch(authSource, /authorization_response_iss_parameter_supported/u);
});

test("OAuth state Durable Object is bound in both environments and migrated once", () => {
  assert.equal((wranglerSource.match(/name\s*=\s*"OAUTH_STATE"/gu) ?? []).length, 2);
  assert.match(
    wranglerSource,
    /\[\[migrations\]\][\s\S]*?new_sqlite_classes\s*=\s*\["OAuthStateStore"\][\s\S]*?tag\s*=\s*"v2"/u,
  );
});

test("every reviewed boundary call site accepts exactly the shared resource set", () => {
  const boundaryCalls = [
    ...authSource.matchAll(/validateOAuthBoundary\(\s*\{[\s\S]*?\},\s*([\w!.]+),\s*\)/gu),
    ...workerSource.matchAll(/validateOAuthBoundary\(\s*\{[\s\S]*?\},\s*([\w!.]+),\s*\)/gu),
  ].map((match) => match[1]);
  assert.deepEqual(boundaryCalls, [
    "boundaryProfile.acceptedResources",
    "boundaryProfile.acceptedResources",
    "boundaryProfile!.acceptedResources",
  ]);
});

/**
 * Lines that read a field named `resource` or `audience`: dot access,
 * string-literal bracket access, or single-line destructuring. Documented
 * gaps: values copied into another variable, multi-line destructuring and
 * computed keys.
 */
const RESOURCE_READ =
  /\.(?:resource|audience)\b|\[\s*["'](?:resource|audience)["']\s*\]|\{[^}]*\b(?:resource|audience)\b[^}]*\}\s*=[^=]/u;

test("the resource-read detector catches the known comparison forms and states its gaps", () => {
  for (const line of [
    "if (p.resource !== X) {",
    "if (X !== p.resource) {",
    "if (!S.includes(p.resource)) {",
    "String(p.resource).startsWith(X)",
    "new URL(p.resource).href !== X",
    "const { resource } = p;",
    'p["resource"] !== X',
    "p.resource != X",
    "|| p.resource",
    "S.has(p.resource)",
    "token.audience === X",
  ]) {
    assert.match(line, RESOURCE_READ, line);
  }
  for (const line of ["copied !== X", "const {", "resource: X,", "p[key] !== X", "oauthResource !== X"]) {
    assert.doesNotMatch(line, RESOURCE_READ, line);
  }
});

test("every runtime line that reads a resource or audience field is inventoried", () => {
  // A single-value comparison outside the shared set broke /token for the
  // canonical /mcp resource once (oauth-token-family settle). Any new read
  // must be reviewed and added here deliberately.
  const roots = [
    fileURLToPath(new URL("../", import.meta.url)),
    fileURLToPath(new URL("../../../../src/", import.meta.url)),
  ];
  const found: string[] = [];
  for (const root of roots) {
    for (const entry of readdirSync(root, { recursive: true }) as string[]) {
      if (!entry.endsWith(".ts") || entry.includes("__tests__") || entry.endsWith(".d.ts")) continue;
      const text = readFileSync(`${root}${entry}`, "utf8");
      for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) continue;
        if (RESOURCE_READ.test(line)) found.push(`${entry.split("/").pop()}: ${line}`);
      }
    }
  }
  assert.deepEqual(found.sort(), [
    // Full host only: its own list of accepted spellings (L1, #336).
    "auth-handler.ts: if (accessProfile === \"full\" && !isFullOAuthResource(oauthReq.resource)) {",
    "auth-handler.ts: oauthAudience: oauthReq.resource,",
    "auth-handler.ts: resource: oauthReq.resource,",
    "auth-handler.ts: resource: oauthReq.resource,",
    "oauth-token-family.ts: this.grantResource = grant?.resource;",
    "oauth-token-family.ts: || parsed.resource !== this.grantResource",
    "openai-review-oauth.ts: const audience = token?.audience;",
    "openai-review-oauth.ts: if (parameters.resource === undefined && !parameters.requireResource) {",
    "openai-review-oauth.ts: typeof parameters.resource !== \"string\"",
    "openai-review-oauth.ts: || !acceptedResources.includes(parameters.resource)",
  ]);
  const tokenFamilySource = readFileSync(
    fileURLToPath(new URL("../oauth-token-family.ts", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(tokenFamilySource, /"https:\/\/openai-mcp\.frihet\.io/u);
  assert.match(tokenFamilySource, /!this\.acceptedResources\.includes\(this\.grantResource\)/u);
  assert.match(
    workerSource,
    /OAuthTokenFamilyExchange\.fromForm\(\s*reviewedTokenForm,\s*env\.OAUTH_STATE,\s*env\.OAUTH_KV,\s*boundaryProfile!\.acceptedResources,\s*\)/u,
  );
});

test("reviewed Worker serves the path-inserted protected-resource metadata before the provider", () => {
  const route = workerSource.match(
    /if \(reviewed && url\.pathname === OPENAI_REVIEW_MCP_RESOURCE_METADATA_PATH\) \{[\s\S]*?\n {4}\}\n/u,
  )?.[0];
  assert.ok(route, "index.ts must route the path-inserted metadata on the reviewed host");
  assert.match(
    route,
    /reviewedMcpProtectedResourceMetadataResponse\(\s*request,\s*buildReviewedMcpProtectedResourceMetadata\(boundaryProfile!\.origin\),?\s*\)/u,
  );
  assert.match(route, /withSecurityHeaders\(/u);
  const routeIndex = workerSource.indexOf(route);
  const providerIndex = workerSource.indexOf("selectedProvider.fetch(providerRequest, env, ctx)");
  const genericHeadIndex = workerSource.indexOf(
    'if (request.method === "HEAD" && !(reviewed && url.pathname === "/userinfo")) {',
  );
  assert.ok(routeIndex > 0 && routeIndex < providerIndex);
  assert.ok(
    genericHeadIndex > 0 && routeIndex < genericHeadIndex,
    "HEAD for the metadata path must reach the dedicated module, not the generic 200",
  );
});
