#!/usr/bin/env node
/**
 * Deterministic 1.0.5+ / 1.0.6 release-train matrix generator & verifier.
 *
 * Separates four state layers across six independent release tracks:
 *   - MAIN:      what is committed on origin/main in this repo (and staged SDK)
 *   - LIVE:      what is currently published or served in production
 *   - IN_REVIEW: what is frozen in an external portal review queue
 *   - CANDIDATE: what is staged behind opt-in flags or contracts for next promotion
 *
 * Modes:
 *   node scripts/prepare-release-train-matrix.mjs --write          # emit deterministic JSON + MD
 *   node scripts/prepare-release-train-matrix.mjs --check          # fail-closed drift + invariant gate
 *   node scripts/prepare-release-train-matrix.mjs --json           # print machine-readable JSON report
 *   node scripts/prepare-release-train-matrix.mjs --live [--json]  # enrich runtime report with live git/SDK/HTTP probes
 *
 * Offline determinism:
 *   `--write` and `--check` never require network access or sibling `../frihet-sdk`,
 *   and never embed mutable checkout `HEAD` SHAs or wall-clock timestamps into the
 *   committed artifacts so `--check` passes identically locally and in shallow GitHub CI.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const OUTPUT_JSON_REL = "docs/conformance/release-train-105-106-matrix.json";
export const OUTPUT_MD_REL = "docs/release-train-105-106-matrix.md";

export const STATE_LAYERS = Object.freeze(["MAIN", "LIVE", "IN_REVIEW", "CANDIDATE"]);

export const TRACK_IDS = Object.freeze([
  "npm_and_mcp_registry",
  "remote_full_worker",
  "openai_chatgpt",
  "claude_anthropic",
  "frihet_sdk",
  "platform_106_decoupled",
]);

/**
 * Verified baseline snapshot for external/live surfaces that offline CI runners
 * cannot query directly. Live enrichment (`--live`) supplements runtime output
 * without mutating the deterministic committed baseline.
 */
export const VERIFIED_BASELINE_SNAPSHOT = Object.freeze({
  // Covers every section that does not carry a `verifiedAtIso` of its own.
  snapshotDate: "2026-12-16",
  verifiedAtIso: "2026-12-16T16:15:00Z",
  npmAndRegistry: Object.freeze({
    verifiedAtIso: "2026-12-20T20:10:17Z",
    packageName: "@frihet/mcp-server",
    registryName: "io.frihet/erp",
    liveVersion: "3.1.2",
    liveGitHead: "b36d0d7",
    // The version the Official MCP Registry lists as latest and active, read from its public API
    // at `verifiedAtIso`. It is a fact of its own: a drift run can predate a publication.
    registryVersion: "3.1.2",
    driftTrackerIssue: "#276",
    releasePrepCommit: "b36d0d7",
    driftRunId: "50637283274",
    driftRunAtIso: "2026-12-20T14:26:22Z",
    driftHeadSha: "b36d0d7",
    driftFindings: Object.freeze(["UNPUBLISHED_VERSION", "REMOTE_VERSION_DRIFT"]),
    candidateVersion: "3.1.3",
    candidatePackage: "@frihet/mcp-server@3.1.3",
    rollbackVersion: "3.1.2",
    decoupledFrom: Object.freeze(["#336", "#311", "#333"]),
  }),
  remoteFullWorker: Object.freeze({
    host: "mcp.frihet.io",
    workerName: "frihet-remote-mcp",
    liveVersion: "2.0.2",
    liveReleaseVersion: "2.0.2-hotfix.1",
    liveReleaseSha: "9cfdc20d",
    liveOpenApiPaths: 87,
    syncIssue: "#261",
    oauthTrackerIssue: "#336",
  }),
  openaiChatgpt: Object.freeze({
    host: "openai-mcp.frihet.io",
    livePackageVersion: "1.0.4",
    liveRuntimeProfileVersion: "3.0.1",
    liveReleaseSha: "77f7aefeb0e1fb88562408b0a1dcafaae01ba64f",
    inReviewPackageVersion: null,
    portalStatus:
      "Published (public directory worldwide, 37 active tools, 4 skills, 17 languages; 100% install-to-first-use; ~12.5s cold upstream P95 noted)",
    candidatePackageVersion: "1.0.5+",
  }),
  claudeAnthropic: Object.freeze({
    host: "claude-mcp.frihet.io",
    livePluginVersion: "1.18.0-preview.5",
    livePluginRef: "e18c2ab",
    liveHostedVersion: "1.18.0",
    liveHostedSha: "d6258b42",
    directoryStatus:
      "Connector PUBLISHED at claude.ai/directory/frihet (132 tools, 2 prompts; #214) + Plugin frihet-erp v1.18.0-preview.5 (e18c2ab, 8 skills) PUBLISHED (plugin icon review still pending in portal).",
    candidateBranch: "candidate/claude-preview6-333",
    candidateIssue: "#333",
  }),
  oauthSlidingRenewalPr311: Object.freeze({
    verifiedAtIso: "2026-12-19T13:00:00Z",
    pr: "#311",
    branch: "fix/oauth-sliding-renewal",
    isDraft: true,
    mergeStateStatus: "CLEAN",
    window: "30d idle / 365d cap",
    gate: "Owner confirmation on privacy/support/consent retention text + ERP oauthApiKey PATCH deploy + owner activation in production (OAUTH_SLIDING_RENEWAL=false on the branch until then)",
  }),
  ecosystemIntegrations: Object.freeze({
    linearAgent: Object.freeze({
      label: "linear-agent",
      surface: "Linear Agent",
      status: "PRIVATE_CUSTOM_MCP_READ_VERIFIED",
      decoupled: true,
      detail: "Private Custom MCP read verified; global catalog submission separate.",
    }),
    nango: Object.freeze({
      label: "nango",
      surface: "Nango",
      pilotSlug: "frihet-nango",
      status: "SINGLE_API_DISTRIBUTION_PILOT",
      decoupled: true,
      detail: "Single API distribution pilot (`frihet-nango`); decoupled from first-party OAuth authorities.",
    }),
    hermes: Object.freeze({
      label: "hermes",
      surface: "Hermes Agent",
      upstreamPr: "#134790",
      upstreamPath: "optional-mcps/",
      status: "OPEN_UNMERGED_PENDING_ROUTING",
      decoupled: true,
      detail: "Hermes PR #134790 (`optional-mcps/`) still open/unmerged after upstream removal; pending owner routing decision.",
    }),
    pr311OauthSlidingRenewal: Object.freeze({
      verifiedAtIso: "2026-12-19T13:00:00Z",
      pr: "#311",
      branch: "fix/oauth-sliding-renewal",
      isDraft: true,
      mergeStateStatus: "CLEAN",
      status: "DRAFT_HELD",
      decoupled: true,
      detail: "Draft (`fix/oauth-sliding-renewal`, 30d idle / 365d cap), MERGEABLE and CLEAN at head 0295229; sliding renewal stays off on that branch (OAUTH_SLIDING_RENEWAL=false) until the owner confirms the privacy and consent text, the ERP PATCH endpoint exists, and the owner activates it in production.",
    }),
    issue336RemoteFullOauth: Object.freeze({
      issue: "#336",
      surface: "mcp.frihet.io",
      liveVersion: "2.0.2",
      status: "HELD_BY_DESIGN",
      decoupled: true,
      detail: "HELD_BY_DESIGN (`workers/remote-mcp/full-oauth-release-contract.json` status: hold); separate full OAuth authority incomplete and decoupled from both the published `@frihet/mcp-server@3.1.2` and the candidate `@frihet/mcp-server@3.1.3`.",
    }),
  }),
  frihetSdk: Object.freeze({
    repo: "Frihet-io/frihet-sdk",
    detectionSource: "baseline_snapshot",
    stagedVersion: "1.4.0",
    stagedCommit: "ae8bb1f",
    npmPublishedVersion: "1.3.0",
    publishStatus: "PENDING_PUBLISH",
    packages: ["@frihet/sdk", "frihet"],
  }),
  platform106: Object.freeze({
    clientSymbol: "Sandbox106DemoFrihetClient",
    oauthSpec: "SEP-2350",
    targetPackageVersion: "1.0.6",
    promotionCoupling: "decoupled",
  }),
});

