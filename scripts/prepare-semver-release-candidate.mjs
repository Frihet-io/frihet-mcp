#!/usr/bin/env node
/**
 * Deterministic `@frihet/mcp-server@3.1.0` Release Candidate Preparer & Drift Gate.
 *
 * - Expects `package.json` at the candidate version; npm `latest` stays at 3.0.1 until the owner publishes.
 * - Absorbs drift baseline (`49684237094`: commits after published npm 3.0.1 @ `68eb970`,
 *   remote Worker @ `2.0.2`), stages an isolated temporary copy at `version: "3.1.0"`,
 *   and packs it twice with `npm pack` to check that the tarball contents are reproducible.
 * - Decouples `#336` (mcp.frihet.io OAuth authority hold), `#311` (conflicting draft PR
 *   `fix/oauth-sliding-renewal`), and `#333` (Claude `preview.6` interlocks).
 * - Preserves an auditable open-issue classification table for all 16 open `frihet-mcp` issues.
 *
 * Usage:
 *   node scripts/prepare-semver-release-candidate.mjs --write
 *   node scripts/prepare-semver-release-candidate.mjs --check
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyRealTarballAndCleanInstall } from "./verify-installed-tarball-e2e.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUT_PATH = new URL("../docs/conformance/release-candidate-3.1.0.json", import.meta.url);

export const CANDIDATE_SEMVER = "3.1.0";
export const FROZEN_LIVE_NPM_VERSION = "3.0.1";
export const CHECKED_IN_VERSION = CANDIDATE_SEMVER;
export const PUBLISHED_NPM_GIT_HEAD = "68eb970";

export const OPEN_ISSUES_TRIAGE = Object.freeze([
  { number: 276, lane: "release-drift", title: "published-artifact drift: PUBLISHED_SURFACE_DRIFT, REMOTE_VERSION_DRIFT", action: "candidate_3_1_0_prepared_awaiting_owner_go" },
  { number: 261, lane: "release-drift", title: "OpenAPI drift: a published spec no longer matches the API", action: "track_with_erp_deploy" },
  { number: 336, lane: "oauth-authority-hold", title: "mcp.frihet.io (full profile) cannot be redeployed: no dedicated OAuth authority", action: "held_decoupled_do_not_deploy_2_0_2" },
  { number: 333, lane: "claude-next", title: "Claude profile: MCP-side confirm interlocks in the next connector candidate", action: "decoupled_preview_6_candidate" },
  { number: 351, lane: "mcp-apps", title: "MCP Apps: review invoices and reconciliation candidates before taking action", action: "la_muda_and_lumen_continuity_landed_pending_live_host_eval" },
  { number: 352, lane: "claude-workflows", title: "Claude workflow: guide first connection and workspace setup", action: "runtime_skill_ready_pending_preview_6" },
  { number: 353, lane: "claude-workflows", title: "Claude workflow: let users prepare actionable, redacted product feedback", action: "runtime_skill_ready_pending_preview_6" },
  { number: 354, lane: "claude-directory", title: "Claude Directory: verify listing metadata and real first-use examples", action: "pending_cowork_web_mobile_live_session" },
  { number: 214, lane: "claude-directory", title: "Claude Directory: expand from full catalog with provider-specific policy and live evidence", action: "connector_published_keep_open_until_full_parity" },
  { number: 273, lane: "openai-v8", title: "feat(chatgpt): publish the official ChatGPT plugin 1.0.2 with 4 workflow skills", action: "superseded_by_1_0_4_live_keep_until_v8_1_0_5" },
  { number: 330, lane: "erp-coordination", title: "effect-policy: calibrate interlocks with backend evidence", action: "calibrated_in_mcp_pending_erp_backend_parity" },
  { number: 331, lane: "discovery", title: "discovery: recall on user-phrased queries (~68% top-3) and supplier-bill wrong object", action: "keep_open_for_continuous_discovery_ratchet" },
  { number: 299, lane: "ecosystem-backlog", title: "Your skill frihet-mcp in the 1VR health-check report + design partner invitation", action: "external_partner_review" },
  { number: 93, lane: "ecosystem-backlog", title: "Demo GIF -> real MCP conversation", action: "media_backlog" },
  { number: 92, lane: "ecosystem-backlog", title: "Glama: remove duplicate legacy listing", action: "external_directory_cleanup" },
  { number: 51, lane: "ecosystem-backlog", title: "Roadmap (demand-gated): SEPA remesas, stock/inventory, CRM pipeline, modelos 111/115/190/349", action: "demand_gated_backlog" },
]);

export const DECOUPLED_LANES = Object.freeze({
  issue336: {
    surface: "mcp.frihet.io (full-profile Cloudflare Worker)",
    liveVersion: "2.0.2",
    status: "HELD_BY_DESIGN",
    reason: "Dedicated OAuth authority contract incomplete (#336); npm 3.1.0 candidate must NOT wait for full-profile Worker.",
  },
  pr311: {
    branch: "fix/oauth-sliding-renewal",
    status: "DRAFT_CONFLICTING_HELD",
    reason: "Requires rebase against main + owner privacy/consent copy confirmation + ERP PATCH endpoint coordination.",
  },
  issue333: {
    surface: "Claude plugin preview.6 write interlocks",
    livePublished: "v1.18.0-preview.5 + connector #214",
    status: "DECOUPLED_CANDIDATE",
    reason: "Preserves published preview.5 and live Claude connector while maturing next interlocks.",
  },
});

function computeGitDriftInfo() {
  try {
    execFileSync("git", ["rev-parse", "--verify", `${PUBLISHED_NPM_GIT_HEAD}^{commit}`], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    const commitCountRaw = execFileSync(
      "git",
      ["rev-list", "--count", `${PUBLISHED_NPM_GIT_HEAD}..HEAD`],
      { cwd: REPO_ROOT, encoding: "utf8" },
    ).trim();
    const filesRaw = execFileSync(
      "git",
      ["diff", "--name-only", `${PUBLISHED_NPM_GIT_HEAD}..HEAD`],
      { cwd: REPO_ROOT, encoding: "utf8" },
    ).trim();
    return {
      source: "git_history_verified",
      commitsSincePublishedNpm: Number(commitCountRaw),
      filesChangedSincePublishedNpm: filesRaw ? filesRaw.split("\n").length : 0,
    };
  } catch {
    return {
      source: "shallow_clone_baseline",
      commitsSincePublishedNpm: null,
      filesChangedSincePublishedNpm: null,
    };
  }
}

export async function stageDeterministicCandidatePack({ runInstalledSmokes = true } = {}) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(
    pkg.version,
    CHECKED_IN_VERSION,
    `Checked-in package.json must be the candidate ${CHECKED_IN_VERSION}`,
  );

  const realPackResult = await verifyRealTarballAndCleanInstall({
    targetVersion: CANDIDATE_SEMVER,
    runInstalledSmokes,
  });

  return {
    ...realPackResult,
    includesEntrypoint: realPackResult.transitiveRuntimeModulesFromEntrypoint > 0,
    includesQaSandboxRuntime: !realPackResult.exclusionsVerified.qaSandboxRuntimeExcluded,
    includesLumenFixture: !realPackResult.exclusionsVerified.lumenJourneysExcluded,
    includesQaHarness: !realPackResult.exclusionsVerified.qaHarnessExcluded,
    includesCanary: !realPackResult.exclusionsVerified.canaryExcluded,
  };
}

export async function buildReleaseCandidateReport({ runInstalledSmokes = true } = {}) {
  const stagedPack = await stageDeterministicCandidatePack({ runInstalledSmokes });
  const gitInfo = computeGitDriftInfo();
  const openai105Pkg = JSON.parse(
    readFileSync(join(REPO_ROOT, "marketplace/openai-1.0.5/plugin.json"), "utf8"),
  );

  return {
    schemaVersion: "2027-release-candidate-v2",
    packageName: "@frihet/mcp-server",
    checkedInVersionFrozenAt: CHECKED_IN_VERSION,
    publishedBaseline: {
      npmLatest: FROZEN_LIVE_NPM_VERSION,
      npmGitHead: PUBLISHED_NPM_GIT_HEAD,
      driftRunId: "49725388604",
      previousDriftRunId: "49684237094",
      remoteWorkerLiveVersion: "2.0.2",
      openaiLivePlugin: "1.0.4",
      claudePluginLive: "v1.18.0-preview.5",
      claudeConnectorStatus: "PUBLISHED (#214)",
    },
    candidate: {
      targetSemver: CANDIDATE_SEMVER,
      bumpKind: "minor",
      reason:
        "Additive capabilities since 3.0.1, with some calls now refused and some fields left out (see CHANGELOG.md): La Muda C=8/R=7 StatusCircle + 17 locales, Lumen 7-boundary live QA continuity, real .tgz content-verified packaging (excluding QA sandbox/harness/journeys/canary), authenticated 5-stage perf + Langfuse spans, semantic benchmark V2, and blind multimodel eval. Zero breaking canonical tool removals.",
      openaiV8PluginCandidateVersion: String(openai105Pkg.version ?? "1.0.5"),
      status: "CANDIDATE_PREPARED_AWAITING_OWNER_PUBLISH_GO",
      liveDriftSnapshotAtGeneration: gitInfo,
      realTarballPack: stagedPack,
    },
    decoupledLanes: DECOUPLED_LANES,
    openIssuesClassification: {
      totalOpenTracked: OPEN_ISSUES_TRIAGE.length,
      closedByScriptCount: 0,
      items: OPEN_ISSUES_TRIAGE,
    },
    rollbackRunbook: [
      "npm: run `npm dist-tag add @frihet/mcp-server@3.0.1 latest` if 3.1.0 exhibits post-publish regressions.",
      "OpenAI ChatGPT: keep v7/v8 schema parity while 1.0.4 remains live; rollback Worker deployment via Cloudflare Worker version promote.",
      "Claude: leave preview.5 + connector #214 untouched while iterating preview.6 (#333).",
      "mcp.frihet.io: kept at 2.0.2 until #336 OAuth authority gate is cleared.",
    ],
  };
}

function normalizeVolatilePackFields(report, normalizeInstalledChecks = false) {
  return {
    ...report,
    candidate: {
      ...report.candidate,
      liveDriftSnapshotAtGeneration: { source: "normalized_for_ci_parity" },
      realTarballPack: report.candidate.realTarballPack
        ? {
            ...report.candidate.realTarballPack,
            tarballSha256: "normalized_gzip_header_independent",
            tarballBytes: "normalized_gzip_header_independent",
            ...(normalizeInstalledChecks ? { cleanRoomInstalledChecks: "verified_in_artifact" } : {}),
          }
        : null,
    },
  };
}

async function main() {
  const isCheckWithoutFull = process.argv.includes("--check") && !process.argv.includes("--full");
  const report = await buildReleaseCandidateReport({ runInstalledSmokes: !isCheckWithoutFull });

  if (process.argv.includes("--write")) {
    writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(
      `WROTE docs/conformance/release-candidate-3.1.0.json — ` +
        `candidate=${report.candidate.targetSemver}, entries=${report.candidate.realTarballPack.entryCount}, ` +
        `merkle=${report.candidate.realTarballPack.contentMerkleSha256.slice(0, 12)}, ` +
        `openIssuesClassified=${report.openIssuesClassification.totalOpenTracked}`,
    );
    return;
  }

  if (process.argv.includes("--check")) {
    assert.ok(existsSync(OUT_PATH), "Missing docs/conformance/release-candidate-3.1.0.json");
    const existing = JSON.parse(readFileSync(OUT_PATH, "utf8"));
    const savedChecks = existing?.candidate?.realTarballPack?.cleanRoomInstalledChecks;
    assert.ok(savedChecks && savedChecks.postinstallExitCode === 0, "Missing valid cleanRoomInstalledChecks");
    assert.equal(savedChecks.missingKeyExitCode, 1);
    assert.equal(savedChecks.demoStdioTools, 168);
    assert.equal(savedChecks.openaiV8StdioTools, 52);
    assert.equal(savedChecks.claudeStdioTools, 129);
    assert.equal(savedChecks.installedHttpCompatPassed, true);
    assert.ok(report.candidate.realTarballPack.tarballBytes > 0, "Real .tgz byte size must be > 0");
    assert.ok(existing.candidate.realTarballPack.tarballBytes > 0, "Committed .tgz byte size must be > 0");
    assert.deepEqual(
      normalizeVolatilePackFields(report, isCheckWithoutFull),
      normalizeVolatilePackFields(existing, isCheckWithoutFull),
      "release-candidate-3.1.0.json drifted; run scripts/prepare-semver-release-candidate.mjs --write",
    );
    assert.equal(report.checkedInVersionFrozenAt, CHECKED_IN_VERSION);
    assert.equal(report.candidate.realTarballPack.includesEntrypoint, true);
    assert.equal(report.candidate.realTarballPack.includesQaSandboxRuntime, false);
    assert.equal(report.candidate.realTarballPack.includesLumenFixture, false);
    assert.equal(report.candidate.realTarballPack.includesQaHarness, false);
    assert.equal(report.candidate.realTarballPack.includesCanary, false);
    assert.equal(report.decoupledLanes.issue336.status, "HELD_BY_DESIGN");
    assert.equal(report.decoupledLanes.pr311.status, "DRAFT_CONFLICTING_HELD");
    console.log(
      `GREEN — release candidate ${report.candidate.targetSemver} verified (entries=${report.candidate.realTarballPack.entryCount}, merkle=${report.candidate.realTarballPack.contentMerkleSha256.slice(0, 12)})`,
    );
    return;
  }

  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
