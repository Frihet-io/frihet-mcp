import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Pinned-canonical mode of scripts/sync-openapi.mjs (#261). Everything runs
// offline: the "ERP repo" is a throwaway git repo, `gh` is a stub on PATH and
// `fetch` is replaced by a preload, so no host is ever contacted.
import { mkdtempSync } from "./helpers/temp-dir.mjs";

const COMMITTED = readFileSync("workers/remote-mcp/public/openapi.json", "utf8");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const WORKER_COPY = "workers/remote-mcp/public/openapi.json";
const CF_ORIGIN = "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/publicApi/openapi.json";
const FULL_SHA = "0123456789abcdef0123456789abcdef01234567";

/**
 * Every run executes a COPY of the script against a COPY of the Worker asset
 * (the script resolves its root from its own location), so a regression can
 * never overwrite the developer's committed spec.
 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "sync-tree-"));
  for (const f of ["package.json", "scripts/sync-openapi.mjs", WORKER_COPY]) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    copyFileSync(f, join(dir, f));
  }
  return dir;
}
const workerCopy = (tree) => readFileSync(join(tree, WORKER_COPY), "utf8");

/** Same spec with one extra path: drift that survives the stable fingerprint. */
function mutated(spec = JSON.parse(COMMITTED)) {
  spec.paths["/__pinned_test_only__"] = { get: { responses: { 200: { description: "x" } } } };
  return spec;
}

function erpRepo(specText) {
  const dir = mkdtempSync(join(tmpdir(), "erp-pin-"));
  mkdirSync(join(dir, "functions/src"), { recursive: true });
  writeFileSync(join(dir, "functions/src/openapi.json"), specText);
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "spec");
  return { dir, sha: git("rev-parse", "HEAD").trim() };
}

function ghStub(body) {
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  const argsFile = join(dir, "args.txt");
  const payload = join(dir, "payload.json");
  writeFileSync(payload, body ?? "");
  const script = `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n${body === undefined ? "exit 1" : `cat '${payload}'`}\n`;
  writeFileSync(join(dir, "gh"), script);
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, argsFile };
}

/**
 * fetch mock: `served` maps url (without ?cb) -> spec text | number (HTTP status).
 * Returned as a preload FILE path: a 500 KB-per-host payload does not fit in a
 * data: URL / argv.
 */
function liveMock(served) {
  const dir = mkdtempSync(join(tmpdir(), "live-mock-"));
  const data = join(dir, "served.json");
  const mod = join(dir, "preload.mjs");
  writeFileSync(data, JSON.stringify(served));
  writeFileSync(
    mod,
    `import { readFileSync } from "node:fs";
const served = JSON.parse(readFileSync(${JSON.stringify(data)}, "utf8"));
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (cb, _delay, ...a) => realSetTimeout(cb, 0, ...a);
globalThis.fetch = async (url) => {
  const key = String(url).split("?")[0];
  const v = served[key];
  if (v === undefined) throw new TypeError("unexpected fetch " + key);
  if (v === null) throw new TypeError("ECONNRESET " + key);
  if (typeof v === "number") return { status: v, ok: v < 400, text: async () => "" };
  return { status: 200, ok: true, text: async () => v };
};
`,
  );
  return mod;
}

function run(extraArgs, { env = {}, preload, tree = sandbox() } = {}) {
  return spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), join(tree, "scripts/sync-openapi.mjs"), ...extraArgs], {
    cwd: tree,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("pinned --check reads the spec at the SHA with git show and passes when the Worker copy matches", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const r = run(["--check", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`canonical  Frihet-ERP@${sha}:functions/src/openapi\\.json`));
  assert.match(r.stdout, new RegExp(`sha256 ${sha256(COMMITTED)}`));
  assert.doesNotMatch(r.stdout, /cloudfunctions\.net/, "pinned mode must not read the live origin");
});

test("--erp-sha=<sha> and --expect-sha256=<hex> forms are accepted; a matching hash passes", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const r = run(["--check", `--erp-sha=${sha}`, `--expect-sha256=${sha256(COMMITTED).toUpperCase()}`], {
    env: { FRIHET_ERP_REPO: dir },
  });
  assert.equal(r.status, 0, r.stderr);
});

test("exit 4: --expect-sha256 hashes the raw pinned bytes and a mismatch stops before anything else", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const wrong = "0".repeat(64);
  const r = run(["--check", "--erp-sha", sha, "--expect-sha256", wrong], { env: { FRIHET_ERP_REPO: dir } });
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /SHA256_MISMATCH/);
  assert.match(r.stderr, new RegExp(sha256(COMMITTED)));
});

