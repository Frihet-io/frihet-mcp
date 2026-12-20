/**
 * Discovery-artifact truth for the legal URLs and the rate-limit claim (#145).
 *
 * Two independent defects were published by the two Workers that serve
 * discovery blobs:
 *
 *   1. `api.frihet.io/agents.json` advertised `https://www.frihet.io/legal/privacy`
 *      and `/legal/terms`. There has never been a `/legal/*` route on the
 *      website — those two URLs return 404. `/{lang}/legal` exists but is an
 *      LSSI-CE legal notice, a different document, not a hub. This survived
 *      because a bare `curl` gets a 403 from the WAF for every path on that
 *      host, so a default-User-Agent check reports nothing useful either way.
 *
 *   2. Both Workers published `rateLimit: { tier: "pro", requestsPerMinute: 600 }`.
 *      No rate limiter is implemented for mcp.frihet.io in any repo — the Worker
 *      only passes an upstream 429 through. And 600 is the BUSINESS tier of
 *      api.frihet.io (the backend repository's unkeyService PLAN_RATE_LIMITS; pro is 300), so
 *      the number promised a pro key twice what it actually gets. An agent paces
 *      its request budget against this blob, which makes an unsupported precise
 *      figure worse than no figure. Owner decision: publish nothing — do NOT
 *      substitute 100, 300 or any other value.
 *
 * Written as plain .mjs, not .ts, on purpose: CI pins Node 20, which has
 * neither `--experimental-strip-types` (Node 22.6+) nor glob arguments to
 * `--test`. A .ts gate here would only ever run on a developer laptop, and an
 * unenforced gate is exactly how a 404 stayed published. The Worker's own
 * `npm test` glob is widened to cover *.test.mjs in the same diff.
 *
 * Source-level assertions, not imports: `index.ts` pulls Cloudflare/OAuth/DO
 * modules that do not resolve under the node test runner, and `server-meta.ts`
 * imports the root package.json plus built `../../../src/*.js`, so neither can
 * be imported here. `agents-metadata.test.ts` established this same pattern for
 * this same blob.
 *
 * The canonical value is read OUT OF `server-meta.ts` rather than hardcoded in
 * this file, so the parity checks compare both Workers against one source. A
 * second hardcoded copy here would just be a third place to drift.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REMOTE_MCP_SRC = join(__dirname, "..");
const REPO_ROOT = join(REMOTE_MCP_SRC, "..", "..", "..");

const indexSrc = readFileSync(join(REMOTE_MCP_SRC, "index.ts"), "utf8");
const serverMetaSrc = readFileSync(join(REMOTE_MCP_SRC, "server-meta.ts"), "utf8");
const apiProxySrc = readFileSync(
  join(REPO_ROOT, "workers", "api-proxy", "worker.js"),
  "utf8",
);
const openAIReleases = JSON.parse(
  readFileSync(join(REPO_ROOT, "workers", "remote-mcp", "public-openai", "releases.json"), "utf8"),
);
const openAIReviewSnapshot = JSON.parse(
  readFileSync(
    join(REPO_ROOT, "src", "__tests__", "fixtures", "openai-review-descriptor.snapshot.json"),
    "utf8",
  ),
);

/** Read an exported string constant out of server-meta.ts source. */
function canonicalConstant(name) {
  const match = serverMetaSrc.match(
    new RegExp(`export const ${name}\\s*=\\s*"([^"]+)"`),
  );
  assert.ok(match, `server-meta.ts must export ${name} as a string literal`);
  return match[1];
}

const CANONICAL_PRIVACY = canonicalConstant("LEGAL_PRIVACY_URL");
const CANONICAL_TERMS = canonicalConstant("LEGAL_TERMS_URL");

// --------------------------------------------------------------------------
// 1. /legal/* can never return — those two URLs 404
// --------------------------------------------------------------------------

test("no discovery artifact publishes a /legal/privacy or /legal/terms URL", () => {
  for (const [label, src] of [
    ["remote-mcp/src/index.ts", indexSrc],
    ["api-proxy/worker.js", apiProxySrc],
    ["remote-mcp/src/server-meta.ts", serverMetaSrc],
  ]) {
    assert.ok(
      !/frihet\.io\/legal\/privacy/.test(src),
      `${label} must not publish https://www.frihet.io/legal/privacy (404)`,
    );
    assert.ok(
      !/frihet\.io\/legal\/terms/.test(src),
      `${label} must not publish https://www.frihet.io/legal/terms (404)`,
    );
  }
});

