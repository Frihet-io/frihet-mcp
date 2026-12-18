#!/usr/bin/env node
// Manual probe: prints what each public distribution destination SERVES right now
// next to package.json on this checkout. Network happens only when this file is run
// directly (npm run probe:destinations); importing it does nothing. It is not a
// runtime sink: nothing in dist/ or the published package uses it, and it sends only
// unauthenticated GETs with a neutral User-Agent. See docs/distribution/destination-matrix.md.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const UA = "frihet-probe/1";
const HOSTS = ["mcp", "claude-mcp", "openai-mcp"].map((h) => `https://${h}.frihet.io`);

const get = async (url) => {
  try {
    const r = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (e) {
    return { status: `ERR ${e.cause?.code ?? e.name}`, body: null };
  }
};

export function formatTable(rows) {
  const cols = ["destination", "served", "detail", "status"];
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "unknown").length)));
  const line = (r) => cols.map((c, i) => String(r[c] ?? "unknown").padEnd(w[i])).join("  ");
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join("\n");
}

export async function probe() {
  const main = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const rows = [{ destination: "main (package.json)", served: main, detail: "this checkout", status: "-" }];
  const npm = await get("https://registry.npmjs.org/@frihet%2Fmcp-server/latest");
  rows.push({ destination: "npm @frihet/mcp-server", served: npm.body?.version, detail: `gitHead ${npm.body?.gitHead?.slice(0, 7) ?? "unknown"}`, status: npm.status });
  const reg = await get("https://registry.modelcontextprotocol.io/v0/servers?search=io.frihet/erp&version=latest");
  const entry = reg.body?.servers?.find((s) => s.server?.name === "io.frihet/erp");
  rows.push({ destination: "MCP registry io.frihet/erp", served: entry?.server?.version, detail: "isLatest", status: reg.status });
  for (const base of HOSTS) {
    const [root, health] = await Promise.all([get(`${base}/`), get(`${base}/health`)]);
    const h = health.body ?? {};
    rows.push({
      destination: base.replace("https://", ""),
      served: h.version ?? root.body?.version,
      detail: `root ${root.body?.version ?? "?"}, tools ${root.body?.tools ?? "?"}, releaseVersion ${h.releaseVersion ?? "null"}, sha ${h.releaseSha?.slice(0, 7) ?? "?"}`,
      status: `/ ${root.status}, /health ${health.status}`,
    });
  }
  return rows;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  console.log(`# probed ${new Date().toISOString()} (UA ${UA}); snapshot, not live truth`);
  console.log(formatTable(await probe()));
}
