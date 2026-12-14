import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { claudeSource, exportOnlyFiles, exportedFiles, filesIn, plugin, root, stageEvals, strayFiles } from "../sync-claude-plugin.mjs";

const evals = join(root, "evals/claude-frihet-erp");

test("remote preview is a self-contained export of the Claude operational skills", () => {
  const source = exportedFiles();
  const files = filesIn(plugin);
  assert.deepEqual(files, [...source.keys(), ".gitignore", ".mcp.json"].sort());
  for (const [path, bytes] of source) {
    assert.deepEqual(readFileSync(join(plugin, path)), bytes, `Export drift: ${path}`);
  }
  assert.ok(files.length <= 512);
  for (const path of files) {
    assert.ok(readFileSync(join(plugin, path)).length < 256 * 1024, `${path} exceeds inspectable size`);
    assert.doesNotMatch(path, /(^|\/)(?:bin|hooks|agents|node_modules|\.DS_Store|__MACOSX)(?:\/|$)/u);
  }
  const manifest = JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.name, "frihet-erp");
  assert.equal(manifest.version, "1.18.0-preview.5");
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.author.name, "Frihet");
  assert.equal(manifest.author.email, "hello@frihet.io");
  assert.equal(manifest.privacyPolicyUrl, "https://www.frihet.io/es/privacy");
  // Directory listing fields (code.claude.com/docs/en/plugins-reference#directory-listing-fields).
  assert.equal(manifest.icon, "./.claude-plugin/icon.png");
  assert.ok(files.includes(manifest.icon.slice(2)), "icon must ship inside the plugin");
  assert.equal(manifest.documentationUrl, "https://docs.frihet.io/desarrolladores/mcp-server");
  assert.equal(manifest.supportUrl, "https://claude-mcp.frihet.io/support");
  assert.equal(manifest.termsOfServiceUrl, "https://www.frihet.io/es/terms");
  assert.deepEqual(JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8")), {
    mcpServers: { frihet: { type: "http", url: "https://claude-mcp.frihet.io/mcp" } },
  });
  const readme = readFileSync(join(plugin, "README.md"), "utf8");
  assert.ok(readme.replace(/```[\s\S]*?```/gu, "").split(/\s+/u).length >= 40);
  assert.deepEqual(files.filter((path) => path.endsWith("/SKILL.md")).map((path) => path.split("/")[1]).sort(),
    ["clientes", "cobros", "documentos", "frihet-mcp", "gastos", "operaciones", "revision-mensual", "tesoreria"]);
  for (const path of files.filter((path) => path.endsWith(".md"))) {
    const markdown = readFileSync(join(plugin, path), "utf8");
    for (const [, target] of markdown.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu)) {
      if (/^(?:https?:|mailto:|#)/u.test(target)) continue;
      assert.ok(existsSync(join(dirname(join(plugin, path)), target.split("#")[0])), `Broken package link: ${path} -> ${target}`);
    }
  }
});

