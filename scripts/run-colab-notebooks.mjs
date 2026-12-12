#!/usr/bin/env node
// Execute the public Colab notebooks headless against the LOCAL build, so a
// release or an SDK change cannot silently break an "Open in Colab" link.
//
//   - Notebook 01 runs end to end: `FRIHET_MCP_CMD` swaps `npx -y @frihet/mcp-server@X`
//     for `node dist/index.js`; the notebook's own asserts (list tools, read demo data,
//     refusal without confirm) do the checking.
//   - Notebook 02 runs its no-secret path (no google.colab here, no key): it must say
//     so and make no server call.
//
// Needs dist/ (npm run build), python3 with venv, and network for pip. Dependencies
// come from examples/colab/requirements-ci.txt (exact pins) into a throwaway venv.
// Set FRIHET_COLAB_VENV=<dir> to reuse a venv between local runs.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(ROOT, "dist/index.js");
if (!existsSync(dist)) {
  console.error("dist/index.js missing: run `npm run build` first");
  process.exit(1);
}

// A hung server or pip must fail the step, not hold CI until the job limit.
const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", timeout: 300_000, killSignal: "SIGKILL", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status ?? r.signal}`);
};

const reuse = process.env.FRIHET_COLAB_VENV;
const venv = reuse || mkdtempSync(join(tmpdir(), "frihet-colab-venv-"));
try {
  const py = join(venv, "bin/python");
  if (!existsSync(py)) sh("python3", ["-m", "venv", venv]);
  sh(py, ["-m", "pip", "install", "-q", "--disable-pip-version-check", "-r", "examples/colab/requirements-ci.txt"]);
  // Nothing from the caller's environment may reach the notebooks: no key, no demo flag.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("FRIHET_")));
  env.FRIHET_MCP_CMD = `node ${dist}`;
  env.PATH = `${join(venv, "bin")}:${env.PATH}`; // the kernel's `%pip` and `python` resolve to the venv
  const run = (nb, ...expects) =>
    sh(py, ["scripts/run-colab-notebook.py", `examples/colab/${nb}`, ...expects.flatMap((e) => ["--expect", e])], { env });
  run("01-quickstart-demo.ipynb", "marked read-only", "isError: True", "isError: False");
  run("02-connect-your-account.ipynb", "Not running in Google Colab", "Skipped: no API key loaded");
  console.log("colab notebooks: executed OK");
} catch (error) {
  console.error(`colab notebooks FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (!reuse) rmSync(venv, { recursive: true, force: true });
}
