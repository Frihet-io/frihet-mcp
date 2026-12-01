import assert from "node:assert/strict";
import { test } from "node:test";
import {
  boundOAuthProfile, CLAUDE_MCP_RESOURCE, CLAUDE_OAUTH_RESOURCES,
  CLAUDE_ORIGIN, isClaudeQaUidAllowed, isClaudeIdentityAdmitted, readClaudeAdmissionPolicy, resolveWorkerAccessProfile,
} from "../oauth-profile.ts";
import {
  buildOpenAIUserInfo, FRIHET_CONNECTOR_SCOPE, OPENAI_REVIEW_OAUTH_RESOURCES, OPENAI_REVIEW_OAUTH_SCOPES,
  OPENAI_REVIEW_ORIGIN, validateOAuthBoundary,
} from "../../../../src/openai-review-oauth.ts";
import { getLoginPage } from "../login-page.ts";

test("Claude private QA membership uses exact ERP-safe Firebase UIDs without normalization or caching", () => {
  const uid = "synthetic-qa-user";
  const env = { FRIHET_CLAUDE_QA_UIDS: JSON.stringify([uid, " spaced uid ", "u".repeat(128)]) };
  assert.equal(isClaudeQaUidAllowed(env, uid), true);
  assert.equal(isClaudeQaUidAllowed(env, " spaced uid "), true);
  assert.equal(isClaudeQaUidAllowed(env, "spaced uid"), false);
  assert.equal(isClaudeQaUidAllowed(env, "u".repeat(128)), true);
  assert.equal(isClaudeQaUidAllowed(env, "Synthetic-qa-user"), false);
  for (const invalidUid of [undefined, null, 1, {}, [], "", ".", "..", "user/path", "user\0name", "u".repeat(129)]) {
    assert.equal(isClaudeQaUidAllowed({ FRIHET_CLAUDE_QA_UIDS: JSON.stringify([invalidUid]) }, invalidUid), false);
  }
  env.FRIHET_CLAUDE_QA_UIDS = JSON.stringify(["other-user"]);
  assert.equal(isClaudeQaUidAllowed(env, uid), false, "withdrawal is observed on the next decision");
});

test("Claude private QA config rejects missing, malformed, empty, duplicate and partially invalid lists", () => {
  const uid = "synthetic-qa-user";
  for (const configured of [
    undefined, null, [], {}, "", "{", "null", "false", "1", JSON.stringify(uid), "{}", "[]",
    JSON.stringify([uid, uid]),
    ...[null, 1, {}, [], "", ".", "..", "user/path", "user\0name", "u".repeat(129)]
      .map((invalidUid) => JSON.stringify([uid, invalidUid])),
  ]) {
    assert.equal(isClaudeQaUidAllowed({ FRIHET_CLAUDE_QA_UIDS: configured }, uid), false);
  }
});

test("Claude flags require explicit isolation while existing profiles retain their resource sets", () => {
  for (const flag of [undefined, "false"]) {
    assert.equal(resolveWorkerAccessProfile({ FRIHET_OPENAI_MODE: "true", FRIHET_CLAUDE_MODE: flag }), "openai");
    assert.equal(resolveWorkerAccessProfile({ FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: flag }), "full");
  }
  assert.equal(resolveWorkerAccessProfile({ FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "true" }), "claude");
  for (const env of [{}, { FRIHET_CLAUDE_MODE: "true" }, { FRIHET_OPENAI_MODE: "true", FRIHET_CLAUDE_MODE: "true" }, { FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "TRUE" }]) {
    assert.throws(() => resolveWorkerAccessProfile(env));
  }
  assert.throws(() => boundOAuthProfile("full"));
  assert.strictEqual(boundOAuthProfile("openai").acceptedResources, OPENAI_REVIEW_OAUTH_RESOURCES);
  assert.equal(Object.isFrozen(CLAUDE_OAUTH_RESOURCES), true);
  assert.deepEqual(CLAUDE_OAUTH_RESOURCES, [CLAUDE_MCP_RESOURCE]);
  for (const resource of [CLAUDE_MCP_RESOURCE, CLAUDE_ORIGIN, ...OPENAI_REVIEW_OAUTH_RESOURCES, "https://mcp.frihet.io/mcp"]) {
    assert.equal(validateOAuthBoundary({ resource, scope: OPENAI_REVIEW_OAUTH_SCOPES, requireResource: true, requireScope: true }, CLAUDE_OAUTH_RESOURCES).ok, resource === CLAUDE_MCP_RESOURCE, resource);
  }
});

test("Claude admission retains legacy QA and accepts only exact versioned QA or customer policy", () => {
  const qaUids = ["synthetic-qa-user", "second-synthetic-qa-user"];
  const identity = { uid: "verified-customer", email: "customer@example.com", emailVerified: true };
  const env = { FRIHET_CLAUDE_QA_UIDS: JSON.stringify(qaUids) };
  assert.deepEqual(readClaudeAdmissionPolicy(env), { mode: "qa", qaUids });
  assert.equal(isClaudeIdentityAdmitted(env, identity), false);
  assert.equal(isClaudeIdentityAdmitted(env, { ...identity, uid: qaUids[0] }), true);
  for (const mode of ["qa", "customers"] as const) {
    env.FRIHET_CLAUDE_QA_UIDS = JSON.stringify({ version: 1, mode, qaUids });
    assert.deepEqual(readClaudeAdmissionPolicy(env), { mode, qaUids });
    assert.equal(isClaudeIdentityAdmitted(env, identity), mode === "customers");
    assert.equal(isClaudeQaUidAllowed(env, identity.uid), false, "customers never become QA members");
    assert.equal(isClaudeQaUidAllowed(env, qaUids[0]), true);
  }
  env.FRIHET_CLAUDE_QA_UIDS = JSON.stringify(qaUids);
  assert.equal(isClaudeIdentityAdmitted(env, identity), false, "legacy rollback pauses customers on the next decision");
});