export const REQUIRED_RELEASE_GATES = Object.freeze([
  {
    id: "test-counts-strict",
    command: "npm run check:test-counts -- --strict",
    purpose: "Fail-closed guard ensuring no test suites were dropped or uncounted.",
  },
  {
    id: "verify-all-parity",
    command: "npm run verify:all -- --skip-install",
    purpose: "Run full CI workflow parity locally (build, tests, conformance, authority, packaging).",
  },
  {
    id: "published-artifact-drift",
    command: "node scripts/published-artifact-drift.mjs",
    purpose: "Compare local package.json/HEAD against npm latest gitHead, MCP Registry, and mcp.frihet.io /health.",
  },
  {
    id: "no-public-leak",
    command: "bash scripts/no-public-leak.sh",
    purpose: "Verify public docs and code contain zero internal notes, submission directives, or secret patterns.",
  },
  {
    id: "release-train-matrix-check",
    command: "node scripts/prepare-release-train-matrix.mjs --check",
    purpose: "Verify generated release-train JSON and Markdown match committed repository sources.",
  },
]);

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function countOpenAiTools(submission) {
  if (submission?.tools && typeof submission.tools === "object" && !Array.isArray(submission.tools)) {
    return Object.keys(submission.tools).length;
  }
  if (Array.isArray(submission?.tools)) return submission.tools.length;
  return 0;
}

function listDirEntries(dirPath) {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath).filter((name) => !name.startsWith(".")).sort();
}

function resolveFullOauthContractPath(rootDir) {
  const candidates = [
    join(rootDir, "workers/remote-mcp/full-oauth-release-contract.json"),
    join(rootDir, "docs/conformance/full-oauth-release-contract.json"),
  ];
  const hit = candidates.find((candidate) => existsSync(candidate));
  if (!hit) {
    throw new Error(
      "Missing full-oauth-release-contract.json (checked workers/remote-mcp/ and docs/conformance/)",
    );
  }
  return hit;
}

function extractWranglerVar(tomlText, key) {
  const match = tomlText.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m"));
  return match ? match[1] : null;
}

/**
 * Inspect sibling `../frihet-sdk` ONLY when explicitly requested (`live: true`).
 * Always falls back cleanly to `baseline_snapshot` when `../frihet-sdk` is absent.
 */