test("exit 3: unknown SHA with git and gh both failing", () => {
  const { dir } = erpRepo(COMMITTED);
  const stub = ghStub(undefined);
  const r = run(["--check", "--erp-sha", FULL_SHA], {
    env: { FRIHET_ERP_REPO: dir, PATH: `${stub.dir}:${process.env.PATH}` },
  });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /PIN_UNREADABLE/);
  assert.match(r.stderr, /git -C .* show/);
  assert.match(r.stderr, /gh api/);
});

test("exit 3: pinned file that is not an OpenAPI document", () => {
  const { dir, sha } = erpRepo('{"error":"Not found"}');
  const r = run(["--check", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /no "openapi" version field/);
});

test("gh api raw fallback is used when the local ERP repo cannot serve the SHA", () => {
  const stub = ghStub(COMMITTED);
  const r = run(["--check", "--erp-sha", FULL_SHA], {
    env: { FRIHET_ERP_REPO: join(tmpdir(), "does-not-exist-erp"), PATH: `${stub.dir}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  const args = readFileSync(stub.argsFile, "utf8");
  assert.match(args, /repos\/berthelius\/Frihet-ERP\/contents\/functions\/src\/openapi\.json\?ref=0123456789abcdef0123456789abcdef01234567/);
  assert.match(args, /Accept: application\/vnd\.github\.raw/);
});

test("exit 5: committed Worker copy drifted from the pinned spec", () => {
  const { dir, sha } = erpRepo(JSON.stringify(mutated()));
  const r = run(["--check", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir } });
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /has drifted from canonical/);
  assert.match(r.stderr, new RegExp(`--erp-sha ${sha} --write`));
});

test("usage errors exit 64: sha256 without a pin, malformed SHA, malformed hash, --out with --check, dangling flag", () => {
  for (const argv of [
    ["--check", "--expect-sha256", "0".repeat(64)],
    ["--check", "--erp-sha", "--live"],
    ["--check", "--erp-sha", "not-hex!"],
    ["--check", "--erp-sha", FULL_SHA, "--expect-sha256", "abc"],
    ["--check", "--erp-sha", FULL_SHA, "--out", "/tmp/x.json"],
  ]) {
    const r = run(argv);
    assert.equal(r.status, 64, `${argv.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /^USAGE:/m);
  }
});

test("exit 64: an unknown or misspelt flag never degrades to unpinned mode and never touches the Worker copy", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const tree = sandbox();
  const before = workerCopy(tree);
  for (const argv of [
    ["--help"],
    ["--erp_sha", sha],
    ["--check", "--erp-sha", sha, "--expect-sha-256", sha256(COMMITTED)],
    ["--check", "--erp-sha", sha, "--expect-sha256=" + sha256(COMMITTED), "stray"],
    ["--chek"],
  ]) {
    const r = run(argv, { env: { FRIHET_ERP_REPO: dir }, tree });
    assert.equal(r.status, 64, `${argv.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /USAGE: unknown argument/);
    assert.equal(r.stdout, "", "no work may start before the arguments are accepted");
  }
  assert.equal(workerCopy(tree), before);
});

test("--erp-sha cannot smuggle a git option (hex only)", () => {
  const r = run(["--check", "--erp-sha", "--output=/tmp/pwn"]);
  assert.equal(r.status, 64, r.stderr);
});

test("regenerate with --out writes the pinned spec to the temp file and leaves the committed copy alone", () => {
  const spec = mutated();
  const { dir, sha } = erpRepo(JSON.stringify(spec));
  const out = join(mkdtempSync(join(tmpdir(), "sync-out-")), "openapi.json");
  const tree = sandbox();
  const before = workerCopy(tree);
  const r = run(["--erp-sha", sha, "--out", out], { env: { FRIHET_ERP_REPO: dir }, tree });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), spec);
  assert.equal(workerCopy(tree), before);
});

const LIVE_OK = () => ({
  "https://api.frihet.io/openapi.json": COMMITTED,
  "https://api.frihet.io/v1/openapi.json": COMMITTED,
  "https://mcp.frihet.io/openapi.json": COMMITTED,
  "https://www.frihet.io/openapi.json": COMMITTED,
  "https://docs.frihet.io/openapi.json": COMMITTED,
  "https://app.frihet.io/openapi.json": COMMITTED,
  "https://openai-mcp.frihet.io/openapi.json": 404,
});

test("pinned --live passes when api.frihet.io and /v1 serve the pinned spec, without touching the CF origin", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const r = run(["--check", "--live", "--erp-sha", sha], {
    env: { FRIHET_ERP_REPO: dir },
    preload: liveMock(LIVE_OK()),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ok         https:\/\/api\.frihet\.io\/openapi\.json matches the full canonical/);
  assert.match(r.stdout, /ok         https:\/\/api\.frihet\.io\/v1\/openapi\.json matches the full canonical/);
});

test("exit 6: api.frihet.io serves a spec other than the pin", () => {
  const { dir, sha } = erpRepo(JSON.stringify(mutated()));
  // Worker copy must equal the pin so that ONLY the live host drifts.
  const served = { ...LIVE_OK() };
  const pinnedText = JSON.stringify(mutated());
  for (const k of ["mcp", "docs", "app"]) served[`https://${k}.frihet.io/openapi.json`] = pinnedText;
  served["https://www.frihet.io/openapi.json"] = pinnedText;
  const r = run(["--live", "--erp-sha", sha, "--out", join(mkdtempSync(join(tmpdir(), "o-")), "x.json")], {
    env: { FRIHET_ERP_REPO: dir },
    preload: liveMock(served),
  });
  // Not --check: regenerate-to-temp then compare hosts. api hosts still serve the OLD spec.
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /https:\/\/api\.frihet\.io\/openapi\.json serves \d+ paths and does not match/);
});

test("exit 6 when only the /v1 alias drifts", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const served = { ...LIVE_OK(), "https://api.frihet.io/v1/openapi.json": JSON.stringify(mutated()) };
  const r = run(["--check", "--live", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir }, preload: liveMock(served) });
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /api\.frihet\.io\/v1\/openapi\.json serves/);
});