test("Claude admission fails closed on malformed policies and unverified identities in either mode", () => {
  const qaUids = ["synthetic-qa-user"];
  const identity = { uid: qaUids[0], email: "qa@example.com", emailVerified: true };
  const valid = { version: 1, mode: "customers", qaUids };
  for (const policy of [
    { ...valid, extra: true }, { ...valid, version: "1" }, { ...valid, version: 2 },
    { ...valid, mode: "CUSTOMERS" }, { ...valid, mode: "*" }, { ...valid, mode: true },
    { ...valid, qaUids: [] }, { ...valid, qaUids: [qaUids[0], qaUids[0]] },
    { ...valid, qaUids: ["user/path"] }, { ...valid, qaUids: "*" },
    { mode: "customers", qaUids }, { version: 1, qaUids }, { version: 1, mode: "customers" },
  ]) {
    const env = { FRIHET_CLAUDE_QA_UIDS: JSON.stringify(policy) };
    assert.equal(readClaudeAdmissionPolicy(env), undefined, JSON.stringify(policy));
    assert.equal(isClaudeIdentityAdmitted(env, identity), false);
  }
  for (const mode of ["qa", "customers"]) {
    const env = { FRIHET_CLAUDE_QA_UIDS: JSON.stringify({ version: 1, mode, qaUids }) };
    for (const mutation of [
      { emailVerified: false }, { emailVerified: "true" }, { emailVerified: undefined },
      { email: undefined }, { email: null }, { email: " invalid@example.com" },
      { email: "invalid" }, { email: "a@b\n" }, { email: "a@b\0" }, { email: "a".repeat(321) },
      { uid: "." }, { uid: ".." }, { uid: "user/path" }, { uid: "user\0name" }, { uid: "u".repeat(129) },
    ]) assert.equal(isClaudeIdentityAdmitted(env, { ...identity, ...mutation }), false, JSON.stringify(mutation));
  }
});

test("Claude UserInfo rejects tokens with another issuer, audience, profile or identity", () => {
  const now = 2_000_000_000;
  const props = {
    userId: "synthetic-user", email: "synthetic@example.com", emailVerified: true,
    accessProfile: "claude", authMethod: "oauth", oauthIssuer: CLAUDE_ORIGIN,
    oauthResource: CLAUDE_ORIGIN, oauthAudience: CLAUDE_MCP_RESOURCE,
    oauthScope: FRIHET_CONNECTOR_SCOPE, oauthScopes: [...OPENAI_REVIEW_OAUTH_SCOPES],
  };
  const token = { userId: props.userId, expiresAt: now + 60, audience: CLAUDE_MCP_RESOURCE,
    scope: [...OPENAI_REVIEW_OAUTH_SCOPES], grant: { scope: [...OPENAI_REVIEW_OAUTH_SCOPES], props } };
  const binding = boundOAuthProfile("claude");
  assert.deepEqual(buildOpenAIUserInfo(token, now, binding), { sub: props.userId, email: props.email, email_verified: true });
  assert.equal(buildOpenAIUserInfo(token, now), undefined, "default remains OpenAI");
  for (const mutation of [{ accessProfile: "openai" }, { oauthIssuer: OPENAI_REVIEW_ORIGIN }, { oauthResource: OPENAI_REVIEW_ORIGIN }, { oauthAudience: CLAUDE_ORIGIN }, { oauthScopes: ["read"] }, { authMethod: "api-key" }, { emailVerified: false }, { userId: "other-user" }]) {
    assert.equal(buildOpenAIUserInfo({ ...token, grant: { ...token.grant, props: { ...props, ...mutation } } }, now, binding), undefined, JSON.stringify(mutation));
  }
  assert.equal(buildOpenAIUserInfo({ ...token, expiresAt: now }, now, binding), undefined);
  assert.equal(buildOpenAIUserInfo({ ...token, audience: CLAUDE_ORIGIN }, now, binding), undefined);
});

test("Claude consent denies e-invoicing permission and discloses VeriFactu submission", () => {
  const html = getLoginPage({ stateKey: "test-state", clientId: "test-client", firebaseProjectId: "test-project", accessProfile: "claude", clientName: "Claude test", redirectUri: "https://claude.ai/api/mcp/auth_callback" });
  for (const text of ["no e-invoicing permission", "30 days", "webhook", "fiscal", "https://claude-mcp.frihet.io/privacy"]) assert.ok(html.includes(text), text);
  // Sliding renewal: the old "expire within 30 days" promise is false.
  assert.match(html, /Access expires after\s+about 30 days without use, and no later than 365 days after you connect/u);
  assert.doesNotMatch(html, /expire\s+within 30 days/u);
  assert.doesNotMatch(html, /einvoice:write|entire e-invoicing family|submit e-invoices/u);
  assert.doesNotMatch(html, /complete e-invoicing API family|including exports, submission/u);
  assert.doesNotMatch(html, /fiscal sends[^.]*not available/iu);
  assert.match(html, /VeriFactu/u);
  assert.match(html, /approve each one/u);
  assert.doesNotMatch(html, /https:\/\/openai-mcp\.frihet\.io/u);
});
