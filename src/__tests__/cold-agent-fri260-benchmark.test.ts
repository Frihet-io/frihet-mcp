/**
 * FRI-260 Comparable Cold-Agent (24 Tasks) & 8 Golden Journeys Benchmark Gate.
 *
 * Verifies deterministic parity of `docs/conformance/cold-agent-and-journeys-2027.json`
 * and `docs/conformance/mcp-apps-benchmark.json`, keeping FRI-260 cold-agent KPIs,
 * 163/52/29 tool schema footprint reductions, 5 MCP App HTML size budgets (<50 KB),
 * and J1-J8 end-to-end execution SLA guarantees permanently enforced.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  DEMO_SAFE_READ_TOOLS,
  FRIHET_READ_FIRST_SCOPES,
} from "../platform-106/progressive-oauth-and-demo.js";
import { StatefulErpWorkerQaHarness } from "../qa-harness/stateful-erp-worker-qa.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
} from "../server-composition.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";

interface ColdAgentBenchmarkReport {
  benchmarkVersion: string;
  fri260ColdAgent24: {
    baselineReference: {
      issue: string;
      withoutDocsCompleted: number;
      totalTasks: number;
      withDocsTargetCompleted: number;
      scoreOutOf10Target: number;
    };
    totalTasks: number;
    completedWithoutHelp: number;
    firstCallAccurate: number;
    firstCallAccuracyPct: number;
    scoreOutOf10: number;
    contradictionsCount: number;
    contradictions: string[];
    discovery: {
      totalTasks: number;
      top1Accurate: number;
      top1AccuracyPct: number;
      top3Resolved: number;
      contradictionsCount: number;
      contradictions: string[];
    };
    profileAvailability: {
      totalTasks: number;
      full168Count: number;
      claudeCount: number;
      openaiV8Count: number;
      openaiV7LiveCount: number;
      demo106ReadOnlyCount: number;
      openaiV8OutOfScopeTasks: Array<{ taskId: string; resolvedTool: string; reason: string }>;
    };
    simulatedExecution: {
      tasksExecuted: number;
      tasksVerified: number;
      allVerified: boolean;
      executionPayloadBytes: number;
      executionTokens: number;
      recoveryCases: Array<{ id: string; passed: boolean }>;
      contextCacheEfficiency: { hits: number; misses: number; hitRatePct: number };
    };
    externalOutOfProcessStdioEval: {
      spawnCommand: string;
      envFlags: string[];
      transport: string;
      toolCountObserved: number;
      stepsRequested: number;
      stepsSucceeded: number;
      passed: boolean;
      payloadBytesTotal: number;
    };
    costAndContext: {
      discoveryBytesTotal: number;
      discoveryTokens: number;
      executionBytesTotal: number;
      executionTokens: number;
      estimatedCombinedCostUsd: number;
    };
    tasks: Array<{
      id: string;
      top1Hit: boolean;
      top3Hit: boolean;
      readOnlyRespected: boolean;
      schemaOk: boolean;
      passed: boolean;
    }>;
  };
  toolSchemaFootprint: {
    fullCatalog: { toolCount: number; schemaBytes: number; estimatedTokens: number };
    openaiV8: { toolCount: number; schemaBytes: number; estimatedTokens: number; reductionVsFullPct: number };
    demo106ReadOnly: {
      declaredAllowlistCount: number;
      matchedToolCount: number;
      schemaBytes: number;
      estimatedTokens: number;
      reductionVsFullPct: number;
    };
    groupedDiscovery: { toolCount: number; schemaBytes: number; estimatedTokens: number; reductionVsFullPct: number };
  };
  goldenJourneysSummary: {
    totalJourneys: number;
    passedJourneys: number;
    allPassed: boolean;
    totalDuplicatesCreated: number;
    maxStepPayloadBytesObserved: number;
    maxStepPayloadCapBytes: number;
    totalEstimatedTokens: number;
    totalEstimatedCostUsd: number;
  };
  goldenJourneys: Array<{
    id: string;
    name: string;
    hostProfile: string;
    stepCount: number;
    passed: boolean;
    duplicatesCreated: number;
    humanInterventions: number;
    totalPayloadBytes: number;
    maxStepBytes: number;
    estimatedTokens: number;
    estimatedCostUsd: number;
    p50Ms: number;
    p95Ms: number;
  }>;
}

interface McpAppsBenchmarkReport {
  resources: Record<
    string,
    { bytes: number; sha256: string; widgetOriginCompatible: boolean; issues: string[] }
  >;
  demoSimulation: Record<string, { uiColdInMemoryMs: number; warmP50Ms: number; warmP95Ms: number }>;
  domBridgeCheck: {
    initializedSent: boolean;
    darkTheme: string;
    lightTheme: string;
    detailCallSent: boolean;
    updateModelContextSent: boolean;
    hasContainer375Rule: boolean;
    hasLightDarkMeta: boolean;
  };
}

describe("FRI-260 Comparable Cold-Agent & 8 Golden Journeys Benchmark", () => {
  test("checked-in FRI-260 benchmark meets >=22/24 score, 0 contradictions, and 8/8 zero-duplicate journeys", () => {
    const reportPath = new URL("../../docs/conformance/cold-agent-and-journeys-2027.json", import.meta.url);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as ColdAgentBenchmarkReport;

    assert.equal(report.fri260ColdAgent24.baselineReference.issue, "FRI-260");
    assert.equal(report.fri260ColdAgent24.baselineReference.withoutDocsCompleted, 1);
    assert.equal(report.fri260ColdAgent24.totalTasks, 24);
    assert.ok(
      report.fri260ColdAgent24.completedWithoutHelp >= 22,
      `Expected >=22/24 completedWithoutHelp, got ${report.fri260ColdAgent24.completedWithoutHelp}`,
    );
    assert.ok(report.fri260ColdAgent24.scoreOutOf10 >= 9.0);
    assert.equal(report.fri260ColdAgent24.contradictionsCount, 0);
    assert.deepEqual(report.fri260ColdAgent24.contradictions, []);
    assert.equal(report.fri260ColdAgent24.tasks.length, 24);
    assert.ok(report.fri260ColdAgent24.tasks.filter((t) => t.passed).length >= 22);

    assert.equal(report.fri260ColdAgent24.discovery.top3Resolved, 24);
    assert.equal(report.fri260ColdAgent24.discovery.contradictionsCount, 0);
    assert.equal(report.fri260ColdAgent24.profileAvailability.full168Count, 24);
    assert.equal(report.fri260ColdAgent24.profileAvailability.openaiV8Count, 14);
    assert.equal(report.fri260ColdAgent24.profileAvailability.openaiV8OutOfScopeTasks.length, 10);
    assert.equal(report.fri260ColdAgent24.simulatedExecution.tasksExecuted, 24);
    assert.equal(report.fri260ColdAgent24.simulatedExecution.tasksVerified, 24);
    assert.equal(report.fri260ColdAgent24.simulatedExecution.allVerified, true);
    assert.equal(report.fri260ColdAgent24.simulatedExecution.recoveryCases.length, 3);
    assert.equal(report.fri260ColdAgent24.simulatedExecution.recoveryCases.every((c) => c.passed), true);
    assert.ok(report.fri260ColdAgent24.simulatedExecution.contextCacheEfficiency.hits >= 1);
    assert.equal(report.fri260ColdAgent24.externalOutOfProcessStdioEval.transport, "stdio");
    assert.equal(report.fri260ColdAgent24.externalOutOfProcessStdioEval.passed, true);
    assert.equal(report.fri260ColdAgent24.externalOutOfProcessStdioEval.stepsSucceeded, 5);
    assert.ok(report.fri260ColdAgent24.costAndContext.estimatedCombinedCostUsd > 0);

    assert.equal(report.toolSchemaFootprint.openaiV8.toolCount, 52);
    assert.equal(report.toolSchemaFootprint.demo106ReadOnly.declaredAllowlistCount, 29);
    assert.equal(report.toolSchemaFootprint.demo106ReadOnly.matchedToolCount, 29);
    assert.equal(DEMO_SAFE_READ_TOOLS.size, 29);
    assert.ok(
      report.toolSchemaFootprint.openaiV8.schemaBytes <
        report.toolSchemaFootprint.fullCatalog.schemaBytes,
      "OpenAI v8 52-tool schema must stay smaller than full catalog",
    );
    assert.ok(
      report.toolSchemaFootprint.demo106ReadOnly.schemaBytes <
        report.toolSchemaFootprint.openaiV8.schemaBytes,
      "Demo 1.0.6 29-tool schema must stay smaller than 52-tool v8 surface",
    );

    assert.equal(report.goldenJourneysSummary.totalJourneys, 8);
    assert.equal(report.goldenJourneysSummary.passedJourneys, 8);
    assert.equal(report.goldenJourneysSummary.allPassed, true);
    assert.equal(report.goldenJourneysSummary.totalDuplicatesCreated, 0);
    assert.ok(report.goldenJourneysSummary.maxStepPayloadBytesObserved <= 30_000);
    assert.ok(report.goldenJourneysSummary.totalEstimatedCostUsd > 0);
    assert.equal(report.goldenJourneys.length, 8);

    const ids = report.goldenJourneys.map((j) => j.id);
    assert.deepEqual(ids, ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"]);
    for (const j of report.goldenJourneys) {
      assert.equal(j.passed, true);
      assert.equal(j.duplicatesCreated, 0);
      assert.ok(j.maxStepBytes <= 30_000);
      assert.ok(j.p50Ms >= 0 && j.p95Ms >= j.p50Ms);
    }
  });

  test("live MCP tool counts across full, v8 (52), and demo read-only (29) match benchmark footprint", async () => {
    const noApi = new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
            return undefined;
          }
          return () => {
            throw new Error(`No network call allowed in schema footprint test (${prop})`);
          };
        },
      },
    ) as IFrihetClient;

    const fullServer = new McpServer({ name: "bench-check-full", version: "3.0.1" });
    registerMcpSurface(fullServer, noApi, remoteMcpSurfaceComposition(false, false, false));
    const fullClient = new Client({ name: "bench-check-full", version: "1.0.0" }, { capabilities: {} });
    const [ft1, ft2] = InMemoryTransport.createLinkedPair();
    await Promise.all([fullServer.connect(ft2), fullClient.connect(ft1)]);
    const fullList = await fullClient.listTools();
    await Promise.allSettled([fullClient.close(), fullServer.close()]);

    const v8Server = new McpServer({ name: "bench-check-v8", version: "1.0.5" });
    registerMcpSurface(
      v8Server,
      noApi,
      localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
    );
    const v8Client = new Client({ name: "bench-check-v8", version: "1.0.5" }, { capabilities: {} });
    const [vt1, vt2] = InMemoryTransport.createLinkedPair();
    await Promise.all([v8Server.connect(vt2), v8Client.connect(vt1)]);
    const v8List = await v8Client.listTools();
    await Promise.allSettled([v8Client.close(), v8Server.close()]);

    const reportPath = new URL("../../docs/conformance/cold-agent-and-journeys-2027.json", import.meta.url);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as ColdAgentBenchmarkReport;

    assert.equal(fullList.tools.length, report.toolSchemaFootprint.fullCatalog.toolCount);
    assert.equal(v8List.tools.length, 52);
    assert.equal(v8List.tools.length, report.toolSchemaFootprint.openaiV8.toolCount);

    const unionByName = new Map([...fullList.tools, ...v8List.tools].map((t) => [t.name, t]));
    const demoMatched = [...unionByName.values()].filter((t) => DEMO_SAFE_READ_TOOLS.has(t.name));
    assert.equal(demoMatched.length, 29);
    assert.equal(demoMatched.length, report.toolSchemaFootprint.demo106ReadOnly.matchedToolCount);

    // Quick sanity verification that StatefulErpWorkerQaHarness runs cleanly on FRIHET_READ_FIRST_SCOPES
    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: "chatgpt",
      initialScopes: FRIHET_READ_FIRST_SCOPES,
    });
    try {
      const todayRes = await harness.callTool("review_today", { locale: "es" });
      assert.notEqual(todayRes.isError, true);
    } finally {
      await harness.close();
    }
  });

  test("5-surface mcp-apps-benchmark.json keeps all surfaces <50 KB and passes DOM bridge check", () => {
    const appsPath = new URL("../../docs/conformance/mcp-apps-benchmark.json", import.meta.url);
    const apps = JSON.parse(readFileSync(appsPath, "utf8")) as McpAppsBenchmarkReport;

    const expectedUris = [
      "ui://frihet/today-summary.html",
      "ui://frihet/monthly-billing-review.html",
      "ui://frihet/invoice-review.html",
      "ui://frihet/reconciliation-review.html",
      "ui://frihet/expense-review.html",
    ];
    for (const uri of expectedUris) {
      const entry = apps.resources[uri];
      assert.ok(entry, `Missing benchmark resource entry for ${uri}`);
      assert.ok(entry.bytes < 50_000, `${uri} exceeded 50 KB (${entry.bytes} bytes)`);
      assert.equal(entry.widgetOriginCompatible, true);
      assert.deepEqual(entry.issues, []);
    }

    for (const tool of [
      "review_today",
      "review_monthly_billing",
      "review_invoices",
      "review_reconciliation",
      "review_expenses",
    ]) {
      assert.ok(apps.demoSimulation[tool], `Missing demoSimulation entry for ${tool}`);
      assert.ok(apps.demoSimulation[tool].warmP95Ms < 250);
    }

    assert.equal(apps.domBridgeCheck.initializedSent, true);
    assert.equal(apps.domBridgeCheck.darkTheme, "dark");
    assert.equal(apps.domBridgeCheck.lightTheme, "light");
    assert.equal(apps.domBridgeCheck.detailCallSent, true);
    assert.equal(apps.domBridgeCheck.updateModelContextSent, true);
    assert.equal(apps.domBridgeCheck.hasContainer375Rule, true);
    assert.equal(apps.domBridgeCheck.hasLightDarkMeta, true);
  });
});
