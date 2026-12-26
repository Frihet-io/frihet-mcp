#!/usr/bin/env node
/**
 * Deterministic `@frihet/mcp-server@3.1.4` Release Candidate Preparer & Drift Gate.
 *
 * - Expects `package.json` at the released 3.1.3 (npm 3.1.3 @ `55570c2`) until the release PR of 3.1.4.
 * - Stages an isolated temporary copy at `version: "3.1.4"` and packs it twice with `npm pack`
 *   to check that the tarball contents are reproducible. Any change to the shipped files, package.json
 *   included, moves the content hash: run `--write` in the same PR.
 * - Comparable across environments: `contentMerkleSha256` (hash over the path, size and sha256 of
 *   every extracted file) and `entryCount`. Not comparable: `tarballSha256` and `tarballBytes`
 *   describe the compressed `.tgz` stream, which differs between environments even when the
 *   extracted files are identical (the same packaged content, one `contentMerkleSha256`, has
 *   measured a few bytes apart in `tarballBytes` on different machines), so `--check` masks
 *   both before comparing the record.
 * - Decouples `#336` (mcp.frihet.io OAuth authority hold), `#311` (draft PR
 *   `fix/oauth-sliding-renewal`), and `#333` (Claude `preview.6` interlocks).
 * - docs/conformance/release-candidate-3.1.0.json, release-candidate-3.1.1.json,
 *   release-candidate-3.1.2.json and release-candidate-3.1.3.json are the records of the published 3.1.0,
 *   3.1.1, 3.1.2 and 3.1.3; `--write` writes the 3.1.4 file, and the tarball test pins the sha256 of the four published records, so an
 *   overwritten record fails it. A branch that changed one of them must restore it from main.
 *
 * Releasing a candidate (done for 3.1.3): in the release PR, set CHECKED_IN_VERSION to CANDIDATE_SEMVER and run
 * `--write` again (checkedInVersionFrozenAt changes; the content hash does not), change the
 * package version in the candidate-gate test and its texts, `reason` and the first lines of this header (the same
 * files as the 3.1.0 release PR #424 change the version elsewhere).
 * After publishing it, point this gate at the next version: CANDIDATE_SEMVER,
 * FROZEN_LIVE_NPM_VERSION, PUBLISHED_NPM_GIT_HEAD, CHECKED_IN_VERSION back to the published
 * version, bumpKind, reason and this header; the default version of
 * verify-installed-tarball-e2e.mjs; the versions in the candidate-gate and tarball tests and the pinned
 * records; then `--write` a new release-candidate-<next>.json.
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
export const CANDIDATE_SEMVER = "3.1.4";
export const FROZEN_LIVE_NPM_VERSION = "3.1.3";
export const CHECKED_IN_VERSION = FROZEN_LIVE_NPM_VERSION;
export const PUBLISHED_NPM_GIT_HEAD = "55570c2";
const OUT_NAME = `docs/conformance/release-candidate-${CANDIDATE_SEMVER}.json`;
const OUT_PATH = new URL(`../${OUT_NAME}`, import.meta.url);

export const DECOUPLED_LANES = Object.freeze({
  issue336: {
    surface: "mcp.frihet.io (full-profile Cloudflare Worker)",
    liveVersion: "2.0.2",
    status: "HELD_BY_DESIGN",
    reason: "Dedicated OAuth authority contract incomplete (#336); npm candidates do not wait for the full-profile Worker.",
  },
  pr311: {
    branch: "fix/oauth-sliding-renewal",
    status: "DRAFT_HELD",
    reason: "Draft kept in step with main; on that branch sliding renewal stays off (OAUTH_SLIDING_RENEWAL=false) until the owner confirms the privacy and consent text, the ERP PATCH endpoint exists, and the owner activates it in production.",
  },
  issue333: {
    surface: "Claude plugin preview.6 write interlocks",
    livePublished: "v1.18.0-preview.5 + connector #214",
    status: "DECOUPLED_CANDIDATE",
    reason: "Preserves published preview.5 and live Claude connector while maturing next interlocks.",
  },
});

// The counts are taken when the record is generated, from the checkout that
// generates it. They do not verify the history of the final published commit,
// and `--check` masks this whole field, so the label says what it is.
export function computeGitDriftInfo() {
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
      source: "git_history_snapshot_at_generation",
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
    `Checked-in package.json must be ${CHECKED_IN_VERSION} (CHECKED_IN_VERSION)`,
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
      remoteWorkerLiveVersion: "2.0.2",
      openaiLivePlugin: "1.0.4",
      claudePluginLive: "v1.18.0-preview.5",
      claudeConnectorStatus: "PUBLISHED (#214)",
    },
    candidate: {
      targetSemver: CANDIDATE_SEMVER,
      bumpKind: "patch",
      reason:
        "Next patch after 3.1.3; its changes are listed under [Unreleased] in CHANGELOG.md.",
      openaiV8PluginCandidateVersion: String(openai105Pkg.version ?? "1.0.5"),
      status: "CANDIDATE_PREPARED_AWAITING_OWNER_PUBLISH_GO",
      liveDriftSnapshotAtGeneration: gitInfo,
      realTarballPack: stagedPack,
    },
    decoupledLanes: DECOUPLED_LANES,
    rollbackRunbook: [
      `npm: run \`npm dist-tag add @frihet/mcp-server@${FROZEN_LIVE_NPM_VERSION} latest\` if ${CANDIDATE_SEMVER} exhibits post-publish regressions.`,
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
            tarballSha256: "masked_compressed_stream_differs_across_environments",
            tarballBytes: "masked_compressed_stream_differs_across_environments",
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
      `WROTE ${OUT_NAME} — ` +
        `candidate=${report.candidate.targetSemver}, entries=${report.candidate.realTarballPack.entryCount}, ` +
        `merkle=${report.candidate.realTarballPack.contentMerkleSha256.slice(0, 12)}`,
    );
    return;
  }

  if (process.argv.includes("--check")) {
    assert.ok(existsSync(OUT_PATH), `Missing ${OUT_NAME}`);
    const existing = JSON.parse(readFileSync(OUT_PATH, "utf8"));
    const savedChecks = existing?.candidate?.realTarballPack?.cleanRoomInstalledChecks;
    assert.ok(savedChecks && Array.isArray(savedChecks.installLifecycleScripts), "Missing valid cleanRoomInstalledChecks");
    assert.deepEqual(savedChecks.installLifecycleScripts, []);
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
      `${OUT_NAME} drifted; run scripts/prepare-semver-release-candidate.mjs --write`,
    );
    assert.equal(report.checkedInVersionFrozenAt, CHECKED_IN_VERSION);
    assert.equal(report.candidate.realTarballPack.includesEntrypoint, true);
    assert.equal(report.candidate.realTarballPack.includesQaSandboxRuntime, false);
    assert.equal(report.candidate.realTarballPack.includesLumenFixture, false);
    assert.equal(report.candidate.realTarballPack.includesQaHarness, false);
    assert.equal(report.candidate.realTarballPack.includesCanary, false);
    assert.equal(report.decoupledLanes.issue336.status, "HELD_BY_DESIGN");
    assert.equal(report.decoupledLanes.pr311.status, "DRAFT_HELD");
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
