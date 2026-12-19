import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import {
  OUTPUT_JSON_REL,
  OUTPUT_MD_REL,
  STATE_LAYERS,
  TRACK_IDS,
  VERIFIED_BASELINE_SNAPSHOT,
  assertBaselineSnapshotConsistency,
  buildReleaseTrainMatrix,
  detectSdkTrack,
  renderReleaseTrainMarkdown,
  runCli,
  validateMatrix,
} from "../prepare-release-train-matrix.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const REQUIRED_REPO_FILES = [
  "package.json",
  "server.json",
  "workers/remote-mcp/public/releases.json",
  "workers/remote-mcp/public/openapi.json",
  "workers/remote-mcp/wrangler.toml",
  "workers/remote-mcp/wrangler.claude.toml",
  "workers/remote-mcp/full-topology-baseline.json",
  "workers/remote-mcp/full-oauth-release-contract.json",
  "marketplace/openai/plugin.json",
  "marketplace/openai/chatgpt-app-submission.json",
  "marketplace/openai-1.0.3/plugin.json",
  "marketplace/openai-1.0.3/chatgpt-app-submission.json",
  "marketplace/openai-1.0.4/plugin.json",
  "marketplace/openai-1.0.4/chatgpt-app-submission.json",
  "marketplace/openai-1.0.5/plugin.json",
  "marketplace/openai-1.0.5/chatgpt-app-submission.json",
  "marketplace/anthropic/claude-connector-listing.json",
  "plugins/claude/frihet-erp/.claude-plugin/plugin.json",
  "plugins/claude/operational/.claude-plugin/plugin.json",
  "src/__tests__/claude-next-candidate-333.test.ts",
  "src/platform-106/progressive-oauth-and-demo.ts",
];

const REQUIRED_REPO_DIRS = [
  "marketplace/openai/skills",
  "marketplace/openai-1.0.3/skills",
  "marketplace/openai-1.0.4/skills",
  "marketplace/openai-1.0.5/skills",
  "plugins/claude/frihet-erp/skills",
];

