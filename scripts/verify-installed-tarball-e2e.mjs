#!/usr/bin/env node
/**
 * Genuine `.tgz` Packaging, Content Reproducibility & Clean-Room Installed CLI/MCP E2E Verifier.
 *
 * Replaces `--dry-run` filename hashing with real tarball generation and verification:
 *   1. Stages an isolated copy of `@frihet/mcp-server` at `targetVersion` (`3.1.2`) twice
 *      and packs real `.tgz` archives via `npm pack`.
 *   2. Extracts both `.tgz` archives, hashes EVERY file's bytes, asserts zero content drift
 *      between the two packs of the same `dist/` (`contentMerkleSha256`), and verifies every
 *      transitive import from unpacked `dist/index.js` exists inside the tarball.
 *   3. Verifies QA/sandbox/Lumen non-runtime subtrees (`qa-sandbox-runtime`, `qa-harness`,
 *      `journeys`, `canary`) are cleanly excluded from the production npm artifact.
 *   4. Executes real out-of-process CLI/stdio smoke tests from the unpacked package directory:
 *      - the installed package.json declares no install-time script
 *      - missing API key exits 1 with remediation guidance
 *      - `FRIHET_DEMO=1` exposes 168 tools and executes `get_business_context` + `list_invoices`
 *      - `FRIHET_OPENAI_MODE=true FRIHET_OPENAI_CANDIDATE_V8=true` exposes 52 tools / 4 MCP Apps
 *      - `FRIHET_CLAUDE_MODE=true` exposes 129 tools (125 canonical + 4 fiscal aliases)
 *      - real HTTP `FRIHET_API_KEY` + `FRIHET_API_URL` call from the unpacked binary succeeds
 *        against a local TCP HTTP ERP server via `scripts/qa-local-fetch-router.mjs`
 *
 * Usage:
 *   node scripts/verify-installed-tarball-e2e.mjs [--version 3.1.2] [--json]
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FETCH_ROUTER_PATH = join(REPO_ROOT, "scripts/qa-local-fetch-router.mjs");

function hashBytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function walkFilesSorted(rootDir, prefix = "") {
  const out = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFilesSorted(full, rel));
    } else if (entry.isFile()) {
      const buf = readFileSync(full);
      out.push({
        path: rel,
        bytes: buf.length,
        sha256: hashBytes(buf),
      });
    }
  }
  return out;
}

function collectTransitiveImports(distRoot, entryRel) {
  const visited = new Set();
  const missing = [];
  function visit(rel) {
    if (visited.has(rel)) return;
    const full = join(distRoot, rel);
    if (!existsSync(full)) {
      missing.push(rel);
      return;
    }
    visited.add(rel);
    const code = readFileSync(full, "utf8");
    const importRe = /from\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/gu;
    let m;
    while ((m = importRe.exec(code)) !== null) {
      const target = m[1] || m[2];
      const nextRel = normalize(join(dirname(rel), target)).replace(/\\/gu, "/");
      visit(nextRel);
    }
  }
  visit(entryRel);
  return { visitedCount: visited.size, missing };
}

function stageAndPackTarball(targetVersion, label) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const stageParent = mkdtempSync(join(tmpdir(), `frihet-stage-${label}-`));
  const stageDir = join(stageParent, "src");
  const packDest = join(stageParent, "packed");
  const extractDir = join(stageParent, "unpacked");
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(packDest, { recursive: true });
  mkdirSync(extractDir, { recursive: true });

  const stagedPkg = { ...pkg, version: targetVersion };
  writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(stagedPkg, null, 2)}\n`, "utf8");

  for (const rel of ["README.md", "LICENSE", "server.json", "docs/agent-onboarding.json"]) {
    const src = join(REPO_ROOT, rel);
    if (!existsSync(src)) continue;
    mkdirSync(join(stageDir, rel, ".."), { recursive: true });
    cpSync(src, join(stageDir, rel));
  }

  const distDir = join(REPO_ROOT, "dist");
  assert.ok(existsSync(join(distDir, "index.js")), "dist/index.js must be built before packing .tgz");
  cpSync(distDir, join(stageDir, "dist"), { recursive: true });
  if (existsSync(join(REPO_ROOT, "assets"))) {
    cpSync(join(REPO_ROOT, "assets"), join(stageDir, "assets"), { recursive: true });
  }

  const packOut = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", packDest, "--json"],
    {
      cwd: stageDir,
      encoding: "utf8",
      env: { ...process.env, npm_config_loglevel: "silent" },
    },
  );
  const parsed = JSON.parse(packOut);
  const info = Array.isArray(parsed) ? parsed[0] : parsed;
  const tarballFilename = String(info?.filename ?? `frihet-mcp-server-${targetVersion}.tgz`);
  const tarballPath = join(packDest, tarballFilename);
  assert.ok(existsSync(tarballPath), `Missing generated tarball at ${tarballPath}`);
  const tarballBytes = readFileSync(tarballPath);

  execFileSync("tar", ["-xzf", tarballPath, "-C", extractDir], { stdio: "pipe" });
  const packageRoot = join(extractDir, "package");
  const fileManifest = walkFilesSorted(packageRoot);
  const contentMerkleSha256 = hashBytes(Buffer.from(JSON.stringify(fileManifest), "utf8"));

  return {
    stageParent,
    tarballPath,
    tarballFilename,
    tarballBytes: tarballBytes.length,
    tarballSha256: hashBytes(tarballBytes),
    packageRoot,
    fileManifest,
    contentMerkleSha256,
  };
}

async function startMinimalErpHttpServer() {
  const receivedRequests = [];
  const server = http.createServer((req, res) => {
    const apiKeyHeader = String(req.headers["x-api-key"] ?? "");
    const authHeader = String(req.headers.authorization ?? "");
    const token = apiKeyHeader || authHeader.replace(/^Bearer\s+/u, "");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      receivedRequests.push({ method: req.method, url: req.url, hasKey: Boolean(token) });
      if (token !== "fri_qa_installed_tgz_001") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "unauthorized", error: "Invalid QA key" }));
        return;
      }
      if (req.url?.startsWith("/v1/context")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            business: { name: "Estudio Norte QA SL", currency: "EUR", fiscalZone: "PENINSULA" },
            summary: { invoicesCount: 1, totalPending: 2238.5 },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1/invoices")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "inv_lumen_tgz_0153",
                documentNumber: "F-2026-0153",
                clientName: "Cafeteria Lumen S.L.",
                status: "sent",
                currency: "EUR",
                subtotal: 1850,
                taxAmount: 388.5,
                total: 2238.5,
              },
            ],
            total: 1,
            offset: 0,
            limit: 10,
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const addr = server.address();
  return {
    port: typeof addr === "object" && addr ? addr.port : 0,
    receivedRequests,
    close: () => new Promise((done) => server.close(done)),
  };
}

export async function verifyRealTarballAndCleanInstall({
  targetVersion = "3.1.2",
  runInstalledSmokes = true,
} = {}) {
  const packA = stageAndPackTarball(targetVersion, "a");
  const packB = stageAndPackTarball(targetVersion, "b");
  let cleanInstallRoot = null;
  let erpServer = null;

  try {
    assert.equal(
      packA.contentMerkleSha256,
      packB.contentMerkleSha256,
      "Two `npm pack` runs of the same dist/ produced .tgz files with different extracted file content SHA-256 digests",
    );
    assert.equal(packA.fileManifest.length, packB.fileManifest.length);

    const filePaths = packA.fileManifest.map((f) => f.path);
    const includesEntrypoint = filePaths.includes("dist/index.js");
    const includesQaSandboxRuntime = filePaths.some((p) => p.includes("qa-sandbox-runtime"));
    const includesLumenFixture = filePaths.some((p) => p.startsWith("dist/journeys/"));
    const includesQaHarness = filePaths.some((p) => p.startsWith("dist/qa-harness/"));
    const includesCanary = filePaths.some((p) => p.startsWith("dist/canary/"));
    const includesTests = filePaths.some((p) => p.includes("__tests__/"));
    const includesSourceMaps = filePaths.some((p) => p.endsWith(".map"));

    assert.equal(includesEntrypoint, true, "dist/index.js missing from real .tgz");
    assert.equal(includesQaSandboxRuntime, false, "qa-sandbox-runtime leaked into production .tgz");
    assert.equal(includesLumenFixture, false, "dist/journeys leaked into production .tgz");
    assert.equal(includesQaHarness, false, "dist/qa-harness leaked into production .tgz");
    assert.equal(includesCanary, false, "dist/canary leaked into production .tgz");
    assert.equal(includesTests, false, "__tests__ leaked into production .tgz");
    assert.equal(includesSourceMaps, false, ".map source maps leaked into production .tgz");

    const transitive = collectTransitiveImports(join(packA.packageRoot, "dist"), "index.js");
    assert.deepEqual(
      transitive.missing,
      [],
      `Unpacked .tgz dist/index.js imports missing files: ${transitive.missing.join(", ")}`,
    );

    const summary = {
      targetVersion,
      tarballFilename: packA.tarballFilename,
      tarballBytes: packA.tarballBytes,
      tarballSha256: packA.tarballSha256,
      contentMerkleSha256: packA.contentMerkleSha256,
      reproducibleAcrossTwoCleanPacks: true,
      entryCount: filePaths.length,
      transitiveRuntimeModulesFromEntrypoint: transitive.visitedCount,
      missingTransitiveImports: 0,
      exclusionsVerified: {
        qaSandboxRuntimeExcluded: !includesQaSandboxRuntime,
        lumenJourneysExcluded: !includesLumenFixture,
        qaHarnessExcluded: !includesQaHarness,
        canaryExcluded: !includesCanary,
        testsExcluded: !includesTests,
        sourceMapsExcluded: !includesSourceMaps,
      },
      cleanRoomInstalledChecks: null,
    };

    if (runInstalledSmokes) {
      cleanInstallRoot = mkdtempSync(join(tmpdir(), "frihet-clean-install-"));
      const installedPkgDir = join(cleanInstallRoot, "node_modules/@frihet/mcp-server");
      mkdirSync(join(cleanInstallRoot, "node_modules/@frihet"), { recursive: true });
      cpSync(packA.packageRoot, installedPkgDir, { recursive: true });
      // Symlink runtime dependencies ONLY (zod + @modelcontextprotocol/sdk) offline from verified repo install
      const repoNm = join(REPO_ROOT, "node_modules");
      mkdirSync(join(cleanInstallRoot, "node_modules/@modelcontextprotocol"), { recursive: true });
      symlinkSync(
        join(repoNm, "@modelcontextprotocol/sdk"),
        join(cleanInstallRoot, "node_modules/@modelcontextprotocol/sdk"),
        "dir",
      );
      if (existsSync(join(repoNm, "zod"))) {
        symlinkSync(join(repoNm, "zod"), join(cleanInstallRoot, "node_modules/zod"), "dir");
      }

      const installedEntry = join(installedPkgDir, "dist/index.js");

      // 1. the installed package runs nothing at install time
      const installedScripts = JSON.parse(readFileSync(join(installedPkgDir, "package.json"), "utf8")).scripts ?? {};
      const installLifecycleScripts = ["preinstall", "install", "postinstall", "prepare"].filter((name) => name in installedScripts);
      assert.deepEqual(installLifecycleScripts, [], `install-time scripts in the package: ${installLifecycleScripts.join(", ")}`);

      // 2. CLI without FRIHET_API_KEY fails closed with machine-readable recovery guidance
      const cleanEnv = { ...process.env };
      delete cleanEnv.FRIHET_API_KEY;
      delete cleanEnv.FRIHET_DEMO;
      delete cleanEnv.FRIHET_OPENAI_MODE;
      delete cleanEnv.FRIHET_CLAUDE_MODE;
      const noKeyRes = spawnSync(process.execPath, [installedEntry], {
        cwd: cleanInstallRoot,
        env: cleanEnv,
        encoding: "utf8",
      });
      assert.equal(noKeyRes.status, 1, "Unauthenticated CLI should exit 1 without FRIHET_DEMO");
      assert.match(noKeyRes.stderr, /https:\/\/app\.frihet\.io\/settings\/api/u);
      assert.match(noKeyRes.stderr, /FRIHET_DEMO=1/u);

      // 3. Installed Demo stdio MCP session (168 tools + get_business_context + list_invoices)
      let demoToolCount = 0;
      {
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [installedEntry],
          cwd: cleanInstallRoot,
          env: { ...cleanEnv, FRIHET_DEMO: "1" },
          stderr: "pipe",
        });
        const client = new Client({ name: "clean-tgz-demo-probe", version: "1.0.0" }, { capabilities: {} });
        await client.connect(transport);
        try {
          const listed = await client.listTools();
          demoToolCount = listed.tools.length;
          assert.equal(demoToolCount, 168, `Expected 168 tools in installed package, got ${demoToolCount}`);
          const ctxRes = await client.callTool({ name: "get_business_context", arguments: {} });
          assert.notEqual(ctxRes.isError, true, "Installed demo get_business_context failed");
          const invRes = await client.callTool({ name: "list_invoices", arguments: { limit: 5 } });
          assert.notEqual(invRes.isError, true, "Installed demo list_invoices failed");
        } finally {
          await client.close();
        }
      }

      // 4. Installed OpenAI v8 candidate surface (52 tools / 4 MCP Apps, excluding reconciliation-review)
      let openaiV8ToolCount = 0;
      let openaiV8McpAppTools = [];
      {
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [installedEntry],
          cwd: cleanInstallRoot,
          env: {
            ...cleanEnv,
            FRIHET_DEMO: "1",
            FRIHET_OPENAI_MODE: "true",
            FRIHET_OPENAI_CANDIDATE_V8: "1",
          },
          stderr: "pipe",
        });
        const client = new Client({ name: "clean-tgz-v8-probe", version: "1.0.0" }, { capabilities: {} });
        await client.connect(transport);
        try {
          const listed = await client.listTools();
          openaiV8ToolCount = listed.tools.length;
          assert.equal(openaiV8ToolCount, 52, `Expected 52 v8 tools in installed package, got ${openaiV8ToolCount}`);
          openaiV8McpAppTools = listed.tools
            .map((t) => t.name)
            .filter((n) => n.startsWith("review_"))
            .sort();
          assert.deepEqual(openaiV8McpAppTools, [
            "review_expenses",
            "review_invoices",
            "review_monthly_billing",
            "review_today",
          ]);
        } finally {
          await client.close();
        }
      }

      // 5. Installed Claude surface (129 canonical + fiscal alias tools)
      let claudeToolCount = 0;
      {
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [installedEntry],
          cwd: cleanInstallRoot,
          env: { ...cleanEnv, FRIHET_DEMO: "1", FRIHET_CLAUDE_MODE: "true" },
          stderr: "pipe",
        });
        const client = new Client({ name: "clean-tgz-claude-probe", version: "1.0.0" }, { capabilities: {} });
        await client.connect(transport);
        try {
          const listed = await client.listTools();
          claudeToolCount = listed.tools.length;
          assert.equal(claudeToolCount, 129, `Expected 129 Claude tools (125 canonical + 4 fiscal aliases) in installed package, got ${claudeToolCount}`);
        } finally {
          await client.close();
        }
      }

      // 6. Real HTTP API compatibility from the unpacked CLI over TCP localhost
      erpServer = await startMinimalErpHttpServer();
      let liveHttpTotal = 0;
      {
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: ["--import", FETCH_ROUTER_PATH, installedEntry],
          cwd: cleanInstallRoot,
          env: {
            ...cleanEnv,
            FRIHET_API_URL: "https://qa-sandbox.frihet.io/v1",
            FRIHET_API_KEY: "fri_qa_installed_tgz_001",
            FRIHET_QA_LOCAL_ROUTES_JSON: JSON.stringify({
              "https://qa-sandbox.frihet.io": `http://127.0.0.1:${erpServer.port}`,
            }),
          },
          stderr: "pipe",
        });
        const client = new Client({ name: "clean-tgz-http-probe", version: "1.0.0" }, { capabilities: {} });
        await client.connect(transport);
        try {
          const res = await client.callTool({ name: "list_invoices", arguments: { limit: 5 } });
          assert.notEqual(res.isError, true, "Installed HTTP list_invoices failed");
          liveHttpTotal = Number(res.structuredContent?.data?.[0]?.total ?? 0);
          assert.equal(liveHttpTotal, 2238.5);
          assert.ok(erpServer.receivedRequests.some((r) => r.url?.startsWith("/v1/invoices") && r.hasKey));
        } finally {
          await client.close();
        }
      }

      summary.cleanRoomInstalledChecks = {
        installLifecycleScripts,
        missingKeyExitCode: noKeyRes.status,
        demoStdioTools: demoToolCount,
        openaiV8StdioTools: openaiV8ToolCount,
        openaiV8McpAppTools,
        claudeStdioTools: claudeToolCount,
        installedHttpCompatPassed: liveHttpTotal === 2238.5,
      };
    }

    return summary;
  } finally {
    await erpServer?.close().catch(() => {});
    rmSync(packA.stageParent, { recursive: true, force: true });
    rmSync(packB.stageParent, { recursive: true, force: true });
    if (cleanInstallRoot) {
      rmSync(cleanInstallRoot, { recursive: true, force: true });
    }
  }
}

async function main() {
  const versionFlagIdx = process.argv.indexOf("--version");
  const targetVersion =
    versionFlagIdx >= 0 && process.argv[versionFlagIdx + 1] ? process.argv[versionFlagIdx + 1] : "3.1.2";
  const result = await verifyRealTarballAndCleanInstall({ targetVersion, runInstalledSmokes: true });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `GREEN — real .tgz ${result.tarballFilename} (${result.tarballBytes} B, merkle=${result.contentMerkleSha256.slice(0, 12)}, ` +
        `entries=${result.entryCount}, demo=${result.cleanRoomInstalledChecks?.demoStdioTools}, ` +
        `v8=${result.cleanRoomInstalledChecks?.openaiV8StdioTools}, claude=${result.cleanRoomInstalledChecks?.claudeStdioTools}, ` +
        `httpCompat=${result.cleanRoomInstalledChecks?.installedHttpCompatPassed})`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
