#!/usr/bin/env node
// Static gate for the public "Open in Colab" notebooks in examples/colab/.
// The execution gate (scripts/run-colab-notebooks.mjs) proves they run; this one
// proves they are safe and current to PUBLISH:
//   - valid nbformat 4, no outputs, execution_count null (outputs leak data and rot)
//   - no secret-looking strings, in notebooks or in the READMEs
//   - every `@frihet/mcp-server@X` pin == package.json version, and no unpinned launch
//   - `mcp==X` pip pin == examples/colab/requirements-ci.txt (what CI executes)
//   - Colab badge URLs resolve to files that exist, with the right repo/branch/path
//   - notebook 02 (live account) can only call tools the SERVER marks read-only. The
//     read-only set is read from the built server (tools/list readOnlyHint, minus
//     dist/effect-policy.js WRITE_EFFECTS), never hardcoded here.
// Needs dist/ for the read-only set (npm run build).
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COLAB_DIR = "examples/colab";
const BADGE_PREFIX = "https://colab.research.google.com/github/Frihet-io/frihet-mcp/blob/main/examples/colab/";
// The reference live-account notebook. Any notebook other than DEMO_NOTEBOOK is held to the same rules.
export const LIVE_NOTEBOOK = "02-connect-your-account.ipynb";
export const DEMO_NOTEBOOK = "01-quickstart-demo.ipynb";

