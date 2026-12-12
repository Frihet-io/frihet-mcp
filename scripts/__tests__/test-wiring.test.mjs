import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// Every test file must run in a gate. A suite left out of `npm test` passes forever unseen.
// Live-only suites (real API, opt-in via env) are listed here with their reason.
const LIVE_ONLY = new Map([
  ["dist/__tests__/einvoice-integration.test.js", "hits api.frihet.io (incl. send_einvoice) when MCP_LIVE_TEST=true"],
]);

test("every test file is wired into a package.json script or declared live-only", () => {
  const scripts = Object.values(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).scripts).join(" ");
  // Recursive, every test extension: a nested or .mts/.cjs test compiles or exists but would never run.
  const testFiles = (dir) => readdirSync(fileURLToPath(new URL(dir, import.meta.url)), { recursive: true })
    .map(String).filter((f) => /\.test\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/u.test(f) && !f.split("/").includes("fixtures"));
  const files = [
    ...testFiles("../../src/__tests__/").map((f) => `dist/__tests__/${f.replace(/\.(?:ts|tsx)$/u, ".js").replace(/\.mts$/u, ".mjs").replace(/\.cts$/u, ".cjs")}`),
    ...testFiles("./").map((f) => `scripts/__tests__/${f}`),
  ];
  // Token match on the script text, so "dist/__tests__/foo.test.js" is not satisfied by "xfoo.test.js".
  const wired = new Set(scripts.split(/\s+/u));
  const orphans = files.filter((f) => !wired.has(f) && !LIVE_ONLY.has(f));
  assert.deepEqual(orphans, [], "wire these into the test script or declare them live-only");
  for (const f of LIVE_ONLY.keys()) assert.ok(files.includes(f), `stale live-only entry: ${f}`);
});
