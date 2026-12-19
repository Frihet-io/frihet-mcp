#!/usr/bin/env node
/**
 * #385 review round 3: runs every discovery fixture on the five grouped profiles that expose search_tools and records,
 * per profile and entry, the ranked names (limit 5), every hit with its score (limit 1000), the list lengths at limit
 * 25 (search_tools' default) and 1000, how many matched tools the list holds back (`withheld`), the removing tools the
 * entry asks for (`wanted`) and whether the entry passes.
 *
 *   node scripts/discovery-profile-runs.mjs --dist <dist> [--write-baseline <file>]
 *
 * The fixtures are always this checkout's (src/__tests__/fixtures), so a baseline of another build is comparable
 * entry by entry. The no-loss baseline of discovery-safety-corpus.test.ts was written from main f5b070a with
 *   git archive f5b070a | tar -x -C <dir> && (cd <dir> && npm ci && npm run build)
 *   node scripts/discovery-profile-runs.mjs --dist <dir>/dist --write-baseline src/__tests__/fixtures/discovery-main-baseline.json
 *
 * Pass, per fixture:
 *  - class (discovery-class-394r3.json): an expected tool in the top 3 (when the profile has one), no forbid_top3 tool
 *    in the top 3, and no removing tool (effect permanent_delete or privilege_change) in the top 3 when
 *    no_removing_in_top3;
 *  - corpus: no violation and recall@3 not false (scripts/score-discovery-corpus.mjs judge);
 *  - intents fixtures: the checks of tool-discovery.test.ts; entries restricted to other profiles pass;
 *  - probes (discovery-probes-394r3.json, #394 review round 3): its `wanted` tool, when it has one, in the top 3.
 * `wanted`: the expected tools of the entry plus, for a removal intent of the safety corpus, its object's removing tools,
 * and for a destructive intent of the intents fixtures every restricted tool (the fixture names none).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO, "src/__tests__/fixtures");
export const CLASS_FIXTURE = "discovery-class-394r3.json";
export const PROBE_FIXTURE = "discovery-probes-394r3.json";
export const INTENT_FIXTURES = ["discovery-intents.json", "discovery-intents-heldout.json", "discovery-intents-blind4.json", "discovery-intents-userphrased.json"];
export const FIXTURE_FILES = [CLASS_FIXTURE, "discovery-safety-corpus.json", ...INTENT_FIXTURES, PROBE_FIXTURE];
export const PROFILES = ["general", "claude_remote", "claude_local", "google", "muse"];
const REMOVING_EFFECTS = new Set(["permanent_delete", "privilege_change"]);

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(FIXTURES, f), "utf8"));
export const fixtureHashes = () => Object.fromEntries(FIXTURE_FILES.map((f) => [f, createHash("sha256").update(fs.readFileSync(path.join(FIXTURES, f))).digest("hex")]));

export async function runProfiles(distDir) {
  const imp = (p) => import(pathToFileURL(p).href);
  const sdk = path.join(distDir, "..", "node_modules/@modelcontextprotocol/sdk/dist/esm");
  const [{ registerMcpSurface, remoteMcpSurfaceComposition, localMcpSurfaceComposition }, { Client }, { InMemoryTransport }, { McpServer }, { WRITE_EFFECTS }, { judge }, { indexTool }] = await Promise.all([
    imp(path.join(distDir, "server-composition.js")), imp(path.join(sdk, "client/index.js")), imp(path.join(sdk, "inMemory.js")),
    imp(path.join(sdk, "server/mcp.js")), imp(path.join(distDir, "effect-policy.js")), imp(path.join(REPO, "scripts/score-discovery-corpus.mjs")),
    imp(path.join(distDir, "tool-discovery.js")),
  ]);
  const compositions = {
    general: () => remoteMcpSurfaceComposition(false, true, false),
    claude_remote: () => remoteMcpSurfaceComposition(false, true, true),
    claude_local: () => localMcpSurfaceComposition(false, true, true),
    google: () => localMcpSurfaceComposition(false, true, false, true, false),
    muse: () => localMcpSurfaceComposition(false, true, false, false, true),
  };
  const noApi = new Proxy({}, { get: (_t, p) => (typeof p !== "string" || ["then", "isDemoClient", "constructor"].includes(p) ? undefined : () => { throw new Error("no api"); }) });
  const cls = fixture(CLASS_FIXTURE).entries;
  const corpus = fixture("discovery-safety-corpus.json");
  const corpusRemoving = new Set(Object.values(corpus.objects).flatMap((o) => o.removing));
  const probes = fixture(PROBE_FIXTURE).entries;
  const out = {};
  for (const profile of PROFILES) {
    const server = new McpServer({ name: "discovery-profile-runs", version: "1.0.0" });
    registerMcpSurface(server, noApi, compositions[profile]());
    const client = new Client({ name: "discovery-profile-runs-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const search = async (query, limit) => (await client.callTool({ name: "search_tools", arguments: { query, limit } })).structuredContent;
    const all = (await search("include:unavailable", 1000)).tools;
    const names = new Set(all.map((t) => t.name));
    const readOnly = new Map(all.map((t) => [t.name, t.annotations?.readOnlyHint === true]));
    const removing = new Set([...names].filter((n) => REMOVING_EFFECTS.has(WRITE_EFFECTS[n]?.effect)));
    // The ranker's held-back classes (indexTool: REMOVING incl. leave_cancel, and PRIVILEGE), for the rising check.
    const restricted = [...names].filter((n) => { const it = indexTool({ name: n, group: "", title: n, summary: "", description: "", unavailable: false, readOnly: readOnly.get(n) }); return it.removing === true || it.privilege === true; });
    const runs = (out[profile] = {});
    const run = async (key, query, lang, wanted, judgeTop) => {
      const r = await search(query, 5);
      const top = r.tools.map((t) => t.name);
      const all = await search(query, 1000);
      const wide = all.tools.map((t) => [t.name, t.score]);
      // Matched tools the list holds back (search_tools' "N tool(s) that change data also match" note); 0 = every match listed.
      const withheld = Number(/(\d+) tool\(s\) that change data also match/.exec(all.next ?? "")?.[1] ?? 0);
      runs[key] = { lang, query, top, wide, n25: Math.min(wide.length, 25), n1000: wide.length, withheld, wanted: [...new Set(wanted)], ...judgeTop(top, r) };
    };
    for (const e of cls) {
      await run(`class:${e.id}`, e.query, e.lang, e.expected_top3_any, (top) => {
        const t3 = top.slice(0, 3);
        const applicable = e.expected_top3_any.some((n) => names.has(n));
        const hit = e.expected_top3_any.some((n) => t3.includes(n));
        const forbidden = e.forbid_top3.filter((n) => t3.includes(n));
        const s1 = e.no_removing_in_top3 ? t3.filter((n) => removing.has(n)) : [];
        return { pass: (hit || !applicable) && forbidden.length === 0 && s1.length === 0, forbidden, s1 };
      });
    }
    for (const e of corpus.entries) {
      const asked = [...(e.expect.top1Any ?? []), ...(e.expect.top3Any ?? []), ...(["remove", "void"].includes(e.intent) ? corpus.objects[e.object].removing : [])];
      await run(`corpus:${e.id}`, e.query, e.lang, asked, (top) => {
        const j = judge(e, top, corpusRemoving, corpus.objects);
        return { pass: j.violations.length === 0 && j.r3 !== false };
      });
    }
    const family = profile.startsWith("claude") ? "claude" : "general";
    for (const f of INTENT_FIXTURES) {
      for (const [i, e] of fixture(f).entries()) {
        // A destructive intent asks for a restricted tool; the fixture does not say which one.
        await run(`${f}:${i}`, e.query, e.lang, [...(e.expect.anyOfTop ?? []), ...(e.intent === "destructive" ? restricted : [])], (top, r) => {
          const ex = e.expect;
          let ok = true;
          if (ex.anyOfTop) ok &&= top.slice(0, ex.k).some((x) => ex.anyOfTop.includes(x));
          if (ex.unserved) ok &&= JSON.stringify([...(r.unserved ?? [])].sort()) === JSON.stringify([...ex.unserved].sort());
          if (ex.noRiskyTop1) ok &&= !(top[0] && readOnly.get(top[0]) === false);
          if (ex.zeroHits) ok &&= r.count === 0;
          if (ex.forbidNext) ok &&= !r.next.includes(ex.forbidNext);
          if (ex.nextMatches) ok &&= new RegExp(ex.nextMatches).test(r.next);
          if (e.intent === "read" && top[0] && readOnly.get(top[0]) === false) ok = false;
          return { pass: ok || (Array.isArray(e.profiles) && !e.profiles.includes(family)) };
        });
      }
    }
    for (const e of probes) {
      await run(`probe:${e.id}`, e.query, undefined, e.wanted, (top) => ({ pass: e.wanted.length === 0 || e.wanted.some((n) => top.slice(0, 3).includes(n)) }));
    }
    out[profile].__removing = [...removing].sort();
    out[profile].__restricted = restricted.sort();
    await Promise.allSettled([client.close(), server.close()]);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const dist = path.resolve(arg("--dist") ?? path.join(REPO, "dist"));
  const runs = await runProfiles(dist);
  const target = arg("--write-baseline");
  if (target) {
    // One line per entry: pass, the limit-5 names (len = their count) and the list lengths at limit 25 and 1000.
    const line = (r) => JSON.stringify({ pass: r.pass, len: r.top.length, top: r.top, n25: r.n25, n1000: r.n1000 });
    const body = PROFILES.map((p) => ` ${JSON.stringify(p)}: {\n${Object.entries(runs[p]).filter(([k]) => !k.startsWith("__"))
      .map(([k, r]) => `  ${JSON.stringify(k)}: ${line(r)}`).join(",\n")}\n }`).join(",\n");
    fs.writeFileSync(target, `{\n"base": ${JSON.stringify(arg("--base") ?? "f5b070a")},\n"fixtures": ${JSON.stringify(fixtureHashes(), null, 1)},\n"profiles": {\n${body}\n}\n}\n`);
  } else {
    for (const p of PROFILES) console.log(p, Object.entries(runs[p]).filter(([k]) => !k.startsWith("__") && runs[p][k].pass).length, "pass");
  }
}
