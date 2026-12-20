import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "node:test";

import { verifyOpenAiV7ToV8Upgrade } from "../verify-openai-v7-to-v8-upgrade.mjs";
import { checkMcpSdkProtocolCanary } from "../check-mcp-sdk-protocol-canary.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tempDirs = [];

function makeTempDir(prefix = "frihet-eco-canary-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function stageMinimalCanaryRoot() {
  const dir = makeTempDir("frihet-sdk-canary-");
  for (const rel of [
    "package.json",
    "package-lock.json",
    "server.json",
    "src/index.ts",
    "src/server-composition.ts",
    "src/events/mcp-events-pulse.ts",
    "src/a2a/a2a-mcp-bridge.ts",
    "docs/conformance/PHASE0-BASELINE.md",
    "workers/remote-mcp/package.json",
    "workers/remote-mcp/package-lock.json",
    "workers/remote-mcp/wrangler.toml",
    "workers/remote-mcp/wrangler.claude.toml",
    "marketplace/openai-1.0.4/mcp.json",
    "marketplace/openai-1.0.4/plugin.json",
    "marketplace/openai-1.0.4/chatgpt-app-submission.json",
    "marketplace/openai-1.0.5/mcp.json",
    "marketplace/openai-1.0.5/plugin.json",
    "marketplace/openai-1.0.5/chatgpt-app-submission.json",
    "marketplace/anthropic/claude-connector-listing.json",
    "plugins/claude/frihet-erp/.claude-plugin/plugin.json",
  ]) {
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, rel), dest);
  }
  return dir;
}