// --------------------------------------------------------------------------
// 2. /en/* cannot drift back onto these blobs
// --------------------------------------------------------------------------

test("no discovery artifact drifts back to the /en/ legal locale", () => {
  for (const [label, src] of [
    ["remote-mcp/src/index.ts", indexSrc],
    ["api-proxy/worker.js", apiProxySrc],
    ["remote-mcp/src/server-meta.ts", serverMetaSrc],
  ]) {
    assert.ok(
      !/frihet\.io\/en\/privacy/.test(src),
      `${label} must not publish the /en/ privacy locale (canonical is /es/)`,
    );
    assert.ok(
      !/frihet\.io\/en\/terms/.test(src),
      `${label} must not publish the /en/ terms locale (canonical is /es/)`,
    );
  }
});

// --------------------------------------------------------------------------
// 3. canonical /es/privacy + /es/terms
// --------------------------------------------------------------------------

test("server-meta publishes the canonical /es/ legal URLs", () => {
  assert.equal(CANONICAL_PRIVACY, "https://www.frihet.io/es/privacy");
  assert.equal(CANONICAL_TERMS, "https://www.frihet.io/es/terms");
});

test("default and OpenAI agents.json blobs publish the correct legal notices", () => {
  const legalBlocks = indexSrc.match(
    /legal:\s*\{\s*privacyPolicy:\s*([^,]+),\s*termsOfService:\s*([^,]+),?\s*\}/g,
  );
  assert.ok(legalBlocks, "index.ts must contain legal blocks");
  assert.equal(legalBlocks.length, 2, "expected exactly 2 legal blocks (default + OpenAI host)");
  assert.equal(
    legalBlocks.filter((block) => /privacyPolicy:\s*LEGAL_PRIVACY_URL/.test(block)).length,
    1,
  );
  assert.equal(
    legalBlocks.filter((block) => /privacyPolicy:\s*OPENAI_PRIVACY_URL/.test(block)).length,
    1,
  );
  for (const block of legalBlocks) assert.match(block, /termsOfService:\s*LEGAL_TERMS_URL/);
});