test("other hosts are reported as today: a stale app.frihet.io alone is exit 1, not 6", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const served = { ...LIVE_OK(), "https://app.frihet.io/openapi.json": JSON.stringify(mutated()) };
  const r = run(["--check", "--live", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir }, preload: liveMock(served) });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /https:\/\/app\.frihet\.io\/openapi\.json serves/);
});

test("committed drift (5) outranks live drift (6) and both are still printed", () => {
  const pinned = JSON.stringify(mutated());
  const { dir, sha } = erpRepo(pinned);
  const r = run(["--check", "--live", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir }, preload: liveMock(LIVE_OK()) });
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /has drifted from canonical/);
  assert.match(r.stderr, /api\.frihet\.io\/openapi\.json serves/);
});

test("unpinned mode keeps exit 1 (never 5/6) when the committed copy drifts", () => {
  const served = {
    "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/publicApi/openapi.json": JSON.stringify(mutated()),
  };
  const r = run(["--check"], { preload: liveMock(served) });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /has drifted from canonical/);
});

test("`npm run gate:openapi-fresh -- --erp-sha … --expect-sha256 …` really reaches the script", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const env = { ...process.env, FRIHET_ERP_REPO: dir };
  const ok = spawnSync("npm", ["run", "--silent", "gate:openapi-fresh", "--", "--erp-sha", sha, "--expect-sha256", sha256(COMMITTED)], {
    encoding: "utf8",
    env,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`Frihet-ERP@${sha}`));
  const bad = spawnSync("npm", ["run", "--silent", "gate:openapi-fresh", "--", "--erp-sha", sha, "--expect-sha256", "1".repeat(64)], {
    encoding: "utf8",
    env,
  });
  assert.equal(bad.status, 4, bad.stderr);
});

test("`npm run gate:openapi-fresh:live -- --erp-sha …` compares api.frihet.io against the pin (exit 6 on drift)", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const served = { ...LIVE_OK(), "https://api.frihet.io/openapi.json": JSON.stringify(mutated()) };
  const r = spawnSync("npm", ["run", "--silent", "gate:openapi-fresh:live", "--", "--erp-sha", sha], {
    encoding: "utf8",
    env: { ...process.env, FRIHET_ERP_REPO: dir, NODE_OPTIONS: `--import ${liveMock(served)}` },
  });
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /https:\/\/api\.frihet\.io\/openapi\.json serves/);
});

// ── Writing the committed Worker copy is opt-in under a pin ─────────────────

