import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { boundOAuthProfile, resolveWorkerAccessProfile } from "../oauth-profile.ts";
import { claudePublicSurface } from "../claude-public-surface.ts";
import { isOAuthSlidingRenewalEnabled, logOAuthSlidingRenewalModeOnce, mayHoldSlidingGrants } from "../oauth-sliding-renewal.ts";
import { resolveToolMode } from "../../../../src/tool-exposure.ts";

// index.ts cannot be imported here — it pulls Cloudflare/OAuth/DO bindings the
// node test runner can't resolve (see discovery-legal-truth.test.mjs for the
// same constraint), so this walks the real AST instead of a copied
// implementation.
function parse(fileName, source) {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function findAll(node, predicate, out = []) {
  if (predicate(node)) out.push(node);
  // forEachChild stops visiting siblings as soon as the callback returns a
  // truthy value — the recursive call must not let its return value (the
  // shared, always-truthy array) leak out, or only the first child at each
  // level ever gets visited.
  ts.forEachChild(node, (child) => { findAll(child, predicate, out); });
  return out;
}

const indexSource = parse("index.ts", readFileSync(new URL("../index.ts", import.meta.url), "utf8"));

test("Claude support describes enabled account access without claiming a QA-only or completed launch", async () => {
  const response = claudePublicSurface(new Request("https://claude-mcp.frihet.io/support"), {}, true);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Connect with a verified Frihet account/u);
  assert.match(html, /Access depends on whether the connector is enabled for your account/u);
  assert.match(html, /does not grant access or establish Directory availability/u);
  assert.doesNotMatch(html, /Pilot admission remains restricted|customer access is separately enabled/u);
});

/** Every enclosing node, innermost first. Requires the source to have been
 * parsed with setParentNodes = true (see `parse` above). */
function ancestorsOf(node) {
  const out = [];
  for (let current = node.parent; current; current = current.parent) out.push(current);
  return out;
}

// Exercise the production Worker wrapper with the same AST/VM approach used
// below. The OAuth provider is never reached by these public-route requests.
const workerExport = indexSource.statements.find((node) => ts.isExportAssignment(node));
const workerExpression = workerExport && ts.isSatisfiesExpression(workerExport.expression)
  ? workerExport.expression.expression : workerExport?.expression;
assert.ok(workerExpression && ts.isObjectLiteralExpression(workerExpression));
const securityConstant = findAll(indexSource, (node) => ts.isVariableDeclaration(node)
  && node.name.getText(indexSource) === "BASE_SECURITY_HEADERS")[0];
const securityFunctions = indexSource.statements.filter((node) => ts.isFunctionDeclaration(node)
  && ["getSecurityHeaders", "withSecurityHeaders"].includes(node.name?.text));