describe("verify-openai-v7-to-v8-upgrade", () => {
  test("passes on repository baseline 1.0.4 (37 tools, 4 skills) -> 1.0.5 (52 tools, 6 skills) via --check and --json", async () => {
    const report = await verifyOpenAiV7ToV8Upgrade({ rootDir: REPO_ROOT });
    assert.equal(report.ok, true);
    assert.equal(report.fromToolCount, 37);
    assert.equal(report.toToolCount, 52);
    assert.equal(report.fromSkillsCount, 4);
    assert.equal(report.toSkillsCount, 6);
    assert.deepEqual(report.missingTools, []);
    assert.deepEqual(report.breakingRequiredChanges, []);
    assert.deepEqual(report.annotationRegressions, []);
    assert.deepEqual(report.missingSkills, []);
    assert.equal(report.runtimeSchemasChecked, true);
    assert.equal(
      report.summaryLine,
      "GREEN — OpenAI v7 (1.0.4, 37 tools) -> v8 (1.0.5+, 52 tools) upgrade compatible",
    );

    const checkOut = execFileSync(
      process.execPath,
      ["scripts/verify-openai-v7-to-v8-upgrade.mjs", "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(
      checkOut.trim(),
      "GREEN — OpenAI v7 (1.0.4, 37 tools) -> v8 (1.0.5+, 52 tools) upgrade compatible",
    );

    const jsonOut = execFileSync(
      process.execPath,
      ["scripts/verify-openai-v7-to-v8-upgrade.mjs", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.fromToolCount, 37);
    assert.equal(parsed.toToolCount, 52);

    // Must fail closed (NOT false green) when dist/ runtime schemas are missing!
    const noDistDir = makeTempDir("frihet-no-dist-");
    cpSync(
      join(REPO_ROOT, "marketplace/openai-1.0.4/chatgpt-app-submission.json"),
      join(noDistDir, "marketplace/openai-1.0.4/chatgpt-app-submission.json"),
      { recursive: true },
    );
    mkdirSync(join(noDistDir, "marketplace/openai-1.0.4/skills/clients-crm"), { recursive: true });
    cpSync(
      join(REPO_ROOT, "marketplace/openai-1.0.5/chatgpt-app-submission.json"),
      join(noDistDir, "marketplace/openai-1.0.5/chatgpt-app-submission.json"),
      { recursive: true },
    );
    mkdirSync(join(noDistDir, "marketplace/openai-1.0.5/skills/clients-crm"), { recursive: true });
    const noDistReport = await verifyOpenAiV7ToV8Upgrade({ rootDir: noDistDir });
    assert.equal(noDistReport.ok, false);
    assert.equal(noDistReport.runtimeSchemasChecked, false);
    assert.ok(noDistReport.baselineErrors.some((e) => e.includes("RUNTIME_SCHEMAS_MISSING")));
  });

  test("fails closed when a 1.0.4 tool is dropped in the 1.0.5 candidate", async () => {
    const dir = makeTempDir();
    const toPath = join(dir, "1.0.5-dropped-tool.json");
    const mutated = JSON.parse(
      readFileSync(join(REPO_ROOT, "marketplace/openai-1.0.5/chatgpt-app-submission.json"), "utf8"),
    );
    delete mutated.tools.get_daily_operational_brief;
    writeFileSync(toPath, JSON.stringify(mutated, null, 2));

    const report = await verifyOpenAiV7ToV8Upgrade({ rootDir: REPO_ROOT, toPath });
    assert.equal(report.ok, false);
    assert.deepEqual(report.missingTools, ["get_daily_operational_brief"]);

    const cli = spawnSync(
      process.execPath,
      ["scripts/verify-openai-v7-to-v8-upgrade.mjs", "--to", toPath, "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /get_daily_operational_brief/);
  });

  test("fails closed when an optional v7 property becomes newly required or a required field disappears", async () => {
    const dir = makeTempDir();
    const toPath = join(dir, "1.0.5-breaking-required.json");
    const mutated = JSON.parse(
      readFileSync(join(REPO_ROOT, "marketplace/openai-1.0.5/chatgpt-app-submission.json"), "utf8"),
    );
    // In v7 create_invoice: items and confirm are required; clientId is optional.
    mutated.tools.create_invoice.inputSchema = {
      type: "object",
      properties: {
        clientId: { type: "string" },
        items: { type: "array" },
        confirm: { type: "boolean" },
      },
      required: ["clientId", "confirm"],
    };
    writeFileSync(toPath, JSON.stringify(mutated, null, 2));

    const report = await verifyOpenAiV7ToV8Upgrade({ rootDir: REPO_ROOT, toPath });
    assert.equal(report.ok, false);
    assert.ok(
      report.breakingRequiredChanges.some(
        (c) =>
          c.tool === "create_invoice" &&
          c.kind === "optional_became_required" &&
          c.field === "clientId",
      ),
    );
    assert.ok(
      report.breakingRequiredChanges.some(
        (c) =>
          c.tool === "create_invoice" &&
          c.kind === "required_field_disappeared" &&
          c.field === "items",
      ),
    );
  });

  test("fails closed when destructiveHint, openWorldHint, or readOnlyHint annotations regress", async () => {
    const dir = makeTempDir();
    const toPath = join(dir, "1.0.5-annotation-regression.json");
    const mutated = JSON.parse(
      readFileSync(join(REPO_ROOT, "marketplace/openai-1.0.5/chatgpt-app-submission.json"), "utf8"),
    );
    mutated.tools.create_invoice.annotations.destructiveHint = false;
    mutated.tools.create_invoice.annotations.openWorldHint = false;
    mutated.tools.create_vendor.annotations.readOnlyHint = true;
    writeFileSync(toPath, JSON.stringify(mutated, null, 2));

    const report = await verifyOpenAiV7ToV8Upgrade({ rootDir: REPO_ROOT, toPath });
    assert.equal(report.ok, false);
    assert.ok(
      report.annotationRegressions.some(
        (r) =>
          r.tool === "create_invoice" &&
          r.hint === "destructiveHint" &&
          r.from === true &&
          r.to === false,
      ),
    );
    assert.ok(
      report.annotationRegressions.some(
        (r) =>
          r.tool === "create_invoice" &&
          r.hint === "openWorldHint" &&
          r.from === true &&
          r.to === false,
      ),
    );
    assert.ok(
      report.annotationRegressions.some(
        (r) =>
          r.tool === "create_vendor" &&
          r.hint === "readOnlyHint" &&
          r.from === false &&
          r.to === true,
      ),
    );
  });

  test("fails closed when a 1.0.4 guided workflow skill is missing from 1.0.5", async () => {
    const dir = makeTempDir();
    const toSkillsDir = join(dir, "skills");
    mkdirSync(join(toSkillsDir, "clients-crm"), { recursive: true });
    mkdirSync(join(toSkillsDir, "expenses-and-vendors"), { recursive: true });
    mkdirSync(join(toSkillsDir, "frihet-workspace"), { recursive: true });
    // Omit invoices-and-quotes

    const report = await verifyOpenAiV7ToV8Upgrade({
      rootDir: REPO_ROOT,
      toSkillsDir,
    });
    assert.equal(report.ok, false);
    assert.deepEqual(report.missingSkills, ["invoices-and-quotes"]);
  });
});

describe("check-mcp-sdk-protocol-canary", () => {
  test("passes on repository baseline via exported function, --check, and --json", () => {
    const report = checkMcpSdkProtocolCanary({ rootDir: REPO_ROOT });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(report.sdkVersion, "1.32.2");
    assert.equal(report.lockVersion, "1.32.2");
    assert.equal(report.workerSdkVersion, "1.32.2");
    assert.equal(report.coreProtocolBaseline, "2025-06-18");
    assert.equal(report.eventsOptInSpecVersion, "2026-07-28");
    assert.equal(report.a2aPublicLive, false);

    const checkOut = execFileSync(
      process.execPath,
      ["scripts/check-mcp-sdk-protocol-canary.mjs", "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(checkOut, /^GREEN — MCP SDK \(1\.32\.2\)/u);

    const jsonOut = execFileSync(
      process.execPath,
      ["scripts/check-mcp-sdk-protocol-canary.mjs", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.ok, true);
  });

  test("rejects unreviewed @modelcontextprotocol/sdk major bump and lockfile mismatch", () => {
    const dir = stageMinimalCanaryRoot();
    const pkgPath = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    pkg.dependencies["@modelcontextprotocol/sdk"] = "2.0.0";
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    const report = checkMcpSdkProtocolCanary({ rootDir: dir });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.includes("SDK_UNREVIEWED_VERSION_BUMP")));
    assert.ok(report.errors.some((e) => e.includes("SDK_LOCKFILE_MISMATCH")));

    const cli = spawnSync(
      process.execPath,
      ["scripts/check-mcp-sdk-protocol-canary.mjs", "--root", dir, "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.notEqual(cli.status, 0);
  });

  test("rejects leaked protocol mixing in production manifests and dormant A2A activation", () => {
    const dir = stageMinimalCanaryRoot();
    const serverJsonPath = join(dir, "server.json");
    const serverJson = JSON.parse(readFileSync(serverJsonPath, "utf8"));
    serverJson.description += " protocol 2026-07-28";
    writeFileSync(serverJsonPath, JSON.stringify(serverJson, null, 2));

    const a2aPath = join(dir, "src/a2a/a2a-mcp-bridge.ts");
    const a2aSource = readFileSync(a2aPath, "utf8").replace(
      "export const A2A_PUBLIC_LIVE = false as const;",
      "export const A2A_PUBLIC_LIVE = true as const;",
    );
    writeFileSync(a2aPath, a2aSource);

    const report = checkMcpSdkProtocolCanary({ rootDir: dir });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.includes("PRODUCTION_MANIFEST_MIXED_PROTOCOL")));
    assert.ok(report.errors.some((e) => e.includes("A2A_DORMANT_VIOLATION")));
  });
});

// canary-mcp.mjs reads its baseline from <script dir>/../artifacts and the
// harness from <script dir>/../dist, so a staged copy of the script next to a
// symlinked dist/ and a rewritten baseline exercises the real CLI without
// touching the committed artifacts/mcp-v2-baseline.json.
function runStagedCanaryCheck(mutateBaseline) {
  const dir = makeTempDir("frihet-canary-mcp-");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/canary-mcp.mjs"), join(dir, "scripts/canary-mcp.mjs"));
  symlinkSync(join(REPO_ROOT, "dist"), join(dir, "dist"), "dir");
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "artifacts/mcp-v2-baseline.json"), "utf8"));
  mutateBaseline(baseline);
  writeFileSync(join(dir, "artifacts/mcp-v2-baseline.json"), `${JSON.stringify(baseline, null, 2)}\n`);
  return spawnSync(process.execPath, [join(dir, "scripts/canary-mcp.mjs"), "--check"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 120_000,
  });
}

// Same staging, but with a fake dist/canary/mcp-harness.js whose
// assertMcpBaseline throws a given value, to pin how --check treats a throw.
function runCanaryCheckWithThrowingHarness(thrownSource) {
  const dir = makeTempDir("frihet-canary-fake-");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  mkdirSync(join(dir, "dist/canary"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  cpSync(join(REPO_ROOT, "scripts/canary-mcp.mjs"), join(dir, "scripts/canary-mcp.mjs"));
  writeFileSync(
    join(dir, "dist/canary/mcp-harness.js"),
    [
      'const summary = { totalTools: 0, resources: 0, prompts: 0 };',
      'export async function runMcpBaseline() { return { serverInfo: { version: "1.0.0" }, tools: [], summary }; }',
      "export function serializeMcpBaseline(report) { return JSON.stringify(report); }",
      `export function assertMcpBaseline() { throw ${thrownSource}; }`,
      "export function collectCheckDrifts() { return []; }",
    ].join("\n"),
  );
  writeFileSync(join(dir, "artifacts/mcp-v2-baseline.json"), '{"serverInfo":{"version":"1.0.0"},"tools":[]}\n');
  return spawnSync(process.execPath, [join(dir, "scripts/canary-mcp.mjs"), "--check"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("canary-mcp --check server version", () => {
  const packageVersion = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;

  test("the staged copy passes against the unchanged committed baseline", () => {
    const cli = runStagedCanaryCheck(() => {});
    assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
  });

  test("a baseline recorded for another server version exits 1 and names both versions", () => {
    const cli = runStagedCanaryCheck((baseline) => {
      baseline.serverInfo.version = "0.0.0-other";
    });
    assert.equal(cli.status, 1, `expected exit 1 on a server version mismatch; stdout tail: ${cli.stdout.slice(-300)}`);
    assert.match(cli.stderr, /0\.0\.0-other/u);
    assert.ok(cli.stderr.includes(packageVersion), cli.stderr);
    assert.match(cli.stderr, /--snapshot/u);
  });

  test("a version mismatch together with tool drift still lists the drifting tool and names both versions", () => {
    let driftingTool = "";
    const cli = runStagedCanaryCheck((baseline) => {
      baseline.serverInfo.version = "0.0.0-other";
      const tool = baseline.tools[0];
      driftingTool = tool.name;
      tool.inputSchema.properties = { ...tool.inputSchema.properties, canaryInjected: { type: "string" } };
    });
    assert.ok(driftingTool, "the staged baseline must have a first tool to drift");
    assert.equal(cli.status, 1, `${cli.stdout.slice(-300)}\n${cli.stderr}`);
    assert.ok(cli.stderr.includes(`DRIFT ${driftingTool}.inputSchema`), cli.stderr);
    assert.match(cli.stderr, /canaryInjected/u);
    assert.match(cli.stderr, /0\.0\.0-other/u);
    assert.ok(cli.stderr.includes(packageVersion), cli.stderr);
  });

  test("a check of the baseline that is no longer exercised, or a check count that was edited, exits 1 and names the check", () => {
    let degraded = "";
    const cli = runStagedCanaryCheck((baseline) => {
      const target = baseline.checkMatrix.find((c) => c.status === "NOT_EXERCISED");
      degraded = target.id;
      target.status = "PASS";
      baseline.summary.checks.notExercised -= 1;
      baseline.summary.checks.pass += 1;
      baseline.summary.overallStatus = baseline.summary.checks.notExercised > 0 ? "PASS_WITH_GAPS" : "PASS";
    });
    assert.ok(degraded, "the committed baseline has a check that is not exercised");
    assert.equal(cli.status, 1, `${cli.stdout.slice(-300)}\n${cli.stderr}`);
    assert.ok(cli.stderr.includes(`${degraded}: PASS -> NOT_EXERCISED`), cli.stderr);
    assert.match(cli.stderr, /All check drifts \(1\)/u);

    const edited = runStagedCanaryCheck((baseline) => {
      baseline.summary.checks.pass += 1;
    });
    assert.equal(edited.status, 1, `${edited.stdout.slice(-300)}\n${edited.stderr}`);
    assert.match(edited.stderr, /Baseline inconsistent: summary\.checks\.pass/u);
  });

  test("a falsy value thrown by assertMcpBaseline still fails the check", () => {
    for (const thrown of ["null", "undefined", "0"]) {
      const cli = runCanaryCheckWithThrowingHarness(thrown);
      assert.equal(cli.status, 1, `throw ${thrown}: ${cli.stdout}\n${cli.stderr}`);
      assert.match(cli.stderr, /contract drift detected/u, `throw ${thrown}`);
    }
  });
});

describe("ecosystem-2027-architecture-and-handoff doc & no-public-leak", () => {
  test("covers all 8 capabilities, 5 journeys, boundary tracks, state matrix, and passes no-public-leak.sh with zero forbidden terms", () => {
    const docPath = join(REPO_ROOT, "docs/ecosystem-2027-architecture-and-handoff.md");
    const doc = readFileSync(docPath, "utf8");

    for (const requiredMarker of [
      "Human Surfaces",
      "Agent Surfaces",
      "Agent Work",
      "agentWorkObjectiveId",
      "MCP Apps",
      "SEP-1865",
      "MCP Events",
      "#4574",
      "Tiempo libre",
      "MPP",
      "#271",
      "ADR 0024",
      "shadow_only",
      "Receipt ≠ factura",
      "ERP Authority",
      "VeriFactu",
      "5-axis cold-agent benchmark",
      "the backend repository",
      "release-train-105-106-matrix",
      "published-drift",
      "Linear Agent Scope",
      "Nango Boundary",
      "Hermes Plugin Track",
      "frihet-sdk@1.4.0",
      "OIDC",
      "#18",
      "1.0.4",
      "openai-mcp.frihet.io",
      "1.18.0-preview.5",
      "serving runtime `3.0.1`",
      "**`3.1.2` LIVE** on npm & Official MCP Registry",
      "`#276` stays open for `mcp.frihet.io`",
      "`3.1.3` to be cut from `origin/main`",
      "(source `3.1.2`, spec pinned to ERP f89a5c973 by #387) in place of the hosted `2.0.2`",
      "sliding renewal stays off (`OAUTH_SLIDING_RENEWAL=false`) until the owner also activates it in production",
      "mcp.frihet.io",
      "#336",
      "Owner Action Gates",
      "Rollback",
    ]) {
      assert.ok(doc.includes(requiredMarker), `Missing required marker: ${requiredMarker}`);
    }

    const forbiddenTerms = [
      /\bstrategy\b/iu,
      /\broadmap\b/iu,
      /\bdoctrin[ae]\b/iu,
      /\bnorth\s*star\b/iu,
      /\bmoat\b/iu,
      /\bholded\b/iu,
      /\blitellm\b/iu,
      /\bwrangler\s+deploy\b/iu,
      /\bapproval\s+needed\b/iu,
      /\bnight\s+sprint\b/iu,
      /\bwave\s+[12]\s+candidate\b/iu,
    ];
    for (const pattern of forbiddenTerms) {
      assert.doesNotMatch(doc, pattern, `Forbidden leak term matched: ${pattern}`);
    }

    const leakGate = spawnSync("bash", ["scripts/no-public-leak.sh"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(leakGate.status, 0, `${leakGate.stdout}\n${leakGate.stderr}`);
  });
});