test("pinned: only --write touches the committed Worker copy", () => {
  const spec = mutated();
  const { dir, sha } = erpRepo(JSON.stringify(spec));
  const tree = sandbox();
  const r = run(["--erp-sha", sha, "--write"], { env: { FRIHET_ERP_REPO: dir }, tree });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(workerCopy(tree)), spec);
});

test("pinned: anything that looks like a check, or names no destination, exits 64 and writes nothing", () => {
  const text = JSON.stringify(mutated());
  const { dir, sha } = erpRepo(text);
  const tree = sandbox();
  const before = workerCopy(tree);
  const viaLink = join(mkdtempSync(join(tmpdir(), "o-")), "link.json");
  symlinkSync(join(tree, WORKER_COPY), viaLink);
  const temp = join(mkdtempSync(join(tmpdir(), "o-")), "x.json");
  for (const extra of [
    [],
    ["--live"],
    ["--expect-sha256", sha256(text)],
    ["--write", "--live"],
    ["--write", "--expect-sha256", sha256(text)],
    ["--write", "--check"],
    ["--write", "--out", temp],
    ["--out", WORKER_COPY],
    ["--out", `./workers/../${WORKER_COPY}`],
    ["--out", viaLink],
  ]) {
    const r = run(["--erp-sha", sha, ...extra], { env: { FRIHET_ERP_REPO: dir }, preload: liveMock(LIVE_OK()), tree });
    assert.equal(r.status, 64, `${extra.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.equal(workerCopy(tree), before, extra.join(" "));
  }
  assert.equal(run(["--write"], { tree }).status, 64, "--write without a pin");
});

// ── Every fail-closed exit ──────────────────────────────────────────────────

test("exit 3: a gh fallback that exits 0 with something other than the spec", () => {
  for (const [label, body] of [
    ["empty", ""],
    ["HTML", "<!doctype html><title>404</title>"],
    ["error JSON", '{"message":"Not Found"}'],
    ["contents envelope", JSON.stringify({ encoding: "base64", content: Buffer.from(COMMITTED.slice(0, 90)).toString("base64") })],
    ["no paths", '{"openapi":"3.1.0","paths":{}}'],
    ["array", "[1,2]"],
  ]) {
    const stub = ghStub(body);
    const r = run(["--check", "--erp-sha", FULL_SHA], {
      env: { FRIHET_ERP_REPO: join(tmpdir(), "does-not-exist-erp"), PATH: `${stub.dir}:${process.env.PATH}` },
    });
    assert.equal(r.status, 3, `${label}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /PIN_UNREADABLE/, label);
  }
});

test("exit 5: the committed Worker copy is missing", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  const tree = sandbox();
  rmSync(join(tree, WORKER_COPY));
  const r = run(["--check", "--erp-sha", sha], { env: { FRIHET_ERP_REPO: dir }, tree });
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /openapi\.json is missing/);
});

test("exit 1: the credit-note guards stop pinned and unpinned runs before anything is written", () => {
  const creditNote = (spec) => Object.keys(spec.paths).find((p) => p.endsWith("/credit-note"));
  const sent = JSON.parse(COMMITTED);
  sent.paths[creditNote(sent)].post.description = "The credit note is created with `sent` status.";
  const gone = JSON.parse(COMMITTED);
  delete gone.paths[creditNote(gone)];
  for (const [spec, message] of [
    [sent, /created with `sent` status/],
    [gone, /has no `\*\/credit-note` path/],
  ]) {
    const { dir, sha } = erpRepo(JSON.stringify(spec));
    const out = join(mkdtempSync(join(tmpdir(), "o-")), "x.json");
    // --check also differs from the Worker copy here: the guard's 1 wins over 5.
    for (const argv of [["--check", "--erp-sha", sha], ["--erp-sha", sha, "--out", out]]) {
      const r = run(argv, { env: { FRIHET_ERP_REPO: dir } });
      assert.equal(r.status, 1, `${argv[0]}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, message);
    }
    assert.equal(existsSync(out), false);
    const unpinned = run(["--check"], { preload: liveMock({ [CF_ORIGIN]: JSON.stringify(spec) }) });
    assert.equal(unpinned.status, 1, unpinned.stderr);
    assert.match(unpinned.stderr, message);
  }
});

/** --check --live against a matching Worker copy, with `overrides` on the live hosts. */
function live(overrides) {
  const { dir, sha } = erpRepo(COMMITTED);
  return run(["--check", "--live", "--erp-sha", sha], {
    env: { FRIHET_ERP_REPO: dir },
    preload: liveMock({ ...LIVE_OK(), ...overrides }),
  });
}

test("exit 6: api.frihet.io answers with a 4xx or with something that is not a spec", () => {
  for (const url of ["https://api.frihet.io/openapi.json", "https://api.frihet.io/v1/openapi.json"]) {
    for (const answer of [404, "<!doctype html>", '{"error":"Not found"}']) {
      const r = live({ [url]: answer });
      assert.equal(r.status, 6, `${url} ${answer}: ${r.stderr}`);
    }
  }
  assert.equal(live({ "https://mcp.frihet.io/openapi.json": 404 }).status, 1, "another host is not 6");
});

test("exit 2: an unreachable live host or retired host never ends in 0", () => {
  for (const url of [
    "https://api.frihet.io/openapi.json",
    "https://app.frihet.io/openapi.json",
    "https://openai-mcp.frihet.io/openapi.json",
  ]) {
    for (const answer of [null, 503]) {
      const r = live({ [url]: answer });
      assert.equal(r.status, 2, `${url} ${answer}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /ORIGIN_UNAVAILABLE/);
    }
  }
});

