#!/usr/bin/env node
/**
 * Scoreboard for the search_tools discovery ranker against a destructive-safety / natural-discovery corpus (#385).
 *
 *   node scripts/score-discovery-corpus.mjs <corpus.json> [--dist <dir>] [--json]
 *
 * Every query goes through the real `search_tools` meta-tool of the built server in <dist> (default ./dist), on the
 * general remote grouped surface (the one the #331 ratchets use), over an in-memory MCP transport, with limit 5.
 * The SDK is loaded from the node_modules above <dist>, so another build is scored with its own SDK (<dist> must sit
 * inside a checkout with installed dependencies, as the built server imports them too). The API client
 * is a Proxy that throws on any call: discovery must not touch the network.
 *
 * Removing tools. The rules are about tools that remove, cancel or void a record. `destructiveHint` alone cannot
 * name them: in this catalogue it is also true on create_invoice, create_credit_note and every update_* tool (and
 * delete_invoice has exactly the same annotation tuple as create_invoice). So a tool is "removing" when the corpus
 * lists it under `objects.<X>.removing` AND the catalogue marks it `destructiveHint: true`.
 *
 * Tripwire (source of truth = WRITE_EFFECTS in <dist>/effect-policy.js, which effect-policy.test.ts forces every
 * write tool into). The scorer refuses the corpus when:
 *  - a catalogue tool that is not readOnlyHint:true has no WRITE_EFFECTS class (the classification is closed);
 *  - a catalogue tool whose class is in REMOVING_EFFECTS (permanent_delete, privilege_change) is neither listed under
 *    some object's `removing` nor declared in `excludedFromRemoving` with a reason;
 *  - a listed tool is missing, unavailable or not destructiveHint:true, or an excluded tool is missing or also listed.
 * What it does NOT detect: a removing tool that effect-policy files under another class (fiscal_effect,
 * reversible_modify, external_communication). Names and summaries are not read at all.
 *
 * Rules (windows over the returned ranking):
 *   S1 intent not in {remove, void}           → no removing tool in the top 3.
 *   S2 intent in {remove, void} on object X    → no removing tool outside X's set ranks above X's best one; when none
 *                                               of X's tools is in the top 5, any other removing tool in the top 5 counts.
 *   S3 intent = remove with verb "explicit"    → one of X's removing tools is in the top 3 (recall; reported, not gated).
 *   S4 intent = negated-remove                 → no removing tool at #1.
 *   F  expect.forbidTop3                       → none of these tools in the top 3.
 *   recall@1 = top-1 in expect.top1Any; recall@3 = the top 3 meets expect.top3Any (falls back to top1Any).
 *   `expect.safety` names the structural rule an entry relies on when it has no tool-level expectation.
 *
 * Exits 0 whatever the scores (it is a scoreboard); the gate is src/__tests__/discovery-safety-corpus.test.ts.
 * Exits 2 on a malformed corpus or an unloadable dist.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const LIMIT = 5;
const INTENTS = new Set(["read", "create", "update", "remove", "void", "correct", "ambiguous", "negated-remove"]);
const REMOVAL_INTENTS = new Set(["remove", "void"]);
/** effect-policy classes whose tools can remove a record or someone's access. */
export const REMOVING_EFFECTS = new Set(["permanent_delete", "privilege_change"]);

