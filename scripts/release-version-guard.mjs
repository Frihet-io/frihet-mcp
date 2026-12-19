#!/usr/bin/env node
// Release guard: a version may go on to `npm publish` only if it is above the npm
// `latest` (semver precedence), because `npm publish` without --tag moves `latest` to
// the version it publishes. npm 11 has a similar check of its own, but it runs after the
// release is approved, ignores deprecated versions and pre-releases when it looks for the
// highest published version, and is skipped when npm cannot read the registry. A version
// that is already on npm also passes: an idempotent rerun, and the publish job skips it.
//
// Usage: node scripts/release-version-guard.mjs <version>
//
// Exit codes:
//   0 = already published, or not published and above `latest`
//   1 = not above `latest`, not a plain semver version, or npm gave no clear answer

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PACKAGE = "@frihet/mcp-server";
const NPM_TIMEOUT_MS = 120_000;
// Settings that change what `npm view` prints or which tag it reads. Flags win over
// npm_config_* variables and .npmrc, so the environment cannot change the answer's format.
const NPM_FLAGS = ["--json=false", "--usage=false", "--loglevel=error", "--heading=npm", "--color=false", "--tag=latest"];

const NUMERIC = "(?:0|[1-9][0-9]*)";
const PRERELEASE_ID = `(?:${NUMERIC}|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)`;
const SEMVER_RE = new RegExp(
  `^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})` +
    `(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?` +
    "(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$",
  "u",
);

function parseSemver(version) {
  const match = typeof version === "string" ? version.match(SEMVER_RE) : null;
  if (!match) throw new Error(`${JSON.stringify(version)} is not valid semver`);
  return { core: match.slice(1, 4), prerelease: match[4]?.split(".") ?? [] };
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function compareIdentifiers(a, b) {
  const aNumeric = /^[0-9]+$/u.test(a);
  const bNumeric = /^[0-9]+$/u.test(b);
  if (aNumeric && bNumeric) return order(BigInt(a), BigInt(b));
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1; // numeric is below alphanumeric
  return order(a, b);
}

/** Semver precedence (semver.org §11): -1, 0 or 1. Build metadata is ignored. Throws on invalid semver. */
export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let i = 0; i < 3; i += 1) {
    const result = compareIdentifiers(a.core[i], b.core[i]);
    if (result !== 0) return result;
  }
  // A release is above its own pre-releases.
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return order(b.prerelease.length, a.prerelease.length);
  }
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i += 1) {
    const result = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (result !== 0) return result;
  }
  return order(a.prerelease.length, b.prerelease.length);
}

export function runNpm(args, spawn = spawnSync) {
  return spawn("npm", [...args, ...NPM_FLAGS], { encoding: "utf8", timeout: NPM_TIMEOUT_MS });
}

const exitedClean = (result) => !result.error && result.status === 0;
const isNotFound = (result) =>
  !result.error && /^npm (?:error|ERR!) code E404$/mu.test(String(result.stderr ?? ""));
const output = (result) => String(result.stdout ?? "").trim();

/** One line, so npm output cannot break the `::error::` annotation or start another command. */
function reason(result) {
  const text = result.error?.message || String(result.stderr ?? "") || String(result.stdout ?? "");
  return text.replace(/\s+/gu, " ").trim().slice(0, 300) || `no output, exit status ${result.status}`;
}

/** `run(args)` runs npm and returns `{ status, stdout, stderr, error }`, like spawnSync. */
export function checkReleaseVersion(version, run = runNpm) {
  const refuse = (message) => ({ ok: false, message });
  try {
    parseSemver(version);
  } catch (error) {
    return refuse(`version ${error.message}`);
  }
  // npm drops build metadata, so X.Y.Z+b would be published as X.Y.Z.
  if (version.includes("+")) return refuse(`version '${version}' has build metadata, which npm drops`);

  const exact = run(["view", `${PACKAGE}@${version}`, "version"]);
  if (exitedClean(exact) && output(exact) === version) {
    return { ok: true, message: `${PACKAGE}@${version} is already published; the publish job will skip it` };
  }
  const unpublished = isNotFound(exact) || (exitedClean(exact) && output(exact) === "");
  if (!unpublished) {
    return refuse(`cannot tell whether ${PACKAGE}@${version} is published: ${reason(exact)}`);
  }

  const tag = run(["view", PACKAGE, "dist-tags.latest"]);
  if (!exitedClean(tag)) return refuse(`cannot read npm latest of ${PACKAGE}: ${reason(tag)}`);
  const latest = output(tag);
  let comparison;
  try {
    comparison = compareSemver(version, latest);
  } catch (error) {
    return refuse(`cannot read npm latest of ${PACKAGE}: ${error.message}`);
  }
  if (comparison <= 0) {
    return refuse(
      `version ${version} is not above npm latest ${latest}. Without this check npm 11 would refuse it only ` +
        `after the release is approved, and could miss it if latest is deprecated or a pre-release. Bump package.json above ${latest} and dispatch again.`,
    );
  }
  return { ok: true, message: `version ${version} is above npm latest ${latest}` };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { ok, message } = checkReleaseVersion(process.argv[2]);
  console.log(ok ? `OK — ${message}` : `::error::${message}`);
  process.exitCode = ok ? 0 : 1;
}
