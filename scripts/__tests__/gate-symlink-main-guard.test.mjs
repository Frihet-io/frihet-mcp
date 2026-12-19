import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

// #396: a script whose main guard compares import.meta.url (real path) with an unresolved
// process.argv[1] silently does nothing, and exits 0, when started through a symlink. For a
// gate that is fail-open. Each script below is run by its real path and through a symlink
// with the same input: the symlinked run must behave identically, and the real run must
// prove the input actually reaches main() (non-zero exit, or its marker on stdout).
//
// NOT covered here: running their main() does network GETs or writes files unless fetch and
// fs are stubbed with a --import preload (possible, not done in this test):
//   scripts/destination-probe.mjs                  (network GETs; not a gate, always exits 0)
//   scripts/prepare-claude-oauth-provider.mjs      (writes workers/remote-mcp/.wrangler)
// Their guard is fixed with the same idiom; a later change to it is not caught here.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = mkdtempSync(join(tmpdir(), "gate-symlink-396-"));

// Never inherit tokens or ERP paths: every row is meant to fail or print on local input only.
const baseEnv = () => ({ PATH: process.env.PATH ?? "", HOME: scratch, LANG: "C" });

function logDirWithUnparseableCounts() {
  const dir = join(scratch, "count-logs");
  mkdirSync(dir, { recursive: true });
  const { packages } = JSON.parse(readFileSync(join(ROOT, "expected-test-counts.json"), "utf8"));
  for (const name of Object.keys(packages)) writeFileSync(join(dir, `${name}.log`), "not tap output\n");
  return dir;
}

/** mode "fail": the input is bad, so the real run exits non-zero. mode "runs": the real run must print `marker`. */
const ROWS = [
  { script: "check-test-counts.mjs", mode: "fail", env: () => ({ FRIHET_TEST_LOG_DIR: logDirWithUnparseableCounts() }) },
  { script: "verify-all.mjs", mode: "runs", args: ["--list"], marker: /^\s*1\. \[/mu },
  { script: "check-colab-notebooks.mjs", mode: "runs", marker: /colab notebook gate: OK/u },
  { script: "check-no-analytics-emitters.mjs", mode: "runs", marker: /Analytics emitter gate \(source\): OK/u },
  { script: "published-drift-issue.mjs", mode: "fail" }, // GITHUB_TOKEN is not set
  { script: "published-artifact-drift.mjs", mode: "fail", args: ["--json-out"] }, // missing path, before any network
  { script: "check-claude-bootstrap-secrets.mjs", mode: "fail" }, // INVALID_FD_ARGUMENTS
  { script: "check-claude-hosted-release.mjs", mode: "fail" }, // FRIHET_ERP_ROOT unset, local fixtures only
  { script: "assert-publish-anchor.mjs", mode: "fail", env: () => ({ GIT_DIR: join(scratch, "no-such-git-dir") }) },
  { script: "release-version-guard.mjs", mode: "fail", args: ["v0.0.0"] }, // refused before any npm call
  { script: "check-openai-worker-topology.mjs", mode: "fail", args: ["--config", "no-such-config.toml"] },
  { script: "check-openai-public-surface.mjs", mode: "fail", args: ["--no-arguments-accepted"] },
  { script: "sync-claude-plugin.mjs", mode: "fail", args: ["--stage-evals", "no-such-locale"] },
  { script: "conformance/validate-baseline.mjs", mode: "fail", args: ["no-such-baseline.json"] },
];

function run(file, row) {
  const r = spawnSync(process.execPath, [file, ...(row.args ?? [])], {
    cwd: ROOT,
    env: { ...baseEnv(), ...(row.env?.() ?? {}) },
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(r.error, undefined, `${file}: spawn error ${r.error?.message}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

for (const row of ROWS) {
  test(`${row.script} runs main() when started through a symlink (#396)`, () => {
    const real = join(ROOT, "scripts", row.script);
    const dir = mkdtempSync(join(scratch, "link-"));
    const link = join(dir, basename(row.script));
    symlinkSync(real, link);
    assert.notEqual(resolve(link), real, "the invocation path must differ from the real path");

    const direct = run(real, row);
    if (row.mode === "fail") {
      assert.notEqual(direct.status, 0, `${row.script}: the chosen input must fail on the real path\n${direct.stderr}`);
    } else {
      assert.match(direct.stdout, row.marker, `${row.script}: main() did not run on the real path`);
    }

    const linked = run(link, row);
    assert.equal(linked.status, direct.status, `${row.script}: symlinked run must exit like the real run (stderr: ${linked.stderr.slice(0, 200)})`);
    // Some gates report a failure on stdout, others on stderr; silence is the fail-open signature.
    if (row.mode === "fail") assert.notEqual(`${linked.stdout}${linked.stderr}`.trim(), "", `${row.script}: symlinked failure must say why`);
    else assert.match(linked.stdout, row.marker, `${row.script}: symlinked run did nothing`);
  });
}

after(() => rmSync(scratch, { recursive: true, force: true }));