export function detectSdkTrack(rootDir, { live = false, sdkDir = resolve(rootDir, "../frihet-sdk") } = {}) {
  const baseline = VERIFIED_BASELINE_SNAPSHOT.frihetSdk;
  if (!live || !existsSync(sdkDir)) {
    return {
      ...baseline,
      siblingPresent: existsSync(sdkDir),
    };
  }

  try {
    const sdkPkgPath = join(sdkDir, "packages/sdk/package.json");
    const cliPkgPath = join(sdkDir, "packages/cli/package.json");
    const sdkVersion = existsSync(sdkPkgPath) ? readJson(sdkPkgPath).version : baseline.stagedVersion;
    const cliVersion = existsSync(cliPkgPath) ? readJson(cliPkgPath).version : sdkVersion;
    let stagedCommit = baseline.stagedCommit;
    try {
      stagedCommit = execFileSync("git", ["-C", sdkDir, "rev-parse", "--short=7", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // Keep declared baseline commit when sibling git metadata is unavailable.
    }
    return {
      ...baseline,
      detectionSource: "live_sibling_repo",
      siblingPresent: true,
      stagedVersion: sdkVersion,
      cliVersion,
      stagedCommit,
    };
  } catch {
    return {
      ...baseline,
      siblingPresent: existsSync(sdkDir),
    };
  }
}

/**
 * Collect deterministic repository facts strictly from committed files inside `rootDir`.
 */
export function collectRepoFacts(rootDir = DEFAULT_ROOT) {
  const pkgPath = join(rootDir, "package.json");
  const serverJsonPath = join(rootDir, "server.json");
  const releasesJsonPath = join(rootDir, "workers/remote-mcp/public/releases.json");
  const openapiPath = join(rootDir, "workers/remote-mcp/public/openapi.json");
  const wranglerPath = join(rootDir, "workers/remote-mcp/wrangler.toml");
  const wranglerClaudePath = join(rootDir, "workers/remote-mcp/wrangler.claude.toml");
  const fullTopologyPath = join(rootDir, "workers/remote-mcp/full-topology-baseline.json");
  const fullOauthPath = resolveFullOauthContractPath(rootDir);

  const pkg = readJson(pkgPath);
  const serverJson = readJson(serverJsonPath);
  const releasesJson = readJson(releasesJsonPath);
  const openapi = readJson(openapiPath);
  const wranglerToml = readFileSync(wranglerPath, "utf8");
  const wranglerClaudeToml = readFileSync(wranglerClaudePath, "utf8");
  const fullTopology = readJson(fullTopologyPath);
  const fullOauthContract = readJson(fullOauthPath);

  const openAiPackages = {};
  for (const [label, dirName] of [
    ["v1_0_2", "openai"],
    ["v1_0_3", "openai-1.0.3"],
    ["v1_0_4", "openai-1.0.4"],
    ["v1_0_5", "openai-1.0.5"],
  ]) {
    const baseDir = join(rootDir, "marketplace", dirName);
    const pluginPath = join(baseDir, "plugin.json");
    const subPath = join(baseDir, "chatgpt-app-submission.json");
    const plugin = readJson(pluginPath);
    const submission = readJson(subPath);
    const comOpenAi = plugin.extensions?.["com.openai"] ?? {};
    const locales = Object.keys(comOpenAi.publication?.translations ?? {}).sort();
    openAiPackages[label] = {
      dir: `marketplace/${dirName}`,
      pluginVersion: plugin.version,
      toolCount: countOpenAiTools(submission),
      skills: listDirEntries(join(baseDir, "skills")),
      countries: comOpenAi.publication?.countries ?? [],
      translationLocaleCount: locales.length,
      pluginSha256: sha256File(pluginPath),
      submissionSha256: sha256File(subPath),
    };
  }

  const claudePluginPath = join(rootDir, "plugins/claude/frihet-erp/.claude-plugin/plugin.json");
  const claudeOperationalPath = join(rootDir, "plugins/claude/operational/.claude-plugin/plugin.json");
  const claudePlugin = readJson(claudePluginPath);
  const claudeOperational = readJson(claudeOperationalPath);
  const claudeSkills = listDirEntries(join(rootDir, "plugins/claude/frihet-erp/skills"));
  const claudeCandidateNextTestPath = join(rootDir, "src/__tests__/claude-next-candidate-333.test.ts");
  const claudeNextCandidatePresent = existsSync(claudeCandidateNextTestPath);

  const platform106Path = join(rootDir, "src/platform-106/progressive-oauth-and-demo.ts");
  const platform106Source = readFileSync(platform106Path, "utf8");
  const platform106Ready = /export const QUOTE_ATOMIC_CAS_ERP_GATE[\s\S]*?ready:\s*false/.test(platform106Source)
    ? false
    : true;

  const latestReleaseEntry = Array.isArray(releasesJson.releases) ? releasesJson.releases[0] : null;
  const openApiPathCount = Object.keys(openapi.paths ?? {}).length;

  return {
    packageName: pkg.name,
    packageVersion: pkg.version,
    mcpName: pkg.mcpName,
    serverJsonVersion: serverJson.version,
    serverJsonPackageVersion: serverJson.packages?.[0]?.version ?? null,
    canonicalToolCount: releasesJson.mcpToolCount ?? null,
    latestReleaseEntryVersion: latestReleaseEntry?.version ?? null,
    fullOauthContractPath: fullOauthPath.slice(rootDir.length + 1),
    fullOauthContract,
    fullTopologyStatus: fullTopology.status ?? null,
    fullTopologyRecovery: fullTopology.recovery?.strategy ?? null,
    fullWorkerToolMode: extractWranglerVar(wranglerToml, "FRIHET_TOOL_MODE"),
    fullWorkerOpenAiMode: extractWranglerVar(wranglerToml, "FRIHET_OPENAI_MODE"),
    claudeWorkerToolMode: extractWranglerVar(wranglerClaudeToml, "FRIHET_TOOL_MODE"),
    claudeWorkerMode: extractWranglerVar(wranglerClaudeToml, "FRIHET_CLAUDE_MODE"),
    openApiPathCount,
    openApiInfoVersion: openapi.info?.version ?? null,
    openAiPackages,
    claude: {
      pluginVersion: claudePlugin.version,
      operationalPluginVersion: claudeOperational.version,
      skillsCount: claudeSkills.length,
      skills: claudeSkills,
      nextCandidate333Present: claudeNextCandidatePresent,
    },
    platform106: {
      contractFile: "src/platform-106/progressive-oauth-and-demo.ts",
      hasSep2350StepUp: platform106Source.includes("evaluateStepUpAuthorization"),
      hasDemoContainment: platform106Source.includes("evaluateDemoSandboxCall"),
      quoteAtomicCasReady: platform106Ready,
      quoteAtomicCasGated: platform106Source.includes("QUOTE_ATOMIC_CAS_ERP_GATE"),
    },
  };
}

const ISO_UTC_OR_OFFSET_TIMESTAMP_RX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function hasCleanClaudeConnectorDisclosure(listing) {
  if (!listing || typeof listing !== "object") return false;
  if (/^published$/i.test(String(listing.status ?? "").trim())) return true;
  const oneLiner = typeof listing.oneLiner === "string" ? listing.oneLiner : "";
  const description = typeof listing.description === "string" ? listing.description : "";
  const combined = `${oneLiner}\n${description}`;
  return (
    listing.surface === "claude-connector-directory" &&
    oneLiner.trim().length > 0 &&
    description.trim().length > 0 &&
    /\bsend\b/i.test(combined) &&
    /\b(?:publish|submit)\b/i.test(combined) &&
    /\bdelete\b/i.test(combined) &&
    /\bpay\b/i.test(combined) &&
    /\bchange\b[\s\w-]*\baccess\b/i.test(combined)
  );
}

/**
 * Deterministic fail-closed validator ensuring baseline snapshot claims stay
 * aligned with committed OpenAI and Claude marketplace artifacts.
 */
export function assertBaselineSnapshotConsistency(
  rootDir,
  snapshot = VERIFIED_BASELINE_SNAPSHOT,
) {
  const verifiedAtIso = snapshot?.verifiedAtIso;
  if (
    typeof verifiedAtIso !== "string" ||
    !ISO_UTC_OR_OFFSET_TIMESTAMP_RX.test(verifiedAtIso) ||
    Number.isNaN(Date.parse(verifiedAtIso))
  ) {
    throw new Error(
      `Invalid or missing snapshot.verifiedAtIso (${JSON.stringify(verifiedAtIso)}); expected ISO-8601 timestamp with time and timezone.`,
    );
  }

  for (const [section, value] of [
    ["npmAndRegistry", snapshot?.npmAndRegistry?.verifiedAtIso],
    ["oauthSlidingRenewalPr311", snapshot?.oauthSlidingRenewalPr311?.verifiedAtIso],
    ["ecosystemIntegrations.pr311OauthSlidingRenewal", snapshot?.ecosystemIntegrations?.pr311OauthSlidingRenewal?.verifiedAtIso],
  ]) {
    if (typeof value !== "string" || !ISO_UTC_OR_OFFSET_TIMESTAMP_RX.test(value) || Number.isNaN(Date.parse(value))) {
      throw new Error(`Invalid or missing snapshot.${section}.verifiedAtIso (${JSON.stringify(value)}).`);
    }
  }

  const liveOpenAiVersion = snapshot?.openaiChatgpt?.livePackageVersion;
  if (typeof liveOpenAiVersion !== "string" || liveOpenAiVersion.trim().length === 0) {
    throw new Error("Invalid or missing snapshot.openaiChatgpt.livePackageVersion.");
  }
  const openAiPluginRel = `marketplace/openai-${liveOpenAiVersion}/plugin.json`;
  const openAiPluginPath = join(rootDir, openAiPluginRel);
  if (!existsSync(openAiPluginPath)) {
    throw new Error(
      `Baseline snapshot openaiChatgpt.livePackageVersion "${liveOpenAiVersion}" lacks matching ${openAiPluginRel}.`,
    );
  }
  const openAiPlugin = readJson(openAiPluginPath);
  if (openAiPlugin?.version !== liveOpenAiVersion) {
    throw new Error(
      `Baseline snapshot openaiChatgpt.livePackageVersion "${liveOpenAiVersion}" mismatches ${openAiPluginRel} version "${openAiPlugin?.version ?? ""}".`,
    );
  }
  const inReviewVersion = snapshot?.openaiChatgpt?.inReviewPackageVersion;
  if (typeof inReviewVersion === "string" && inReviewVersion.length > 0 && inReviewVersion === liveOpenAiVersion) {
    throw new Error(
      `Stale openaiChatgpt snapshot: livePackageVersion "${liveOpenAiVersion}" duplicates inReviewPackageVersion "${inReviewVersion}".`,
    );
  }
  if (
    existsSync(join(rootDir, "marketplace/openai-1.0.4/plugin.json")) &&
    liveOpenAiVersion === "1.0.3"
  ) {
    throw new Error(
      `Stale openaiChatgpt.livePackageVersion "1.0.3" while marketplace/openai-1.0.4 is published live.`,
    );
  }

  const claudeStatus = String(snapshot?.claudeAnthropic?.directoryStatus ?? "");
  if (/\b(?:CHANGES_REQUESTED|REJECTED)\b/i.test(claudeStatus)) {
    const claudeListingRel = "marketplace/anthropic/claude-connector-listing.json";
    const claudeListingPath = join(rootDir, claudeListingRel);
    if (existsSync(claudeListingPath)) {
      const listing = readJson(claudeListingPath);
      if (hasCleanClaudeConnectorDisclosure(listing)) {
        throw new Error(
          `Stale claudeAnthropic.directoryStatus (${claudeStatus}) while ${claudeListingRel} exists with published/clean disclosure.`,
        );
      }
    }
  }

  const npmSnap = snapshot?.npmAndRegistry;
  if (
    typeof npmSnap?.driftRunId !== "string" ||
    npmSnap.driftRunId.trim().length === 0 ||
    typeof npmSnap?.driftHeadSha !== "string" ||
    npmSnap.driftHeadSha.trim().length === 0 ||
    typeof npmSnap?.driftRunAtIso !== "string" ||
    !ISO_UTC_OR_OFFSET_TIMESTAMP_RX.test(npmSnap.driftRunAtIso) ||
    Number.isNaN(Date.parse(npmSnap.driftRunAtIso)) ||
    typeof npmSnap?.registryVersion !== "string" ||
    npmSnap.registryVersion.trim().length === 0 ||
    !Array.isArray(npmSnap?.driftFindings) ||
    !npmSnap.driftFindings.every((id) => typeof id === "string" && id.trim().length > 0)
  ) {
    throw new Error("Invalid or missing snapshot.npmAndRegistry drift telemetry fields.");
  }

  const eco = snapshot?.ecosystemIntegrations;
  if (
    !eco?.linearAgent?.label ||
    !eco?.nango?.label ||
    !eco?.hermes?.label ||
    eco?.pr311OauthSlidingRenewal?.mergeStateStatus !== "CLEAN" ||
    eco?.issue336RemoteFullOauth?.status !== "HELD_BY_DESIGN"
  ) {
    throw new Error("Invalid or incomplete snapshot.ecosystemIntegrations baseline.");
  }
}

// Findings of scripts/published-artifact-drift.mjs that concern only the hosted
// server. Any other id, known or not, counts as an npm or registry finding.
const HOSTED_DRIFT_FINDINGS = new Set(["REMOTE_VERSION_DRIFT", "REMOTE_UNVERIFIABLE"]);

/** Every sentence about the drift run comes from its findings, so text and data agree. */
function describeDrift(findings) {
  const npmOrRegistry = findings.filter((id) => !HOSTED_DRIFT_FINDINGS.has(id));
  let npmSummary = "no finding";
  if (npmOrRegistry.length > 0) npmSummary = `npm or registry findings: ${npmOrRegistry.join(", ")}`;
  else if (findings.length > 0) npmSummary = "no npm or registry finding";
  return {
    reported: findings.length === 0 ? "reported no finding" : `reported only ${findings.join(", ")}`,
    npmSummary,
    hostedFinding: npmOrRegistry.length < findings.length,
  };
}

/**
 * Build the deterministic release-train matrix document from committed repo files
 * and declared external baseline snapshots.
 */
export function buildReleaseTrainMatrix(rootDir = DEFAULT_ROOT, snap = VERIFIED_BASELINE_SNAPSHOT) {
  assertBaselineSnapshotConsistency(rootDir, snap);
  const facts = collectRepoFacts(rootDir);
  const sdkBaseline = detectSdkTrack(rootDir, { live: false });
  const drift = describeDrift(snap.npmAndRegistry.driftFindings);
  const hostedVersionNote = snap.npmAndRegistry.driftFindings.includes("REMOTE_VERSION_DRIFT")
    ? ` (${snap.remoteFullWorker.host} serves ${snap.remoteFullWorker.liveVersion})`
    : "";

  const tracks = [
    {
      id: "npm_and_mcp_registry",
      title: "npm & Official MCP Registry",
      verifiedAtIso: snap.npmAndRegistry.verifiedAtIso,
      surface: `${facts.packageName} & ${facts.mcpName}`,
      sourceOfTruth: ["package.json", "server.json", "CHANGELOG.md", "workers/remote-mcp/public/releases.json"],
      states: {
        MAIN: {
          version: facts.packageVersion,
          detail: `${facts.packageName}@${facts.packageVersion} (${facts.canonicalToolCount} canonical operations); npm latest is ${snap.npmAndRegistry.liveVersion} @ ${snap.npmAndRegistry.liveGitHead}, which was main when it was published (release-prep ${snap.npmAndRegistry.releasePrepCommit}). Drift run ${snap.npmAndRegistry.driftRunId} on ${snap.npmAndRegistry.driftHeadSha} (taken ${snap.npmAndRegistry.driftRunAtIso}) ${drift.reported}${hostedVersionNote}.`,
        },
        LIVE: {
          version: snap.npmAndRegistry.liveVersion,
          detail: `${snap.npmAndRegistry.liveVersion} (@ ${snap.npmAndRegistry.liveGitHead}) live on npm${snap.npmAndRegistry.registryVersion === snap.npmAndRegistry.liveVersion ? " & Official MCP Registry" : ""} (verified ${snap.npmAndRegistry.verifiedAtIso}; drift run ${snap.npmAndRegistry.driftRunId} @ ${snap.npmAndRegistry.driftHeadSha}, taken ${snap.npmAndRegistry.driftRunAtIso}: ${drift.npmSummary}${drift.hostedFinding ? `; ${snap.npmAndRegistry.driftTrackerIssue} stays open for ${snap.remoteFullWorker.host}` : ""}).`,
        },
        IN_REVIEW: {
          version: null,
          detail: "None (no external store review queue).",
        },
        CANDIDATE: {
          version: snap.npmAndRegistry.candidateVersion,
          detail: `Candidate ${snap.npmAndRegistry.candidatePackage} via .github/workflows/release-mcp-npm.yml (release_target: npm-only) followed by publish-mcp-registry.yml; cleanly decoupled from ${snap.npmAndRegistry.decoupledFrom.join(", ")}.`,
        },
      },
      promotionPath: {
        workflow: ".github/workflows/release-mcp-npm.yml",
        inputs: { release_target: "npm-only", dry_run: false },
        candidatePackage: snap.npmAndRegistry.candidatePackage,
        decoupledFrom: [...snap.npmAndRegistry.decoupledFrom],
        cascadeWorkflow: ".github/workflows/publish-mcp-registry.yml",
      },
      rollback: {
        summary: `Repoint npm \`latest\` dist-tag to verified ${snap.npmAndRegistry.rollbackVersion} release and reconcile the MCP Registry.`,
        steps: [
          `Run \`npm dist-tag add @frihet/mcp-server@${snap.npmAndRegistry.rollbackVersion} latest\` (never unpublish).`,
          "Verify `npm view @frihet/mcp-server dist-tags --json` and `node scripts/published-artifact-drift.mjs`.",
          "Reconcile the MCP Registry `isLatest` entry with the version npm `latest` serves. The `npm-only` train creates no git tag or GitHub release, so there is none to move.",
        ],
      },
      driftTracker: snap.npmAndRegistry.driftTrackerIssue,
      driftObservation: {
        runId: snap.npmAndRegistry.driftRunId,
        runAtIso: snap.npmAndRegistry.driftRunAtIso,
        headSha: snap.npmAndRegistry.driftHeadSha,
        publishedVersion: snap.npmAndRegistry.liveVersion,
        publishedGitHead: snap.npmAndRegistry.liveGitHead,
        registryVersion: snap.npmAndRegistry.registryVersion,
        findings: [...snap.npmAndRegistry.driftFindings],
        rollbackVersion: snap.npmAndRegistry.rollbackVersion,
        candidatePackage: snap.npmAndRegistry.candidatePackage,
        decoupledFrom: [...snap.npmAndRegistry.decoupledFrom],
      },
      repoCheck: {
        packageAndServerJsonAligned:
          facts.packageVersion === facts.serverJsonVersion &&
          facts.packageVersion === facts.serverJsonPackageVersion,
        openApiAndReleaseParityCheckedBy: "scripts/published-artifact-drift.mjs",
      },
    },
    {
      id: "remote_full_worker",
      title: "Remote Full Worker (mcp.frihet.io)",
      surface: "https://mcp.frihet.io/mcp (frihet-remote-mcp)",
      sourceOfTruth: [
        "workers/remote-mcp/wrangler.toml",
        facts.fullOauthContractPath,
        "workers/remote-mcp/full-topology-baseline.json",
        "workers/remote-mcp/public/openapi.json",
      ],
      states: {
        MAIN: {
          version: facts.packageVersion,
          openApiPaths: facts.openApiPathCount,
          detail: `${facts.packageVersion} worker source with ${facts.openApiPathCount} OpenAPI paths (${snap.remoteFullWorker.syncIssue}); held by ${facts.fullOauthContractPath} (status: ${facts.fullOauthContract.status}).`,
        },
        LIVE: {
          version: snap.remoteFullWorker.liveVersion,
          openApiPaths: snap.remoteFullWorker.liveOpenApiPaths,
          detail: `${snap.remoteFullWorker.liveVersion} (${snap.remoteFullWorker.liveReleaseVersion}, sha ${snap.remoteFullWorker.liveReleaseSha}, ${snap.remoteFullWorker.liveOpenApiPaths} OpenAPI paths served).`,
        },
        IN_REVIEW: {
          version: null,
          detail: "None (held internally prior to full-profile OAuth authority completion).",
        },
        CANDIDATE: {
          // The worker rides the same release as the package: its candidate is the package candidate.
          version: snap.npmAndRegistry.candidateVersion,
          openApiPaths: facts.openApiPathCount,
          detail: `Blocked in release-mcp-npm.yml preflight while full-oauth-release-contract status == "${facts.fullOauthContract.status}" (reason: ${facts.fullOauthContract.reason}).`,
        },
      },
      promotionPath: {
        workflow: ".github/workflows/release-mcp-npm.yml",
        inputs: { release_target: "npm-and-worker", dry_run: false },
        blockedBy: {
          contractFile: facts.fullOauthContractPath,
          status: facts.fullOauthContract.status,
          reason: facts.fullOauthContract.reason,
          sharedOpenAiCredentialAllowed: facts.fullOauthContract.sharedOpenAiCredentialAllowed,
          tracker: snap.remoteFullWorker.oauthTrackerIssue,
        },
      },
      rollback: {
        summary: "Forward-only Durable Object migrations; roll back traffic with Cloudflare version deployment.",
        steps: [
          "Do NOT use legacy rollback commands across Durable Object SQLite migrations (`v1`, `v2` are forward-only).",
          "Restore previous Worker version at 100%: `wrangler versions deploy \"<PREVIOUS_VERSION_ID>@100%\" --config workers/remote-mcp/wrangler.toml --yes`.",
          "Verify `https://mcp.frihet.io/health` and `https://mcp.frihet.io/.well-known/oauth-protected-resource`.",
        ],
      },
      repoCheck: {
        fullOauthHoldEnforced: facts.fullOauthContract.status === "hold",
        sharedOpenAiCredentialBlocked: facts.fullOauthContract.sharedOpenAiCredentialAllowed === false,
        mainOpenApiPathCount: facts.openApiPathCount,
        liveOpenApiPathCount: snap.remoteFullWorker.liveOpenApiPaths,
        topologyRecoveryStrategy: facts.fullTopologyRecovery,
      },
    },
    {
      id: "openai_chatgpt",
      title: "OpenAI ChatGPT & Codex Connector",
      surface: "https://openai-mcp.frihet.io/mcp (frihet-openai-mcp) & marketplace/openai*",
      sourceOfTruth: [
        "workers/remote-mcp/wrangler.toml",
        "src/openai-profile.ts",
        "src/openai-v8/openai-v8-profile.ts",
        "marketplace/openai-1.0.4/plugin.json",
        "marketplace/openai-1.0.5/plugin.json",
      ],
      states: {
        MAIN: {
          version: facts.openAiPackages.v1_0_5.pluginVersion,
          detail: `Preserves 1.0.2 (${facts.openAiPackages.v1_0_2.toolCount} tools), 1.0.3 (${facts.openAiPackages.v1_0_3.toolCount} tools), and 1.0.4 (${facts.openAiPackages.v1_0_4.toolCount} tools, global) intact while staging 1.0.5+ v8 (${facts.openAiPackages.v1_0_5.toolCount} tools, ${facts.openAiPackages.v1_0_5.skills.length} skills, 4 MCP Apps 2.0) behind FRIHET_OPENAI_CANDIDATE_V8=1.`,
        },
        LIVE: {
          version: snap.openaiChatgpt.livePackageVersion,
          detail: `${snap.openaiChatgpt.livePackageVersion} live in ChatGPT directory — ${snap.openaiChatgpt.portalStatus}; openai-mcp.frihet.io serving runtime ${snap.openaiChatgpt.liveRuntimeProfileVersion} (${snap.openaiChatgpt.liveReleaseSha.slice(0, 8)}).`,
        },
        IN_REVIEW: {
          version: snap.openaiChatgpt.inReviewPackageVersion,
          detail: `None (1.0.4 published worldwide with ${facts.openAiPackages.v1_0_4.toolCount} tools, ${facts.openAiPackages.v1_0_4.translationLocaleCount + 1} languages, countries=${JSON.stringify(facts.openAiPackages.v1_0_4.countries)}; 1.0.5+ v8 not yet submitted).`,
        },
        CANDIDATE: {
          version: snap.openaiChatgpt.candidatePackageVersion,
          detail: `1.0.5+ (v8) staged with ${facts.openAiPackages.v1_0_5.toolCount} tools, 4 decoupled MCP Apps 2.0 (excluding banking reconciliation), ${facts.openAiPackages.v1_0_5.skills.length} skills, and ${facts.openAiPackages.v1_0_5.translationLocaleCount + 1} languages.`,
        },
      },
      promotionPath: {
        workflow: ".github/workflows/deploy-openai-mcp.yml",
        packagingCommand: "npm run package:openai-105-plugin",
        runtimeFlag: "FRIHET_OPENAI_CANDIDATE_V8=1",
        guardrail: "Keep published marketplace/openai-1.0.3/ and marketplace/openai-1.0.4/ immutable so live directory artifacts remain verifiable.",
      },
      rollback: {
        summary: "Automatic JIT Cloudflare version rollback in deploy-openai-mcp.yml plus immutable prior marketplace bundles.",
        steps: [
          "deploy-openai-mcp.yml captures `previousVersionId` in `capture-rollback-state` and runs `rollback-openai` on deploy/verify failure.",
          "Manual Cloudflare rollback: `wrangler versions deploy \"<PREVIOUS_VERSION_ID>@100%\" --env openai --name frihet-openai-mcp --yes`.",
          "Keep `marketplace/openai-1.0.3/` and `marketplace/openai-1.0.4/` unchanged in git so prior artifacts remain immediately verifiable.",
        ],
      },
      repoCheck: {
        v104Preserved: {
          version: facts.openAiPackages.v1_0_4.pluginVersion,
          toolCount: facts.openAiPackages.v1_0_4.toolCount,
          countries: facts.openAiPackages.v1_0_4.countries,
          pluginSha256: facts.openAiPackages.v1_0_4.pluginSha256,
          submissionSha256: facts.openAiPackages.v1_0_4.submissionSha256,
        },
        v105Staged: {
          version: facts.openAiPackages.v1_0_5.pluginVersion,
          toolCount: facts.openAiPackages.v1_0_5.toolCount,
          skillsCount: facts.openAiPackages.v1_0_5.skills.length,
          countries: facts.openAiPackages.v1_0_5.countries,
          pluginSha256: facts.openAiPackages.v1_0_5.pluginSha256,
          submissionSha256: facts.openAiPackages.v1_0_5.submissionSha256,
        },
      },
    },
    {
      id: "claude_anthropic",
      title: "Claude Plugin & Connector Directory",
      surface: "https://claude-mcp.frihet.io/mcp (frihet-claude-mcp) & plugins/claude/frihet-erp",
      sourceOfTruth: [
        "plugins/claude/frihet-erp/.claude-plugin/plugin.json",
        "plugins/claude/operational/.claude-plugin/plugin.json",
        "workers/remote-mcp/wrangler.claude.toml",
        "marketplace/anthropic/SUBMISSION.md",
        "src/__tests__/claude-next-candidate-333.test.ts",
      ],
      states: {
        MAIN: {
          version: facts.claude.pluginVersion,
          detail: `Plugin export (${facts.claude.pluginVersion}, ${facts.claude.skillsCount} skills) preserved by default; #333 candidate (claudeCandidateNext: true) staged with confirm parity across 15 tools + conditional invoice/quote paths.`,
        },
        LIVE: {
          version: snap.claudeAnthropic.livePluginVersion,
          detail: `Connector PUBLISHED at claude.ai/directory/frihet (claude-mcp.frihet.io serving ${snap.claudeAnthropic.liveHostedVersion}, sha ${snap.claudeAnthropic.liveHostedSha}, customers mode) + Plugin Directory frihet-erp ${snap.claudeAnthropic.livePluginVersion} (${snap.claudeAnthropic.livePluginRef}, ${facts.claude.skillsCount} skills) PUBLISHED.`,
        },
        IN_REVIEW: {
          version: snap.claudeAnthropic.livePluginVersion,
          detail: snap.claudeAnthropic.directoryStatus,
        },
        CANDIDATE: {
          version: `${snap.claudeAnthropic.candidateIssue} (${snap.claudeAnthropic.candidateBranch})`,
          detail: "Next candidate (`claudeCandidateNext: true`) gated on ERP ceiling verification and hosted single-identity pilot acceptance.",
        },
      },
      promotionPath: {
        workerCommand: "npm --prefix workers/remote-mcp run deploy:claude",
        gates: [
          "npm run gate:claude-candidate",
          "npm run gate:claude-hosted-source",
          "node scripts/check-claude-hosted-release.mjs",
        ],
      },
      rollback: {
        summary: "Keep claudeCandidateNext disabled by default; roll back Worker via version deploy and admission policy toggle.",
        steps: [
          "Source rollback: omit `claudeCandidateNext` (defaults to `false`, preserving preview.5 fixtures byte-for-byte).",
          "Worker rollback: `wrangler versions deploy \"<PREVIOUS_VERSION_ID>@100%\" --config workers/remote-mcp/wrangler.claude.toml --yes`.",
          "Admission rollback: switch runtime admission policy back to `qa` without destroying existing grants (see docs/claude-customer-admission.md).",
        ],
      },
      repoCheck: {
        pluginAndOperationalMatch: facts.claude.pluginVersion === facts.claude.operationalPluginVersion,
        claudeWorkerIsolated: facts.claudeWorkerMode === "true",
        nextCandidate333Present: facts.claude.nextCandidate333Present,
      },
    },
    {
      id: "frihet_sdk",
      title: "Frihet TypeScript SDK & CLI",
      surface: "Frihet-io/frihet-sdk (@frihet/sdk & frihet)",
      sourceOfTruth: ["docs/distribution/destination-matrix.md", "scripts/prepare-release-train-matrix.mjs"],
      states: {
        MAIN: {
          version: sdkBaseline.stagedVersion,
          detail: `${sdkBaseline.stagedVersion} staged at ${sdkBaseline.stagedCommit} on ${sdkBaseline.repo} (cross-surface contract truth, error requestId preservation, webhooks pagination default).`,
        },
        LIVE: {
          version: sdkBaseline.npmPublishedVersion,
          detail: `${sdkBaseline.npmPublishedVersion} currently published on npm for @frihet/sdk and frihet.`,
        },
        IN_REVIEW: {
          version: null,
          detail: "None.",
        },
        CANDIDATE: {
          version: sdkBaseline.stagedVersion,
          detail: `${sdkBaseline.publishStatus}: awaiting manual owner-triggered release workflow in ${sdkBaseline.repo} (no unauthorized npm publish).`,
        },
      },
      promotionPath: {
        repo: sdkBaseline.repo,
        status: sdkBaseline.publishStatus,
        policy: "Manual owner-triggered release only; never run unauthorized publish.",
      },
      rollback: {
        summary: "Repoint npm `latest` dist-tag for both @frihet/sdk and frihet CLI to 1.3.0 if 1.4.0 promotion regresses.",
        steps: [
          "Run `npm dist-tag add @frihet/sdk@1.3.0 latest && npm dist-tag add frihet@1.3.0 latest`.",
          "Run `npm run check:publish-drift` inside Frihet-io/frihet-sdk to verify tarball/tag consistency.",
        ],
      },
      repoCheck: {
        detectionSource: sdkBaseline.detectionSource,
        stagedVersion: sdkBaseline.stagedVersion,
        stagedCommit: sdkBaseline.stagedCommit,
        npmPublishedVersion: sdkBaseline.npmPublishedVersion,
        publishStatus: sdkBaseline.publishStatus,
      },
    },
    {
      id: "platform_106_decoupled",
      title: "Platform 1.0.6 Decoupled Readiness",
      surface: "SEP-2350 Progressive OAuth + Sandbox106DemoFrihetClient + Receipt File Params + Quote CAS",
      sourceOfTruth: [
        "src/platform-106/progressive-oauth-and-demo.ts",
        "src/__tests__/platform-106-readiness.test.ts",
      ],
      states: {
        MAIN: {
          version: snap.platform106.targetPackageVersion,
          detail: "Read-first step-up OAuth (`SEP-2350`), zero-account demo sandbox containment, `openai/fileParams` schema, and `QUOTE_ATOMIC_CAS_ERP_GATE` (`ready: false, gated: true`) landed behind gate.",
        },
        LIVE: {
          version: null,
          detail: "Not promoted to any live endpoint or marketplace package.",
        },
        IN_REVIEW: {
          version: null,
          detail: "Decoupled from 1.0.4 OpenAI review and Claude Connector Directory review.",
        },
        CANDIDATE: {
          version: snap.platform106.targetPackageVersion,
          detail: `${snap.platform106.clientSymbol} + ${snap.platform106.oauthSpec} read-first candidate behind gate; decoupled from 1.0.5+ promotion until ERP assertQuotePreconditions & OAuth step-up support ship.`,
        },
      },
      promotionPath: {
        decoupled: true,
        blockingGate: "QUOTE_ATOMIC_CAS_ERP_GATE (assertQuotePreconditions in the backend repository) + SEP-2350 OAuth server support",
      },
      rollback: {
        summary: "Decoupled and gated; revert or keep promotion flag disabled with zero impact on 1.0.3-1.0.5+ tracks.",
        steps: [
          "Keep 1.0.6 progressive OAuth and sandbox demo promotion decoupled from public 1.0.4/1.0.5+ releases.",
          "Revert the gate toggle or candidate commit if a downstream host integration fails readiness checks.",
        ],
      },
      repoCheck: {
        decoupledFromPublicPromotion: true,
        hasSep2350StepUp: facts.platform106.hasSep2350StepUp,
        hasDemoContainment: facts.platform106.hasDemoContainment,
        quoteAtomicCasGated: facts.platform106.quoteAtomicCasGated,
        quoteAtomicCasReady: facts.platform106.quoteAtomicCasReady,
      },
    },
  ];

  return {
    schemaVersion: 1,
    kind: "frihet-release-train-105-106-matrix",
    stateLayers: [...STATE_LAYERS],
    baselineSnapshotDate: snap.snapshotDate,
    baselineVerifiedAtIso: snap.verifiedAtIso,
    oauthSlidingRenewalPr311: snap.oauthSlidingRenewalPr311,
    ecosystemIntegrations: snap.ecosystemIntegrations,
    repoFacts: facts,
    tracks,
    releaseGates: [...REQUIRED_RELEASE_GATES],
  };
}

/**
 * Render the Markdown operator runbook from the deterministic matrix object.
 */
export function renderReleaseTrainMarkdown(matrix) {
  const lines = [
    "# Release Train Matrix — 1.0.5+ & 1.0.6 Readiness",
    "",
    `> Deterministic matrix generated by [\`scripts/prepare-release-train-matrix.mjs\`](../scripts/prepare-release-train-matrix.mjs) from committed repository sources and the \`${matrix.baselineSnapshotDate}\` verified baseline snapshot (\`verifiedAtIso: ${matrix.baselineVerifiedAtIso}\`). Sections that show their own verification time were checked again at that time.`,
    "> Machine-readable artifact: [`docs/conformance/release-train-105-106-matrix.json`](conformance/release-train-105-106-matrix.json).",
    "",
    "## State Layer Separation (`MAIN` · `LIVE` · `IN_REVIEW` · `CANDIDATE`)",
    "",
    "| Track | `MAIN` | `LIVE` | `IN_REVIEW` | `CANDIDATE` |",
    "|---|---|---|---|---|",
  ];

  for (const track of matrix.tracks) {
    const cell = (layer) => {
      const entry = track.states[layer];
      const ver = entry.version ? `**\`${entry.version}\`**` : "_none_";
      return `${ver} — ${entry.detail}`;
    };
    lines.push(
      `| **${track.title}** (\`${track.id}\`) | ${cell("MAIN")} | ${cell("LIVE")} | ${cell("IN_REVIEW")} | ${cell("CANDIDATE")} |`,
    );
  }

  lines.push(
    "",
    "## Track Details, Guardrails & Rollback",
    "",
  );

  for (const track of matrix.tracks) {
    lines.push(`### ${track.title} (\`${track.id}\`)`, "");
    lines.push(`- **Surface:** \`${track.surface}\``);
    if (track.verifiedAtIso) lines.push(`- **Verified at:** \`${track.verifiedAtIso}\``);
    lines.push(`- **Source of truth:** ${track.sourceOfTruth.map((s) => `\`${s}\``).join(", ")}`);
    lines.push(`- **Rollback summary:** ${track.rollback.summary}`);
    for (const step of track.rollback.steps) {
      lines.push(`  - ${step}`);
    }
    lines.push("");
  }

  if (matrix.oauthSlidingRenewalPr311) {
    const pr = matrix.oauthSlidingRenewalPr311;
    const npmTrack = matrix.tracks.find((t) => t.id === "npm_and_mcp_registry");
    const drift = npmTrack?.driftObservation;
    const driftText = drift && describeDrift(drift.findings);
    lines.push("## Cross-Cutting Trackers", "");
    if (drift) {
      lines.push(
        `- **Published Artifact Drift (#276 / #261)**: run \`${drift.runId}\` on \`${drift.headSha}\` (taken \`${drift.runAtIso}\`) ${driftText.reported} (verified \`${npmTrack.verifiedAtIso}\`; npm serves \`${drift.publishedVersion}\` @ \`${drift.publishedGitHead}\`${drift.registryVersion === drift.publishedVersion ? " and the MCP Registry lists the same version" : ""}); candidate \`${drift.candidatePackage}\` (\`npm-only\` dispatch, \`npm dist-tag add @frihet/mcp-server@${drift.rollbackVersion} latest\` rollback) is decoupled from ${drift.decoupledFrom.join(", ")}.`,
      );
    }
    lines.push(
      `- **OAuth Sliding Renewal (${pr.pr})**: branch \`${pr.branch}\` (${pr.isDraft ? "Draft PR" : "Open PR"}, \`${pr.mergeStateStatus ?? "UNKNOWN"}\`, window \`${pr.window}\`, verified \`${pr.verifiedAtIso}\`) — gate: ${pr.gate}.`,
      "",
    );
  }

  if (matrix.ecosystemIntegrations) {
    const eco = matrix.ecosystemIntegrations;
    lines.push(
      "## Ecosystem Integrations & Decoupled Boundaries",
      "",
      "| Track | Surface | Status | Decoupled Boundary |",
      "|---|---|---|---|",
      `| \`${eco.linearAgent.label}\` | ${eco.linearAgent.surface} | \`${eco.linearAgent.status}\` | ${eco.linearAgent.detail} |`,
      `| \`${eco.nango.label}\` | ${eco.nango.surface} (\`${eco.nango.pilotSlug}\`) | \`${eco.nango.status}\` | ${eco.nango.detail} |`,
      `| \`${eco.hermes.label}\` | ${eco.hermes.surface} (${eco.hermes.upstreamPr}) | \`${eco.hermes.status}\` | ${eco.hermes.detail} |`,
      `| \`${eco.pr311OauthSlidingRenewal.pr}\` | \`${eco.pr311OauthSlidingRenewal.branch}\` | \`${eco.pr311OauthSlidingRenewal.status}\` | ${eco.pr311OauthSlidingRenewal.detail} Verified \`${eco.pr311OauthSlidingRenewal.verifiedAtIso}\`. |`,
      `| \`${eco.issue336RemoteFullOauth.issue}\` | \`${eco.issue336RemoteFullOauth.surface}\` (\`${eco.issue336RemoteFullOauth.liveVersion}\`) | \`${eco.issue336RemoteFullOauth.status}\` | ${eco.issue336RemoteFullOauth.detail} |`,
      "",
    );
  }

  lines.push(
    "## Required Release Gates",
    "",
    "| Gate | Command | Purpose |",
    "|---|---|---|",
  );
  for (const gate of matrix.releaseGates) {
    lines.push(`| \`${gate.id}\` | \`${gate.command}\` | ${gate.purpose} |`);
  }

  lines.push(
    "",
    "## Verification & Refresh",
    "",
    "```bash",
    "node scripts/prepare-release-train-matrix.mjs --write",
    "node scripts/prepare-release-train-matrix.mjs --check",
    "node scripts/prepare-release-train-matrix.mjs --live --json",
    "```",
    "",
  );

  return lines.join("\n");
}

