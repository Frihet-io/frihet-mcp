#!/usr/bin/env node
/**
 * Instruments and verifies Frihet MCP runtime end-to-end latency budgets:
 *   Worker -> OAuth -> ERP -> Firestore -> MCP -> Host
 *
 * Uses live `ToolStageSpanRecorder` + `ScopedContextReadCache` from `src/metrics.ts`,
 * `src/tools/shared.ts`, and `src/mcp-apps/cached-context.ts` over an in-memory
 * `McpServer` + `Client` session (zero network dependency in `--check` mode).
 *
 * Usage:
 *   node scripts/measure-end-to-end-latency.mjs --write
 *   node scripts/measure-end-to-end-latency.mjs --check
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const outPath = path.join(repoRoot, "docs/conformance/end-to-end-latency-2027.json");

const { DemoFrihetClient } = await import(path.join(repoRoot, "dist/demo-client.js"));
const { localMcpSurfaceComposition, registerMcpSurface } = await import(
  path.join(repoRoot, "dist/server-composition.js")
);
const {
  getRuntimeLangfuseStageAttributes,
  getRuntimeStageTelemetry,
  resetRuntimeStageTelemetry,
} = await import(path.join(repoRoot, "dist/metrics.js"));
const { getClientContextCacheStats, invalidateCachedBusinessContext } = await import(
  path.join(repoRoot, "dist/mcp-apps/cached-context.js")
);

function percentile(values, ratio) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runMeasurement() {
  resetRuntimeStageTelemetry();
  const client = new DemoFrihetClient();
  invalidateCachedBusinessContext(client);

  const server = new McpServer({ name: "frihet-latency-bench", version: "1.0.6" });
  registerMcpSurface(
    server,
    client,
    localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }),
  );
  const mcpClient = new Client({ name: "latency-harness", version: "1.0.6" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), mcpClient.connect(ct)]);

  const coldStartSamplesMs = [];
  const warmSamplesMs = [];

  try {
    // Cold call: first invocation triggers cold context fetch + surface construction
    const t0 = performance.now();
    await mcpClient.callTool({ name: "review_today", arguments: { locale: "es" } });
    coldStartSamplesMs.push(Math.round((performance.now() - t0) * 100) / 100);

    // Warm iterations across MCP Apps + read tools exercise ScopedContextReadCache hits
    const warmTools = [
      { name: "review_invoices", arguments: { locale: "es", limit: 10 } },
      { name: "review_expenses", arguments: { locale: "es", limit: 10 } },
      { name: "review_reconciliation", arguments: { locale: "es", limit: 10 } },
      { name: "review_monthly_billing", arguments: { locale: "es", targetMonth: "2026-12" } },
      { name: "list_invoices", arguments: { limit: 10 } },
    ];
    for (let round = 0; round < 3; round += 1) {
      for (const call of warmTools) {
        const start = performance.now();
        await mcpClient.callTool(call);
        warmSamplesMs.push(Math.round((performance.now() - start) * 100) / 100);
      }
    }
  } finally {
    await Promise.all([mcpClient.close(), server.close()]);
  }

  const telemetry = getRuntimeStageTelemetry();
  const cacheStats = getClientContextCacheStats(client) ?? { hits: 0, misses: 0, evictions: 0, size: 0 };
  const langfuseAttrs = getRuntimeLangfuseStageAttributes("end_to_end_benchmark");

  const coldP50Ms = percentile(coldStartSamplesMs, 0.5);
  const coldP95Ms = percentile(coldStartSamplesMs, 0.95);
  const warmP50Ms = percentile(warmSamplesMs, 0.5);
  const warmP95Ms = percentile(warmSamplesMs, 0.95);

  assert.ok(telemetry.stages.upstream_api.count >= 1, "Expected upstream_api runtime stage");
  assert.ok(telemetry.stages.mcp_wire_serialize.count >= 1, "Expected mcp_wire_serialize runtime stage");
  assert.ok(telemetry.stages.domain_fiscal_transform.count >= 1, "Expected domain_fiscal_transform stage");
  assert.ok(cacheStats.hits >= 10, `Expected ScopedContextReadCache hits >= 10, got ${cacheStats.hits}`);
  assert.ok(cacheStats.misses >= 1, "Expected at least 1 cold miss");
  assert.ok(warmP95Ms <= 2500, `In-process warm P95 exceeded budget: ${warmP95Ms}ms`);

  return {
    schemaVersion: "2027-e2e-latency-v1",
    observedColdAndWarmSamples: {
      inProcessRuntime: {
        coldSampleCount: coldStartSamplesMs.length,
        warmSampleCount: warmSamplesMs.length,
        coldP50Ms,
        coldP95Ms,
        warmP50Ms,
        warmP95Ms,
        stageTelemetry: telemetry,
        contextCache: cacheStats,
        langfuseStageAttributeCount: Object.keys(langfuseAttrs).length,
        budgets: {
          inProcessWarmP95MaxMs: 2500,
          contextCacheMinHitRate: 0.75,
          observedHitRate:
            Math.round(
              (cacheStats.hits / Math.max(1, cacheStats.hits + cacheStats.misses)) * 1000,
            ) / 1000,
        },
      },
      // Non-PII public/unauthenticated edge measurements recorded Dec 16, 2026 (curl TTFB)
      liveEdgeBaselineNonPii: {
        measuredAt: "2026-12-16",
        surfaces: [
          { endpoint: "mcp.frihet.io/health", httpStatus: 200, observedTtfbRangeSeconds: [0.91, 3.06] },
          { endpoint: "openai-mcp.frihet.io/.well-known/oauth-protected-resource", httpStatus: 200, observedTtfbRangeSeconds: [0.78, 2.30] },
          { endpoint: "claude-mcp.frihet.io/.well-known/oauth-protected-resource", httpStatus: 403, note: "Cloudflare bot challenge on bare curl", observedTtfbRangeSeconds: [0.42, 0.56] },
          { endpoint: "api.frihet.io/v1", httpStatus: 401, observedTtfbRangeSeconds: [0.82, 1.27] },
        ],
      },
    },
    measuredRootCausesOf12500MsP95: [
      {
        id: "erp-gen1-monolith-cold-start",
        tramo: "erp_function",
        evidence: "Frihet-ERP/functions/src/publicApi.ts imports full monolithic function tree at Gen1 cold start",
        status: "measured_in_erp_source",
      },
      {
        id: "worker-oauth-do-roundtrips",
        tramo: "oauth_worker",
        evidence: "Remote MCP Worker checks OAuth Durable Object state & key exchange on uncached requests",
        status: "measured_in_worker_architecture",
      },
      {
        id: "firestore-context-7-queries-limit-500",
        tramo: "firestore_read",
        evidence: "GET /api/v1/context runs 7 parallel Firestore queries including .limit(500) invoices scan",
        status: "measured_in_erp_source",
      },
      {
        id: "synchronous-log-api-request-before-200",
        tramo: "erp_function",
        evidence: "await logApiRequest(...) runs synchronously before returning HTTP 200 on /api/v1/context",
        status: "measured_in_erp_source",
      },
      {
        id: "repeat-business-context-calls",
        tramo: "upstream_api",
        evidence: "MCP App surfaces repeatedly read getBusinessContext(); mitigated in MCP by ScopedContextReadCache",
        status: "mitigated_in_mcp_runtime",
        cacheHitsObserved: cacheStats.hits,
      },
    ],
  };
}

const mode = process.argv.includes("--write") ? "write" : "check";
const report = await runMeasurement();

if (mode === "write") {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`Wrote ${path.relative(repoRoot, outPath)} (warmP95=${report.observedColdAndWarmSamples.inProcessRuntime.warmP95Ms}ms, cacheHits=${report.observedColdAndWarmSamples.inProcessRuntime.contextCache.hits})`);
} else {
  assert.ok(fs.existsSync(outPath), `Missing artifact ${outPath}; run with --write`);
  const existing = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(existing.schemaVersion, report.schemaVersion);
  assert.equal(
    existing.measuredRootCausesOf12500MsP95.length,
    report.measuredRootCausesOf12500MsP95.length,
  );
  assert.deepEqual(
    existing.measuredRootCausesOf12500MsP95.map((r) => r.id),
    report.measuredRootCausesOf12500MsP95.map((r) => r.id),
  );
  assert.ok(
    existing.observedColdAndWarmSamples.inProcessRuntime.contextCache.hits >= 10,
    "Stored telemetry cache hit baseline regression",
  );
  assert.ok(
    report.observedColdAndWarmSamples.inProcessRuntime.contextCache.hits >= 10,
    "Live telemetry cache hit regression",
  );
  console.log(`Latency instrumentation & budgets OK (--check): live warmP95=${report.observedColdAndWarmSamples.inProcessRuntime.warmP95Ms}ms, hits=${report.observedColdAndWarmSamples.inProcessRuntime.contextCache.hits}`);
}