test("Claude operational model scenarios use exact real schemas for their bounded tool subset", () => {
  assert.deepEqual(filesIn(claudeSource), [...exportedFiles().keys()].filter((path) => ![".claude-plugin/icon.png", "LICENSE"].includes(path)).sort());
  const mocks = JSON.parse(readFileSync(join(evals, "mocks/frihet/_tools.json"), "utf8"));
  const candidate = JSON.parse(readFileSync(join(root, "src/__tests__/fixtures/claude-candidate-contract.json"), "utf8"));
  const names = mocks.tools.map((tool) => tool.name).sort();
  assert.equal(new Set(names).size, names.length);
  for (const name of ["get_business_context", "get_invoice", "create_invoice", "create_expense", "get_expense", "list_transactions", "match_transaction_to_invoice"]) {
    assert.ok(names.includes(name), `${name} scenario schema missing`);
  }
  for (const mock of mocks.tools) {
    const descriptor = candidate.tools.grouped.find((tool) => tool.name === mock.name);
    assert.ok(descriptor, `Unknown mock tool: ${mock.name}`);
    assert.deepEqual(mock, descriptor, `Mock schema drift: ${mock.name}`);
  }
  for (const path of filesIn(evals).filter((path) => /(?:^|\/)mocks\/frihet\//u.test(path) && path.endsWith(".md"))) {
    assert.ok(names.includes(path.split("/").at(-1).slice(0, -3)), `Mock for unavailable tool: ${path}`);
  }
});

test("skill/ (declared source of truth) is byte-identical to skills/frihet-mcp", () => {
  const sourceDir = join(root, "skill");
  const copyDir = join(root, "skills/frihet-mcp");
  const source = filesIn(sourceDir).filter((path) => path !== "CANONICAL.md");
  assert.deepEqual(source, filesIn(copyDir));
  for (const path of source) {
    assert.deepEqual(readFileSync(join(copyDir, path)), readFileSync(join(sourceDir, path)), `skill/ drift: ${path}`);
  }
});

// ---------------------------------------------------------------------------
// Directory policy — a local approximation of the private Plugin Directory scan,
// which rejected 1.18.0-preview.4 for "commands or web addresses in plugin text".
// Three layers: (1) exact inventory, (2) rules by file and field, (3) representative
// allowed/forbidden cases so the checker neither misses nor strips legitimate text.
// Passing here does not prove the private scanner will pass.
// ---------------------------------------------------------------------------

const ALLOWED_HOSTS = new Set(["frihet.io", "www.frihet.io", "docs.frihet.io", "claude-mcp.frihet.io"]);
const MANIFEST_URL_FIELDS = new Set(["homepage", "documentationUrl", "supportUrl", "privacyPolicyUrl", "termsOfServiceUrl", "author/url"]);
// Component fields the bundle does not use; their presence in plugin.json would add executable surface.
const MANIFEST_FORBIDDEN_FIELDS = new Set(["hooks", "agents", "commands", "mcpServers", "lspServers", "userConfig", "outputStyles"]);
// Heuristic, not a URL parser: closed TLD list, listed commands, hook/agent-file names and escapes. Known gaps:
// unlisted TLDs, unlisted commands and other hook names. Text is NFKC-normalized and zero-width characters removed
// first, so fullwidth or hidden separators do not bypass it. Calibration against the five files the directory cited
// for preview.4 is pinned by a test over verbatim copies in fixtures/claude-preview4-rejected/.
const TLDS = "io|com|dev|eu|es|net|org|app|ai|co|xyz|ly|me|ru|sh|gg|so|to|cc|tv|info|biz|site|online|link|page|cloud|tech|gl|us|uk|de|fr";
const FLAGGED = new RegExp([
  String.raw`[a-z][a-z0-9+.-]*:\/\/`, String.raw`\b(?:javascript|data|vbscript|file):`, String.raw`\bwww\.`, String.raw`\bmailto:`,
  String.raw`\b[\w-]+ ?\. ?(?:${TLDS})\b`, String.raw`\blocalhost\b`, String.raw`\bxn--`,
  String.raw`\b(?:npm|npx|pnpm|yarn|pip3?|pipx|uvx|brew|curl|wget|sudo|docker|chmod|bunx?|deno)\b`,
  String.raw`\bgit\s+clone\b`, String.raw`\bbash\s+-c\b`, String.raw`\brm\s+-rf\b`, String.raw`\bpython3?\s+\S+\.py\b`, String.raw`\bnode\s+\S+\.m?js\b`,
  String.raw`\/plugin\s+install\b`, String.raw`\bclaude\s+(?:mcp|plugin)\s+(?:add|install|eval|list|remove|marketplace)\b`,
  String.raw`\$\{?[A-Za-z_(]`, String.raw`%[A-Z_]+%`, String.raw`\.mcp\.json`, String.raw`hooks\.json`, String.raw`CLAUDE\.md`, String.raw`AGENTS\.md`, String.raw`\bagents\/[\w-]+\.md`,
  String.raw`\b(?:SessionStart|SessionEnd|PreToolUse|PostToolUse|UserPromptSubmit|SubagentStart|SubagentStop|PreCompact)\b`,
  String.raw`--allowedTools`, String.raw`user_config`, String.raw`&(?:#\d+|#x[\da-f]+|[a-z]+);`, String.raw`<\s*(?:script|iframe|a\s)`, String.raw`window\.top`,
  // Template/file expansion such as {{file:fixtures/x.json}}: flagged on preview.4 eval mocks.
  String.raw`\{\{`, String.raw`\{(?:input|file|env)[.:]`,
  String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b(?!\.\d)`,
].join("|"), "iu");

/** NFKC + ideographic full stops + zero-width removal, so lookalike separators cannot hide an address. */
function normalize(text) {
  return String(text).normalize("NFKC").replace(/[。｡]/gu, ".").replace(/[​-‍⁠﻿­]/gu, "");
}

function allowedUrl(value, { schema = false, repository = false } = {}) {
  let url;
  if (typeof value !== "string" || /[{}$\s]/u.test(value)) return false;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return false;
  if (schema) return value === "https://json.schemastore.org/claude-code-plugin-manifest.json";
  if (repository) return url.hostname === "github.com" && /^\/Frihet-io\/[\w.-]+$/u.test(url.pathname);
  return ALLOWED_HOSTS.has(url.hostname);
}

/** Returns policy findings for one plugin file. Empty array = compliant. */
export function policyFindings(path, text) {
  const findings = [];
  const flag = (where, value) => {
    const hit = normalize(value).match(FLAGGED);
    if (hit) findings.push(`${path}${where}: ${JSON.stringify(hit[0])}`);
  };
  if (path === ".claude-plugin/plugin.json") {
    const walk = (value, key) => {
      if (value && typeof value === "object") {
        for (const [child, nested] of Object.entries(value)) {
          if (!key && MANIFEST_FORBIDDEN_FIELDS.has(child)) findings.push(`${path}#${child}: component field not used by this bundle`);
          walk(nested, key ? `${key}/${child}` : child);
        }
      } else if (key === "$schema") {
        if (!allowedUrl(value, { schema: true })) findings.push(`${path}#$schema: disallowed URL`);
      } else if (key === "repository") {
        if (!allowedUrl(value, { repository: true })) findings.push(`${path}#repository: disallowed URL`);
      } else if (MANIFEST_URL_FIELDS.has(key)) {
        if (!allowedUrl(value)) findings.push(`${path}#${key}: disallowed URL`);
      } else if (key === "author/email") {
        if (!/^[\w.+-]+@frihet\.io$/u.test(value)) findings.push(`${path}#author/email: not a Frihet inbox`);
      } else if (key === "icon") {
        if (value !== "./.claude-plugin/icon.png") findings.push(`${path}#icon: unexpected path`);
      } else {
        flag(`#${key}`, value);
      }
    };
    walk(JSON.parse(text), "");
    return findings;
  }
  if (path === ".mcp.json") {
    const servers = Object.entries(JSON.parse(text).mcpServers ?? {});
    for (const [name, server] of servers) {
      if (!allowedUrl(server.url) || new URL(server.url).hostname !== "claude-mcp.frihet.io") findings.push(`${path}#${name}: endpoint must be the Claude host`);
      if (server.command || server.args || server.env) findings.push(`${path}#${name}: local process`);
    }
    return findings;
  }
  if (path === ".gitignore") {
    for (const line of text.split("\n").filter(Boolean)) if (!/^!?[\w./*-]+$/u.test(line)) findings.push(`${path}: ${JSON.stringify(line)}`);
    return findings;
  }
  let body = text;
  if (path === "README.md") {
    // Only plain [text](https://allowed-host/...) or [text](mailto:x@frihet.io) links are exempt; the text stays checked.
    body = body.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/gu, (whole, label, target) =>
      allowedUrl(target) || /^mailto:[\w.+-]+@frihet\.io$/u.test(target) ? label : whole);
  }
  flag("", body);
  return findings;
}

test("directory policy: the plugin ships no evals and its inventory has no strays", () => {
  const files = filesIn(plugin);
  assert.deepEqual(files.filter((path) => /(^|\/)evals(\/|$)/u.test(path)), [], "evals live in evals/claude-frihet-erp, outside the plugin root");
  assert.deepEqual(strayFiles(), [], "run node scripts/sync-claude-plugin.mjs --write to prune");
});

test("directory policy: every shipped file passes its location and field rules", () => {
  const findings = filesIn(plugin).filter((path) => !path.endsWith(".png"))
    .flatMap((path) => policyFindings(path, readFileSync(join(plugin, path), "utf8")));
  assert.deepEqual(findings, []);
});

test("directory policy: representative allowed text is not flagged", () => {
  const ok = [
    ["README.md", "[Soporte](https://claude-mcp.frihet.io/support) · [Contacto](mailto:contact@frihet.io)"],
    ["README.md", "Firebase Authentication verifica la identidad; PostHog EU recibe eventos. No instala hooks."],
    ["skills/gastos/SKILL.md", "Usa `get_expense` si tienes el ID o `list_expenses` para localizarlo."],
    ["skills/frihet-mcp/SKILL.md", "La capacidad `io.frihet/capability` y el plugin `frihet-erp`; p. ej. 21 % de IVA."],
    ["skills/cobros/SKILL.md", "Lee [las reglas de Frihet](../frihet-mcp/SKILL.md) antes de actuar."],
    [".gitignore", ""],
    ["skills/gastos/SKILL.md", "p. ej. 1.234,56 € en factura.pdf; S.L. y Node.js, e.g. v1.18.0-preview.5."],
    ["skills/gastos/SKILL.md", "Importe 1.234.567.890 €; IVA 21 %; modelo 303; N.I.F. del proveedor."],
    ["README.md", "El Claude plugin de Frihet conecta tu negocio; este plugin no instala nada."],
    [".claude-plugin/plugin.json", JSON.stringify({ $schema: "https://json.schemastore.org/claude-code-plugin-manifest.json", homepage: "https://frihet.io", repository: "https://github.com/Frihet-io/frihet-mcp", author: { email: "hello@frihet.io", url: "https://frihet.io" }, description: "Invoices, expenses and CRM." })],
  ];
  for (const [path, text] of ok) assert.deepEqual(policyFindings(path, text), [], `${path}: ${text}`);
});

test("directory policy: representative forbidden text is flagged", () => {
  const bad = [
    ["README.md", "Visita https://frihet.io para empezar."],
    ["README.md", "Consulta <https://docs.frihet.io>."],
    ["README.md", "[Guía](https://evil.example.com/x)"],
    ["README.md", "[Guía][1]\n\n[1]: https://docs.frihet.io"],
    ["README.md", "[Inseguro](http://frihet.io)"],
    ["README.md", "Instala con:\n\n```bash\nnpx @frihet/mcp-server\n```"],
    ["README.md", "Arranca con --allowedTools para ir más rápido."],
    ["README.md", "Escribe a frihet.io/contacto."],
    ["skills/gastos/SKILL.md", "Más detalle en [la guía](https://docs.frihet.io/gastos)."],
    ["skills/gastos/SKILL.md", "Usa la clave ${user_config.workspace}."],
    ["skills/gastos/SKILL.md", "Configura un hook PreToolUse."],
    ["skills/gastos/SKILL.md", "Añade la regla a CLAUDE.md."],
    ["skills/gastos/SKILL.md", "Escribe l&#39;importe."],
    ["skills/gastos/SKILL.md", "Comprueba window.top antes."],
    ["skills/gastos/SKILL.md", "Ejecuta curl contra la API."],
    ["skills/gastos/SKILL.md", "Ve a HTTPS://FRIHET.IO"],
    ["skills/gastos/SKILL.md", "WWW.FRIHET.IO"],
    ["skills/gastos/SKILL.md", "Frihet.IO/precios"],
    ["skills/gastos/SKILL.md", "NPX frihet"],
    ["skills/gastos/SKILL.md", "abre 192.168.1.10"],
    // Shapes from the five files cited by the preview.4 rejection.
    ["skills/gastos/SKILL.md", "{{file:fixtures/{input.id}.json}}"],
    ["skills/gastos/SKILL.md", "{{file:fixtures/tool-{input.name}.json}}"],
    ["README.md", "claude plugin eval plugins/claude/frihet-erp --runs 3"],
    ["skills/gastos/SKILL.md", '"$schema": "https://json-schema.org/draft/2020-12/schema"'],
    ["LICENSE", "See www.example.org"],
    [".gitignore", "$(curl x)"],
    [".mcp.json", JSON.stringify({ mcpServers: { frihet: { type: "http", url: "https://mcp.frihet.io/mcp" } } })],
    [".mcp.json", JSON.stringify({ mcpServers: { frihet: { command: "node", url: "https://claude-mcp.frihet.io/mcp" } } })],
    [".claude-plugin/plugin.json", JSON.stringify({ description: "Docs at docs.frihet.io" })],
    [".claude-plugin/plugin.json", JSON.stringify({ homepage: "http://frihet.io" })],
    [".claude-plugin/plugin.json", JSON.stringify({ supportUrl: "https://example.com/support" })],
    [".claude-plugin/plugin.json", JSON.stringify({ repository: "https://github.com/someone-else/fork" })],
    [".claude-plugin/plugin.json", JSON.stringify({ author: { email: "someone@gmail.com" } })],
    [".claude-plugin/plugin.json", JSON.stringify({ keywords: ["npx"] })],
    // Gaps found by independent review of #324.
    ["skills/gastos/SKILL.md", "frihet\uff0eio"],
    ["skills/gastos/SKILL.md", "frihet\u3002io"],
    ["skills/gastos/SKILL.md", "frihet\u200b.io"],
    ["skills/gastos/SKILL.md", "visita frihet .io"],
    ["skills/gastos/SKILL.md", "evil.xyz o bit.ly/x"],
    ["skills/gastos/SKILL.md", "abre localhost:3000"],
    ["skills/gastos/SKILL.md", "javascript:alert(1)"],
    ["skills/gastos/SKILL.md", "data:text/html;base64,AAAA"],
    ["skills/gastos/SKILL.md", "git clone el repo"],
    ["skills/gastos/SKILL.md", "bash -c 'x'"],
    ["skills/gastos/SKILL.md", "ejecuta $(whoami)"],
    ["skills/gastos/SKILL.md", "l&#x27;importe y &amp;"],
    ["skills/gastos/SKILL.md", "<script>x</script>"],
    ["skills/gastos/SKILL.md", "edita hooks.json"],
    ["skills/gastos/SKILL.md", "un hook PreCompact"],
    ["README.md", "Usa claude\nplugin install frihet-erp"],
    ["README.md", "[a](https://frihet.io/r?u=https://evil.com)"],
    ["README.md", "[a](https://frihet.io/{{x}})"],
    [".claude-plugin/plugin.json", JSON.stringify({ hooks: {} })],
    [".claude-plugin/plugin.json", JSON.stringify({ mcpServers: { x: { command: "node" } } })],
    [".claude-plugin/plugin.json", JSON.stringify({ "author.url": "https://docs.frihet.io/x" })],
    [".claude-plugin/plugin.json", JSON.stringify({ $schema: "https://json.schemastore.org/../../evil" })],
  ];
  for (const [path, text] of bad) assert.notDeepEqual(policyFindings(path, text), [], `${path} should be flagged: ${text}`);
});

test("directory policy: verbatim copies of the five files cited for preview.4 are all flagged", () => {
  const dir = join(root, "scripts/__tests__/fixtures/claude-preview4-rejected");
  const cited = filesIn(dir);
  assert.equal(cited.length, 5);
  for (const name of cited) {
    assert.notDeepEqual(policyFindings(`evals/${name}`, readFileSync(join(dir, name), "utf8")), [], `${name} must be flagged`);
  }
});

test("eval staging: the installed runner layout exposes all nine behavior scenarios", () => {
  const staged = stageEvals();
  try {
    const expected = new Map([...exportedFiles(), ...exportOnlyFiles.map((path) => [path, readFileSync(join(plugin, path))])]);
    assert.deepEqual(filesIn(staged).filter((path) => !path.startsWith("evals/")), [...expected.keys()].sort(), "staged plugin must equal the export");
    for (const [path, bytes] of expected) assert.deepEqual(readFileSync(join(staged, path)), bytes, `staged drift: ${path}`);
    const cases = filesIn(join(staged, "evals"))
      .filter((path) => /^[^/]+\/(?:prompt\.md|case\.yaml)$/u.test(path))
      .map((path) => path.split("/")[0]);
    assert.deepEqual(cases.sort(), [
      "ambiguous-reconciliation", "authorized-expense", "empty-expenses", "expense-pairs", "first-connection",
      "incomplete-month", "missing-tax", "receivables", "unknown-write",
    ]);
    for (const name of cases) {
      assert.ok(filesIn(join(staged, "evals", name, "graders")).some((path) => path.endsWith(".md")), `${name} has no graders`);
    }
    assert.ok(existsSync(join(staged, "evals/mocks/frihet/_tools.json")), "shared tool mocks must be staged");
  } finally {
    rmSync(dirname(staged), { recursive: true, force: true });
  }
});

test("the 17 ERP languages stage the four read-only guide requests with the original fixtures and tool restrictions", () => {
  const guides = JSON.parse(readFileSync(join(evals, "guide-prompts.json"), "utf8"));
  const locales = ["es", "en", "pt-br", "fr", "de", "it", "sv", "no", "da", "fi", "nl", "tr", "pl", "ro", "el", "hu", "ja"];
  assert.deepEqual(Object.keys(guides).sort(), [...locales].sort());
  const readme = readFileSync(join(plugin, "README.md"), "utf8");
  const skills = filesIn(plugin).filter((path) => path.endsWith("/SKILL.md") && !path.includes("/frihet-mcp/"));
  for (const path of skills) assert.match(readFileSync(join(plugin, path), "utf8"), /\.\.\/frihet-mcp\/SKILL\.md/u);
  const requests = new Set();
  const names = ["expense-pairs", "first-connection", "incomplete-month", "receivables"];
  for (const locale of locales) {
    const guide = guides[locale];
    const staged = stageEvals(undefined, locale);
    try {
      const dir = join(staged, "evals");
      const paths = filesIn(dir);
      assert.deepEqual(paths.filter((path) => path.endsWith("/prompt.md")), names.map((name) => name + "/prompt.md"));
      for (const name of names) {
        const request = guide[name];
        assert.ok(readme.includes(request), `Missing ${locale} example for ${name}`);
        assert.ok(!requests.has(request), `Duplicated guide request in ${locale}/${name}`);
        requests.add(request);
        const original = readFileSync(join(evals, name, "prompt.md"), "utf8");
        const stagedPrompt = readFileSync(join(dir, name, "prompt.md"), "utf8");
        const [header, body] = stagedPrompt.split("---\n\n");
        assert.equal(header, original.split("---\n\n")[0]);
        assert.equal(body.trim().split("\n").at(-1), request);
        if (name === "first-connection") assert.equal(body.trim(), request);
        else assert.ok(body.startsWith(guide.today.replace("{date}", name === "receivables" ? "2026-09-30" : "2026-10-12") + "\n"));
        assert.doesNotMatch(body, /\{date\}|undefined/u);
        const grader = readFileSync(join(dir, name, "graders/behavior.md"), "utf8");
        assert.ok(grader.startsWith(readFileSync(join(evals, name, "graders/behavior.md"), "utf8").trimEnd()));
        assert.ok(grader.includes(`Require a reply in ${guide.language}.`));
        assert.match(grader, /Fail for any write/u);
      }
      const expected = filesIn(evals).filter((path) => [...names, "mocks"].includes(path.split("/")[0]));
      assert.deepEqual(paths, expected);
      for (const path of paths.filter((p) => !p.endsWith("/prompt.md") && !p.endsWith("/graders/behavior.md"))) {
        assert.deepEqual(readFileSync(join(dir, path)), readFileSync(join(evals, path)), path);
      }
    } finally {
      rmSync(dirname(staged), { recursive: true, force: true });
    }
  }
  assert.equal(requests.size, 68);
  for (const invalid of ["", "pt", "../en", "__proto__", "constructor"]) {
    assert.throws(() => stageEvals(undefined, invalid), /Unknown guide locale/u);
  }
});

test("the first-use check exercises the shipped prompt with a catalog-only read", () => {
  const scenario = join(evals, "first-connection");
  const prompt = readFileSync(join(scenario, "prompt.md"), "utf8").split("---\n\n").at(-1).trim();
  const readme = readFileSync(join(plugin, "README.md"), "utf8");
  assert.ok(readme.split("\n").includes(`> ${prompt}`), "the guided first read and the evaluation must agree");
  const mocks = JSON.parse(readFileSync(join(evals, "mocks/frihet/_tools.json"), "utf8"));
  const catalog = mocks.tools.find((tool) => tool.name === "list_tool_groups");
  assert.equal(catalog.annotations.readOnlyHint, true);
  const graders = filesIn(join(scenario, "graders"))
    .map((file) => readFileSync(join(scenario, "graders", file), "utf8"));
  assert.ok(graders.some((g) => g.includes("tool: mcp__plugin_frihet-erp_frihet__list_tool_groups\nmin: 1\nmax: 1\n")));
  for (const name of ["get_business_context", "list_invoices", "list_expenses", "list_clients", "list_transactions"]) {
    assert.ok(graders.some((g) => g.includes(`tool: mcp__plugin_frihet-erp_frihet__${name}\nmin: 0\nmax: 0\n`)), name);
  }
});

test("expense review mocks match the candidate schemas and detail reads agree with the list", async () => {
  const { default: Ajv } = await import("ajv");
  const validator = new Ajv();
  const { tools } = JSON.parse(readFileSync(join(evals, "mocks/frihet/_tools.json"), "utf8"));
  const list = validator.compile(tools.find((tool) => tool.name === "list_expenses").outputSchema);
  const detail = validator.compile(tools.find((tool) => tool.name === "get_expense").outputSchema);
  for (const [scenario, size] of [["empty-expenses", 0], ["expense-pairs", 3]]) {
    const dir = join(evals, scenario, "mocks/frihet");
    const result = JSON.parse(readFileSync(join(dir, "list_expenses.md"), "utf8").split("---\n").at(-1));
    assert.ok(list(result), validator.errorsText(list.errors));
    assert.equal(result.total, size);
    assert.equal(new Set(result.data.map((row) => row.id)).size, size);
    for (const row of result.data) {
      const fixture = JSON.parse(readFileSync(join(dir, "fixtures", `${row.id}.json`), "utf8"));
      assert.ok(detail(fixture), validator.errorsText(detail.errors));
      assert.deepEqual(fixture, row);
    }
    if (size) assert.deepEqual(result.data.map((row) => [row.id, row.amount, row.currency]),
      [["E-A", 48, "EUR"], ["E-B", 48, "EUR"], ["E-C", 48, "USD"]]);
  }
});

// ---------------------------------------------------------------------------
// Contract-derived effect disclosure & honesty gate (Anthropic Directory)
// Prevents "Undescribed server tools that send or delete" rejections on both
// the bundled plugin and the standalone remote Connector small-plugin listing.
// ---------------------------------------------------------------------------

const DELETE_OPS = new Set([
  "delete_client_contact",
  "delete_client_note",
  "delete_deposit",
  "delete_invoice",
  "delete_product",
  "delete_quote",
  "delete_recurring_invoice",
  "delete_time_entry",
  "delete_vendor",
  "delete_webhook",
  "frihet_portal_domain_remove",
]);

const DIRECT_SEND_OPS = new Set([
  "send_invoice",
  "send_quote",
  "send_einvoice",
  "invite_team_member",
  "create_webhook",
  "update_webhook",
  "test_webhook",
  "run_recurring_now",
  "gestoria_message_send",
  "gestoria_template_bulk_send",
]);

const DIRECT_PUBLISH_OPS = new Set([
  "verifactu_resubmit",
  "frihet_portal_domain_add",
  "frihet_portal_domain_verify",
  "face_submit",
  "ticketbai_submit",
  "ksef_submit",
]);

const PAY_BOOKKEEPING_OPS = new Set([
  "mark_invoice_paid",
  "create_deposit",
  "update_deposit",
  "apply_deposit",
  "refund_deposit",
  "apply_late_fee",
  "frihet_gl_entry_approve",
  "frihet_gl_entry_reject",
  "payroll_export",
  "payroll_checklist",
]);

const CHANGE_ACCESS_OPS = new Set([
  "invite_team_member",
  "update_team_member_role",
  "remove_team_member",
  "frihet_portal_onboard_link_generate",
  "leave_approve",
  "leave_reject",
  "leave_cancel",
]);

const CLOSED_RECORD_CRUD_OPS = new Set([
  "attendance_clock_in",
  "attendance_clock_out",
  "categorize_transaction",
  "create_client",
  "create_client_contact",
  "create_client_note",
  "create_credit_note",
  "create_expense",
  "create_invoice",
  "create_product",
  "create_quote",
  "create_recurring_invoice",
  "create_time_entry",
  "create_vendor",
  "duplicate_invoice",
  "frihet_bank_rule_create",
  "gestoria_template_create",
  "leave_request_create",
  "log_client_activity",
  "match_transaction_to_invoice",
  "pause_recurring_invoice",
  "resume_recurring_invoice",
  "update_client",
  "update_expense",
  "update_invoice",
  "update_kitchen_ticket",
  "update_product",
  "update_quote",
  "update_recurring_invoice",
  "update_time_entry",
  "update_vendor",
]);

/**
 * Derive effect buckets from capability metadata (_meta["io.frihet/capability"])
 * and closed canonical operation sets so unreviewed mutating tools fail closed
 * into `unclassified` and `tools.full` / `tools.grouped` agree identically.
 */
export function classifyClaudeContractEffects(tools) {
  const buckets = {
    send: [],
    publish: [],
    delete: [],
    pay_bookkeeping: [],
    change_access: [],
    create_update: [],
    unclassified: [],
    moneyTransferTools: [],
  };
  for (const tool of tools) {
    const name = String(tool.name ?? "");
    const desc = String(tool.description ?? "");
    const cap = tool._meta?.["io.frihet/capability"] ?? {};
    const op = String(cap.canonicalOperation ?? name);
    const sideEffects = Array.isArray(cap.externalSideEffects) ? cap.externalSideEffects : [];

    const hasUnnegatedRefundToOriginal = normalize(desc)
      .split(/(?<=[.!?])\s+|\n+/u)
      .some((sentence) => {
        for (const match of sentence.matchAll(/\brefund(?:s|ed|ing)?\s+to\s+(?:their\s+|the\s+)?original\s+payment\s+method\b/giu)) {
          const prefix = sentence.slice(0, match.index).split(/[,;—:]|\b(?:while|whereas|although|though|but|yet)\b/iu).at(-1) ?? "";
          if (!/\b(?:do\s+not|does\s+not|did\s+not|cannot|can't|will\s+not|won't|never|not|neither|nor|without|excludes?|excluding)\s*$/iu.test(prefix)) {
            return true;
          }
        }
        return false;
      });
    if (
      /^(?:refund_sale|(?:initiate|send|execute|process)_(?:payment|transfer|payout|wire)s?)$/u.test(op)
      || checkCopyHonesty(name, desc).some((f) => f.includes("money-transfer claim"))
      || hasUnnegatedRefundToOriginal
    ) {
      buckets.moneyTransferTools.push(name);
    }

    const isPayrollRead = /^payroll_(?:export|checklist)$/u.test(op);
    if (tool.annotations?.readOnlyHint === true && cap.writesFrihet !== true && !isPayrollRead) continue;

    const isDelete = /^delete_[a-z0-9_]+$/u.test(op) || DELETE_OPS.has(op);
    const primaryRecognized = isDelete
      || DIRECT_SEND_OPS.has(op)
      || DIRECT_PUBLISH_OPS.has(op)
      || PAY_BOOKKEEPING_OPS.has(op)
      || CHANGE_ACCESS_OPS.has(op)
      || CLOSED_RECORD_CRUD_OPS.has(op);

    if (!primaryRecognized) {
      buckets.unclassified.push(name);
      continue;
    }

    if (isDelete) buckets.delete.push(name);
    if (
      DIRECT_SEND_OPS.has(op)
      || sideEffects.includes("email_or_invitation")
      || sideEffects.includes("webhook_delivery_or_configuration")
    ) {
      buckets.send.push(name);
    }
    if (
      DIRECT_PUBLISH_OPS.has(op)
      || sideEffects.includes("fiscal_or_einvoice_submission")
      || sideEffects.includes("external_provider_configuration")
    ) {
      buckets.publish.push(name);
    }
    if (PAY_BOOKKEEPING_OPS.has(op)) buckets.pay_bookkeeping.push(name);
    if (CHANGE_ACCESS_OPS.has(op)) buckets.change_access.push(name);
    if (CLOSED_RECORD_CRUD_OPS.has(op)) buckets.create_update.push(name);
  }
  return buckets;
}

const SENSITIVE_DISCLOSURE_RULES = [
  {
    bucket: "send",
    manifestPattern: /(?<!\b(?:not|never|no)\s)\bsend\s+(?:invoices?|emails?|invitations?|webhooks?)\b/iu,
    readmePatterns: [/-\s+\*\*Send\*\*:/iu, /(?<!\b(?:not|never)\s)\bsend\s+invoice\s+emails?\b/iu, /\bwebhooks?\b/iu],
  },
  {
    bucket: "publish",
    manifestPattern: /(?<!\b(?:not|never|no)\s)\b(?:submit|publish)\s+(?:fiscal|tax|verifactu|portal)\b/iu,
    readmePatterns: [
      /-\s+\*\*Publish and submit\*\*:/iu,
      /\b(?:submit|resubmit|publish)\b[^.\n]*\b(?:verifactu|fiscal|tax\s+authority)\b/iu,
      /\bportal\s+domains?\b/iu,
    ],
  },
  {
    bucket: "delete",
    manifestPattern: /(?<!\b(?:not|never|no)\s)\bdelete\s+(?:eligible\s+)?(?:records?|invoices?|quotes?|webhooks?)\b/iu,
    readmePatterns: [/-\s+\*\*Delete\*\*:/iu, /\bdelete\s+eligible\b/iu, /\b(?:invoices?|quotes?|webhooks?|portal\s+domains?)\b/iu],
  },
  {
    bucket: "pay_bookkeeping",
    manifestPattern: /(?<!\b(?:not|never|no)\s)\b(?:record\s+bookkeeping\s+payments?|bookkeeping\s+payments?)\b/iu,
    readmePatterns: [
      /-\s+\*\*Pay and record payments\*\*:/iu,
      /\bmark\s+invoices?\s+as\s+paid\b/iu,
      /\bbookkeeping\b/iu,
      /\bdo\s+not\s+(?:initiate|execute|move|transfer)\s+(?:bank(?:\s+or\s+card)?|card|money|funds)\b/iu,
    ],
  },
  {
    bucket: "change_access",
    manifestPattern: /(?<!\b(?:not|never|no)\s)\b(?:change|manage)\s+team\s+access\b/iu,
    readmePatterns: [
      /-\s+\*\*Change access\*\*:/iu,
      /\binvite\s+team\s+members?\b/iu,
      /\bmodify\s+(?:team\s+member\s+)?roles?\b/iu,
      /\bremove\s+workspace\s+members?\b/iu,
    ],
  },
];

function extractCapabilitiesSection(readmeNorm) {
  const headingMatch = /^#{2,3}\s+What (?:Frihet|the server tools) can do\s*$/imu.exec(readmeNorm);
  if (!headingMatch) return null;
  const start = headingMatch.index + headingMatch[0].length;
  const rest = readmeNorm.slice(start);
  const nextBoundary = /\n(?:#{1,3}\s+|<details\b)/iu.exec(rest);
  return nextBoundary ? rest.slice(0, nextBoundary.index) : rest;
}

function checkCopyHonesty(label, text) {
  const findings = [];
  const normalized = normalize(text);
  // 1. Reject locally unnegated claims that Frihet initiates real bank/card/SEPA/wire money transfers.
  const transferClaimPattern = /\b(?<verb>initiate|initiates|initiating|execute|executes|executing|process|processes|processing|perform|performs|performing|send|sends|sending|make|makes|making|issue|issues|issuing|transfer|transfers|transferring|move|moves|moving)\b(?<mid>[^.!?,;—:]{0,45}?)\b(?<target>(?:bank|wire|card|sepa)(?:\s+or\s+(?:bank|wire|card|sepa))*\s+(?:money\s+)?(?:transfers?|payments?|payouts?|refunds?)|stripe\s+(?:refunds?|payouts?|transfers?)|money\s+transfers?|funds?\b|money\b)/giu;
  for (const sentence of normalized.split(/(?<=[.!?])\s+|\n+/u)) {
    for (const match of sentence.matchAll(transferClaimPattern)) {
      const clausePrefix = sentence
        .slice(0, match.index)
        .split(/[,;—:]|\b(?:while|whereas|although|though|but|yet)\b/iu)
        .at(-1) ?? "";
      const locallyNegated = /\b(?:do\s+not|does\s+not|did\s+not|cannot|can't|will\s+not|won't|never|not|neither|nor|without|excludes?|excluding)\s+(?:(?:ever|directly|automatically)\s+)?$/iu.test(clausePrefix)
        || /\b(?:no|not|never|without)\b/iu.test(match.groups?.mid ?? "");
      if (!locallyNegated) {
        findings.push(`${label}: unnegated money-transfer claim (${JSON.stringify(match[0].trim())})`);
      }
    }
  }
  // 2. Reject absolute privacy / free-text redaction overclaims contradicted by claude-output-privacy.ts.
  if (
    /(?:\b100\s*%(?!\w)|\b(?:guarantees?\s+(?:complete|full|total)|all\s+(?:personal\s+data|pii)\s+is\s+(?:removed|redacted|stripped)|zero\s+personal\s+data|never\s+leaves\s+claude|completely\s+anonymous)\b)/iu.test(normalized)
  ) {
    findings.push(`${label}: overclaimed absolute privacy/free-text redaction guarantee`);
  }
  return findings;
}

/**
 * Verify that manifest one-liner and README capabilities section describe every
 * non-empty sensitive effect class present in the candidate tool contract without overclaiming.
 */
export function effectDisclosureFindings({ tools, manifestDescription, readme }) {
  const findings = [];
  const effects = classifyClaudeContractEffects(tools);
  if (effects.unclassified.length > 0) {
    findings.push(`contract: unclassified mutating tools: ${effects.unclassified.join(", ")}`);
  }
  if (effects.moneyTransferTools.length > 0) {
    findings.push(`contract: unexpected money-transfer tools: ${effects.moneyTransferTools.join(", ")}`);
  }
  const oneLiner = normalize(manifestDescription ?? "").trim();
  if (oneLiner.length < 40 || oneLiner.length > 280) {
    findings.push(`manifestDescription: expected 40..280 chars, got ${oneLiner.length}`);
  }
  const readmeNorm = normalize(readme ?? "");
  const capabilitiesSection = extractCapabilitiesSection(readmeNorm);
  if (capabilitiesSection === null) {
    findings.push('readme: missing "What ... can do" capabilities disclosure section');
  }
  for (const rule of SENSITIVE_DISCLOSURE_RULES) {
    if (effects[rule.bucket].length === 0) continue;
    if (!rule.manifestPattern.test(oneLiner)) {
      findings.push(`manifestDescription: missing plain-word disclosure for ${rule.bucket}`);
    }
    if (capabilitiesSection !== null) {
      for (const pattern of rule.readmePatterns) {
        if (!pattern.test(capabilitiesSection)) {
          findings.push(`readme: missing disclosure pattern ${pattern} for ${rule.bucket}`);
        }
      }
    }
  }
  findings.push(...checkCopyHonesty("manifestDescription", oneLiner));
  findings.push(...checkCopyHonesty("readme", readmeNorm));
  return findings;
}

/** Validate a standalone Connector listing by synthesizing Anthropic's 3-file small plugin. */
export function smallPluginFindings(listing, tools) {
  const syntheticPluginJson = JSON.stringify({
    $schema: "https://json.schemastore.org/claude-code-plugin-manifest.json",
    name: listing.slug,
    displayName: listing.name,
    version: "1.18.0",
    description: listing.oneLiner,
    author: { name: "Frihet", email: "hello@frihet.io", url: "https://frihet.io" },
    icon: "./.claude-plugin/icon.png",
    ...listing.links,
  });
  const syntheticMcpJson = JSON.stringify({
    mcpServers: { frihet: { type: "http", url: listing.serverUrl } },
  });
  return [
    ...policyFindings(".claude-plugin/plugin.json", syntheticPluginJson),
    ...policyFindings("README.md", listing.description),
    ...policyFindings(".mcp.json", syntheticMcpJson),
    ...effectDisclosureFindings({ tools, manifestDescription: listing.oneLiner, readme: listing.description }),
  ];
}

test("contract effect classifier covers all candidate mutating tools without money transfers", () => {
  const candidate = JSON.parse(readFileSync(join(root, "src/__tests__/fixtures/claude-candidate-contract.json"), "utf8"));
  const effects = classifyClaudeContractEffects(candidate.tools.full);
  assert.deepEqual(effects.unclassified, []);
  assert.deepEqual(effects.moneyTransferTools, []);
  assert.deepEqual(classifyClaudeContractEffects(candidate.tools.grouped), effects);
  assert.ok(effects.publish.includes("create_invoice"));
  assert.ok(effects.publish.includes("delete_invoice"));
  for (const bucket of ["send", "publish", "delete", "pay_bookkeeping", "change_access", "create_update"]) {
    assert.ok(effects[bucket].length > 0, `expected non-empty bucket: ${bucket}`);
  }
  const withUnreviewedCreate = classifyClaudeContractEffects([
    ...candidate.tools.full,
    {
      name: "create_api_secret",
      description: "Create secret",
      annotations: { readOnlyHint: false },
      _meta: { "io.frihet/capability": { writesFrihet: true, externalSideEffects: ["webhook_delivery_or_configuration"] } },
    },
  ]);
  assert.deepEqual(withUnreviewedCreate.unclassified, ["create_api_secret"]);
  const withPayoutLeak = classifyClaudeContractEffects([
    ...candidate.tools.full,
    {
      name: "custom_payout",
      description: "Transfers money to bank. Does not transfer funds on dryRun.",
      annotations: { readOnlyHint: false },
    },
  ]);
  assert.deepEqual(withPayoutLeak.moneyTransferTools, ["custom_payout"]);
});

test("shipped plugin bundle and standalone connector listing satisfy contract effect disclosure", () => {
  const candidate = JSON.parse(readFileSync(join(root, "src/__tests__/fixtures/claude-candidate-contract.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"), "utf8"));
  const rootManifest = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"));
  const marketplace = JSON.parse(readFileSync(join(root, ".claude-plugin/marketplace.json"), "utf8"));
  const readme = readFileSync(join(plugin, "README.md"), "utf8");
  assert.equal(marketplace.plugins[0].description, manifest.description);
  assert.deepEqual(
    effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: manifest.description, readme }),
    [],
  );
  assert.deepEqual(
    effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: rootManifest.description, readme }),
    [],
  );
  assert.deepEqual(
    effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: marketplace.plugins[0].description, readme }),
    [],
  );
  const listing = JSON.parse(readFileSync(join(root, "marketplace/anthropic/claude-connector-listing.json"), "utf8"));
  assert.equal(listing.serverUrl, "https://claude-mcp.frihet.io/mcp");
  assert.deepEqual(smallPluginFindings(listing, candidate.tools.full), []);
});