/**
 * Validate structural invariants on a generated matrix (fail-closed).
 */
export function validateMatrix(matrix) {
  const errors = [];
  if (matrix?.schemaVersion !== 1) errors.push("INVALID_SCHEMA_VERSION");
  if (
    typeof matrix?.baselineVerifiedAtIso !== "string" ||
    !ISO_UTC_OR_OFFSET_TIMESTAMP_RX.test(matrix.baselineVerifiedAtIso)
  ) {
    errors.push("INVALID_BASELINE_VERIFIED_AT_ISO");
  }
  if (!Array.isArray(matrix?.tracks) || matrix.tracks.length !== TRACK_IDS.length) {
    errors.push("TRACK_COUNT_MISMATCH");
  } else {
    for (const id of TRACK_IDS) {
      const track = matrix.tracks.find((item) => item.id === id);
      if (!track) {
        errors.push(`MISSING_TRACK:${id}`);
        continue;
      }
      for (const layer of STATE_LAYERS) {
        if (!track.states?.[layer] || typeof track.states[layer].detail !== "string") {
          errors.push(`MISSING_STATE:${id}.${layer}`);
        }
      }
      if (!track.rollback?.steps?.length) errors.push(`MISSING_ROLLBACK:${id}`);
    }
  }

  const remote = matrix.tracks?.find((t) => t.id === "remote_full_worker");
  if (remote?.repoCheck?.fullOauthHoldEnforced !== true) {
    errors.push("FULL_OAUTH_HOLD_NOT_ENFORCED");
  }
  // #261 / #387: the committed Worker copy is synced to the deployed ERP spec at f89a5c973
  // (91 paths; the POS family router retired 16 operations). Was 94 before that sync.
  if (remote?.repoCheck?.mainOpenApiPathCount !== 91) {
    errors.push(`UNEXPECTED_OPENAPI_PATH_COUNT:${remote?.repoCheck?.mainOpenApiPathCount}`);
  }

  const openai = matrix.tracks?.find((t) => t.id === "openai_chatgpt");
  if (openai?.repoCheck?.v104Preserved?.toolCount !== 37) {
    errors.push("OPENAI_104_TOOL_COUNT_MISMATCH");
  }
  if (openai?.repoCheck?.v105Staged?.toolCount !== 52) {
    errors.push("OPENAI_105_TOOL_COUNT_MISMATCH");
  }

  const sdk = matrix.tracks?.find((t) => t.id === "frihet_sdk");
  if (sdk?.repoCheck?.detectionSource !== "baseline_snapshot") {
    errors.push(`OFFLINE_SDK_SOURCE_NOT_BASELINE:${sdk?.repoCheck?.detectionSource}`);
  }

  const p106 = matrix.tracks?.find((t) => t.id === "platform_106_decoupled");
  if (!p106?.repoCheck?.decoupledFromPublicPromotion || !p106?.repoCheck?.quoteAtomicCasGated) {
    errors.push("PLATFORM_106_NOT_DECOUPLED_OR_GATED");
  }

  const npmTrack = matrix.tracks?.find((t) => t.id === "npm_and_mcp_registry");
  if (!npmTrack?.driftObservation?.runId || !npmTrack?.driftObservation?.headSha) {
    errors.push("MISSING_NPM_DRIFT_OBSERVATION");
  }

  const eco = matrix.ecosystemIntegrations;
  if (
    !eco?.linearAgent?.label ||
    !eco?.nango?.label ||
    !eco?.hermes?.label ||
    eco?.pr311OauthSlidingRenewal?.mergeStateStatus !== "CLEAN" ||
    eco?.issue336RemoteFullOauth?.status !== "HELD_BY_DESIGN"
  ) {
    errors.push("INVALID_ECOSYSTEM_INTEGRATIONS");
  }

  return errors;
}