test("exit 1 does NOT prove api.frihet.io matches: an outage there is outranked by another host's drift", () => {
  const r = live({
    "https://api.frihet.io/openapi.json": null,
    "https://app.frihet.io/openapi.json": JSON.stringify(mutated()),
  });
  assert.equal(r.status, 1, r.stderr);
  assert.doesNotMatch(r.stdout, /ok {9}https:\/\/api\.frihet\.io\/openapi\.json/);
  assert.match(r.stderr, /Also unreachable/);
});

test("runbook exit codes: sync 0, offline check 0, live 1 while other surfaces are stale, 0 once all serve the pin", () => {
  const text = JSON.stringify(mutated());
  const { dir, sha } = erpRepo(text);
  const tree = sandbox();
  const env = { FRIHET_ERP_REPO: dir };
  const verify = ["--check", "--erp-sha", sha, "--expect-sha256", sha256(text)];
  assert.equal(run(verify, { env, tree }).status, 5, "before the sync");
  assert.equal(run(["--erp-sha", sha, "--write"], { env, tree }).status, 0, "step 2");
  assert.equal(run(verify, { env, tree }).status, 0, "step 3a");

  const all = (spec) => ({
    ...Object.fromEntries(Object.keys(LIVE_OK()).map((u) => [u, spec])),
    "https://openai-mcp.frihet.io/openapi.json": 404,
  });
  const erpOnly = {
    ...all(COMMITTED), // mcp, docs and app still serve the old spec
    "https://api.frihet.io/openapi.json": text,
    "https://api.frihet.io/v1/openapi.json": text,
  };
  const between = run([...verify, "--live"], { env, tree, preload: liveMock(erpOnly) });
  assert.equal(between.status, 1, between.stderr);
  assert.match(between.stdout, /ok {9}https:\/\/api\.frihet\.io\/openapi\.json matches/);
  assert.match(between.stdout, /ok {9}https:\/\/api\.frihet\.io\/v1\/openapi\.json matches/);
  const done = run([...verify, "--live"], { env, tree, preload: liveMock(all(text)) });
  assert.equal(done.status, 0, done.stderr);
});

// ── Argument strictness ─────────────────────────────────────────────────────

test("exit 64: --erp-sha must be the full 40-hex SHA (an abbreviation can resolve to a ref of that name)", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  execFileSync("git", ["-C", dir, "branch", "abc1234"]);
  for (const short of ["abc1234", sha.slice(0, 7), sha.slice(0, 39), `${sha}0`]) {
    const r = run(["--check", "--erp-sha", short], { env: { FRIHET_ERP_REPO: dir } });
    assert.equal(r.status, 64, `${short}: ${r.stdout}${r.stderr}`);
  }
  assert.equal(run(["--check", "--erp-sha", sha.toUpperCase()], { env: { FRIHET_ERP_REPO: dir } }).status, 0);
});

test("exit 64: an empty value or a repeated flag", () => {
  const { dir, sha } = erpRepo(COMMITTED);
  for (const argv of [
    ["--erp-sha", sha, "--out="],
    ["--erp-sha", sha, "--out", ""],
    ["--check", "--erp-sha="],
    ["--check", "--erp-sha", sha, "--erp-sha", sha],
  ]) {
    const r = run(argv, { env: { FRIHET_ERP_REPO: dir } });
    assert.equal(r.status, 64, `${argv.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^USAGE:/m);
  }
});