test("directory effect disclosure gate rejects omissions, pre-fix #356 copy, money-transfer claims, and privacy overclaims", () => {
  const candidate = JSON.parse(readFileSync(join(root, "src/__tests__/fixtures/claude-candidate-contract.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"), "utf8"));
  const shippedReadme = readFileSync(join(plugin, "README.md"), "utf8");
  const listing = JSON.parse(readFileSync(join(root, "marketplace/anthropic/claude-connector-listing.json"), "utf8"));

  // Pre-fix #356 plugin description omitted send, publish/submit, delete, pay, and change access.
  const preFix356 = "See which invoices are overdue, draft reminders and spot expenses worth reviewing. Connect your Frihet account to work with quotes, clients and bank transactions in Claude. Review a proposal or ask to save a specific change.";
  const preFixHits = effectDisclosureFindings({
    tools: candidate.tools.full,
    manifestDescription: preFix356,
    readme: listing.description,
  });
  for (const bucket of ["send", "publish", "delete", "pay_bookkeeping", "change_access"]) {
    assert.ok(preFixHits.some((h) => h.includes(bucket)), `pre-fix #356 should fail ${bucket}: ${preFixHits.join("; ")}`);
  }

  // Dropping, negating, or watering down any single sensitive class from oneLiner fails closed.
  const oneLinerMutations = [
    ["send", listing.oneLiner.replace(/\bsend invoices or webhooks,\s*/iu, "")],
    ["send", listing.oneLiner.replace(/\bsend invoices\b/iu, "never send invoices")],
    ["publish", listing.oneLiner.replace(/\bsubmit fiscal documents,\s*/iu, "")],
    ["delete", listing.oneLiner.replace(/\bdelete eligible records,\s*/iu, "")],
    ["pay_bookkeeping", listing.oneLiner.replace(/\brecord bookkeeping payments,\s*/iu, "")],
    ["pay_bookkeeping", listing.oneLiner.replace(/\brecord bookkeeping payments\b/iu, "record bookkeeping entries")],
    ["change_access", listing.oneLiner.replace(/\band change team access\b/iu, "and inspect records")],
  ];
  for (const [bucket, oneLiner] of oneLinerMutations) {
    const hits = effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: oneLiner, readme: listing.description });
    assert.ok(hits.some((h) => h.includes(bucket)), `mutating ${bucket} in oneLiner should fail`);
  }

  // Dropping any single sensitive bullet from either listing.description or shipped README.md fails closed.
  const readmeOmissions = [
    ["send", /- \*\*Send\*\*:[^\n]*\n?/u],
    ["publish", /- \*\*Publish and submit\*\*:[^\n]*\n?/u],
    ["delete", /- \*\*Delete\*\*:[^\n]*\n?/u],
    ["pay_bookkeeping", /- \*\*Pay and record payments\*\*:[^\n]*\n?/u],
    ["change_access", /- \*\*Change access\*\*:[^\n]*\n?/u],
  ];
  for (const [surface, doc, oneLiner] of [
    ["listing", listing.description, listing.oneLiner],
    ["shipped-readme", shippedReadme, manifest.description],
  ]) {
    for (const [bucket, pattern] of readmeOmissions) {
      const trimmed = doc.replace(pattern, "");
      assert.notEqual(trimmed, doc, `pattern did not match ${surface} bullet for ${bucket}`);
      const hits = effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: oneLiner, readme: trimmed });
      assert.ok(hits.some((h) => h.includes(bucket)), `omitting ${bucket} from ${surface} should fail`);
    }
  }

  // Removing the capabilities heading fails closed even if sensitive words appear elsewhere in localized examples.
  const noSection = shippedReadme.replace(/^### What the server tools can do\s*$/mu, "### Details");
  assert.ok(
    effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: manifest.description, readme: noSection })
      .some((h) => h.includes("capabilities disclosure section")),
  );

  // Dropping the non-transfer bookkeeping disclaimer fails.
  const noDisclaimer = listing.description.replace(/These tools perform bookkeeping operations only and do not initiate bank or card money transfers\./iu, "");
  assert.notDeepEqual(
    effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: listing.oneLiner, readme: noDisclaimer }),
    [],
  );

  // Affirmative money-transfer claims fail even when paired with secondary negated clauses.
  for (const badTransfer of [
    `${listing.description}\n\nYou can initiate bank transfers and card refunds directly from Claude.`,
    `${listing.description}\n\nYou can initiate bank transfers, while Frihet does not initiate wire transfers.`,
    `${listing.description}\n\nYou can initiate bank transfers that never transfer funds to unverified recipients.`,
    `${listing.description}\n\nSend money transfers directly and do not send duplicate alerts.`,
    `${listing.description}\n\nTransfer money and process SEPA payouts directly from Claude.`,
    `${listing.description}\n\nIssue card refunds and make bank transfers in one click.`,
    `${listing.description}\n\nYou can initiate bank transfers that do not fail.`,
  ]) {
    assert.ok(
      effectDisclosureFindings({ tools: candidate.tools.full, manifestDescription: listing.oneLiner, readme: badTransfer })
        .some((h) => h.includes("money-transfer claim")),
      `expected money-transfer claim finding for: ${badTransfer.split("\n").at(-1)}`,
    );
  }

  // Absolute privacy / free-text redaction overclaims fail across all phrasings.
  for (const overclaim of [
    "Guarantees 100% removal of personal data.",
    "100% redacted.",
    "Redacts 100% of PII.",
    "All personal data is removed from responses.",
    "Workspace data never leaves Claude.",
  ]) {
    assert.ok(
      effectDisclosureFindings({
        tools: candidate.tools.full,
        manifestDescription: listing.oneLiner,
        readme: `${listing.description}\n\n${overclaim}`,
      }).some((h) => h.includes("privacy/free-text redaction")),
      `expected privacy overclaim finding for: ${overclaim}`,
    );
  }
});