async function probeJson(url) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "frihet-release-train/1", accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, data: await res.json().catch(() => null) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Runtime-only inspection (git HEAD + optional live sibling SDK + optional HTTP probes).
 * Never written into the deterministic committed artifacts.
 */
export async function collectLiveRuntimeStatus(rootDir, { live = false } = {}) {
  let headSha = null;
  try {
    headSha = execFileSync("git", ["-C", rootDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    headSha = null;
  }

  const sdkRuntime = detectSdkTrack(rootDir, { live });
  const runtime = {
    headSha,
    liveMode: live,
    sdk: sdkRuntime,
  };

  if (live) {
    const [npmMcp, npmSdk, remoteHealth, claudeHealth, openaiHealth] = await Promise.all([
      probeJson("https://registry.npmjs.org/@frihet%2Fmcp-server/latest"),
      probeJson("https://registry.npmjs.org/@frihet%2Fsdk/latest"),
      probeJson("https://mcp.frihet.io/health"),
      probeJson("https://claude-mcp.frihet.io/health"),
      probeJson("https://openai-mcp.frihet.io/health"),
    ]);
    runtime.probes = {
      npmMcpLatest: npmMcp.ok ? npmMcp.data?.version ?? null : npmMcp,
      npmSdkLatest: npmSdk.ok ? npmSdk.data?.version ?? null : npmSdk,
      remoteFullHealth: remoteHealth.ok ? remoteHealth.data : remoteHealth,
      claudeHealth: claudeHealth.ok ? claudeHealth.data : claudeHealth,
      openaiHealth: openaiHealth.ok ? openaiHealth.data : openaiHealth,
    };
  }

  return runtime;
}

export async function runCli(argv = process.argv.slice(2), rootDir = DEFAULT_ROOT) {
  const flags = new Set(argv);
  const write = flags.has("--write");
  const check = flags.has("--check") || !write;
  const json = flags.has("--json");
  const live = flags.has("--live");

  const matrix = buildReleaseTrainMatrix(rootDir);
  const invariantErrors = validateMatrix(matrix);
  const expectedJson = `${JSON.stringify(matrix, null, 2)}\n`;
  const expectedMd = renderReleaseTrainMarkdown(matrix);

  const jsonPath = join(rootDir, OUTPUT_JSON_REL);
  const mdPath = join(rootDir, OUTPUT_MD_REL);

  const driftErrors = [];
  if (write) {
    if (invariantErrors.length > 0) {
      throw new Error(`Matrix invariant check failed: ${invariantErrors.join(", ")}`);
    }
    mkdirSync(dirname(jsonPath), { recursive: true });
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(jsonPath, expectedJson, "utf8");
    writeFileSync(mdPath, expectedMd, "utf8");
  }

  if (check) {
    if (!existsSync(jsonPath)) driftErrors.push(`MISSING:${OUTPUT_JSON_REL}`);
    else if (readFileSync(jsonPath, "utf8") !== expectedJson) driftErrors.push(`DRIFT:${OUTPUT_JSON_REL}`);

    if (!existsSync(mdPath)) driftErrors.push(`MISSING:${OUTPUT_MD_REL}`);
    else if (readFileSync(mdPath, "utf8") !== expectedMd) driftErrors.push(`DRIFT:${OUTPUT_MD_REL}`);
  }

  const allErrors = [...invariantErrors, ...driftErrors];
  const ok = allErrors.length === 0;
  const runtime = await collectLiveRuntimeStatus(rootDir, { live });

  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok, mode: write ? "write" : "check", errors: allErrors, runtime, matrix }, null, 2)}\n`,
    );
  } else if (ok) {
    console.log(
      `${write ? "WROTE" : "GREEN"} — release-train matrix (${matrix.tracks.length} tracks, OpenAPI ${matrix.repoFacts.openApiPathCount} paths, SDK source=${runtime.sdk.detectionSource})`,
    );
  } else {
    console.error(`RED — release-train matrix failed: ${allErrors.join(", ")}`);
  }

  return ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  runCli().then(
    // Not process.exit(): it can cut off --json output that is still being written to a pipe.
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`prepare-release-train-matrix failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