// Same families as scripts/no-public-leak.sh (private keys, ghp_/github_pat_), widened to the
// credentials a notebook could plausibly hold. Reports the pattern NAME, never the matched text.
const PLACEHOLDER = /^(?:fri_your_key_here|<[^>\n]*>|\$\{?\w+\}?|\.\.\.|xxx+)$/iu;
export const SECRET_PATTERNS = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/u],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}/u],
  ["frihet api key", /\bfri_[A-Za-z0-9_-]{20,}/u],
  ["sk- key", /\bsk-[A-Za-z0-9_-]{20,}/u],
  ["aws key id", /\bAKIA[0-9A-Z]{16}\b/u],
  ["google api key", /\bAIza[0-9A-Za-z_-]{35}/u],
  ["slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/u],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u],
  ["bearer token", /\b(?:Bearer|Authorization:)\s+[A-Za-z0-9._~+/=-]{20,}/u],
  ["credential assignment", /\b(?:api[_-]?key|secret|token|password|passwd)\w*["']?\s*[:=]\s*["'][^"'\s]{12,}["']/iu],
  ["IBAN", /\b(?!ES9121000418450200051332\b)[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,3})?\b/u],
  ["personal e-mail", /[\w.+-]+@(?!(?:example\.(?:com|org|net)|frihet\.io)\b)[\w-]+\.[A-Za-z]{2,}/u],
];

/** Names (not values) of the secret patterns that match `text`. */
export function findSecrets(text) {
  const hits = SECRET_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
  for (const m of text.matchAll(/\bFRIHET_API_KEY\s*=\s*["']?([^\s"'`\\]+)/gu)) {
    if (!PLACEHOLDER.test(m[1])) hits.push("FRIHET_API_KEY assignment");
  }
  return hits;
}

const asText = (source) => (Array.isArray(source) ? source.join("") : typeof source === "string" ? source : null);

/** Structural problems of a parsed notebook (nbformat 4: shape, outputs, execution counts, output-bearing metadata). */
export function checkStructure(nb) {
  const p = [];
  if (nb === null || typeof nb !== "object" || Array.isArray(nb)) return ["not a JSON object"];
  if (nb.nbformat !== 4) p.push(`nbformat must be 4, got ${JSON.stringify(nb.nbformat)}`);
  if (!Number.isInteger(nb.nbformat_minor) || nb.nbformat_minor < 4) p.push("nbformat_minor must be an integer >= 4");
  if (nb.metadata === null || typeof nb.metadata !== "object" || Array.isArray(nb.metadata)) p.push("metadata must be an object");
  else if ("widgets" in nb.metadata) p.push("metadata.widgets carries widget output state");
  if (!Array.isArray(nb.cells) || nb.cells.length === 0) return [...p, "cells must be a non-empty array"];
  const ids = new Set();
  nb.cells.forEach((cell, i) => {
    const at = `cell ${i + 1}`;
    if (cell === null || typeof cell !== "object") return p.push(`${at}: not an object`);
    if (!["markdown", "code", "raw"].includes(cell.cell_type)) p.push(`${at}: bad cell_type ${JSON.stringify(cell.cell_type)}`);
    if (asText(cell.source) === null || (Array.isArray(cell.source) && cell.source.some((s) => typeof s !== "string"))) p.push(`${at}: source must be a string or string[]`);
    if (cell.metadata === null || typeof cell.metadata !== "object") p.push(`${at}: metadata must be an object`);
    else if (cell.metadata.colab && ("outputId" in cell.metadata.colab || "executionInfo" in cell.metadata.colab)) p.push(`${at}: Colab output metadata (outputId/executionInfo)`);
    if ("attachments" in cell) p.push(`${at}: attachments (embedded files)`);
    if (nb.nbformat_minor >= 5) {
      if (typeof cell.id !== "string" || cell.id === "") p.push(`${at}: missing id (nbformat_minor >= 5)`);
      else if (ids.has(cell.id)) p.push(`${at}: duplicate id ${cell.id}`);
      else ids.add(cell.id);
    }
    if (cell.cell_type === "code") {
      if (!Array.isArray(cell.outputs)) p.push(`${at}: code cell needs an outputs array`);
      else if (cell.outputs.length > 0) p.push(`${at}: has ${cell.outputs.length} output(s); commit notebooks without outputs`);
      if (cell.execution_count !== null) p.push(`${at}: execution_count must be null, got ${JSON.stringify(cell.execution_count)}`);
    } else if ("outputs" in cell || "execution_count" in cell) p.push(`${at}: non-code cell has outputs/execution_count`);
  });
  return p;
}

const codeOf = (nb) => nb.cells.filter((c) => c.cell_type === "code").map((c) => asText(c.source) ?? "");
const markdownOf = (nb) => nb.cells.filter((c) => c.cell_type !== "code").map((c) => asText(c.source) ?? "");

/** Pins: server version, launch pinning, pip pins vs the CI requirements file. */
export function checkPins(nb, { version, requirementsMcp }) {
  const p = [];
  const code = codeOf(nb);
  const launches = code.flatMap((s) => [...s.matchAll(/@frihet\/mcp-server(@[^\s"'`)]*)?/gu)]);
  if (launches.length === 0) p.push("no `@frihet/mcp-server@<version>` launch command in any code cell");
  for (const [whole, pin] of launches) {
    if (pin !== `@${version}`) p.push(`code launches ${whole}; must be @frihet/mcp-server@${version} (package.json version)`);
  }
  for (const text of markdownOf(nb)) {
    for (const [whole, pin] of text.matchAll(/@frihet\/mcp-server(@\d[^\s"'`)]*)/gu)) {
      if (pin !== `@${version}`) p.push(`markdown mentions ${whole}; must be @${version}`);
    }
  }
  const mcpPins = [];
  for (const s of code) {
    for (const [, args] of s.matchAll(/^\s*%?pip install\b(.*)$/gmu)) {
      for (const tok of args.split(/\s+/u).filter((t) => t && !t.startsWith("-"))) {
        const m = /^([A-Za-z0-9_.-]+)==(\S+)$/u.exec(tok);
        if (!m) p.push(`pip install of unpinned package ${JSON.stringify(tok)}; pin with ==`);
        else if (m[1] === "mcp") mcpPins.push(m[2]);
      }
    }
  }
  if (mcpPins.length === 0) p.push("no `pip install mcp==X` pin");
  for (const pin of mcpPins) if (pin !== requirementsMcp) p.push(`pip pin mcp==${pin} differs from ${COLAB_DIR}/requirements-ci.txt (mcp==${requirementsMcp}), the version CI executes`);
  return p;
}

/** Colab URLs must be exactly this repo, main, examples/colab/<existing file>. */
export function checkColabUrls(text, where, exists) {
  const p = [];
  for (const [url] of text.matchAll(/https:\/\/colab\.research\.google\.com\/github\/[^\s)"'<>]+/gu)) {
    if (!url.startsWith(BADGE_PREFIX)) p.push(`${where}: Colab URL outside ${BADGE_PREFIX}: ${url}`);
    else if (!exists(`${COLAB_DIR}/${url.slice(BADGE_PREFIX.length)}`)) p.push(`${where}: badge points to a missing file: ${url}`);
  }
  return p;
}

/** Notebook 01: zero secrets means it must not even look for one. */
export function checkDemo(nb) {
  const code = codeOf(nb).join("\n");
  const p = [];
  if (/google\.colab|userdata|FRIHET_API_KEY|getpass/u.test(code)) p.push("demo notebook must not read secrets or an API key");
  if (!/["']FRIHET_DEMO["']\s*:\s*["']1["']/u.test(code)) p.push('demo notebook must start the server with env {"FRIHET_DEMO": "1"}');
  if (!/os\.environ\.get\(\s*["']FRIHET_MCP_CMD["']/u.test(code)) p.push("demo notebook must honour FRIHET_MCP_CMD via os.environ.get (CI swaps in the local build with it)");
  return p;
}

/**
 * Notebook 02: key only from Colab Secrets, never echoed, and only read-only tools.
 * `readOnly` / `allTools` come from the built server, see loadToolSets().
 */
export function checkLive(nb, { readOnly, allTools, version }) {
  const p = [];
  const code = codeOf(nb);
  const all = code.join("\n");
  // The demo can run a developer build. A process receiving a real key cannot be selected by the environment.
  const pinned = 'StdioServerParameters(command="npx", args=["-y", "@frihet/mcp-server@' + version + '"], env={"FRIHET_API_KEY": API_KEY})';
  const launches = all.match(/\bStdioServerParameters\s*\(/gu) ?? [];
  if (launches.length !== 1 || !all.includes(pinned) || all.includes("FRIHET_MCP_CMD")) p.push("live notebook must use the pinned npx command");
  if (/\bres\.content\b/u.test(all)) p.push("do not display server error payloads in the live notebook");
  if (!/userdata\.get\(\s*["']FRIHET_API_KEY["']\s*\)/u.test(all)) p.push("API key must come from userdata.get('FRIHET_API_KEY') (Colab Secrets)");
  if (/getpass|\binput\s*\(|os\.environ(?:\.get)?\s*[[(]\s*["']FRIHET_API_KEY|os\.getenv\s*\(\s*["']FRIHET_API_KEY/u.test(all)) p.push("API key must not come from input()/getpass/os.environ");
  if (/print\s*\([^)\n]*\b(?:API_KEY|params|userdata\.get)\b|\{\s*(?:API_KEY|params)\b|\brepr\s*\(\s*(?:API_KEY|params)|display\s*\(\s*(?:API_KEY|params)/u.test(all)) p.push("never print the key or the server params (they hold the key)");
  if (/\bconfirm\b/u.test(all)) p.push("live notebook must not mention `confirm` in code: it makes no writes");
  const calls = [...all.matchAll(/\bcall_tool\s*\(/gu)];
  if (calls.length !== 1) p.push(`live notebook must have exactly one call_tool( (inside read_only()), found ${calls.length}`);
  // The guard must be the exact idiom, uncommented, and run BEFORE the call. A neutered guard
  // (`if False and not ...`, `... or True`, a commented-out raise, a guard after the call) is a finding.
  const helper = (code.find((s) => /\bcall_tool\s*\(/u.test(s)) ?? "").replace(/#.*$/gmu, "");
  const guard = /^[ \t]*if not \(\s*hint and hint\.readOnlyHint\s*\):[ \t]*\n[ \t]+raise\b/mu.exec(helper);
  if (!/\bdef read_only\b/u.test(helper) || !guard || guard.index > helper.search(/\bcall_tool\s*\(/u)) {
    p.push("the call_tool( call must sit in read_only(), after the guard `if not (hint and hint.readOnlyHint):` + `raise`");
  }
  const called = [...all.matchAll(/\bread_only\s*\(\s*\w+\s*,\s*["']([^"']+)["']/gu)].map((m) => m[1]);
  if (called.length === 0) p.push("live notebook calls no tool through read_only(session, \"<tool>\", ...)");
  for (const name of called) if (!readOnly.has(name)) p.push(`calls ${name}: ${allTools.has(name) ? "not read-only on the built server" : "no such tool on the built server"}`);
  // Any string literal that names a non-read-only tool is a finding, however it is reached.
  const literals = new Set([...all.matchAll(/["']([a-z][a-z0-9_]+)["']/gu)].map((m) => m[1]));
  for (const name of literals) if (allTools.has(name) && !readOnly.has(name)) p.push(`mentions the non-read-only tool ${name}`);
  return p;
}

/** Everything about one notebook's text. Never echoes secret values. */
export function checkNotebookText(raw, name, ctx) {
  let nb;
  try {
    nb = JSON.parse(raw);
  } catch (error) {
    return [`${name}: invalid JSON (${error.message})`];
  }
  const p = checkStructure(nb);
  if (p.length === 0) {
    p.push(...checkPins(nb, ctx));
    p.push(...checkColabUrls(raw, name, ctx.exists));
    const selfUrl = `${BADGE_PREFIX}${name}`;
    if (!raw.includes(selfUrl)) p.push(`missing its own Open-in-Colab badge ${selfUrl}`);
    if (name === DEMO_NOTEBOOK) p.push(...checkDemo(nb));
    // Every notebook that is not the zero-secret demo is a live-account notebook and gets the read-only rule.
    else p.push(...checkLive(nb, ctx));
  }
  for (const hit of findSecrets(raw)) p.push(`secret-looking string: ${hit}`);
  return p.map((m) => (m.startsWith(name) ? m : `${name}: ${m}`));
}

/** examples/colab/README.md: lists every notebook, secrets, URLs. Root README: links notebook 01. */
export function checkReadmes({ colabReadme, rootReadme, notebooks, exists, version, requirementsMcp }) {
  const p = [];
  for (const [whole, pin] of colabReadme.matchAll(/@frihet\/mcp-server(@\d[^\s"'`)]*)/gu)) if (pin !== `@${version}`) p.push(`${COLAB_DIR}/README.md: mentions ${whole}; must be @${version}`);
  for (const [whole, pin] of colabReadme.matchAll(/\bmcp==(\S+?)(?=[`\s)"']|$)/gu)) if (pin !== requirementsMcp) p.push(`${COLAB_DIR}/README.md: mentions ${whole}; requirements-ci.txt pins mcp==${requirementsMcp}`);
  for (const nbName of notebooks) {
    if (!colabReadme.includes(`${BADGE_PREFIX}${nbName}`)) p.push(`${COLAB_DIR}/README.md: no badge URL for ${nbName}`);
  }
  p.push(...checkColabUrls(colabReadme, `${COLAB_DIR}/README.md`, exists));
  p.push(...checkColabUrls(rootReadme, "README.md", exists));
  if (!rootReadme.includes(`${BADGE_PREFIX}${DEMO_NOTEBOOK}`)) p.push(`README.md: no "Open in Colab" link for ${DEMO_NOTEBOOK}`);
  for (const hit of findSecrets(colabReadme)) p.push(`${COLAB_DIR}/README.md: secret-looking string: ${hit}`);
  return p;
}

/** Read-only set from the built server itself: tools/list readOnlyHint, minus WRITE_EFFECTS. */
export async function loadToolSets(root = ROOT) {
  const entry = join(root, "dist/index.js");
  if (!existsSync(entry)) throw new Error("dist/index.js missing: run `npm run build` first");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { WRITE_EFFECTS } = await import(pathToFileURL(join(root, "dist/effect-policy.js")).href);
  const client = new Client({ name: "check-colab-notebooks", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { PATH: process.env.PATH ?? "", FRIHET_DEMO: "1" }, stderr: "ignore" }));
  try {
    const { tools } = await client.listTools();
    const allTools = new Set(tools.map((t) => t.name));
    const readOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true && !Object.hasOwn(WRITE_EFFECTS, t.name)).map((t) => t.name));
    return { allTools, readOnly };
  } finally {
    await client.close();
  }
}

export function requirementsMcpPin(text) {
  return /^mcp==(\S+)\s*$/mu.exec(text)?.[1] ?? null;
}

export async function checkRepo(root = ROOT, toolSets = undefined) {
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  const exists = (rel) => existsSync(join(root, rel));
  const version = JSON.parse(read("package.json")).version;
  const requirementsMcp = requirementsMcpPin(read(`${COLAB_DIR}/requirements-ci.txt`));
  if (!requirementsMcp) return [`${COLAB_DIR}/requirements-ci.txt: no exact \`mcp==X\` pin`];
  const notebooks = readdirSync(join(root, COLAB_DIR)).filter((f) => f.endsWith(".ipynb")).sort();
  const problems = [];
  for (const required of [DEMO_NOTEBOOK, LIVE_NOTEBOOK]) if (!notebooks.includes(required)) problems.push(`${COLAB_DIR}/${required} is missing`);
  const sets = toolSets ?? (await loadToolSets(root));
  for (const nbName of notebooks) {
    problems.push(...checkNotebookText(read(`${COLAB_DIR}/${nbName}`), nbName, { version, requirementsMcp, exists, ...sets }));
  }
  problems.push(...checkReadmes({ colabReadme: read(`${COLAB_DIR}/README.md`), rootReadme: read("README.md"), notebooks, exists, version, requirementsMcp }));
  return problems;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const problems = await checkRepo();
  if (problems.length > 0) {
    console.error(`colab notebook gate FAILED (${problems.length}):\n${problems.map((m) => `  - ${m}`).join("\n")}`);
    console.error("After a release bump, update the @frihet/mcp-server@X pin in every notebook.");
    process.exit(1);
  }
  console.log("colab notebook gate: OK");
}