function createIsolatedRepoFixture() {
  const dir = mkdtempSync(join(tmpdir(), "frihet-release-train-"));
  for (const rel of REQUIRED_REPO_FILES) {
    const src = join(REPO_ROOT, rel);
    const dst = join(dir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst);
  }
  for (const rel of REQUIRED_REPO_DIRS) {
    const src = join(REPO_ROOT, rel);
    const dst = join(dir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  }
  return dir;
}

describe("prepare-release-train-matrix", () => {
  test("committed JSON and Markdown match deterministic repo derivation", async () => {
    const matrix = buildReleaseTrainMatrix(REPO_ROOT);
    assert.deepEqual(validateMatrix(matrix), []);

    const committedJson = readFileSync(join(REPO_ROOT, OUTPUT_JSON_REL), "utf8");
    const committedMd = readFileSync(join(REPO_ROOT, OUTPUT_MD_REL), "utf8");

    assert.equal(committedJson, `${JSON.stringify(matrix, null, 2)}\n`);
    assert.equal(committedMd, renderReleaseTrainMarkdown(matrix));
    assert.equal(await runCli(["--check"], REPO_ROOT), 0);
  });

  test("contains all 6 release tracks and all 4 separated state layers", () => {
    const matrix = buildReleaseTrainMatrix(REPO_ROOT);
    assert.deepEqual(matrix.stateLayers, STATE_LAYERS);
    assert.deepEqual(
      matrix.tracks.map((t) => t.id),
      TRACK_IDS,
    );

    const byId = Object.fromEntries(matrix.tracks.map((t) => [t.id, t]));

    assert.equal(byId.npm_and_mcp_registry.states.MAIN.version, "3.1.0");
    assert.equal(byId.npm_and_mcp_registry.states.LIVE.version, "3.1.0");
    assert.equal(byId.npm_and_mcp_registry.states.CANDIDATE.version, "3.1.1");
    assert.equal(byId.npm_and_mcp_registry.driftTracker, "#276");
    assert.deepEqual(byId.npm_and_mcp_registry.driftObservation, {
      runId: "50489698545",
      headSha: "c011821",
      publishedVersion: "3.1.0",
      publishedGitHead: "db45ac8",
      findings: ["REMOTE_VERSION_DRIFT"],
      rollbackVersion: "3.1.0",
      candidatePackage: "@frihet/mcp-server@3.1.1",
      decoupledFrom: ["#336", "#311", "#333"],
    });
    assert.equal(byId.npm_and_mcp_registry.promotionPath.inputs.release_target, "npm-only");
    assert.match(byId.npm_and_mcp_registry.rollback.steps[0], /npm dist-tag add @frihet\/mcp-server@3\.1\.0 latest/);

    assert.equal(byId.remote_full_worker.states.MAIN.openApiPaths, 91); // #387: synced to the ERP spec at f89a5c973
    assert.equal(byId.remote_full_worker.states.LIVE.openApiPaths, 87);
    assert.equal(byId.remote_full_worker.states.LIVE.version, "2.0.2");
    assert.equal(byId.remote_full_worker.repoCheck.fullOauthHoldEnforced, true);

    assert.equal(matrix.baselineSnapshotDate, "2026-12-19");
    assert.equal(matrix.baselineVerifiedAtIso, "2026-12-19T13:00:00Z");
    assert.equal(matrix.oauthSlidingRenewalPr311.pr, "#311");
    assert.equal(matrix.oauthSlidingRenewalPr311.branch, "fix/oauth-sliding-renewal");
    assert.equal(matrix.oauthSlidingRenewalPr311.isDraft, true);
    assert.equal(matrix.oauthSlidingRenewalPr311.mergeStateStatus, "CLEAN");

    assert.equal(matrix.ecosystemIntegrations.fri255LinearAgent.issue, "FRI-255");
    assert.match(matrix.ecosystemIntegrations.fri255LinearAgent.detail, /private Custom MCP read verified/i);
    assert.equal(matrix.ecosystemIntegrations.fri256Nango.issue, "FRI-256");
    assert.equal(matrix.ecosystemIntegrations.fri256Nango.pilotSlug, "frihet-nango");
    assert.equal(matrix.ecosystemIntegrations.fri265Hermes.issue, "FRI-265");
    assert.equal(matrix.ecosystemIntegrations.fri265Hermes.upstreamPr, "#134790");
    assert.equal(matrix.ecosystemIntegrations.fri265Hermes.upstreamPath, "optional-mcps/");
    assert.equal(matrix.ecosystemIntegrations.pr311OauthSlidingRenewal.mergeStateStatus, "CLEAN");
    assert.equal(matrix.ecosystemIntegrations.pr311OauthSlidingRenewal.isDraft, true);
    assert.equal(matrix.ecosystemIntegrations.pr311OauthSlidingRenewal.status, "DRAFT_HELD");
    assert.equal(matrix.ecosystemIntegrations.issue336RemoteFullOauth.issue, "#336");
    assert.equal(matrix.ecosystemIntegrations.issue336RemoteFullOauth.status, "HELD_BY_DESIGN");

    assert.equal(byId.openai_chatgpt.states.LIVE.version, "1.0.4");
    assert.equal(byId.openai_chatgpt.states.IN_REVIEW.version, null);
    assert.match(byId.openai_chatgpt.states.LIVE.detail, /Published \(public directory worldwide/);
    assert.match(byId.openai_chatgpt.states.LIVE.detail, /77f7aefe/);
    assert.equal(byId.openai_chatgpt.repoCheck.v104Preserved.toolCount, 37);
    assert.deepEqual(byId.openai_chatgpt.repoCheck.v104Preserved.countries, []);
    assert.equal(byId.openai_chatgpt.repoCheck.v105Staged.toolCount, 52);
    assert.equal(byId.openai_chatgpt.repoCheck.v105Staged.skillsCount, 6);

    assert.equal(byId.claude_anthropic.states.LIVE.version, "1.18.0-preview.5");
    assert.match(byId.claude_anthropic.states.LIVE.detail, /Connector PUBLISHED at claude\.ai\/directory\/frihet/);
    assert.doesNotMatch(byId.claude_anthropic.states.IN_REVIEW.detail, /CHANGES_REQUESTED/);
    assert.equal(byId.claude_anthropic.repoCheck.nextCandidate333Present, true);

    assert.equal(byId.frihet_sdk.repoCheck.detectionSource, "baseline_snapshot");
    assert.equal(byId.frihet_sdk.repoCheck.stagedVersion, "1.4.0");
    assert.equal(byId.frihet_sdk.repoCheck.stagedCommit, "ae8bb1f");
    assert.equal(byId.frihet_sdk.repoCheck.npmPublishedVersion, "1.3.0");
    assert.equal(byId.frihet_sdk.repoCheck.publishStatus, "PENDING_PUBLISH");

    assert.equal(byId.platform_106_decoupled.repoCheck.decoupledFromPublicPromotion, true);
    assert.equal(byId.platform_106_decoupled.repoCheck.hasSep2350StepUp, true);
    assert.equal(byId.platform_106_decoupled.repoCheck.quoteAtomicCasGated, true);
    assert.equal(byId.platform_106_decoupled.repoCheck.quoteAtomicCasReady, false);
    assert.match(byId.platform_106_decoupled.states.CANDIDATE.detail, /Sandbox106DemoFrihetClient/);
    assert.match(byId.platform_106_decoupled.states.CANDIDATE.detail, /SEP-2350/);
  });

  test("includes required release gates and explicit rollback steps per track", () => {
    const matrix = buildReleaseTrainMatrix(REPO_ROOT);
    const gateCommands = matrix.releaseGates.map((g) => g.command);
    assert.ok(gateCommands.includes("npm run check:test-counts -- --strict"));
    assert.ok(gateCommands.includes("npm run verify:all -- --skip-install"));
    assert.ok(gateCommands.includes("node scripts/published-artifact-drift.mjs"));

    for (const track of matrix.tracks) {
      assert.ok(track.rollback?.summary?.length > 0, `${track.id} missing rollback summary`);
      assert.ok(Array.isArray(track.rollback?.steps) && track.rollback.steps.length >= 2, `${track.id} missing rollback steps`);
    }
  });

  test("handles missing sibling ../frihet-sdk gracefully and isolates live detection to --live", () => {
    const tmpRoot = createIsolatedRepoFixture();
    const fakeSdkDir = join(tmpRoot, "missing-frihet-sdk");
    try {
      const offlineMissing = detectSdkTrack(tmpRoot, { live: false, sdkDir: fakeSdkDir });
      assert.equal(offlineMissing.detectionSource, "baseline_snapshot");
      assert.equal(offlineMissing.siblingPresent, false);

      const liveMissing = detectSdkTrack(tmpRoot, { live: true, sdkDir: fakeSdkDir });
      assert.equal(liveMissing.detectionSource, "baseline_snapshot");
      assert.equal(liveMissing.siblingPresent, false);

      const presentSdkDir = join(tmpRoot, "sibling-frihet-sdk");
      mkdirSync(join(presentSdkDir, "packages/sdk"), { recursive: true });
      mkdirSync(join(presentSdkDir, "packages/cli"), { recursive: true });
      writeFileSync(join(presentSdkDir, "packages/sdk/package.json"), JSON.stringify({ name: "@frihet/sdk", version: "1.4.0" }));
      writeFileSync(join(presentSdkDir, "packages/cli/package.json"), JSON.stringify({ name: "frihet", version: "1.4.0" }));

      const offlinePresent = detectSdkTrack(tmpRoot, { live: false, sdkDir: presentSdkDir });
      assert.equal(offlinePresent.detectionSource, "baseline_snapshot");

      const livePresent = detectSdkTrack(tmpRoot, { live: true, sdkDir: presentSdkDir });
      assert.equal(livePresent.detectionSource, "live_sibling_repo");
      assert.equal(livePresent.stagedVersion, "1.4.0");
      assert.equal(livePresent.cliVersion, "1.4.0");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("--write and --check round-trip cleanly in isolated workspace and fail closed on drift", async () => {
    const tmpRoot = createIsolatedRepoFixture();
    try {
      assert.equal(await runCli(["--check"], tmpRoot), 1);
      assert.equal(await runCli(["--write"], tmpRoot), 0);
      assert.equal(await runCli(["--check"], tmpRoot), 0);

      writeFileSync(join(tmpRoot, OUTPUT_JSON_REL), "{}\n", "utf8");
      assert.equal(await runCli(["--check"], tmpRoot), 1);

      assert.equal(await runCli(["--write"], tmpRoot), 0);
      writeFileSync(join(tmpRoot, OUTPUT_MD_REL), "# drifted\n", "utf8");
      assert.equal(await runCli(["--check"], tmpRoot), 1);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("--check --json emits valid structured output", () => {
    const res = spawnSync(process.execPath, ["scripts/prepare-release-train-matrix.mjs", "--check", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, "check");
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.runtime.sdk.detectionSource, "baseline_snapshot");
    assert.equal(parsed.matrix.tracks.length, 6);
  });

  test("assertBaselineSnapshotConsistency fails closed on stale or mismatched snapshots", () => {
    assert.doesNotThrow(() => assertBaselineSnapshotConsistency(REPO_ROOT, VERIFIED_BASELINE_SNAPSHOT));

    // 1. Missing or non-ISO verifiedAtIso
    assert.throws(
      () => assertBaselineSnapshotConsistency(REPO_ROOT, { ...VERIFIED_BASELINE_SNAPSHOT, verifiedAtIso: undefined }),
      /verifiedAtIso/,
    );
    assert.throws(
      () => assertBaselineSnapshotConsistency(REPO_ROOT, { ...VERIFIED_BASELINE_SNAPSHOT, verifiedAtIso: "2026-12-15" }),
      /verifiedAtIso/,
    );
    assert.throws(
      () => assertBaselineSnapshotConsistency(REPO_ROOT, { ...VERIFIED_BASELINE_SNAPSHOT, verifiedAtIso: "not-a-timestamp" }),
      /verifiedAtIso/,
    );

    // 2. Missing marketplace/openai-<ver>/plugin.json or version mismatch
    assert.throws(
      () =>
        assertBaselineSnapshotConsistency(REPO_ROOT, {
          ...VERIFIED_BASELINE_SNAPSHOT,
          openaiChatgpt: { ...VERIFIED_BASELINE_SNAPSHOT.openaiChatgpt, livePackageVersion: "1.0.99" },
        }),
      /lacks matching marketplace\/openai-1\.0\.99\/plugin\.json/,
    );

    const tmpRoot = createIsolatedRepoFixture();
    try {
      const plugin104Path = join(tmpRoot, "marketplace/openai-1.0.4/plugin.json");
      const plugin104 = JSON.parse(readFileSync(plugin104Path, "utf8"));
      plugin104.version = "1.0.3";
      writeFileSync(plugin104Path, JSON.stringify(plugin104, null, 2), "utf8");

      assert.throws(
        () => assertBaselineSnapshotConsistency(tmpRoot, VERIFIED_BASELINE_SNAPSHOT),
        /mismatches marketplace\/openai-1\.0\.4\/plugin\.json version "1\.0\.3"/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 3. Stale CHANGES_REQUESTED or REJECTED while claude-connector-listing.json has published/clean disclosure
    assert.throws(
      () =>
        assertBaselineSnapshotConsistency(REPO_ROOT, {
          ...VERIFIED_BASELINE_SNAPSHOT,
          claudeAnthropic: {
            ...VERIFIED_BASELINE_SNAPSHOT.claudeAnthropic,
            directoryStatus: "Connector Directory listing in CHANGES_REQUESTED (#214)",
          },
        }),
      /Stale claudeAnthropic\.directoryStatus/,
    );
    assert.throws(
      () =>
        assertBaselineSnapshotConsistency(REPO_ROOT, {
          ...VERIFIED_BASELINE_SNAPSHOT,
          claudeAnthropic: {
            ...VERIFIED_BASELINE_SNAPSHOT.claudeAnthropic,
            directoryStatus: "Listing REJECTED",
          },
        }),
      /Stale claudeAnthropic\.directoryStatus/,
    );

    // 4. Missing drift telemetry or invalid ecosystemIntegrations fails closed
    assert.throws(
      () =>
        assertBaselineSnapshotConsistency(REPO_ROOT, {
          ...VERIFIED_BASELINE_SNAPSHOT,
          npmAndRegistry: { ...VERIFIED_BASELINE_SNAPSHOT.npmAndRegistry, driftRunId: "" },
        }),
      /drift telemetry/,
    );
    for (const driftFindings of [undefined, "REMOTE_VERSION_DRIFT", [""]]) {
      assert.throws(
        () =>
          assertBaselineSnapshotConsistency(REPO_ROOT, {
            ...VERIFIED_BASELINE_SNAPSHOT,
            npmAndRegistry: { ...VERIFIED_BASELINE_SNAPSHOT.npmAndRegistry, driftFindings },
          }),
        /drift telemetry/,
      );
    }
    assert.throws(
      () =>
        assertBaselineSnapshotConsistency(REPO_ROOT, {
          ...VERIFIED_BASELINE_SNAPSHOT,
          ecosystemIntegrations: {
            ...VERIFIED_BASELINE_SNAPSHOT.ecosystemIntegrations,
            issue336RemoteFullOauth: {
              ...VERIFIED_BASELINE_SNAPSHOT.ecosystemIntegrations.issue336RemoteFullOauth,
              status: "PROMOTED",
            },
          },
        }),
      /ecosystemIntegrations/,
    );
  });

  test("rendered markdown includes reconciled drift run 50489698545 and ecosystem boundaries", () => {
    const md = renderReleaseTrainMarkdown(buildReleaseTrainMatrix(REPO_ROOT));
    assert.match(md, /50489698545/);
    assert.match(md, /c011821/);
    assert.match(md, /candidate `@frihet\/mcp-server@3\.1\.1`/);
    assert.match(md, /`npm dist-tag add @frihet\/mcp-server@3\.1\.0 latest` rollback/);
    assert.doesNotMatch(md, /49725388604|0f2f7d2|68eb970|531526d/);
    assert.match(md, /FRI-255/);
    assert.match(md, /FRI-256/);
    assert.match(md, /frihet-nango/);
    assert.match(md, /FRI-265/);
    assert.match(md, /#134790/);
    assert.match(md, /`fix\/oauth-sliding-renewal` \(Draft PR, `CLEAN`/);
    assert.doesNotMatch(md, /CONFLICTING/);
    assert.match(md, /HELD_BY_DESIGN/);
  });

  test("generated artifacts contain zero no-public-leak forbidden strings", () => {
    const forbiddenRegexes = [
      new RegExp(["approval", " needed"].join(""), "i"),
      new RegExp(["doct", "rine"].join(""), "i"),
      new RegExp(["north", " star"].join(""), "i"),
      new RegExp(["mo", "at"].join(""), "i"),
      new RegExp(["wave [0-9]+", " candidate"].join(""), "i"),
      new RegExp(["wrangler", " deploy"].join(""), "i"),
      new RegExp(["lite", "llm"].join(""), "i"),
      new RegExp(["hol", "ded"].join(""), "i"),
      new RegExp(["night", " sprint"].join(""), "i"),
    ];

    for (const rel of [OUTPUT_JSON_REL, OUTPUT_MD_REL, "scripts/prepare-release-train-matrix.mjs"]) {
      const content = readFileSync(join(REPO_ROOT, rel), "utf8");
      for (const rx of forbiddenRegexes) {
        assert.equal(rx.test(content), false, `${rel} matched forbidden pattern ${rx}`);
      }
    }
  });
});
