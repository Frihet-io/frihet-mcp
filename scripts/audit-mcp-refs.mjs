#!/usr/bin/env node
// Audit cross-repo refs to @frihet/mcp-server tool count + version.
// Self source: repository. Sister source: integrity-verified npm tarball.
// Run from anywhere; flags any sister-repo file with stale numbers.
//
// Usage:
//   node scripts/audit-mcp-refs.mjs                # check (exit 1 if stale)
//   node scripts/audit-mcp-refs.mjs --fix          # auto-replace stale numbers
//   node scripts/audit-mcp-refs.mjs --json         # machine-readable
//   node scripts/audit-mcp-refs.mjs --repo <name>  # limit to one repo
//   node scripts/audit-mcp-refs.mjs --allow-dirty  # bypass worktree-clean guard
//   node scripts/audit-mcp-refs.mjs --root <repo>=<path>   # relocate a target
//
// --root is test/CI infrastructure: it changes WHERE a target repo is read
// from, nothing else. The worktree-clean guard applies to the overridden path,
// so it cannot be used to dodge a dirty repo, and every override is printed in
// the report.
//
// Exit codes:
//   0 = clean (or --fix succeeded)
//   1 = stale refs found
//   2 = invalid --repo or --root argument
//   3 = sister repo dirty (use --allow-dirty to override)
//   4 = INCONCLUSIVE — the published artifact could not be established
//
// Source of truth is dual, and deliberately so:
//   frihet-mcp itself → package.json + registerTool at HEAD (what is being
//     prepared; its own README/CHANGELOG/release metadata must match it).
//   sister repos      → the package metadata and integrity-verified npm tarball.
// No source code or lifecycle script from the package is executed. Missing or
// unverifiable bytes mean INCONCLUSIVE (exit 4), and --fix writes nothing.
// FRIHET_MCP_PUBLISHED_VERSION requests a specific npm version, not an offline
// override or proof that this version is currently latest. It is always printed.
//
// Limitations:
//   - grep-based, not AST. False positives possible — extend SAFE_PATTERNS
//     or add "// mcp-refs:ok" annotation to skip a line.
//   - Sister repos must be cloned at ~/Documents/<repo-name>.
//
// Watch lists accept glob patterns (`*`, `**/`) as well as literal paths; a
// pattern that matches no file is reported as a warning, never treated as
// clean. Detector coverage is pinned by
// scripts/__tests__/audit-mcp-refs-detector.test.mjs.
//
// Whitelist: lines matching SAFE_PATTERNS skip the tool-count check.
// Inline: append "// mcp-refs:ok" or "# mcp-refs:ok" to ignore one line.

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { execSync, execFileSync } from 'node:child_process';
import { resolve, join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SELF = resolve(__dirname, '..');
const HOME = homedir();
const ARGS = process.argv.slice(2);
const FIX = ARGS.includes('--fix');
const JSON_OUT = ARGS.includes('--json');
const REPO_FILTER = ARGS.includes('--repo') ? ARGS[ARGS.indexOf('--repo') + 1] : null;
const ALLOW_DIRTY = ARGS.includes('--allow-dirty');

// === SOURCE OF TRUTH ===
const pkg = JSON.parse(readFileSync(join(SELF, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const publicCapabilityContract = JSON.parse(
  readFileSync(
    join(SELF, 'src/__tests__/fixtures/public-capability-contract.json'),
    'utf8',
  ),
);
const REMOTE_GROUPED_TOOL_COUNT =
  publicCapabilityContract.surfaces.remoteGrouped.tools.length;
const REMOTE_GROUPED_RESOURCE_COUNT =
  publicCapabilityContract.surfaces.remoteGrouped.resources.length;

// Real tool count = registerTool calls in src/tools/*.ts minus meta-tools in register-all.ts
const toolDir = join(SELF, 'src/tools');
let total = 0;
let metaCount = 0;
for (const f of readdirSync(toolDir)) {
  if (!f.endsWith('.ts')) continue;
  const txt = readFileSync(join(toolDir, f), 'utf8');
  const matches = (txt.match(/registerTool/g) || []).length;
  if (f === 'register-all.ts') metaCount = matches;
  else total += matches;
}
const TOOL_COUNT = total;

// === PUBLISHED SOURCE OF TRUTH (sister repos only) ===
// A version tag is not evidence of npm bytes: 1.17.0 has no npm gitHead.
// Read the downloaded dist JavaScript as syntax, without importing or running it.
const PACKAGE_NAME = pkg.name;
const PUBLISHED_VERSION_ENV = 'FRIHET_MCP_PUBLISHED_VERSION';
const PLAIN_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_TARBALL_BYTES = 8 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 48 * 1024 * 1024;

async function boundedFetch(url, maxBytes, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`npm registry answered HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('npm response exceeds the bounded size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Minimal, fail-closed reader for npm's regular-file ustar archives. Nothing is
// extracted to disk. Links, PAX extensions, duplicate paths and traversal fail
// closed rather than being interpreted differently from a package installer.
export function readNpmTarball(tarball, integrity) {
  if (tarball.length > MAX_TARBALL_BYTES) throw new Error('npm tarball exceeds size limit');
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity ?? '')) {
    throw new Error('npm metadata must provide one sha512 integrity digest');
  }
  if (`sha512-${createHash('sha512').update(tarball).digest('base64')}` !== integrity) {
    throw new Error('npm tarball integrity mismatch');
  }
  const data = gunzipSync(tarball, { maxOutputLength: MAX_UNPACKED_BYTES });
  const files = new Map();
  let offset = 0;
  const field = (block, start, length) => block.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (data.length < offset + 1024 || !data.subarray(offset).every((byte) => byte === 0)) {
        throw new Error('npm tarball has an invalid terminator');
      }
      return files;
    }
    const octal = (start, length) => {
      const raw = field(header, start, length).trim();
      if (!/^[0-7]+$/.test(raw)) throw new Error('npm tarball contains an invalid octal field');
      return Number.parseInt(raw, 8);
    };
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (checksum !== octal(148, 8)) throw new Error('npm tarball header checksum mismatch');
    if (field(header, 257, 6) !== 'ustar' || field(header, 263, 2) !== '00') throw new Error('npm tarball is not supported ustar');
    const prefix = field(header, 345, 155);
    const name = `${prefix ? `${prefix}/` : ''}${field(header, 0, 100)}`;
    const size = octal(124, 12);
    if (!name.startsWith('package/') || name.includes('\\') || name.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('npm tarball contains an unsafe path');
    }
    if (![0, 48].includes(header[156]) || files.has(name)) throw new Error('npm tarball contains an unsupported or duplicate entry');
    offset += 512;
    if (size > data.length - offset) throw new Error('npm tarball is truncated');
    files.set(name, data.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  throw new Error('npm tarball has no complete terminator');
}

export function inspectPublishedArtifact(metadata, tarball, requestedVersion) {
  if (metadata?.name !== PACKAGE_NAME || !PLAIN_SEMVER.test(metadata?.version ?? '')) throw new Error('npm package identity is invalid');
  if (requestedVersion && metadata.version !== requestedVersion) throw new Error('npm returned a different version');
  const files = readNpmTarball(tarball, metadata.dist?.integrity);
  const artifactPackage = JSON.parse(files.get('package/package.json')?.toString('utf8') ?? 'null');
  if (artifactPackage?.name !== metadata.name || artifactPackage.version !== metadata.version) throw new Error('npm tarball package identity differs from metadata');
  const names = new Set();
  // Existing adapters intercept registration, but do not add canonical calls.
  // Only their known bind/assignment/type-check shapes are supported. Moving a
  // registration outside the canonical modules must stop this audit, not lower
  // the count and rewrite public claims with a partial catalogue.
  const adapterFiles = new Set([
    'package/dist/tools/register-all.js', 'package/dist/capability-truth.js',
    'package/dist/openai-profile.js', 'package/dist/claude-profile.js',
    'package/dist/google-profile.js', 'package/dist/muse-profile.js',
    'package/dist/server-composition.js', 'package/dist/tool-exposure.js',
  ]);
  const optInRegistrationFiles = new Map([
    ['package/dist/mpp-sandbox.js', new Set(['mpp_sandbox_verify_read'])],
    ['package/dist/invoice-payment-link.js', new Set(['get_invoice_payment_link'])],
    ['package/dist/mcp-apps/register.js', new Set([
      'review_invoices',
      'review_reconciliation',
      'review_expenses',
      'review_today',
      'review_monthly_billing',
    ])],
    ['package/dist/openai-103/openai-expansion-103.js', new Set([
      'get_daily_operational_brief', 'get_business_period_summary',
      'search_clients', 'search_vendors',
    ])],
    ['package/dist/openai-105/openai-expansion-105.js', new Set([
      'prepare_monthly_billing_plan', 'update_draft_invoice',
      'convert_quote_to_draft_invoice', 'clone_invoice_to_draft',
      'execute_monthly_billing_batch', 'prepare_receivables_collection_review',
      'prepare_expense_document_inbox', 'search_workspace_context',
    ])],
  ]);
  // 3.0.0 added dist/effect-policy.js, which wraps registration through a local
  // alias of the server: `const target = server; const registerTool =
  // target.registerTool.bind(target); target.registerTool = (name, config,
  // handler) => ...; registerTool(name, ...)`. It is the same interception as
  // the adapters, with receiver `target` instead of `server`, and is accepted
  // only in this file, only with that receiver, and only when the alias
  // `const target = server` is declared exactly once in it.
  const EFFECT_POLICY_FILE = 'package/dist/effect-policy.js';
  const receiverOf = (path) => (path === EFFECT_POLICY_FILE ? 'target' : 'server');
  const isInterceptionFile = (path) => adapterFiles.has(path) || path === EFFECT_POLICY_FILE;
  const countTargetAliases = (source) => {
    let count = 0;
    const walk = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'target' &&
          n.initializer && ts.isIdentifier(n.initializer) && n.initializer.text === 'server') count += 1;
      ts.forEachChild(n, walk);
    };
    walk(source);
    return count;
  };
  const isRegisterToolBindCall = (expr, receiver) =>
    Boolean(expr) && ts.isCallExpression(expr) && expr.arguments.length === 1 &&
    ts.isIdentifier(expr.arguments[0]) && expr.arguments[0].text === receiver &&
    ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === 'bind' &&
    ts.isPropertyAccessExpression(expr.expression.expression) &&
    expr.expression.expression.name.text === 'registerTool' &&
    ts.isIdentifier(expr.expression.expression.expression) &&
    expr.expression.expression.expression.text === receiver;
  // A bare registerTool(...) call in effect-policy.js must sit inside the arrow assigned to `target.registerTool`.
  const isInsideTargetWrapper = (node) => {
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isArrowFunction(n) && ts.isBinaryExpression(n.parent) && n.parent.right === n &&
          n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.parent.left) &&
          n.parent.left.name.text === 'registerTool' && ts.isIdentifier(n.parent.left.expression) &&
          n.parent.left.expression.text === 'target') return isNameConfigHandlerArrow(n);
    }
    return false;
  };
  const isAdapterBoundIdentifier = (path, node) => {
    if (!isInterceptionFile(path)) return false;
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && parent.name === node) {
      return isRegisterToolBindCall(parent.initializer, receiverOf(path));
    }
    if (ts.isCallExpression(parent) && parent.expression === node && !parent.questionDotToken) {
      const firstArg = parent.arguments[0];
      if (path === EFFECT_POLICY_FILE && !isInsideTargetWrapper(parent)) return false;
      return parent.arguments.length === 3 && Boolean(firstArg) && ts.isIdentifier(firstArg) && firstArg.text === 'name';
    }
    return false;
  };
  const isNameConfigHandlerArrow = (fn) =>
    ts.isArrowFunction(fn) && fn.parameters.length === 3 &&
    ['name', 'config', 'handler'].every((expected, i) => ts.isIdentifier(fn.parameters[i].name) && fn.parameters[i].name.text === expected);
  const isAdapterAccess = (path, access) => {
    const receiver = receiverOf(path);
    if (!isInterceptionFile(path) || !ts.isIdentifier(access.expression) || access.expression.text !== receiver) return false;
    const parent = access.parent;
    if (ts.isTypeOfExpression(parent)) return path === 'package/dist/openai-profile.js';
    if (ts.isBinaryExpression(parent) && parent.left === access && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (path === EFFECT_POLICY_FILE) return isNameConfigHandlerArrow(parent.right);
      // 3.0.0 server-composition.js wraps ONE arrow in a single pair of parentheses
      // (installOutputPolicyBoundary); accepted only there, only for the exact arrow.
      if (path === 'package/dist/server-composition.js' && ts.isParenthesizedExpression(parent.right) &&
          isNameConfigHandlerArrow(parent.right.expression)) return true;
      return ts.isArrowFunction(parent.right) || ts.isFunctionExpression(parent.right);
    }
    if (!isRegisterToolBindCall(parent?.parent, receiver) || parent.name.text !== 'bind') return false;
    // effect-policy.js: the bound function must be stored as `const registerTool = ...bind(target)`,
    // never invoked inline or kept under another name.
    if (path === EFFECT_POLICY_FILE) {
      const decl = parent.parent.parent;
      return ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.name.text === 'registerTool' && decl.initializer === parent.parent;
    }
    return true;
  };
  for (const [path, bytes] of files) {
    if (!/\.(?:js|mjs|cjs|jsx)$/.test(path)) continue;
    const canonicalFile = /^package\/dist\/tools\/[^/]+\.js$/.test(path) && !path.endsWith('/register-all.js');
    const source = ts.createSourceFile(path, bytes.toString('utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    if (source.parseDiagnostics.length) throw new Error(`unparseable published JavaScript: ${path}`);
    const unsupported = () => { throw new Error(`unsupported published registerTool shape or location: ${path}`); };
    if (path === EFFECT_POLICY_FILE && countTargetAliases(source) !== 1) {
      if (/registerTool/.test(source.text)) unsupported();
    }
    const visit = (node) => {
      if (ts.isIdentifier(node) && node.text === 'registerTool') {
        const access = node.parent;
        if (!ts.isPropertyAccessExpression(access) || access.name !== node) {
          if (!isAdapterBoundIdentifier(path, node)) unsupported();
        } else {
          const call = access.parent;
          if (ts.isCallExpression(call) && call.expression === access) {
            if (access.questionDotToken || call.questionDotToken) unsupported();
            const name = call.arguments[0];
            if (optInRegistrationFiles.has(path)) {
              if (!ts.isIdentifier(access.expression) || access.expression.text !== 'server' ||
                  !name || !ts.isStringLiteral(name) || !optInRegistrationFiles.get(path).has(name.text)) {
                unsupported();
              }
            } else {
              if (!canonicalFile) unsupported();
              if (!name || !ts.isStringLiteral(name) || names.has(name.text)) throw new Error('published tool registration is dynamic or duplicated');
              names.add(name.text);
            }
          } else if (!isAdapterAccess(path, access)) unsupported();
        }
      }
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === 'registerTool') {
        const parent = node.parent;
        if ((ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
            (ts.isBindingElement(parent) && parent.propertyName === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node)) unsupported();
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (names.size === 0) throw new Error('npm tarball has no static canonical tool registrations');
  return {
    version: metadata.version, toolCount: names.size,
    integrity: metadata.dist.integrity, toolNames: [...names].sort(),
  };
}

export async function fetchPublishedArtifact(requestedVersion, { fetchImpl = fetch } = {}) {
  if (requestedVersion && !PLAIN_SEMVER.test(requestedVersion)) throw new Error(`published version ${JSON.stringify(requestedVersion)} is not plain semver`);
  const metadata = JSON.parse(await boundedFetch(
    `https://registry.npmjs.org/${PACKAGE_NAME.replace('/', '%2f')}/${requestedVersion || 'latest'}`,
    MAX_METADATA_BYTES, fetchImpl,
  ));
  const url = new URL(metadata?.dist?.tarball);
  if (url.origin !== 'https://registry.npmjs.org' || url.username || url.password || url.search || url.hash ||
      url.pathname !== `/@frihet/mcp-server/-/mcp-server-${metadata.version}.tgz`) throw new Error('npm tarball URL is outside the expected package');
  const artifact = inspectPublishedArtifact(metadata, await boundedFetch(url.href, MAX_TARBALL_BYTES, fetchImpl), requestedVersion);
  return { ...artifact, source: requestedVersion ? `${PUBLISHED_VERSION_ENV}=${requestedVersion} (npm version lookup)` : 'npm dist-tags.latest' };
}

// === TARGET EXPANSION ===
// A watch list of literal paths cannot cover a fan-out surface: the ERP ships
// one copy of the integrations card per language, so a list would have to name
// 34 files and would go stale the day a locale is added. Patterns keep the
// coverage honest. Supported: `*` (within one path segment) and `**/`.
const isGlob = (pattern) => pattern.includes('*');

function expandGlob(root, pattern) {
  const prefix = pattern.slice(0, pattern.indexOf('*')).replace(/\/[^/]*$/, '');
  const dir = prefix ? join(root, prefix) : root;
  if (!existsSync(dir)) return [];
  // `**/` is split out first rather than swapped through a placeholder
  // character: a sentinel byte in the source makes git treat this file as
  // binary, which silently costs every future reviewer the diff.
  const rx = new RegExp(`^${pattern
    .split('**/')
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
    .join('(?:.*/)?')}$`);
  return readdirSync(dir, { recursive: true })
    .map((entry) => {
      const rel = prefix ? `${prefix}/${entry}` : String(entry);
      return rel.split(sep).join('/');
    })
    .filter((rel) => rx.test(rel) && statSync(join(root, rel)).isFile())
    .sort();
}

// === TARGETS ===
const REPOS = {
  'frihet-mcp': {
    root: SELF,
    files: [
      'server.json',
      'package.json',
      'glama.json',
      'README.md',
      'CHANGELOG.md',
      'skill/SKILL.md',
      'skills/frihet-mcp/SKILL.md',
      'marketplace/anthropic/connector/manifest.json',
      'src/index.ts',
      // assets/banner*.svg state "N canonical operations", compared with the README badge by
      // src/__tests__/readme-banner-count.test.ts; this audit reads "N tools" and would see nothing there.
      'workers/api-proxy/worker.js',
      'workers/remote-mcp/src/index.ts',
      'workers/remote-mcp/src/auth-handler.ts',
      'workers/remote-mcp/src/server-meta.ts',
      'workers/remote-mcp/public/releases.json',
    ],
  },
  'Frihet-ERP': {
    root: join(HOME, 'Documents/Frihet-ERP'),
    files: [
      'CLAUDE.md',
      'apps/erp/public/llms.txt',
      'packages/manifest/src/data/product.ts',
      'packages/manifest/src/data/comparisons.ts',
      'packages/manifest/src/emit/schema-org.ts',
      'packages/ui/src/manifestBrowser/data.json',
      'docs/dev/mcp-tools-coverage.md',
      // The integrations card names the MCP server once per language. Its
      // hardcoded "31 tools" was stale for months in 34 files while this audit
      // watched everything around it (fixed ERP-side in #1968; the pattern is
      // what stops the next one).
      'apps/erp/locales/**/*.ts',
    ],
  },
  'Frihet-Saas-Website': {
    root: join(HOME, 'Documents/Frihet-Saas-Website'),
    files: [
      'public/.well-known/llms.txt',
      'public/.well-known/llms-full.txt',
      'public/.well-known/agents.json',
      'src/data/comparisons.json',
      'src/data/schema-org.json',
      'src/i18n/es.json',
      'src/layouts/Base.astro',
    ],
  },
  'frihet-docs': {
    root: join(HOME, 'Documents/frihet-docs'),
    files: [
      'docs/desarrolladores/mcp-server.md',
      'static/.well-known/jsonld',
    ],
  },
};

// Tool-count nouns across 17 langs
const TOOL_NOUNS = [
  'tool', 'tools',
  'herramienta', 'herramientas',
  'outil', 'outils',
  'Werkzeug', 'Werkzeuge',
  'strumento', 'strumenti',
  'ferramenta', 'ferramentas',
  'verktyg',
  'værktøj', 'værktøjer',
  'verktøy', 'verktøyer',
  'tyokalu', 'tyokalua', 'työkalu', 'työkalua',
  'gereedschap', 'gereedschappen',
  'narzedzie', 'narzedzi', 'narzędzie', 'narzędzi',
  'instrument', 'instrumente',
  'εργαλείο', 'εργαλεία',
  'araç', 'araçlar', 'araclar',
  'eszköz', 'eszközök',
  '\u30c4\u30fc\u30eb',
];
const TOOL_NOUN_RE = TOOL_NOUNS.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
// e.g. "94 tools", "94 herramientas", "157 MCP tools", "157 source-verified
// tools", "31 de instrumente", "31\u30c4\u30fc\u30eb".
//
// Three drift classes escaped the previous pattern
// (`\b(\d{1,4})[\s_-]+(?:MCP[\s_-]+)?(NOUN)\b`). Each was found in files this
// audit already watched, so the gate reported clean while the numbers rotted:
//   - Only the literal "MCP" was accepted as a qualifier, so the four
//     "157 source-verified tools" claims in the backend's llms.txt
//     — a public AI-discovery surface — drifted unseen.
//   - The trailing `\b` is ASCII-only without the `u` flag, so a noun ending in
//     a non-ASCII letter could never match. `araç`, `εργαλεία` and `\u30c4\u30fc\u30eb` sat
//     in TOOL_NOUNS as unreachable entries.
//   - CJK writes the count with no separator at all ("31\u30c4\u30fc\u30eb").
// Together these are why the ERP's stale "31 tools" was visible in only 22 of
// its 34 locale files.
//
// Group 1 is the number. Group 2 is the separator + any qualifier words + the
// noun, so --fix rewrites the count and preserves the wording verbatim. Keep
// the --fix replacement pattern symmetric with this one.
const TOOL_COUNT_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(\\d{1,4})([\\s_-]*(?:[\\p{L}][\\p{L}-]*[\\s_-]+){0,2}?(?:${TOOL_NOUN_RE}))(?![\\p{L}\\p{N}])`,
  'giu',
);

// Files whose tool-count entries are entirely historical/narrative — skip count checks.
// These files record past release totals as changelog entries (not current-state claims).
// Version checks are still enforced. Extend when adding new changelog-style files.
const HISTORY_FILES = new Set([
  'CHANGELOG.md',
]);

// Lines containing any of these phrases are NOT checked for tool-count drift.
// (different concept than MCP tool count)
const SAFE_PATTERNS = [
  /55\+?\s+(herramientas|tools)/i,                      // Gemini in-app function tools
  /\d+\s+(?:tools?|herramientas)\s+copiloto/i,          // Gemini copiloto tools
  /(?:function[- ]tools?|function[- ]calls?)/i,         // Gemini function tools
  /\bGemini\b/i,                                        // Gemini-related lines
  /\d+\s+(?:tipos? de webhook|webhook events?|tipos webhook)/i, // webhook event types
  /\d+\s+(?:tipos? de evento|event types?)/i,           // event type counts
  /\bnpm\s+install\b/i,                                 // version pin lines
  /node[- ]?modules/i,
  /mcp-refs:ok/i,                                       // inline annotation
  // Historical / changelog / release-note context
  /\bdelta\b/i,
  /\+\d+\s+(tools?|herramientas?)/i,                    // "+N tools" delta
  /Wave\s+\d/i,                                         // wave N references
  /\bnotes?\b\s*[:=]/i,                                 // notes field in JSON/release entries
  /history|hist[oó]rico|previous|earlier|legacy|deprecated|prior|former/i,
  /(?:Banking|POS|Stay|Fiscal|Time|Recurring|Team|Invoices|Expenses|Clients|Products|Quotes|CRM|Deposits|Vendors|Webhooks|Einvoice|Intelligence|EInvoice)\s*\(\d+\s+(tools?|herramientas?)\)/i,
  // ES families (frihet-docs)
  /(?:Facturas?|Gastos?|Clientes?|Productos?|Presupuestos?|Proveedores?|Inteligencia|Anticipos?|Dep[oó]sitos?|CRM|Webhooks?|E[- ]?facturas?|Banca|TPV|Alojamientos?|Fiscal|Tiempo|Recurrentes?|Equipo)\s*\(\d+\s+(tools?|herramientas?)\)/i,
  // Generic: markdown section header with parenthesized count → category breakdown
  /^#{2,5}\s+.*\(\d+\s+(?:tools?|herramientas?)\)/i,
  // Generic: list item with parenthesized count
  /^\s*[*\-+]\s+.*\(\d+\s+(?:tools?|herramientas?)\)\s*[—:]/i,
  // Counts of resources/prompts (separate concept from tools)
  /\d+\s+(resources?|recursos?|prompts?)/i,
];

// Version pattern: catches "v1.5.4", "1.7.0-beta.1", "@frihet/mcp-server@1.6.0", etc.
// Only flagged when line context contains MCP markers.
const VERSION_RE = /v?(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)/g;
const MCP_CONTEXT_RE = /(@frihet\/mcp-server|frihet-mcp|servidor\s+mcp|mcp\s+server|mcp\.frihet\.io)/i;

// Exported for the unit tests in scripts/__tests__/. The detector is the whole
// value of this gate, so its matching surface is asserted directly rather than
// inferred from an end-to-end run against whatever happens to be on disk.
// Importing this module does not run the audit (see the `isMain` guard below).
export { TOOL_NOUNS, TOOL_COUNT_RE, SAFE_PATTERNS, MCP_CONTEXT_RE, isGlob, expandGlob, REPOS };

// === server.json version gate (special case) ===
// server.json carries the version as BARE JSON values (root `.version` and
// `.packages[0].version`). The generic line-scan version check requires an MCP
// marker on the SAME line (MCP_CONTEXT_RE), which never matches those bare
// `"version": "x.y.z"` lines — so a desynced server.json passed silently and
// caused the Registry 400 "duplicate version" in release 1.13.1.
//
// This handler parses server.json as JSON and asserts both version fields equal
// the SoT VERSION (from package.json). Returns an array of drift findings in the
// same { kind, found, expected, jsonPath } shape used by the rest of the audit;
// empty array means in-sync. Pure (no I/O) so it's unit-testable in isolation.
export function checkServerJsonVersion(serverJson, expectedVersion) {
  const drifts = [];
  const rootVer = serverJson?.version;
  if (rootVer !== expectedVersion) {
    drifts.push({ kind: 'version', jsonPath: '.version', found: rootVer, expected: expectedVersion });
  }
  const pkgVer = serverJson?.packages?.[0]?.version;
  if (pkgVer !== expectedVersion) {
    drifts.push({ kind: 'version', jsonPath: '.packages[0].version', found: pkgVer, expected: expectedVersion });
  }
  return drifts;
}

/**
 * Validate current release projections that the generic line scanner cannot
 * understand safely: bare JSON versions, "canonical operations" prose, and
 * the three generated runtime profile inventories. Historical changelog rows
 * and the separately reviewed OpenAI submission bundle are deliberately out
 * of scope.
 */
export function checkCurrentReleaseProjections(input, expectedVersion) {
  const drifts = [];
  const contract = input.capabilityContract;
  const canonical = contract?.catalogue?.canonicalOperations;
  const surfaces = Object.fromEntries(
    Object.entries(contract?.surfaces ?? {}).map(([name, surface]) => [
      name,
      {
        tools: surface?.tools?.length,
        resources: surface?.resources?.length,
        prompts: surface?.prompts?.length,
      },
    ]),
  );
  const remote = surfaces.remoteGrouped;
  const countWords = [
    'Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
    'Seventeen', 'Eighteen', 'Nineteen', 'Twenty',
  ];
  const countWord = (value) => countWords[value] ?? String(value);

  const stale = (jsonPath, found, expected) => {
    if (found !== expected) {
      drifts.push({
        kind: 'release-projection',
        jsonPath,
        found,
        expected,
      });
    }
  };
  const contains = (jsonPath, text, expected) => {
    if (typeof text !== 'string' || !text.includes(expected)) {
      drifts.push({
        kind: 'release-projection',
        jsonPath,
        found: text,
        expected,
      });
    }
  };
  const expectUniqueScalar = (jsonPath, found, expected) => {
    if (found.length !== 1 || found[0] !== expected) {
      drifts.push({
        kind: 'release-projection',
        jsonPath,
        found,
        expected: [expected],
      });
    }
  };
  const expectNonemptyUniformScalars = (jsonPath, found, expected) => {
    if (found.length === 0 || found.some((value) => value !== expected)) {
      drifts.push({
        kind: 'release-projection',
        jsonPath,
        found,
        expected: `one or more public claims, all equal to ${expected}`,
      });
    }
  };
  const profileTuples = (text, label) => {
    if (typeof text !== 'string') return [];
    const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const pattern = new RegExp(
      `${escapedLabel}(?:(?!^#{1,6}(?:[ \\t]|$))[\\s\\S]){0,160}?(\\d+) tool names, (\\d+) resources, and (\\d+) prompts`,
      'gimu',
    );
    return [...text.matchAll(pattern)].map((match) =>
      match.slice(1, 4).map((value) => Number(value))
    );
  };
  const expectUniqueProfileTuple = (jsonPath, text, label, counts) => {
    const found = profileTuples(text, label);
    const expected = [counts?.tools, counts?.resources, counts?.prompts];
    if (
      found.length !== 1
      || found[0].length !== expected.length
      || found[0].some((value, index) => value !== expected[index])
    ) {
      drifts.push({
        kind: 'release-projection',
        jsonPath,
        found,
        expected: [expected],
      });
    }
  };
  const skillMetadataVersions = (document) => {
    if (typeof document !== 'string') return [];
    const frontmatter = document.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    if (!frontmatter) return [];
    let inMetadata = false;
    const versions = [];
    for (const line of frontmatter.split(/\r?\n/u)) {
      if (line === 'metadata:') {
        inMetadata = true;
        continue;
      }
      if (!inMetadata) continue;
      if (/^\S/u.test(line)) break;
      const version = line.match(/^  version:\s*(\S+)\s*$/u)?.[1];
      if (version) versions.push(version);
    }
    return versions;
  };
  const changelogReleaseBlock = (document, version) => {
    if (typeof document !== 'string') return { count: 0, text: '' };
    const headings = [...document.matchAll(/^## \[([^\]\r\n]+)\][^\r\n]*$/gmu)];
    const current = headings.filter((heading) => heading[1] === version);
    if (current.length !== 1) return { count: current.length, text: '' };
    const start = current[0].index;
    const next = headings.find((heading) => heading.index > start);
    return {
      count: 1,
      text: document.slice(start, next?.index ?? document.length),
    };
  };
  const markdownSection = (document, heading) => {
    if (typeof document !== 'string') return { count: 0, text: '' };
    const headings = [...document.matchAll(/^## ([^\r\n]+)$/gmu)];
    const current = headings.filter((match) => match[1] === heading);
    if (current.length !== 1) return { count: current.length, text: '' };
    const start = current[0].index + current[0][0].length;
    const next = headings.find((match) => match.index > start);
    return {
      count: 1,
      text: document.slice(start, next?.index ?? document.length),
    };
  };

  stale('package.json.version', input.packageJson?.version, expectedVersion);
  stale('glama.json.version', input.glamaJson?.version, expectedVersion);
  stale('workers/remote-mcp/public/releases.json.version', input.releasesJson?.version, expectedVersion);
  stale(
    'workers/remote-mcp/public/releases.json.products.mcp_server.version',
    input.releasesJson?.products?.mcp_server?.version,
    expectedVersion,
  );
  stale(
    'workers/remote-mcp/public/releases.json.releases[0].version',
    input.releasesJson?.releases?.[0]?.version,
    expectedVersion,
  );
  stale('marketplace/anthropic/connector/manifest.json.version', input.anthropicManifest?.version, expectedVersion);
  stale(
    'marketplace/anthropic/connector/manifest.json.packages[0].version',
    input.anthropicManifest?.packages?.[0]?.version,
    expectedVersion,
  );

  stale(
    'package.json.description',
    input.packageJson?.description,
    `AI-native MCP server for Frihet ERP — ${canonical} canonical operations for invoicing, expenses, CRM, banking, POS and ES/EU fiscal workflows, with conservative capability and side-effect metadata.`,
  );
  stale(
    'glama.json.description',
    input.glamaJson?.description,
    `AI-native MCP server for business management. The catalogue contains ${canonical} canonical operations; the grouped remote profile serves ${remote?.tools} tool names, ${remote?.resources} resources, and ${remote?.prompts} prompts with conservative callability and side-effect metadata.`,
  );
  const publicReadme = typeof input.readme === 'string'
    ? input.readme.replace(/<!--[\s\S]*?-->/gu, '\n# HTML_COMMENT_BOUNDARY\n')
    : '';
  const readmeLines = publicReadme.split(/\r?\n/u);
  const publicCanonicalClaims = [
    ...publicReadme.matchAll(/\b(\d+)\s+canonical(?:\s+catalogue)?\s+operations\b/giu),
  ].map((match) => Number(match[1]));
  expectNonemptyUniformScalars(
    'README.md.public-canonical-claims',
    publicCanonicalClaims,
    canonical,
  );
  const distributionSection = markdownSection(publicReadme, 'Distribution');
  stale('README.md.distribution-section-count', distributionSection.count, 1);
  const surfaceTruthLines = distributionSection.text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('> **Surface truth:**'));
  stale('README.md.surface-truth-line-count', surfaceTruthLines.length, 1);
  const surfaceTruth = surfaceTruthLines.length === 1 ? surfaceTruthLines[0] : '';
  contains(
    'README.md.surface-truth.canonical',
    surfaceTruth,
    `> **Surface truth:** the catalogue contains ${canonical} canonical operations.`,
  );
  const catalogueBadgeLines = readmeLines.filter((line) =>
    line.includes('img.shields.io/badge/catalogue-')
  );
  stale('README.md.catalogue-badge-line-count', catalogueBadgeLines.length, 1);
  stale(
    'README.md.catalogue-badge',
    catalogueBadgeLines.length === 1 ? catalogueBadgeLines[0].trim() : '',
    `<img src="https://img.shields.io/badge/catalogue-${canonical}_operations-18181b?style=flat&labelColor=09090b" alt="${canonical} canonical catalogue operations">`,
  );
  const whatIsThisSection = markdownSection(publicReadme, 'What is this');
  stale('README.md.what-is-this-section-count', whatIsThisSection.count, 1);
  const summaryLines = whatIsThisSection.text.split(/\r?\n/u).filter((line) =>
    /^\d+ canonical operations\. [A-Z][a-z]+ fiscal aliases\. [A-Z][a-z]+ prompts\. The local package serves \d+ resources;/u.test(line)
  );
  stale('README.md.current-summary-line-count', summaryLines.length, 1);
  stale(
    'README.md.current-summary',
    summaryLines.length === 1 ? summaryLines[0] : '',
    `${canonical} canonical operations. ${countWord(surfaces.localFull?.tools - canonical)} fiscal aliases. ${countWord(surfaces.localFull?.prompts)} prompts. The local package serves ${surfaces.localFull?.resources} resources; the hosted Worker deliberately serves the ${remote?.resources} static resources, while API-backed workspace resources remain local-profile only.`,
  );
  const expectationSection = markdownSection(publicReadme, 'What to expect');
  stale('README.md.what-to-expect-section-count', expectationSection.count, 1);
  const expectationLines = expectationSection.text.split(/\r?\n/u).filter((line) =>
    line.startsWith('This MCP is a **structured data interface** -- ')
  );
  stale('README.md.what-to-expect-line-count', expectationLines.length, 1);
  const expectationCanonical = expectationLines.length === 1
    ? [...expectationLines[0].matchAll(/\bMost of the (\d+) canonical operations\b/gu)]
      .map((match) => Number(match[1]))
    : [];
  expectUniqueScalar('README.md.what-to-expect.canonical', expectationCanonical, canonical);
  const ecosystemSection = markdownSection(publicReadme, 'Ecosystem');
  stale('README.md.ecosystem-section-count', ecosystemSection.count, 1);
  const packageRows = ecosystemSection.text.split(/\r?\n/u).filter((line) =>
    line.startsWith('| [`@frihet/mcp-server`](https://www.npmjs.com/package/@frihet/mcp-server) |')
  );
  stale('README.md.package-row-count', packageRows.length, 1);
  stale(
    'README.md.package-row',
    packageRows.length === 1 ? packageRows[0] : '',
    `| [\`@frihet/mcp-server\`](https://www.npmjs.com/package/@frihet/mcp-server) | This MCP server (${canonical} canonical operations + ${surfaces.localFull?.tools - canonical} alias names; ${surfaces.localFull?.resources} local resources; ${surfaces.localFull?.prompts} prompts) |`,
  );
  const readmeProfileLabels = {
    localFull: 'local full profile',
    remoteGrouped: 'hosted grouped profile',
    openaiFull: 'OpenAI profile',
  };
  for (const [name, counts] of Object.entries(surfaces)) {
    expectUniqueProfileTuple(
      `README.md.surface-truth.${name}`,
      surfaceTruth,
      readmeProfileLabels[name],
      counts,
    );
    expectUniqueProfileTuple(
      `README.md.public-profile.${name}`,
      publicReadme,
      readmeProfileLabels[name],
      counts,
    );
    for (const dimension of ['tools', 'resources', 'prompts']) {
      stale(
        `workers/remote-mcp/public/releases.json.surfaceCounts.${name}.${dimension}`,
        input.releasesJson?.surfaceCounts?.[name]?.[dimension],
        counts[dimension],
      );
    }
  }
  stale('workers/remote-mcp/public/releases.json.mcpToolCount', input.releasesJson?.mcpToolCount, canonical);
  stale('workers/remote-mcp/public/releases.json.releases[0].mcpToolCount', input.releasesJson?.releases?.[0]?.mcpToolCount, canonical);
  stale('workers/remote-mcp/public/releases.json.releases[0].toolNamesCount', input.releasesJson?.releases?.[0]?.toolNamesCount, remote?.tools);
  stale('workers/remote-mcp/public/releases.json.releases[0].resourcesCount', input.releasesJson?.releases?.[0]?.resourcesCount, remote?.resources);
  stale('workers/remote-mcp/public/releases.json.releases[0].promptsCount', input.releasesJson?.releases?.[0]?.promptsCount, remote?.prompts);
  stale(
    'marketplace/anthropic/connector/manifest.json.description',
    input.anthropicManifest?.description,
    `AI-native ERP MCP server with a ${canonical}-operation catalogue; the grouped remote profile exposes ${remote?.tools} tool names, ${remote?.resources} resources, and ${remote?.prompts} prompts with callability and side effects reported separately.`,
  );
  const changelogBlock = changelogReleaseBlock(input.changelog, expectedVersion);
  stale('CHANGELOG.md.current-release-block-count', changelogBlock.count, 1);
  const projectionLines = changelogBlock.text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('- **Release projections now agree on '));
  stale('CHANGELOG.md.current-release.projection-line-count', projectionLines.length, 1);
  const projectionLine = projectionLines.length === 1 ? projectionLines[0] : '';
  contains(
    'CHANGELOG.md.current-release.projection-version',
    projectionLine,
    `Release projections now agree on ${expectedVersion}`,
  );
  const changelogCanonical = [...changelogBlock.text.matchAll(/The catalogue has (\d+) canonical operations\b/gu)]
    .map((match) => Number(match[1]));
  expectUniqueScalar('CHANGELOG.md.current-release.canonical', changelogCanonical, canonical);
  expectUniqueProfileTuple('CHANGELOG.md.current-release.localFull', changelogBlock.text, '`localFull`', surfaces.localFull);
  expectUniqueProfileTuple('CHANGELOG.md.current-release.remoteGrouped', changelogBlock.text, '`remoteGrouped`', remote);
  expectUniqueProfileTuple('CHANGELOG.md.current-release.openaiFull', changelogBlock.text, '`openaiFull`', surfaces.openaiFull);

  for (const [index, skill] of (input.skillDocuments ?? []).entries()) {
    expectUniqueScalar(`skill[${index}].metadata.version`, skillMetadataVersions(skill), expectedVersion);
    const headings = typeof skill === 'string'
      ? skill.split(/\r?\n/u).filter((line) => line === `## MCP catalogue (${canonical} canonical operations)`)
      : [];
    stale(`skill[${index}].catalogue-heading-count`, headings.length, 1);
  }

  return drifts;
}

// Run the full audit only when invoked as a CLI. When imported (e.g. by tests)
// the module exposes its pure helpers without executing the audit or exiting.
// Node resolves symlinks for import.meta.url but retains the CLI argv spelling.
// Comparing URL strings would silently exit 0 for an aliased entrypoint.
const isMain = process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {

// Validate --repo argument
if (REPO_FILTER && !Object.keys(REPOS).includes(REPO_FILTER)) {
  console.error(`Unknown repo: ${REPO_FILTER}`);
  console.error(`Valid: ${Object.keys(REPOS).join(', ')}`);
  process.exit(2);
}

// --root <repo>=<path>, repeatable. Points a target repo somewhere other than
// ~/Documents/<name>: hermetic test fixtures, and CI runners that check out the
// sister repo into a temp directory.
//
// This is NOT an escape hatch. The override replaces the path only; every other
// control still applies to whatever it points at, including the --fix
// worktree-clean guard below, which reads the OVERRIDDEN root. Redirecting a
// repo to dodge a dirty worktree is therefore impossible by construction.
// Overrides are echoed in the report: an audit whose inputs are silently
// relocated is an audit that can claim anything.
const ROOT_OVERRIDES = new Map();
for (let i = 0; i < ARGS.length; i += 1) {
  if (ARGS[i] !== '--root') continue;
  const spec = ARGS[i + 1] ?? '';
  const eq = spec.indexOf('=');
  if (eq < 1 || eq === spec.length - 1) {
    console.error(`--root expects <repo>=<path>, received ${JSON.stringify(spec)}`);
    process.exit(2);
  }
  const name = spec.slice(0, eq);
  if (!Object.keys(REPOS).includes(name)) {
    console.error(`--root names an unknown repo: ${name}`);
    console.error(`Valid: ${Object.keys(REPOS).join(', ')}`);
    process.exit(2);
  }
  const target = resolve(spec.slice(eq + 1));
  ROOT_OVERRIDES.set(name, target);
  REPOS[name].root = target;
}

// The published lookup runs ONLY when a sister repo is in scope. `--repo
// frihet-mcp` is what prepublishOnly and ci.yml run, and it must stay offline.
const SISTER_IN_SCOPE = REPO_FILTER !== 'frihet-mcp';
let PUBLISHED = null;
if (SISTER_IN_SCOPE) {
  try {
    PUBLISHED = await fetchPublishedArtifact(process.env[PUBLISHED_VERSION_ENV]);
  } catch (error) {
    console.error(`INCONCLUSIVE: cannot establish what npm publishes — ${error.message}`);
    console.error('Sister-repo claims require package identity, sha512 integrity and readable npm bytes.');
    console.error('No files were changed. A version pin still requires registry access; a git tag is not evidence.');
    process.exit(4);
  }
}

// Worktree-clean guard for sister repos when --fix is active.
// Skip self-repo guard (caller likely on dev branch in frihet-mcp itself).
function isDirty(root) {
  try {
    const out = execSync('git status --porcelain', { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    return out.trim().length > 0;
  } catch {
    return false; // not a git repo → don't block
  }
}

if (FIX && !ALLOW_DIRTY) {
  const dirty = [];
  for (const [name, cfg] of Object.entries(REPOS)) {
    if (REPO_FILTER && name !== REPO_FILTER) continue;
    if (name === 'frihet-mcp') continue; // skip self
    if (existsSync(cfg.root) && isDirty(cfg.root)) dirty.push(name);
  }
  if (dirty.length) {
    console.error(`Refusing --fix: sister repos dirty: ${dirty.join(', ')}`);
    console.error(`Commit/stash there first, or pass --allow-dirty.`);
    process.exit(3);
  }
}

const findings = [];

if (!REPO_FILTER || REPO_FILTER === 'frihet-mcp') {
  const projectionDrifts = checkCurrentReleaseProjections({
    packageJson: pkg,
    glamaJson: JSON.parse(readFileSync(join(SELF, 'glama.json'), 'utf8')),
    releasesJson: JSON.parse(readFileSync(join(SELF, 'workers/remote-mcp/public/releases.json'), 'utf8')),
    anthropicManifest: JSON.parse(readFileSync(join(SELF, 'marketplace/anthropic/connector/manifest.json'), 'utf8')),
    readme: readFileSync(join(SELF, 'README.md'), 'utf8'),
    changelog: readFileSync(join(SELF, 'CHANGELOG.md'), 'utf8'),
    capabilityContract: publicCapabilityContract,
    skillDocuments: [
      readFileSync(join(SELF, 'skill/SKILL.md'), 'utf8'),
      readFileSync(join(SELF, 'skills/frihet-mcp/SKILL.md'), 'utf8'),
    ],
  }, VERSION);
  for (const drift of projectionDrifts) {
    findings.push({
      repo: 'frihet-mcp',
      file: drift.jsonPath.split('.')[0],
      line: drift.jsonPath,
      severity: 'fail',
      ...drift,
      snippet: `${drift.jsonPath} = ${JSON.stringify(drift.found)}`.slice(0, 240),
    });
  }
}

for (const [repoName, cfg] of Object.entries(REPOS)) {
  if (REPO_FILTER && repoName !== REPO_FILTER) continue;
  if (!existsSync(cfg.root)) {
    findings.push({ repo: repoName, severity: 'warn', msg: `repo dir not found: ${cfg.root}` });
    continue;
  }
  const targets = [];
  for (const entry of cfg.files) {
    if (!isGlob(entry)) {
      targets.push(entry);
      continue;
    }
    const expanded = expandGlob(cfg.root, entry);
    // A pattern matching nothing looks exactly like a clean repo in the output.
    // Renaming the locales directory would otherwise switch this coverage off
    // in silence, so an empty expansion is reported rather than skipped.
    if (expanded.length === 0) {
      findings.push({ repo: repoName, file: entry, severity: 'warn', msg: 'pattern matched no files' });
      continue;
    }
    targets.push(...expanded);
  }

  // frihet-mcp is judged against its own HEAD; every sister repo against the
  // published artifact. Everything below reads `expected` and never the
  // module-level VERSION/TOOL_COUNT, so the two sources cannot cross over.
  // PUBLISHED is non-null whenever a sister repo is reachable here: the run
  // exits 4 above if the published artifact could not be established.
  const expected = repoName === 'frihet-mcp'
    ? { version: VERSION, toolCount: TOOL_COUNT }
    : { version: PUBLISHED.version, toolCount: PUBLISHED.toolCount };

  for (const rel of targets) {
    const abs = join(cfg.root, rel);
    if (!existsSync(abs)) {
      findings.push({ repo: repoName, file: rel, severity: 'warn', msg: 'file missing' });
      continue;
    }
    const lines = readFileSync(abs, 'utf8').split('\n');

    // History files: skip tool-count checks entirely (entries are historical narrative).
    const isHistoryFile = HISTORY_FILES.has(rel);

    // Special case: server.json carries version as bare JSON values that the
    // generic MCP-context line scan can't see. Parse + assert both fields.
    if (repoName === 'frihet-mcp' && rel === 'server.json') {
      let serverJson;
      try {
        serverJson = JSON.parse(readFileSync(abs, 'utf8'));
      } catch (err) {
        findings.push({ repo: repoName, file: rel, severity: 'fail', kind: 'parse', msg: `invalid JSON: ${err.message}` });
        serverJson = null;
      }
      if (serverJson) {
        for (const drift of checkServerJsonVersion(serverJson, VERSION)) {
          findings.push({
            repo: repoName,
            file: rel,
            line: drift.jsonPath,
            severity: 'fail',
            kind: drift.kind,
            found: drift.found,
            expected: drift.expected,
            snippet: `${drift.jsonPath} = ${JSON.stringify(drift.found)}`,
          });
        }
        if (FIX) {
          let mutated = false;
          if (serverJson.version !== VERSION) { serverJson.version = VERSION; mutated = true; }
          if (serverJson.packages?.[0] && serverJson.packages[0].version !== VERSION) {
            serverJson.packages[0].version = VERSION;
            mutated = true;
          }
          if (mutated) {
            writeFileSync(abs, JSON.stringify(serverJson, null, 2) + '\n');
            findings.push({ repo: repoName, file: rel, severity: 'fixed', msg: 'server.json version fields synced' });
          }
        }
      }
    }

    // Special case: server-meta.ts carries the Worker's FULL_TOOL_COUNT as a bare
    // numeric constant (no tool-noun on the line), invisible to the generic scan.
    // Assert it equals the SoT tool count so the Worker surfaces can't re-drift.
    if (repoName === 'frihet-mcp' && rel === 'workers/remote-mcp/src/server-meta.ts') {
      const src = readFileSync(abs, 'utf8');
      const m = src.match(/FULL_TOOL_COUNT\s*=\s*(\d+)/);
      if (m && parseInt(m[1], 10) !== TOOL_COUNT) {
        findings.push({
          repo: repoName, file: rel, line: 'FULL_TOOL_COUNT', severity: 'fail',
          kind: 'tool-count', found: parseInt(m[1], 10), expected: TOOL_COUNT,
          snippet: `export const FULL_TOOL_COUNT = ${m[1]}`,
        });
        if (FIX) {
          writeFileSync(abs, src.replace(/(FULL_TOOL_COUNT\s*=\s*)\d+/, `$1${TOOL_COUNT}`));
          findings.push({ repo: repoName, file: rel, severity: 'fixed', msg: `FULL_TOOL_COUNT synced to ${TOOL_COUNT}` });
        }
      }
    }

    // Special case: api-proxy worker.js is the AI-discovery surface served at
    // api.frihet.io. It carries three drift vectors invisible to the generic
    // line scan: (a) bare-numeric `tools_count:` fields, (b) the legacy
    // `X-Frihet-API-Key` auth header (live API reads `X-API-Key`), and (c)
    // discovery `openapi:` descriptors pointing at mcp.frihet.io/openapi.json
    // (canonical is api.frihet.io/openapi.json, a live proxy of the publicApi
    // Cloud Function; mcp.frihet.io serves a DERIVED file that can go stale
    // between deploys — pointing discovery at it is what let the spec rot).
    // NOTE: this rule was inverted on 29-jul-2026 together with the redirect
    // removal. The enforcement below is the source of truth for its direction.
    // Counts are asserted against the generated real-SDK profile capture, while
    // canonical operation prose remains pinned to TOOL_COUNT.
    if (repoName === 'frihet-mcp' && rel === 'workers/api-proxy/worker.js') {
      lines.forEach((line, idx) => {
        // (a) bare-numeric tools_count field
        const tc = line.match(/tools_count:\s*(\d+)/);
        if (tc && parseInt(tc[1], 10) !== REMOTE_GROUPED_TOOL_COUNT) {
          findings.push({
            repo: repoName, file: rel, line: idx + 1, severity: 'fail',
            kind: 'tool-count', found: parseInt(tc[1], 10), expected: REMOTE_GROUPED_TOOL_COUNT,
            snippet: line.trim().slice(0, 120),
          });
        }
        const rc = line.match(/resources_count:\s*(\d+)/);
        if (rc && parseInt(rc[1], 10) !== REMOTE_GROUPED_RESOURCE_COUNT) {
          findings.push({
            repo: repoName, file: rel, line: idx + 1, severity: 'fail',
            kind: 'resource-count', found: parseInt(rc[1], 10), expected: REMOTE_GROUPED_RESOURCE_COUNT,
            snippet: line.trim().slice(0, 120),
          });
        }
        // (b) legacy auth header
        if (/X-Frihet-API-Key/.test(line)) {
          findings.push({
            repo: repoName, file: rel, line: idx + 1, severity: 'fail',
            kind: 'legacy-header', found: 'X-Frihet-API-Key', expected: 'X-API-Key',
            snippet: line.trim().slice(0, 120),
          });
        }
        // (c) discovery descriptor naming the WRONG canonical openapi host — the
        // quoted `openapi: "..."` JSON field or the lowercase `canonical:` key.
        //
        // This rule used to point the other way: it required mcp.frihet.io,
        // because api.frihet.io/openapi.json only 302-redirected there. That
        // redirect was itself the bug. mcp.frihet.io served a HAND-COPIED static
        // file that had been stale for six weeks and told every client that
        // POST /v1/invoices/:id/credit-note returns 200 and issues a fiscal
        // document (it returns 201 and creates a draft). The gate was enforcing
        // the drifted copy as canonical.
        //
        // api.frihet.io now proxies the publicApi Cloud Function, which serves
        // the spec bundled with its own deployed code — it cannot describe an
        // API other than the one it is fronting. That is the canonical host, and
        // the mcp.frihet.io copy is a generated artifact of it
        // (scripts/sync-openapi.mjs).
        if (/openapi['"]?\s*:\s*["']https:\/\/mcp\.frihet\.io\/openapi\.json/i.test(line) ||
            /canonical:\s*https:\/\/mcp\.frihet\.io\/openapi\.json/.test(line)) {
          findings.push({
            repo: repoName, file: rel, line: idx + 1, severity: 'fail',
            kind: 'discovery-openapi', found: 'mcp.frihet.io/openapi.json',
            expected: 'api.frihet.io/openapi.json',
            snippet: line.trim().slice(0, 120),
          });
        }
      });
    }

    lines.forEach((line, idx) => {
      // Skip safe-pattern lines for tool-count check
      const safeLine = isHistoryFile || SAFE_PATTERNS.some((re) => re.test(line));

      if (!safeLine) {
        TOOL_COUNT_RE.lastIndex = 0;
        let m;
        while ((m = TOOL_COUNT_RE.exec(line)) !== null) {
          const n = parseInt(m[1], 10);
          if (n === expected.toolCount) continue;
          // Heuristic: only flag if number is in MCP context OR it's an obviously MCP-related file.
          // All files inside frihet-mcp repo are MCP-related by definition.
          const mcpFile = repoName === 'frihet-mcp'
            || /llms\.txt|llms-full\.txt|server\.json|releases\.json|mcp[-_]server|skill\/SKILL|jsonld|agents\.json|manifestBrowser|schema-org|comparisons|product\.ts|emit\/schema-org/i.test(rel);
          if (!mcpFile && !MCP_CONTEXT_RE.test(line)) continue;
          findings.push({
            repo: repoName,
            file: rel,
            line: idx + 1,
            severity: 'fail',
            kind: 'tool-count',
            found: n,
            expected: expected.toolCount,
            snippet: line.trim().slice(0, 120),
          });
        }
      }

      // Version check — only if line matches MCP context
      if (MCP_CONTEXT_RE.test(line)) {
        VERSION_RE.lastIndex = 0;
        let v;
        while ((v = VERSION_RE.exec(line)) !== null) {
          const ver = v[1];
          // Only flag versions that look like @frihet/mcp-server (semver with optional prerelease, 0.x or 1.x for now)
          if (!/^\d+\.\d+\.\d+/.test(ver)) continue;
          if (ver === expected.version) continue;
          // Skip schema URL versions (e.g., "2025-12-11")
          if (/\d{4}-\d{2}-\d{2}/.test(line) && !line.includes('@frihet/mcp-server')) continue;
          findings.push({
            repo: repoName,
            file: rel,
            line: idx + 1,
            severity: 'fail',
            kind: 'version',
            found: ver,
            expected: expected.version,
            snippet: line.trim().slice(0, 120),
          });
        }
      }
    });

    if (FIX) {
      const lineTexts = readFileSync(abs, 'utf8').split('\n');
      let mutated = false;

      // Rewrites are LINE-SCOPED, and that is the whole point of this block.
      // The previous implementation built its pattern from the stale NUMBER and
      // replaced across the whole file, so it rewrote lines the detector had
      // deliberately refused to flag. Demonstrated on a fixture: the whitelisted
      // `- Banking (5 tools) — MCP server` never appears in the findings, yet
      // --fix turned it into `(158 tools)`. SAFE_PATTERNS protected detection
      // but not rewriting. The same bug in the version branch turns
      // `npm latest 1.16.6` into a claim about npm that npm does not support.
      // Only the exact flagged line is touched now.
      //
      // Findings whose `line` is not an integer (server.json's `.version`,
      // server-meta's FULL_TOOL_COUNT) are written by their own handlers above,
      // so they are excluded here rather than silently skipped mid-loop.
      const flagged = (kind) => {
        const unique = new Map();
        for (const finding of findings) {
          if (finding.repo !== repoName || finding.file !== rel || finding.kind !== kind || !Number.isInteger(finding.line)) continue;
          unique.set(JSON.stringify([finding.line, finding.found]), finding);
        }
        return [...unique.values()];
      };
      const unreplaced = [];

      // Tool counts. This pattern MUST stay symmetric with TOOL_COUNT_RE: a
      // detector that sees more than the rewriter can touch makes --fix exit 0
      // having written nothing, the quietest way for a drift gate to fail open.
      for (const fail of flagged('tool-count')) {
        const idx = fail.line - 1;
        const before = lineTexts[idx] ?? '';
        // $1 carries the separator, the qualifier words and the noun, so the
        // original wording survives the rewrite in every language.
        const re = new RegExp(
          `(?<![\\p{L}\\p{N}])${fail.found}([\\s_-]*(?:[\\p{L}][\\p{L}-]*[\\s_-]+){0,2}?(?:${TOOL_NOUN_RE}))(?![\\p{L}\\p{N}])`,
          'giu',
        );
        const after = before.replace(re, `${expected.toolCount}$1`);
        if (after !== before) { lineTexts[idx] = after; mutated = true; }
        else unreplaced.push({ fail, kind: 'unfixable-tool-count', want: expected.toolCount });
      }

      for (const fail of flagged('version')) {
        const idx = fail.line - 1;
        const before = lineTexts[idx] ?? '';
        const re = new RegExp(fail.found.replace(/\./g, '\\.'), 'g');
        const after = before.replace(re, expected.version);
        if (after !== before) { lineTexts[idx] = after; mutated = true; }
        else unreplaced.push({ fail, kind: 'unfixable-version', want: expected.version });
      }

      for (const { fail, kind, want } of unreplaced) {
        findings.push({
          repo: repoName,
          file: rel,
          line: fail.line,
          severity: 'fail',
          kind,
          found: fail.found,
          expected: want,
          snippet: `--fix flagged this but could not rewrite the flagged line (detector/rewriter disagree): ${fail.snippet}`,
        });
      }

      if (mutated) {
        writeFileSync(abs, lineTexts.join('\n'));
        findings.push({ repo: repoName, file: rel, severity: 'fixed', msg: 'auto-replaced' });
      }
    }
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify({
    sot: { version: VERSION, toolCount: TOOL_COUNT, metaCount },
    publishedSot: PUBLISHED,
    findings,
  }, null, 2));
} else {
  console.log(`SoT (frihet-mcp, HEAD): @frihet/mcp-server@${VERSION} · ${TOOL_COUNT} tools (+${metaCount} meta)`);
  if (PUBLISHED) {
    console.log(
      `SoT (sister repos, published): @frihet/mcp-server@${PUBLISHED.version} · ${PUBLISHED.toolCount} canonical registrations`,
    );
    console.log(`  published version resolved from: ${PUBLISHED.source}`);
    console.log(`  canonical names read from npm dist/tools/*.js; integrity: ${PUBLISHED.integrity}`);
  }
  for (const [name, path] of ROOT_OVERRIDES) {
    console.log(`root override: ${name} -> ${path}`);
  }
  console.log('');
  const fails = findings.filter((f) => f.severity === 'fail');
  const warns = findings.filter((f) => f.severity === 'warn');
  const fixed = findings.filter((f) => f.severity === 'fixed');
  if (fails.length === 0 && warns.length === 0 && fixed.length === 0) {
    console.log('OK — all refs match SoT.');
  } else {
    if (fails.length) {
      console.log(`STALE (${fails.length}):`);
      for (const f of fails) {
        console.log(`  ${f.repo}/${f.file}:${f.line} [${f.kind}] found=${f.found} expected=${f.expected}`);
        console.log(`    ${f.snippet}`);
      }
    }
    if (warns.length) {
      console.log(`\nWARN (${warns.length}):`);
      for (const w of warns) console.log(`  ${w.repo}${w.file ? '/' + w.file : ''}: ${w.msg}`);
    }
    if (fixed.length) {
      console.log(`\nFIXED (${fixed.length}):`);
      for (const f of fixed) console.log(`  ${f.repo}/${f.file}: ${f.msg}`);
    }
  }
}

const exitFail = findings.some((f) => f.severity === 'fail');
const unfixableProjectionFail = findings.some(
  (f) => f.severity === 'fail'
    && (f.kind === 'release-projection'
      || f.kind === 'unfixable-tool-count'
      || f.kind === 'unfixable-version'),
);
process.exit((exitFail && !FIX) || unfixableProjectionFail ? 1 : 0);

} // end if (isMain)
