#!/usr/bin/env node
/**
 * Fail-closed MCP SDK pin & protocol isolation canary.
 *
 * Verifies:
 *   1. `@modelcontextprotocol/sdk` pinned minor version matches the audited
 *      v1.32 baseline across package.json, package-lock.json, and Worker manifests
 *      (no silent unreviewed major/minor bump or split v2 package mixing).
 *   2. Core MCP server composition (`2025-06-18` / SEP-1865 MCP Apps UI bridge)
 *      remains strictly separated from opt-in `MCP_EVENTS_SPEC_VERSION = "2026-07-28"`
 *      (`FRIHET_MCP_EVENTS_EXPERIMENTAL === "true"`) and dormant `A2A_PUBLIC_LIVE = false`.
 *   3. `#1578` SDK v2 canary readiness is documented and zero production manifests
 *      mix experimental or dormant protocol declarations.
 *
 * Usage:
 *   node scripts/check-mcp-sdk-protocol-canary.mjs --check
 *   node scripts/check-mcp-sdk-protocol-canary.mjs --json
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const EXPECTED_SDK_MAJOR = 1;
export const EXPECTED_SDK_MINOR = 32;
export const EXPECTED_CORE_PROTOCOL_VERSION = "2025-06-18";
export const EXPECTED_EVENTS_SPEC_VERSION = "2026-07-28";

const PRODUCTION_MANIFEST_RELS = [
  "server.json",
  "marketplace/openai-1.0.4/mcp.json",
  "marketplace/openai-1.0.4/plugin.json",
  "marketplace/openai-1.0.4/chatgpt-app-submission.json",
  "marketplace/openai-1.0.5/mcp.json",
  "marketplace/openai-1.0.5/plugin.json",
  "marketplace/openai-1.0.5/chatgpt-app-submission.json",
  "marketplace/anthropic/claude-connector-listing.json",
  "plugins/claude/frihet-erp/.claude-plugin/plugin.json",
  "workers/remote-mcp/wrangler.toml",
  "workers/remote-mcp/wrangler.claude.toml",
];

const MIXED_PROTOCOL_MARKERS = [
  "2026-07-28",
  "FRIHET_MCP_EVENTS_EXPERIMENTAL",
  "A2A_PUBLIC_LIVE",
  "/.well-known/agent-card.json",
  "@modelcontextprotocol/server",
  "@modelcontextprotocol/core",
  "@modelcontextprotocol/client",
];

function parseExactSemver(spec) {
  if (typeof spec !== "string") return null;
  const match = spec.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/u);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: spec.trim(),
  };
}

function readTextIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, "utf8");
}

export function checkMcpSdkProtocolCanary(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT);
  const errors = [];
  const checks = [];

  // 1. package.json & package-lock.json SDK pin
  const pkgPath = join(rootDir, "package.json");
  const lockPath = join(rootDir, "package-lock.json");

  let pkgJson = null;
  let lockJson = null;
  try {
    pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    errors.push(`PACKAGE_JSON_UNREADABLE: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch (err) {
    errors.push(`PACKAGE_LOCK_UNREADABLE: ${err instanceof Error ? err.message : String(err)}`);
  }

  const sdkSpec = pkgJson?.dependencies?.["@modelcontextprotocol/sdk"] ?? null;
  const parsedSdk = parseExactSemver(sdkSpec);
  const lockSdkVersion =
    lockJson?.packages?.["node_modules/@modelcontextprotocol/sdk"]?.version ?? null;
  const lockRootSpec =
    lockJson?.packages?.[""]?.dependencies?.["@modelcontextprotocol/sdk"] ?? null;

  if (!parsedSdk) {
    errors.push(
      `SDK_PIN_INVALID: @modelcontextprotocol/sdk must be an exact pinned semver, got ${JSON.stringify(sdkSpec)}`,
    );
  } else if (
    parsedSdk.major !== EXPECTED_SDK_MAJOR ||
    parsedSdk.minor !== EXPECTED_SDK_MINOR
  ) {
    errors.push(
      `SDK_UNREVIEWED_VERSION_BUMP: expected ${EXPECTED_SDK_MAJOR}.${EXPECTED_SDK_MINOR}.x, got ${parsedSdk.raw}`,
    );
  }

  if (parsedSdk && lockSdkVersion !== parsedSdk.raw) {
    errors.push(
      `SDK_LOCKFILE_MISMATCH: package.json=${parsedSdk.raw}, lockfile=${JSON.stringify(lockSdkVersion)}`,
    );
  }
  if (parsedSdk && lockRootSpec !== parsedSdk.raw) {
    errors.push(
      `SDK_LOCK_ROOT_MISMATCH: package.json=${parsedSdk.raw}, lockfile-root=${JSON.stringify(lockRootSpec)}`,
    );
  }

  // Reject unreviewed split SDK v2 package dependencies
  const allDepMaps = [
    pkgJson?.dependencies,
    pkgJson?.devDependencies,
    pkgJson?.peerDependencies,
    pkgJson?.optionalDependencies,
  ];
  for (const v2Pkg of [
    "@modelcontextprotocol/core",
    "@modelcontextprotocol/server",
    "@modelcontextprotocol/client",
  ]) {
    if (allDepMaps.some((map) => map && Object.hasOwn(map, v2Pkg))) {
      errors.push(`SDK_V2_UNREVIEWED_DEPENDENCY: ${v2Pkg} present in package.json`);
    }
    if (lockJson?.packages && Object.hasOwn(lockJson.packages, `node_modules/${v2Pkg}`)) {
      errors.push(`SDK_V2_UNREVIEWED_LOCKFILE_ENTRY: ${v2Pkg} present in package-lock.json`);
    }
  }

  // Worker SDK pin & lockfile parity (fail-closed)
  let workerSdkSpec = null;
  const workerPkgText = readTextIfExists(join(rootDir, "workers/remote-mcp/package.json"));
  if (workerPkgText === null) {
    errors.push("MISSING_FILE: workers/remote-mcp/package.json");
  } else {
    try {
      const workerPkg = JSON.parse(workerPkgText);
      workerSdkSpec = workerPkg?.dependencies?.["@modelcontextprotocol/sdk"] ?? null;
      if (parsedSdk && workerSdkSpec !== parsedSdk.raw) {
        errors.push(
          `WORKER_SDK_MISMATCH: worker=${JSON.stringify(workerSdkSpec)}, root=${parsedSdk.raw}`,
        );
      }
    } catch (err) {
      errors.push(`WORKER_PACKAGE_JSON_INVALID: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const workerLockText = readTextIfExists(join(rootDir, "workers/remote-mcp/package-lock.json"));
  if (workerLockText === null) {
    errors.push("MISSING_FILE: workers/remote-mcp/package-lock.json");
  } else {
    try {
      const workerLockJson = JSON.parse(workerLockText);
      const workerLockSdk = workerLockJson?.packages?.["node_modules/@modelcontextprotocol/sdk"]?.version ?? null;
      if (lockSdkVersion && workerLockSdk !== lockSdkVersion) {
        errors.push(
          `WORKER_LOCK_SDK_MISMATCH: workerLock=${JSON.stringify(workerLockSdk)}, rootLock=${JSON.stringify(lockSdkVersion)}`,
        );
      }
      for (const v2Pkg of [
        "@modelcontextprotocol/core",
        "@modelcontextprotocol/server",
        "@modelcontextprotocol/client",
      ]) {
        if (workerLockJson?.packages && Object.hasOwn(workerLockJson.packages, `node_modules/${v2Pkg}`)) {
          errors.push(`WORKER_SDK_V2_UNREVIEWED_LOCKFILE_ENTRY: ${v2Pkg} present in workers/remote-mcp/package-lock.json`);
        }
      }
    } catch (err) {
      errors.push(`WORKER_PACKAGE_LOCK_INVALID: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  checks.push({
    id: "sdk_pin_parity",
    passed: errors.length === 0,
    sdkVersion: sdkSpec,
    lockVersion: lockSdkVersion,
    workerSdkVersion: workerSdkSpec,
  });

  // 2. Core server composition isolation (src/index.ts & src/server-composition.ts)
  const indexText = readTextIfExists(join(rootDir, "src/index.ts"));
  const compositionText = readTextIfExists(join(rootDir, "src/server-composition.ts"));
  const coreErrorsBefore = errors.length;

  if (indexText === null) {
    errors.push("MISSING_FILE: src/index.ts");
  } else {
    for (const forbidden of [
      "mcp-events-pulse",
      "a2a-mcp-bridge",
      "mpp-economy-flows",
      "2026-07-28",
      "FRIHET_MCP_EVENTS_EXPERIMENTAL",
      "FRIHET_MPP_EXPERIMENTAL",
      "A2A_PUBLIC_LIVE",
      "@modelcontextprotocol/server",
    ]) {
      if (indexText.includes(forbidden)) {
        errors.push(`CORE_INDEX_PROTOCOL_MIXING: src/index.ts references ${forbidden}`);
      }
    }
  }

  if (compositionText === null) {
    errors.push("MISSING_FILE: src/server-composition.ts");
  } else {
    for (const forbidden of [
      "mcp-events-pulse",
      "a2a-mcp-bridge",
      "mpp-economy-flows",
      "2026-07-28",
      "FRIHET_MCP_EVENTS_EXPERIMENTAL",
      "FRIHET_MPP_EXPERIMENTAL",
      "A2A_PUBLIC_LIVE",
      "@modelcontextprotocol/server",
    ]) {
      if (compositionText.includes(forbidden)) {
        errors.push(
          `CORE_COMPOSITION_PROTOCOL_MIXING: src/server-composition.ts references ${forbidden}`,
        );
      }
    }
    if (
      !compositionText.includes("options.mcpAppsMode") ||
      !compositionText.includes("options.openaiCandidateV8") ||
      !compositionText.includes("registerMcpApps")
    ) {
      errors.push(
        "SEP_1865_GATING_MISSING: src/server-composition.ts must gate registerMcpApps behind mcpAppsMode / openaiCandidateV8",
      );
    }
  }

  checks.push({
    id: "core_server_isolation",
    passed: errors.length === coreErrorsBefore,
  });

  // 3. Opt-in MCP Events (#4574) & Dormant A2A 1.0 (#4555) containment
  const eventsText = readTextIfExists(join(rootDir, "src/events/mcp-events-pulse.ts"));
  const a2aText = readTextIfExists(join(rootDir, "src/a2a/a2a-mcp-bridge.ts"));
  const nextGenErrorsBefore = errors.length;

  if (eventsText === null) {
    errors.push("MISSING_FILE: src/events/mcp-events-pulse.ts");
  } else {
    if (!/export\s+const\s+MCP_EVENTS_SPEC_VERSION\s*=\s*"2026-07-28"/u.test(eventsText)) {
      errors.push(
        'EVENTS_SPEC_VERSION_MISMATCH: src/events/mcp-events-pulse.ts must export MCP_EVENTS_SPEC_VERSION = "2026-07-28"',
      );
    }
    if (!/FRIHET_MCP_EVENTS_EXPERIMENTAL\s*===\s*"true"/u.test(eventsText)) {
      errors.push(
        'EVENTS_OPT_IN_GATE_MISSING: src/events/mcp-events-pulse.ts must require FRIHET_MCP_EVENTS_EXPERIMENTAL === "true"',
      );
    }
  }

  if (a2aText === null) {
    errors.push("MISSING_FILE: src/a2a/a2a-mcp-bridge.ts");
  } else {
    if (!/export\s+const\s+A2A_PROTOCOL_VERSION\s*=\s*"1\.0"/u.test(a2aText)) {
      errors.push(
        'A2A_VERSION_MISMATCH: src/a2a/a2a-mcp-bridge.ts must export A2A_PROTOCOL_VERSION = "1.0"',
      );
    }
    if (!/export\s+const\s+A2A_PUBLIC_LIVE\s*=\s*false\b/u.test(a2aText)) {
      errors.push(
        "A2A_DORMANT_VIOLATION: src/a2a/a2a-mcp-bridge.ts must export A2A_PUBLIC_LIVE = false",
      );
    }
  }

  checks.push({
    id: "opt_in_and_dormant_isolation",
    passed: errors.length === nextGenErrorsBefore,
  });

  // 4. #1578 SDK v2 canary readiness documentation & Phase 0 baseline
  const phase0DocText = readTextIfExists(join(rootDir, "docs/conformance/PHASE0-BASELINE.md"));
  const docsErrorsBefore = errors.length;
  if (phase0DocText === null) {
    errors.push("MISSING_FILE: docs/conformance/PHASE0-BASELINE.md");
  } else {
    if (!phase0DocText.includes("#1578")) {
      errors.push("SDK_V2_CANARY_DOC_MISSING_1578: docs/conformance/PHASE0-BASELINE.md missing #1578");
    }
    if (!phase0DocText.includes(EXPECTED_CORE_PROTOCOL_VERSION)) {
      errors.push(
        `SDK_V2_CANARY_DOC_MISSING_PROTOCOL: docs/conformance/PHASE0-BASELINE.md missing ${EXPECTED_CORE_PROTOCOL_VERSION}`,
      );
    }
    if (!phase0DocText.includes("@modelcontextprotocol/server@2.0.0")) {
      errors.push(
        "SDK_V2_CANARY_DOC_MISSING_RENAME_NOTE: docs/conformance/PHASE0-BASELINE.md missing @modelcontextprotocol/server@2.0.0 note",
      );
    }
  }

  checks.push({
    id: "sdk_v2_canary_readiness_documented",
    passed: errors.length === docsErrorsBefore,
  });

  // 5. Production manifest purity (no mixed protocol declarations)
  const manifestErrorsBefore = errors.length;
  const scannedManifests = [];
  for (const rel of PRODUCTION_MANIFEST_RELS) {
    const content = readTextIfExists(join(rootDir, rel));
    if (content === null) {
      errors.push(`MISSING_MANIFEST: ${rel}`);
      continue;
    }
    scannedManifests.push(rel);
    for (const marker of MIXED_PROTOCOL_MARKERS) {
      if (content.includes(marker)) {
        errors.push(`PRODUCTION_MANIFEST_MIXED_PROTOCOL: ${rel} contains ${marker}`);
      }
    }
  }

  checks.push({
    id: "production_manifests_clean",
    passed: errors.length === manifestErrorsBefore,
    scannedCount: scannedManifests.length,
  });

  const ok = errors.length === 0;
  const summaryLine = ok
    ? `GREEN — MCP SDK (${sdkSpec}) & protocol canary clean (${EXPECTED_CORE_PROTOCOL_VERSION}/SEP-1865 core isolated from ${EXPECTED_EVENTS_SPEC_VERSION} opt-in & dormant A2A 1.0)`
    : `RED — MCP SDK / protocol canary failed (${errors.length} issue${errors.length === 1 ? "" : "s"})`;

  return {
    ok,
    rootDir,
    sdkVersion: sdkSpec,
    lockVersion: lockSdkVersion,
    workerSdkVersion: workerSdkSpec,
    coreProtocolBaseline: EXPECTED_CORE_PROTOCOL_VERSION,
    eventsOptInSpecVersion: EXPECTED_EVENTS_SPEC_VERSION,
    a2aPublicLive: false,
    checks,
    errors,
    summaryLine,
  };
}

function parseArgs(argv) {
  let check = false;
  let json = false;
  let rootDir;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--root") {
      rootDir = argv[++i];
      if (!rootDir) throw new Error("--root requires a directory argument");
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { check, json, rootDir };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = checkMcpSdkProtocolCanary({ rootDir: args.rootDir });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(report.summaryLine);
  } else {
    console.error(report.summaryLine);
    for (const err of report.errors) {
      console.error(`  - ${err}`);
    }
  }

  process.exitCode = report.ok ? 0 : 1;
}

const isCliEntrypoint =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url);

if (isCliEntrypoint) {
  main();
}
