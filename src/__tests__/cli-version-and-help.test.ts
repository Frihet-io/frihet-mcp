/**
 * `frihet-mcp --version` and `frihet-mcp --help` answer and exit 0 before any
 * environment check: no API key, no profile flags, no server start.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const ENTRY = join(ROOT, "dist", "index.js");
const VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

/** The environment of a user who has set nothing, plus `extra`. */
function run(args: string[], extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FRIHET_")) env[k] = v;
  return spawnSync(process.execPath, [ENTRY, ...args], {
    cwd: ROOT,
    env: { ...env, ...extra },
    encoding: "utf8",
    input: "",
    timeout: 15_000,
  });
}

describe("CLI flags", () => {
  test("--version prints the package version and exits 0 without a key", () => {
    const res = run(["--version"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, `${VERSION}\n`);
    assert.equal(res.stderr, "");
    // Answered before the profile checks too: mutually exclusive modes do not matter.
    const conflicting = run(["--version"], { FRIHET_OPENAI_MODE: "true", FRIHET_CLAUDE_MODE: "true" });
    assert.equal(conflicting.status, 0, conflicting.stderr);
    assert.equal(conflicting.stdout, `${VERSION}\n`);
  });

  test("--help prints usage with the environment variables and exits 0 without a key", () => {
    const res = run(["--help"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    assert.match(res.stdout, /^Usage: frihet-mcp/u);
    assert.ok(res.stdout.includes(VERSION), "the usage names the version");
    for (const name of ["FRIHET_API_KEY", "FRIHET_API_URL", "FRIHET_DEMO", "FRIHET_TOOL_MODE"]) {
      assert.ok(res.stdout.includes(name), `the usage names ${name}`);
    }
    assert.ok(res.stdout.includes("https://github.com/Frihet-io/frihet-mcp#readme"), "the usage links the README");
    // The server never started: no JSON-RPC and no startup log on stdout.
    assert.equal(res.stdout.includes("jsonrpc"), false);
  });
});