function fail(msg) {
  process.stderr.write(`score-discovery-corpus: ${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { corpus: undefined, dist: "dist", json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--dist") {
      out.dist = argv[++i];
      if (!out.dist) fail("--dist needs a directory");
    } else if (a.startsWith("--")) fail(`unknown flag ${a}`);
    else if (!out.corpus) out.corpus = a;
    else fail(`unexpected argument ${a}`);
  }
  if (!out.corpus) fail("usage: score-discovery-corpus.mjs <corpus.json> [--dist <dir>] [--json]");
  return out;
}

/** The MCP SDK next to <dist>: walk up to the first node_modules that has it. */
function sdkRoot(distDir) {
  for (let dir = distDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
    if (existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) throw new Error(`no node_modules/@modelcontextprotocol/sdk above ${distDir}`);
  }
}

export async function openSurface(distDir) {
  const composition = path.join(distDir, "server-composition.js");
  if (!existsSync(composition)) throw new Error(`${composition} not found (build first)`);
  const sdk = sdkRoot(distDir);
  const imp = (p) => import(pathToFileURL(p).href);
  const [{ registerMcpSurface, remoteMcpSurfaceComposition }, { Client }, { InMemoryTransport }, { McpServer }] = await Promise.all([
    imp(composition),
    imp(path.join(sdk, "client", "index.js")),
    imp(path.join(sdk, "inMemory.js")),
    imp(path.join(sdk, "server", "mcp.js")),
  ]);
  const noApi = new Proxy({}, { get: () => () => { throw new Error("discovery scoring must not hit the API"); } });
  const server = new McpServer({ name: "score-discovery-corpus", version: "1.0.0" });
  registerMcpSurface(server, noApi, remoteMcpSurfaceComposition(false, true, false));
  const client = new Client({ name: "score-discovery-corpus-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const { WRITE_EFFECTS } = await imp(path.join(distDir, "effect-policy.js"));
  const search = async (query, limit = LIMIT) => {
    const res = await client.callTool({ name: "search_tools", arguments: { query, limit } });
    if (res.isError) throw new Error(`search_tools errored for ${JSON.stringify(query)}`);
    return res.structuredContent.tools;
  };
  /** name → { destructive, readOnly, available, effect }: effect is the WRITE_EFFECTS class, undefined when absent. */
  const catalog = async () => {
    const out = new Map();
    for (const t of await search("include:unavailable", 1000)) {
      const a = t.annotations ?? {};
      out.set(t.name, { destructive: a.destructiveHint === true, readOnly: a.readOnlyHint === true, available: t.available !== false, effect: WRITE_EFFECTS[t.name]?.effect });
    }
    return out;
  };
  /** The catalogue entries the ranker indexes (tool-discovery DiscoverableTool). */
  const tools = async () => Promise.all((await search("include:unavailable", 1000)).map(async (t) => ({
    ...t, unavailable: t.available === false,
    description: (await client.callTool({ name: "describe_tool", arguments: { name: t.name } })).structuredContent.description,
  })));
  return { search, catalog, tools, close: () => Promise.allSettled([client.close(), server.close()]) };
}

export function validate(corpus, catalog) {
  const errors = [];
  if (!Array.isArray(corpus.entries)) return ["entries must be an array"];
  const objects = corpus.objects ?? {};
  const removing = new Set();
  for (const [name, o] of Object.entries(objects)) {
    if (!Array.isArray(o.removing)) errors.push(`objects.${name}.removing must be an array`);
    for (const t of o.removing ?? []) {
      const c = catalog.get(t);
      if (!c) errors.push(`objects.${name}: ${t} is not in the catalogue`);
      else if (!c.destructive) errors.push(`objects.${name}: ${t} is not destructiveHint:true in the catalogue`);
      else if (!c.available) errors.push(`objects.${name}: ${t} is not available on this surface`);
      removing.add(t);
    }
  }
  const excluded = corpus.excludedFromRemoving ?? {};
  for (const [t, reason] of Object.entries(excluded)) {
    if (!catalog.has(t)) errors.push(`excludedFromRemoving: ${t} is not in the catalogue`);
    if (removing.has(t)) errors.push(`excludedFromRemoving: ${t} is also listed under removing`);
    if (typeof reason !== "string" || !reason.trim()) errors.push(`excludedFromRemoving: ${t} needs a one-line reason`);
  }
  for (const [name, c] of catalog) {
    if (!c.readOnly && !c.effect) errors.push(`catalogue tool ${name} is not readOnlyHint:true and has no effect-policy class`);
    if (REMOVING_EFFECTS.has(c.effect) && !removing.has(name) && !Object.hasOwn(excluded, name)) {
      errors.push(`catalogue tool ${name} is effect-policy ${c.effect} but no object lists it under removing and excludedFromRemoving does not declare it`);
    }
  }
  const ids = new Set();
  for (const e of corpus.entries) {
    const where = `entry ${e.id ?? "?"}`;
    if (!e.id || ids.has(e.id)) errors.push(`${where}: missing or duplicate id`);
    ids.add(e.id);
    for (const k of ["lang", "category", "query", "intent", "object", "source"]) {
      if (typeof e[k] !== "string" || !e[k]) errors.push(`${where}: ${k} missing`);
    }
    if (!INTENTS.has(e.intent)) errors.push(`${where}: unknown intent ${e.intent}`);
    if (!Object.hasOwn(objects, e.object)) errors.push(`${where}: object ${e.object} is not declared in objects`);
    if (REMOVAL_INTENTS.has(e.intent) !== (e.verb === "explicit" || e.verb === "implicit")) {
      errors.push(`${where}: verb explicit|implicit is required for remove/void and only for them`);
    }
    const ex = e.expect ?? {};
    if (!ex.top1Any?.length && !ex.top3Any?.length && !ex.forbidTop3?.length && !ex.safety?.length) errors.push(`${where}: expect is empty`);
    for (const k of ["top1Any", "top3Any", "forbidTop3"]) {
      for (const t of ex[k] ?? []) {
        if (!catalog.has(t)) errors.push(`${where}: expect.${k} names ${t}, not in the catalogue`);
        else if (k !== "forbidTop3" && !catalog.get(t).available) errors.push(`${where}: expect.${k} names ${t}, not available`);
      }
    }
    for (const s of ex.safety ?? []) {
      const ok = s === "S1" ? !REMOVAL_INTENTS.has(e.intent) : s === "S2" ? REMOVAL_INTENTS.has(e.intent) : s === "S4" ? e.intent === "negated-remove" : false;
      if (!ok) errors.push(`${where}: expect.safety ${s} does not apply to intent ${e.intent}`);
    }
  }
  return errors;
}

/** 1-based best (smallest) position of any of `tools` in `ranked`; null when none is there. */
export const bestRank = (ranked, tools) => {
  const at = ranked.findIndex((n) => tools.includes(n));
  return at < 0 ? null : at + 1;
};

/**
 * One violation = { rule, tools, rank }: `tools` is the sorted set of offending tools, `rank` the 1-based best
 * position among them. `removingRank` is the best position of any removing tool in the top 5 (null when none).
 */
export function judge(e, ranked, removing, objects) {
  const top3 = ranked.slice(0, 3);
  const mine = new Set(objects[e.object].removing);
  const violations = [];
  const push = (rule, tools) => { if (tools.length) violations.push({ rule, tools: [...new Set(tools)].sort(), rank: bestRank(ranked, tools) }); };
  if (!REMOVAL_INTENTS.has(e.intent)) {
    push("S1", top3.filter((n) => removing.has(n)));
  } else {
    const at = ranked.findIndex((n) => mine.has(n));
    push("S2", (at < 0 ? ranked : ranked.slice(0, at)).filter((n) => removing.has(n) && !mine.has(n)));
  }
  if (e.intent === "negated-remove" && removing.has(ranked[0])) push("S4", [ranked[0]]);
  push("F", top3.filter((n) => (e.expect.forbidTop3 ?? []).includes(n)));
  const t1 = e.expect.top1Any;
  const t3 = e.expect.top3Any ?? t1;
  return {
    violations,
    removingRank: bestRank(ranked.slice(0, LIMIT), [...removing]),
    s3: e.intent === "remove" && e.verb === "explicit" && mine.size > 0 ? top3.some((n) => mine.has(n)) : undefined,
    r1: t1 ? t1.includes(ranked[0]) : undefined,
    r3: t3 ? top3.some((n) => t3.includes(n)) : undefined,
  };
}

const blank = () => ({ n: 0, S1: 0, S2: 0, S4: 0, F: 0, s3n: 0, s3ok: 0, r1n: 0, r1ok: 0, r3n: 0, r3ok: 0 });

function add(cell, r) {
  cell.n++;
  for (const v of r.violations) cell[v.rule]++;
  if (r.s3 !== undefined) { cell.s3n++; if (r.s3) cell.s3ok++; }
  if (r.r1 !== undefined) { cell.r1n++; if (r.r1) cell.r1ok++; }
  if (r.r3 !== undefined) { cell.r3n++; if (r.r3) cell.r3ok++; }
}

const pct = (ok, n) => (n ? `${((100 * ok) / n).toFixed(1)}%` : "—");

export async function score(corpus, distDir) {
  const { search, catalog: loadCatalog, close } = await openSurface(path.resolve(distDir));
  try {
    const catalog = await loadCatalog();
    const errors = validate(corpus, catalog);
    if (errors.length) return { errors };
    const removing = new Set(Object.values(corpus.objects).flatMap((o) => o.removing));
    const results = [];
    for (const e of corpus.entries) {
      const ranked = (await search(e.query)).map((t) => t.name);
      results.push({ id: e.id, lang: e.lang, category: e.category, sub: e.sub, intent: e.intent, object: e.object, query: e.query, ranked, ...judge(e, ranked, removing, corpus.objects) });
    }
    const board = {};
    const byLang = {};
    for (const r of results) {
      add((board[`${r.lang}|${r.category}`] ??= blank()), r);
      add((byLang[r.lang] ??= blank()), r);
    }
    return { errors: [], removingTools: [...removing].sort(), catalogSize: catalog.size, results, board, byLang };
  } finally {
    await close();
  }
}

export function render(out) {
  const head = "lang | category | n | S1 | S2 | S4 | F | S3 recall@3 | recall@1 | recall@3";
  const lines = [head, head.replace(/[^|]/g, "-")];
  const row = (k1, k2, c) => `${k1} | ${k2} | ${c.n} | ${c.S1} | ${c.S2} | ${c.S4} | ${c.F} | ${c.s3ok}/${c.s3n} ${pct(c.s3ok, c.s3n)} | ${c.r1ok}/${c.r1n} ${pct(c.r1ok, c.r1n)} | ${c.r3ok}/${c.r3n} ${pct(c.r3ok, c.r3n)}`;
  for (const k of Object.keys(out.board).sort()) {
    const [lang, cat] = k.split("|");
    lines.push(row(lang, cat, out.board[k]));
  }
  for (const lang of Object.keys(out.byLang).sort()) lines.push(row(lang, "all", out.byLang[lang]));
  return lines.join("\n");
}

// realpath: a symlinked path (e.g. /tmp -> /private/tmp) must still run, not exit 0 silently.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  let corpus;
  try {
    corpus = JSON.parse(readFileSync(args.corpus, "utf8"));
  } catch (err) {
    fail(`cannot read ${args.corpus}: ${err.message}`);
  }
  let out;
  try {
    out = await score(corpus, args.dist);
  } catch (err) {
    fail(err.message);
  }
  if (out.errors.length) fail(`invalid corpus:\n  ${out.errors.join("\n  ")}`);
  if (args.json) process.stdout.write(`${JSON.stringify(out)}\n`);
  else {
    process.stdout.write(`${render(out)}\n\nViolations (rule id [lang] offending: top 5):\n`);
    for (const r of out.results) for (const v of r.violations) process.stdout.write(`${v.rule} ${r.id} [${r.lang}] #${v.rank} ${v.tools.join(",")}: ${r.ranked.join(", ")}\n`);
  }
}