test("OpenAI agents.json uses the canonical runtime server version", () => {
  assert.match(
    indexSrc,
    /const AGENTS_JSON_OPENAI = JSON\.stringify\(\{[\s\S]*?version: MCP_SERVER_VERSION,/,
  );
  assert.doesNotMatch(indexSrc, /const AGENTS_JSON_OPENAI = JSON\.stringify\(\{[\s\S]*?version: "0\.1\.0",/);
});

test("OpenAI discovery copy fixes the exact 33-tool surface without meta-tools", () => {
  assert.match(
    indexSrc,
    /exactly \$\{OPENAI_ALLOWED_TOOL_COUNT\} reviewed business tools with complete descriptions/,
  );
  const openAIBlock = indexSrc.slice(indexSrc.indexOf("const OPENAI_HOST"));
  assert.doesNotMatch(openAIBlock, /plus \$\{GROUPED_META_TOOL_COUNT\} read-only discovery tools/);
});

test("both remote-mcp ai.txt License lines source the canonical terms constant", () => {
  const licenseLines = indexSrc.match(/^License: .*$/gm);
  assert.ok(licenseLines, "index.ts must contain ai.txt License lines");
  assert.equal(licenseLines.length, 2, "expected 2 License lines (default + OpenAI ai.txt)");
  for (const line of licenseLines) {
    assert.equal(line, "License: ${LEGAL_TERMS_URL}");
  }
});

// --------------------------------------------------------------------------
// 4. no rateLimit structural field
// --------------------------------------------------------------------------

test("no discovery blob declares a structural rateLimit field", () => {
  for (const [label, src] of [
    ["remote-mcp/src/index.ts", indexSrc],
    ["api-proxy/worker.js", apiProxySrc],
  ]) {
    // Matches `rateLimit: {` on either Worker, in block or inline form.
    assert.ok(
      !/(^|[\s,{])rateLimit\s*:/.test(src),
      `${label} must not declare a rateLimit field in a discovery blob`,
    );
  }
});

test("OpenAI llms.txt never advertises excluded quote updates or product deletion", () => {
  assert.match(
    indexSrc,
    /Quotes — read quotes, prepare numbered drafts, permanently delete only clean drafts with no delivery\/response\/attachment\/conversion evidence, refuse protected drafts, and cancel non-drafts \(no update or email delivery\)/,
  );
  assert.match(indexSrc, /Products — read, create, and update catalogue records \(no deletion\)/);
  assert.doesNotMatch(indexSrc, /Quotes —[^\n]*(?:list, create, update|update existing)/i);
  assert.doesNotMatch(indexSrc, /Products —[^\n]*(?:delete|catalogue management)/i);
});

test("OpenAI discovery never advertises the excluded legacy monthly summary", () => {
  const openAIBlock = indexSrc.slice(indexSrc.indexOf("const OPENAI_HOST"));
  assert.match(openAIBlock, /current business context/i);
  assert.doesNotMatch(openAIBlock, /financial summary|monthly summary:\s*revenue|business summaries/i);
});

test("OpenAI release metadata matches the frozen reviewed surface", () => {
  const expectedTotal = openAIReviewSnapshot.tools.length;
  const expectedBusiness = openAIReviewSnapshot.tools.length;

  assert.equal(openAIReleases.mcpToolCount, expectedTotal);
  assert.equal(openAIReleases.reviewedBusinessToolCount, expectedBusiness);
  assert.equal(openAIReleases.discoveryMetaToolCount, 0);
  for (const release of openAIReleases.releases) {
    assert.equal(release.mcpToolCount, expectedTotal);
  }
  assert.doesNotMatch(openAIReleases.notes, /monthly summar(?:y|ies)/i);
  assert.match(openAIReleases.notes, /current business context\/current-month totals/i);
});

// --------------------------------------------------------------------------
// 5. no 600 / pro rate figure in discovery prose either
// --------------------------------------------------------------------------

test("no discovery artifact carries the unenforced 600/pro rate claim", () => {
  for (const [label, src] of [
    ["remote-mcp/src/index.ts", indexSrc],
    ["api-proxy/worker.js", apiProxySrc],
  ]) {
    assert.ok(
      !/requestsPerMinute/i.test(src),
      `${label} must not carry a requestsPerMinute figure`,
    );
    // The field could come back under another name, or as prose in llms.txt /
    // ai.txt / a tool description. Catch a rate figure written out in words.
    assert.doesNotMatch(
      src,
      /\d+\s*(?:req|requests?|calls?)\s*(?:\/|\s+per\s+)\s*(?:min|minute|sec|second|hour)/i,
      `${label} must not state a rate limit in prose`,
    );
    // `tier: "pro"` was the second half of the false claim.
    assert.doesNotMatch(
      src,
      /tier\s*:\s*["']pro["']/i,
      `${label} must not advertise a "pro" rate tier`,
    );
  }
});

// --------------------------------------------------------------------------
// 6. api-proxy + remote-mcp parity, keyed to the single canonical source
// --------------------------------------------------------------------------

test("api-proxy publishes exactly the canonical legal URLs from server-meta", () => {
  // api-proxy is a standalone Worker with no bundler, so it cannot import the
  // constants. This is the mechanism that keeps its literals honest.
  assert.ok(
    apiProxySrc.includes(`privacyPolicy: "${CANONICAL_PRIVACY}"`),
    `api-proxy must publish privacyPolicy ${CANONICAL_PRIVACY}`,
  );
  assert.ok(
    apiProxySrc.includes(`termsOfService: "${CANONICAL_TERMS}"`),
    `api-proxy must publish termsOfService ${CANONICAL_TERMS}`,
  );
});

test("api-proxy ai.txt License uses the canonical terms URL", () => {
  const licenseLines = apiProxySrc.match(/^License: .*$/gm);
  assert.ok(licenseLines, "api-proxy must contain an ai.txt License line");
  for (const line of licenseLines) {
    assert.equal(line, `License: ${CANONICAL_TERMS}`);
  }
});

test("both Workers agree on the legal locale — no split fleet", () => {
  // The defect that produced #145 was three hosts disagreeing. Assert the
  // agreement directly rather than only asserting each side separately.
  const locale = (url) => url.match(/frihet\.io\/([a-z-]+)\//)?.[1];
  const proxyPrivacy = apiProxySrc.match(/privacyPolicy:\s*"([^"]+)"/)?.[1];
  const proxyTerms = apiProxySrc.match(/termsOfService:\s*"([^"]+)"/)?.[1];
  assert.ok(proxyPrivacy && proxyTerms, "api-proxy must publish both legal URLs");
  assert.equal(locale(proxyPrivacy), locale(CANONICAL_PRIVACY));
  assert.equal(locale(proxyTerms), locale(CANONICAL_TERMS));
  assert.equal(locale(CANONICAL_PRIVACY), "es");
});

// --------------------------------------------------------------------------
// 7. OpenAI root and crawler metadata must never reveal the full server
// --------------------------------------------------------------------------

test("OpenAI mode serves its scoped MCP descriptor at the root before OAuth fallback", () => {
  const rootRoute = indexSrc.match(
    /if \(pathname === "\/" && openai\) \{[\s\S]*?\n\s*\}/,
  )?.[0];
  assert.ok(rootRoute, "index.ts must intercept GET / in OpenAI mode");
  assert.match(rootRoute, /new Response\(WELL_KNOWN_MCP_OPENAI/);
  assert.doesNotMatch(rootRoute, /WELL_KNOWN_MCP\b/);

  const routeIndex = indexSrc.indexOf('if (pathname === "/" && openai)');
  const fallbackIndex = indexSrc.indexOf("await selectedProvider.fetch(providerRequest, env, ctx)");
  assert.ok(routeIndex >= 0 && fallbackIndex > routeIndex, "scoped root route must run before OAuthProvider fallback");
});

test("OpenAI robots explicitly allows the three official OpenAI crawlers", () => {
  const block = indexSrc.match(/const ROBOTS_TXT_OPENAI = `[\s\S]*?`;/)?.[0];
  assert.ok(block, "index.ts must define a dedicated OpenAI robots policy");
  for (const agent of ["OAI-SearchBot", "GPTBot", "ChatGPT-User"]) {
    assert.match(block, new RegExp(`User-agent: ${agent}\\nAllow: /`));
  }
  assert.match(block, /Sitemap: \$\{OPENAI_HOST\}\/sitemap\.xml/);
  assert.match(indexSrc, /new Response\(openai \? ROBOTS_TXT_OPENAI : ROBOTS_TXT/);
});

test("OpenAI discovery points to dedicated scoped support and privacy pages", () => {
  assert.match(indexSrc, /const OPENAI_SUPPORT_URL = `\$\{OPENAI_HOST\}\/support`/);
  assert.match(indexSrc, /const OPENAI_PRIVACY_URL = `\$\{OPENAI_HOST\}\/privacy`/);
  const descriptor = indexSrc.match(/const OPENAI_MCP_DESCRIPTOR = \{[\s\S]*?\n\};/)?.[0];
  assert.ok(descriptor);
  assert.match(descriptor, /docs:\s*OPENAI_SUPPORT_URL/);
  assert.match(descriptor, /privacy:\s*OPENAI_PRIVACY_URL/);
  assert.doesNotMatch(descriptor, /openapi/i);

  assert.match(indexSrc, /openai\s*&& \(url\.pathname === "\/support" \|\| url\.pathname === "\/privacy"\)\s*&& \(request\.method === "GET" \|\| request\.method === "HEAD"\)/);
  assert.match(indexSrc, /VICTOR BERTHELIUS PATO/);
  assert.match(indexSrc, /advances the workspace numbering counter/);
  assert.match(indexSrc, /vendor is created in a separate backend step and may remain even if the later expense write fails/);
  assert.doesNotMatch(
    indexSrc.match(/const OPENAI_SUPPORT_HTML = `[\s\S]*?`;/)?.[0] ?? "",
    /157 tools|raw invoice PDFs|webhook administration is available/i,
  );
});

test("reviewed support, privacy and crawler copy names every client and its data recipient", () => {
  // The same reviewed host serves the ChatGPT/Codex plugin and the Claude
  // connector, so its legal pages must not name only one assistant provider.
  const support = indexSrc.match(/const OPENAI_SUPPORT_HTML = `[\s\S]*?`;/)?.[0] ?? "";
  const recipients = indexSrc.match(/const OPENAI_PRIVACY_RECIPIENTS_HTML = `[\s\S]*?`;/)?.[0] ?? "";
  const privacy = indexSrc.match(/const OPENAI_PRIVACY_HTML = `[\s\S]*?`;/)?.[0] ?? "";
  const llms = indexSrc.match(/const LLMS_TXT_OPENAI = `[\s\S]*?`;/)?.[0] ?? "";
  for (const [label, block] of [["support", support], ["recipients", recipients], ["privacy", privacy], ["llms", llms]]) {
    assert.ok(block, `${label} block must exist`);
    assert.doesNotMatch(block, /ChatGPT connector|expose to ChatGPT|OpenAI\/ChatGPT connector/, label);
  }
  assert.match(support, /ChatGPT, Codex and Claude connect to when a user adds the Frihet connector/);
  assert.doesNotMatch(support, /connector for Claude|plugin for ChatGPT/);
  assert.match(support, /https:\/\/openai-mcp\.frihet\.io\/mcp/);
  assert.match(recipients, /for example, OpenAI for ChatGPT and Codex, or Anthropic for Claude/);
  assert.doesNotMatch(recipients, /OpenAI, which receives/);
  assert.match(privacy, /\(for example, OpenAI for ChatGPT and Codex, or Anthropic for Claude\)/);
  assert.match(privacy, /OpenAI and Anthropic each process/);
  assert.doesNotMatch(privacy, /connector for Claude|plugin for ChatGPT/);
  assert.doesNotMatch(privacy, /sent to OpenAI|sends OpenAI/);
  assert.match(llms, /used by ChatGPT, Codex, and Claude/);
});

test("OpenAI public surfaces bind the Frihet trade name to the exact verified owner", () => {
  const openAIBlock = indexSrc.slice(
    indexSrc.indexOf('const OPENAI_HOST = "https://openai-mcp.frihet.io"'),
    indexSrc.indexOf("// Frihet favicon"),
  );
  assert.match(openAIBlock, /const OPENAI_VERIFIED_OWNER_NAME = "VICTOR BERTHELIUS PATO"/);
  assert.match(openAIBlock, /trade name owned and operated in Spain by <strong>\$\{OPENAI_VERIFIED_OWNER_NAME\}<\/strong>/);
  assert.match(openAIBlock, /The controller is \$\{OPENAI_VERIFIED_OWNER_NAME\}, who owns and operates the trade name Frihet in Spain/);
  assert.match(openAIBlock, /publisher: \{ name: "Frihet", legalName: OPENAI_VERIFIED_OWNER_NAME, country: "ES" \}/);
  assert.match(openAIBlock, /legal_name: OPENAI_VERIFIED_OWNER_NAME/);
  assert.match(openAIBlock, /"legalName": OPENAI_VERIFIED_OWNER_NAME/);
  assert.match(openAIBlock, /mailto:ayuda@frihet\.io/);
  assert.match(openAIBlock, /https:\/\/www\.frihet\.io/);
  assert.doesNotMatch(openAIBlock, /support@frihet\.io|https:\/\/frihet\.io(?:["'`/])/);
  assert.doesNotMatch(openAIBlock, /Viktor Berthelius Pato/);
});

// --------------------------------------------------------------------------
// VeriFactu / AEAT: no discovery artifact may claim certification or approval
// --------------------------------------------------------------------------

test("no discovery artifact claims VeriFactu/AEAT certification or approval", () => {
  const claim = /certified|certificad[oa]s?|homologad[oa]s?|homologated/i;
  const scope = /verifactu|aeat/i;
  for (const [label, src] of [
    ["remote-mcp/src/index.ts", indexSrc],
    ["api-proxy/worker.js", apiProxySrc],
    ["remote-mcp/src/server-meta.ts", serverMetaSrc],
  ]) {
    src.split("\n").forEach((line, i) => {
      assert.ok(
        !(claim.test(line) && scope.test(line)),
        `${label}:${i + 1} pairs a certification/approval word with VeriFactu/AEAT: ${line.trim()}`,
      );
    });
  }
});