assert.ok(securityConstant?.initializer);
assert.equal(securityFunctions.length, 2);
const publicWorkerSource = ts.transpileModule(`
  const BASE_SECURITY_HEADERS = ${securityConstant.initializer.getText(indexSource)};
  ${securityFunctions.map((node) => node.getText(indexSource)).join("\n")}
  (${workerExpression.getText(indexSource)})
`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;

const fullReferenceConstant = findAll(indexSource, (node) => ts.isVariableDeclaration(node)
  && node.name.getText(indexSource) === "LLMS_FULL_TXT")[0];
assert.ok(fullReferenceConstant?.initializer);
const fullReference = vm.runInNewContext(fullReferenceConstant.initializer.getText(indexSource), {
  MCP_SERVER_VERSION: "test-version",
  FULL_TOOL_COUNT: 999,
  LEGAL_PRIVACY_URL: "https://www.frihet.io/es/privacy",
  LEGAL_TERMS_URL: "https://www.frihet.io/es/terms",
}, { timeout: 1000 });

function publicWorkerRequest(pathname, method, mode = "true", origin = "https://openai-mcp.frihet.io", claudeMode) {
  const worker = vm.runInNewContext(publicWorkerSource, {
    URL, Request, Response, Headers,
    OPENAI_REVIEW_ORIGIN: "https://openai-mcp.frihet.io",
    OPENAI_REVIEW_MCP_RESOURCE_METADATA_PATH: "/.well-known/oauth-protected-resource/mcp",
    OPENAI_CSP: "default-src 'none'",
    OPENAI_SUPPORT_HTML: "<main>reviewed support fixture</main>",
    OPENAI_PRIVACY_HTML: "<main>reviewed privacy fixture</main>",
    OPENAI_PRIVACY_HTML_SLIDING: "<main>reviewed privacy sliding fixture</main>",
    isOAuthSlidingRenewalEnabled, mayHoldSlidingGrants, logOAuthSlidingRenewalModeOnce,
    LLMS_FULL_TXT: fullReference,
    isMcpRouteConfusion: () => false,
    isOpenApiLookalikePath: () => false,
    resolveWorkerAccessProfile, boundOAuthProfile, claudePublicSurface, resolveToolMode,
  }, { timeout: 1000 });
  return worker.fetch(new Request(`${origin}${pathname}`, { method }), {
    FRIHET_OPENAI_MODE: mode, FRIHET_CLAUDE_MODE: claudeMode, FRIHET_TOOL_MODE: "grouped",
  }, {});
}

test("full-host long reference serves the current MCP identity and scoped capability guidance", async () => {
  const response = await publicWorkerRequest("/llms-full.txt", "GET", "false", "https://mcp.frihet.io");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=3600, stale-while-revalidate=86400");
  const text = await response.text();
  assert.match(text, /^# Frihet MCP — Full Surface Reference/u);
  assert.match(text, /Package version: test-version/u);
  assert.match(text, /Canonical catalogue: 999 business operations/u);
  assert.match(text, /https:\/\/mcp\.frihet\.io\/mcp/u);
  assert.match(text, /_meta\["io\.frihet\/capability"\]/u);
  assert.match(text, /Catalogue membership\s+alone does not prove/u);
  assert.match(text, /https:\/\/api\.frihet\.io\/openapi\.json/u);
  assert.doesNotMatch(text, /VeriFactu certified|all operations are draft-only/iu);
});

test("long reference never exposes the full catalogue on either reviewed host", async () => {
  for (const [origin, openai, claude] of [
    ["https://openai-mcp.frihet.io", "true", undefined],
    ["https://claude-mcp.frihet.io", "false", "true"],
  ]) {
    const response = await publicWorkerRequest("/llms-full.txt", "GET", openai, origin, claude);
    assert.equal(response.status, 404, origin);
    assert.doesNotMatch(await response.text(), /Canonical catalogue|api\.frihet\.io|test-version/u);
  }
});

for (const page of ["privacy", "support"]) {
  test(`reviewed /${page} HEAD preserves GET HTML metadata with no response body`, async () => {
    const get = await publicWorkerRequest(`/${page}`, "GET");
    const head = await publicWorkerRequest(`/${page}`, "HEAD");
    assert.equal(get.status, 200);
    assert.equal(await get.text(), `<main>reviewed ${page} fixture</main>`);
    assert.equal(get.headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.equal(get.headers.get("Content-Language"), "en");
    assert.equal(get.headers.get("Cache-Control"), "public, max-age=3600, stale-while-revalidate=86400");
    assert.equal(head.status, get.status);
    assert.deepEqual([...head.headers], [...get.headers]);
    assert.equal(head.body, null);
    assert.equal(await head.text(), "");
  });
}

test("legal-page HEAD parity does not widen the profile, origin or generic HEAD routes", async () => {
  for (const pathname of ["/privacy", "/support"]) {
    const full = await publicWorkerRequest(pathname, "HEAD", "false", "https://mcp.frihet.io");
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("Content-Type"), "application/json");
    const otherOrigin = await publicWorkerRequest(pathname, "HEAD", "true", "https://mcp.frihet.io");
    assert.equal(otherOrigin.status, 421);
    const unconfigured = await publicWorkerRequest(pathname, "HEAD", null);
    assert.equal(unconfigured.status, 503);
  }
  const mcp = await publicWorkerRequest("/mcp", "HEAD");
  assert.equal(mcp.status, 200);
  assert.equal(mcp.headers.get("Content-Type"), "application/json");
  assert.equal(mcp.body, null);
});

test("the reviewed host's GET / is intercepted before OAuthProvider and serves the same descriptor as /.well-known/mcp", () => {
  const rootIntercepts = findAll(indexSource, (node) =>
    ts.isIfStatement(node) && node.expression.getText(indexSource) === 'pathname === "/" && openai');
  assert.equal(rootIntercepts.length, 1, 'index.ts must have exactly one "GET / for the reviewed host" branch');
  const [rootIntercept] = rootIntercepts;
  assert.match(
    rootIntercept.thenStatement.getText(indexSource),
    /new Response\(WELL_KNOWN_MCP_OPENAI/,
    "the reviewed root must serve the same constant as /.well-known/mcp and /mcp.json, not a hand-copied shape",
  );

  // The condition text alone survives a mutant that changes the enclosing
  // "request.method === \"GET\"" guard to another method — the pathname/openai
  // check would still be found, but a real GET request would never reach it.
  const methodGuard = ancestorsOf(rootIntercept).find((node) =>
    ts.isIfStatement(node) && node.expression.getText(indexSource) === 'request.method === "GET"');
  assert.ok(
    methodGuard,
    'the reviewed-root interception must be nested inside a request.method === "GET" guard, or GET requests never reach it',
  );

  const providerDispatches = findAll(indexSource, (node) =>
    ts.isCallExpression(node) && node.expression.getText(indexSource) === "selectedProvider.fetch");
  assert.equal(providerDispatches.length, 1, "index.ts must dispatch exactly once to the selected OAuthProvider");
  assert.ok(
    rootIntercept.getStart() < providerDispatches[0].getStart(),
    "the reviewed-root interception must run before the request reaches OAuthProvider — otherwise it is unreachable dead code",
  );
});

test("OPENAI_MCP_DESCRIPTOR has the shape the public preflight checker actually validates", () => {
  const descriptorDecls = findAll(indexSource, (node) =>
    ts.isVariableDeclaration(node)
    && node.name.getText(indexSource) === "OPENAI_MCP_DESCRIPTOR"
    && node.initializer
    && ts.isObjectLiteralExpression(node.initializer));
  assert.equal(descriptorDecls.length, 1, "index.ts must declare OPENAI_MCP_DESCRIPTOR as an object literal");
  const keys = descriptorDecls[0].initializer.properties.map((property) => property.name.getText(indexSource));

  for (const key of [
    "endpoint", "tools_count", "reviewed_business_tools_count", "discovery_meta_tools_count",
    "resources_count", "prompts_count", "docs", "privacy", "auth",
  ]) assert.ok(keys.includes(key), `OPENAI_MCP_DESCRIPTOR must declare "${key}"`);

  // The historical full-root shape (auth-handler.ts, before this fix) used a
  // different vocabulary for the same concepts. A regression back to that
  // vocabulary here is exactly what made the public preflight checker
  // permanently fail against a correct deploy.
  for (const key of ["tools", "reviewedBusinessOperations", "discoveryNames", "resources", "prompts", "mcp"]) {
    assert.ok(!keys.includes(key), `OPENAI_MCP_DESCRIPTOR must not carry the historical full-root key "${key}"`);
  }
});

// --------------------------------------------------------------------------
// auth-handler.ts's GET / is reached via OAuthProvider's default handler only
// when a request was never intercepted above. In production that means only
// the full host, but this handler does not merely assume that — it refuses
// explicitly on the reviewed profile, so a routing mistake upstream (e.g. a
// future shortcut that forwards a reviewed-host request here) fails closed
// instead of leaking the full catalogue.
// --------------------------------------------------------------------------
const authHandlerSource = parse("auth-handler.ts", readFileSync(new URL("../auth-handler.ts", import.meta.url), "utf8"));
const rootHandlers = [];
for (const statement of authHandlerSource.statements) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
  const call = statement.expression;
  if (call.expression.getText(authHandlerSource) === "app.get"
    && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "/") {
    rootHandlers.push(call.arguments[1].getText(authHandlerSource));
  }
}
assert.equal(rootHandlers.length, 1, "exactly one production GET / handler must be tested");
const [rootHandlerSource] = rootHandlers;

function evalRootHandler(openaiMode) {
  return vm.runInNewContext(`(${rootHandlerSource})(c)`, {
    c: {
      env: { FRIHET_OPENAI_MODE: openaiMode },
      json: (value, status = 200) => ({ body: value, status }),
    },
    resolveWorkerAccessProfile,
    MCP_SERVER_VERSION: "test-version",
    FULL_MCP_ORIGIN: "https://mcp.frihet.io",
    FULL_REMOTE_TOOL_COUNT: 166,
    FULL_TOOL_COUNT: 158,
    FISCAL_ALIAS_TOOL_COUNT: 5,
    GROUPED_META_TOOL_COUNT: 3,
    FULL_REMOTE_RESOURCE_COUNT: 7,
    FULL_REMOTE_PROMPT_COUNT: 10,
  }, { timeout: 1000 });
}

test("the full host's GET / advertises the full catalogue, never reviewed-host metadata", () => {
  const { body, status } = evalRootHandler("false");
  const root = JSON.parse(JSON.stringify(body));

  assert.equal(status, 200);
  assert.equal(root.mcp, "https://mcp.frihet.io/mcp");
  assert.equal(root.docs, "https://docs.frihet.io/desarrolladores/mcp-server");
  assert.equal(root.openapi, "https://api.frihet.io/openapi.yaml");
  assert.equal(root.tools, 166);
  assert.equal(root.catalogueOperations, 158);
  assert.equal(root.aliasNames, 5);
  assert.equal(root.discoveryNames, 3);
  assert.equal(root.resources, 7);
  assert.equal(root.prompts, 10);
  assert.equal(Object.hasOwn(root, "privacy"), false, "the full host must not claim reviewed-host privacy metadata");
  assert.equal(Object.hasOwn(root, "reviewedBusinessOperations"), false, "the full host must not claim reviewed-host tool counts");
});

test("the reviewed profile is refused, not answered with the full descriptor", () => {
  const { body, status } = evalRootHandler("true");
  assert.equal(status, 404, "a reviewed-host request that reaches this handler must fail closed");
  const text = JSON.stringify(body ?? {});
  assert.equal(text.includes("mcp.frihet.io"), false, "must never leak the full host's endpoint");
  assert.equal(text.includes("openapi"), false, "must never leak the full REST/OpenAPI surface");
  assert.equal(Object.hasOwn(body ?? {}, "tools"), false);
});

test("Claude public routes use their own descriptor and fail closed before provider fallback", async () => {
  const request = (path, method = "GET", origin = "https://claude-mcp.frihet.io") =>
    publicWorkerRequest(path, method, "false", origin, "true");
  const root = await request("/");
  const descriptor = await root.json();
  assert.equal(root.status, 200);
  assert.equal(descriptor.mcp, "https://claude-mcp.frihet.io/mcp");
  assert.equal(descriptor.tools, 132);
  assert.equal(descriptor.catalogueOperations, 125);
  assert.equal(descriptor.aliasNames, 4);
  assert.equal(descriptor.resources, 1);
  assert.equal(descriptor.prompts, 2);
  for (const path of ["/mcp.json", "/.well-known/mcp"]) {
    assert.deepEqual(await (await request(path)).json(), descriptor);
  }
  for (const path of ["/privacy", "/support", "/llms.txt", "/robots.txt", "/sitemap.xml", "/health"]) {
    const get = await request(path);
    const head = await request(path, "HEAD");
    assert.equal(get.status, 200, path);
    assert.equal(head.status, 200, path);
    assert.deepEqual([...head.headers], [...get.headers], path);
    assert.equal(head.body, null, path);
    assert.equal((await request(path, "OPTIONS")).status, 204, path);
    assert.equal((await request(path, "POST")).status, 405, path);
  }
  assert.match(await (await request("/privacy")).text(), /Anthropic receives the MCP tool inputs and results/u);
  for (const path of ["/openapi.json", "/agents.json", "/llms-full.txt", "/releases.json", "/favicon.ico", "/privacy/other", "/api/v1/invoices"]) {
    for (const method of ["GET", "HEAD", "OPTIONS", "POST"]) {
      assert.equal((await request(path, method)).status, 404, `${method} ${path}`);
    }
  }
  for (const origin of ["https://mcp.frihet.io", "https://openai-mcp.frihet.io"]) {
    assert.equal((await request("/", "GET", origin)).status, 421);
  }
  assert.equal((await publicWorkerRequest("/", "GET", "true", "https://claude-mcp.frihet.io", "true")).status, 503);
});
