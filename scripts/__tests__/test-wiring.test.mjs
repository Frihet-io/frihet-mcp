import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// Every test file must run in a gate. A suite left out of `npm test` passes forever unseen.
// Live-only suites (real API, opt-in via env) are listed here with their reason.
const LIVE_ONLY = new Map([
  ["dist/__tests__/einvoice-integration.test.js", "hits api.frihet.io (incl. send_einvoice) when MCP_LIVE_TEST=true"],
]);

test("every test file is wired into a package.json script or declared live-only", () => {
  const scripts = Object.values(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).scripts).join(" ");
  const files = [
    ...readdirSync(new URL("../../src/__tests__/", import.meta.url)).filter((f) => f.endsWith(".test.ts")).map((f) => `dist/__tests__/${f.replace(/\.ts$/u, ".js")}`),
    ...readdirSync(new URL("./", import.meta.url)).filter((f) => f.endsWith(".test.mjs")).map((f) => `scripts/__tests__/${f}`),
  ];
  const orphans = files.filter((f) => !scripts.includes(f) && !LIVE_ONLY.has(f));
  assert.deepEqual(orphans, [], "wire these into the test script or declare them live-only");
  for (const f of LIVE_ONLY.keys()) assert.ok(files.includes(f), `stale live-only entry: ${f}`);
});
