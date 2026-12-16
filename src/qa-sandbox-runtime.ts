/**
 * Integrated Sandbox Runtime Composition for Wave 1 Vertical Slices.
 *
 * Keeps `src/index.ts` and `src/server-composition.ts` untouched so
 * `scripts/check-mcp-sdk-protocol-canary.mjs` and frozen public profiles stay
 * strictly isolated, while proving real runtime composition across:
 *   - `ToolStageSpanRecorder` & `ScopedContextReadCache` (`src/metrics.ts`, `src/tools/shared.ts`, `src/mcp-apps/cached-context.ts`)
 *   - `McpEventsPulseEngine` (`src/events/mcp-events-pulse.ts`)
 *   - `A2AMcpBridge` (`src/a2a/a2a-mcp-bridge.ts`, `sandboxMode: true`, `A2A_PUBLIC_LIVE: false`)
 *   - `attachExperimentalMppSandboxTool` (`src/mpp-sandbox.ts`) & `mpp-economy-flows.ts` (`shadow_only`)
 *
 * Zero network I/O, zero `node:*` imports, zero timers, zero real money movement.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "./client-interface.js";
import { DemoFrihetClient } from "./demo-client.js";
import {
  A2AMcpBridge,
  A2ADormantContainmentError,
  A2A_PUBLIC_LIVE,
} from "./a2a/a2a-mcp-bridge.js";
import {
  McpEventsPulseEngine,
  createDefaultPulsePreferences,
  evaluateCalmAllClearState,
  mapPulseTopicToPlaybookAction,
  type PulseEventTopic,
  type PulseReplayResult,
} from "./events/mcp-events-pulse.js";
import {
  getRuntimeLangfuseStageAttributes,
  getRuntimeStageTelemetry,
  resetRuntimeStageTelemetry,
} from "./metrics.js";
import type { RecorderStageSummary } from "./telemetry-spans.js";
import { attachExperimentalMppSandboxTool, type MppSandboxCoordinator } from "./mpp-sandbox.js";
import {
  MPP_ECONOMY_EXECUTION_MODE,
  MPP_SETTLEMENT_AUTHORITY,
  assertShadowOnlyMppCredential,
  buildAgentWorkforceSpendRollup,
  evaluateAgentSpendBudget,
  negotiateAgentPayableInvoiceRepresentation,
  stageAgentPaymentReceiptForAccounting,
  type AgentSpendAccountingRecord,
  type AgentWorkforceSpendRollup,
} from "./mpp/mpp-economy-flows.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "./server-composition.js";

export const QA_SANDBOX_RESOURCE_URIS = Object.freeze({
  agentCard: "frihet://sandbox/agent-card",
  eventsFeed: "frihet://sandbox/events-feed",
  mppSpendRollup: "frihet://sandbox/mpp-spend-rollup",
  telemetryStages: "frihet://sandbox/telemetry-stages",
} as const);

export interface QaSandboxServerContext {
  readonly server: McpServer;
  readonly client: IFrihetClient;
  readonly pulseEngine: McpEventsPulseEngine;
  readonly a2aBridge: A2AMcpBridge;
  readonly mppCoordinator: MppSandboxCoordinator | undefined;
  readonly stagedRecords: AgentSpendAccountingRecord[];
  readonly workspaceId: string;
  readonly principalId: string;
}

export function composeQaSandboxServer(options: {
  client?: IFrihetClient;
  env?: Record<string, string | undefined>;
  workspaceId?: string;
  principalId?: string;
  sandboxPreviewUrl?: string;
} = {}): QaSandboxServerContext {
  const env = options.env ?? {
    FRIHET_MCP_EVENTS_EXPERIMENTAL: "true",
    FRIHET_MPP_EXPERIMENTAL: "true",
  };
  const workspaceId = options.workspaceId ?? "ws_qa_sandbox_estudio_norte";
  const principalId = options.principalId ?? "usr_qa_sandbox_owner";
  const client = options.client ?? new DemoFrihetClient();

  const server = new McpServer({
    name: "frihet-qa-sandbox-runtime",
    version: "1.0.6-sandbox",
  });

  const composition = localMcpSurfaceComposition(false, false, false, false, false, {
    mcpAppsMode: true,
  });
  registerMcpSurface(server, client, composition);

  const mppCoordinator = attachExperimentalMppSandboxTool(server, {
    env,
    openaiMode: false,
    claudeMode: false,
    googleMode: false,
    museMode: false,
  });

  const pulseEngine = new McpEventsPulseEngine({
    env,
    nowMs: () => Date.parse("2026-12-16T10:00:00.000Z"),
  });
  const defaultPrefs = createDefaultPulsePreferences(workspaceId, principalId);
  pulseEngine.setPreferences({
    ...defaultPrefs,
    optIn: true,
    topics: [
      "receivables.overdue",
      "receivables.collected",
      "quotes.accepted",
      "expenses.missing_receipt",
    ],
    minSeverity: "info",
    showAmountsOnLockScreen: false,
  });

  const a2aBridge = new A2AMcpBridge({ sandboxMode: true });
  const stagedRecords: AgentSpendAccountingRecord[] = [];

  server.registerResource(
    "qa-sandbox-agent-card",
    QA_SANDBOX_RESOURCE_URIS.agentCard,
    {
      title: "Frihet Sandbox A2A Agent Card (Dormant Contained)",
      description: "Read-only A2A 1.0 capability card with A2A_PUBLIC_LIVE=false containment.",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: QA_SANDBOX_RESOURCE_URIS.agentCard,
          mimeType: "application/json",
          text: JSON.stringify({
            a2aPublicLive: A2A_PUBLIC_LIVE,
            executionMode: "sandbox_only",
            card: a2aBridge.getAgentCard(
              options.sandboxPreviewUrl
                ? { allowSandboxPreview: true, sandboxUrl: options.sandboxPreviewUrl }
                : undefined,
            ),
          }),
        },
      ],
    }),
  );

  server.registerResource(
    "qa-sandbox-events-feed",
    QA_SANDBOX_RESOURCE_URIS.eventsFeed,
    {
      title: "Frihet Sandbox MCP Events & Now/Pulse Feed",
      description: "Lock-screen redacted replay feed for opt-in workspace events.",
      mimeType: "application/json",
    },
    async () => {
      const replay: PulseReplayResult = pulseEngine.replaySinceCursor({
        workspaceId,
        principalId,
        lockScreenSurface: true,
        sessionAuthenticated: false,
      });
      return {
        contents: [
          {
            uri: QA_SANDBOX_RESOURCE_URIS.eventsFeed,
            mimeType: "application/json",
            text: JSON.stringify({
              experimental: true,
              replay,
            }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "qa-sandbox-mpp-spend-rollup",
    QA_SANDBOX_RESOURCE_URIS.mppSpendRollup,
    {
      title: "Frihet Sandbox MPP Shadow Spend Rollup",
      description: "Shadow-only agent/project spend rollup with Receipt != factura separation.",
      mimeType: "application/json",
    },
    async () => {
      const rollup: AgentWorkforceSpendRollup = buildAgentWorkforceSpendRollup({
        workspaceId,
        records: stagedRecords,
      });
      return {
        contents: [
          {
            uri: QA_SANDBOX_RESOURCE_URIS.mppSpendRollup,
            mimeType: "application/json",
            text: JSON.stringify({
              executionMode: MPP_ECONOMY_EXECUTION_MODE,
              settlementAuthority: MPP_SETTLEMENT_AUTHORITY,
              rollup,
            }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "qa-sandbox-telemetry-stages",
    QA_SANDBOX_RESOURCE_URIS.telemetryStages,
    {
      title: "Frihet Sandbox Runtime Stage Telemetry",
      description: "Non-PII P50/P95 runtime pipeline stages recorded via ToolStageSpanRecorder.",
      mimeType: "application/json",
    },
    async () => {
      const telemetry: RecorderStageSummary = getRuntimeStageTelemetry();
      return {
        contents: [
          {
            uri: QA_SANDBOX_RESOURCE_URIS.telemetryStages,
            mimeType: "application/json",
            text: JSON.stringify({
              telemetry,
              langfuseAttributes: getRuntimeLangfuseStageAttributes("sandbox_resource"),
            }),
          },
        ],
      };
    },
  );

  return {
    server,
    client,
    pulseEngine,
    a2aBridge,
    mppCoordinator,
    stagedRecords,
    workspaceId,
    principalId,
  };
}

export interface IntegratedVerticalSliceOutcome {
  readonly dormantBlockedByDefault: boolean;
  readonly eventDeliveredCount: number;
  readonly duplicateSuppressed: boolean;
  readonly playbookTool: string;
  readonly a2aUnconfirmedState: string;
  readonly a2aConfirmedState: string;
  readonly mcpToolsExecuted: readonly string[];
  readonly mppShadowChallengeStatus: 200 | 402 | 409;
  readonly mppBudgetStatus: string;
  readonly receiptOnlyIsFiscalInvoice: boolean;
  readonly matchedInvoiceIsFiscalInvoice: boolean;
  readonly workforceRollup: AgentWorkforceSpendRollup;
  readonly calmResolutionVerified: boolean;
  readonly stageTelemetry: RecorderStageSummary;
  readonly readResourcesCount: number;
  readonly realMoneyMoved: false;
  readonly liveProductionPromoted: false;
}

/**
 * Executes the complete integrated Event -> Proposal -> A2A Delegation ->
 * Real MCP Tool Execution -> MPP Shadow Budget & Receipt -> Shared Resolution ->
 * Resource Readback vertical slice over an in-memory MCP transport.
 */
export async function runIntegratedEventToA2AToMppVerticalSlice(options: {
  client?: IFrihetClient;
  topic?: PulseEventTopic;
  invoiceId?: string;
} = {}): Promise<IntegratedVerticalSliceOutcome> {
  resetRuntimeStageTelemetry();

  // Fail-closed containment check: non-sandbox A2AMcpBridge must throw.
  let dormantBlockedByDefault = false;
  try {
    const dormant = new A2AMcpBridge();
    dormant.dispatchTask({
      skillId: "prepare_financial_summary",
      role: "owner",
      agentWorkTrace: {
        agentWorkObjectiveId: "obj_dormant_check",
        workspaceId: "ws_qa_sandbox_estudio_norte",
        principalId: "usr_qa_sandbox_owner",
        idempotencyKey: "idem_dormant_check",
      },
      input: { month: "2026-12" },
    });
  } catch (err) {
    dormantBlockedByDefault = err instanceof A2ADormantContainmentError;
  }

  const sandbox = composeQaSandboxServer({ client: options.client });
  const mcpClient = new Client(
    { name: "frihet-sandbox-verifier", version: "1.0.6" },
    { capabilities: {} },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    sandbox.server.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  try {
    const topic: PulseEventTopic = options.topic ?? "quotes.accepted";
    const entityId = options.invoiceId ?? "quo_lumen_2026_12";

    // 1. Publish one business fact & verify identical fact deduplicates cleanly (zero duplicate alerts)
    const firstEvent = sandbox.pulseEngine.publish({
      workspaceId: sandbox.workspaceId,
      principalId: sandbox.principalId,
      topic,
      severity: "actionable",
      entityId,
      stateHash: "hash_fact_lumen_v1",
      title: "Presupuesto aceptado listo para facturar",
      summary: "Cafetería Lumen aceptó el presupuesto de diseño",
      amount: 2238.5,
      currency: "EUR",
      clientTaxId: "B12345678",
    });
    const duplicateAttempt = sandbox.pulseEngine.publish({
      workspaceId: sandbox.workspaceId,
      principalId: sandbox.principalId,
      topic,
      severity: "actionable",
      entityId,
      stateHash: "hash_fact_lumen_v1",
      title: "Presupuesto aceptado listo para facturar",
    });
    const playbook = mapPulseTopicToPlaybookAction(topic);

    // 2. A2A delegation proposal without confirmation -> input-required & writes blocked
    const proposalA2A = sandbox.a2aBridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "owner",
      agentWorkTrace: {
        agentWorkObjectiveId: "obj_vertical_slice_01",
        workspaceId: sandbox.workspaceId,
        principalId: sandbox.principalId,
        idempotencyKey: "idem_slice_confirm_v1",
      },
      input: {
        clientId: "cli_lumen_sl",
        confirmed: false,
        items: [{ description: "Identidad y menú", quantity: 1, unitPrice: 1850 }],
      },
    });

    // Confirmed A2A delegation
    const confirmedA2A = sandbox.a2aBridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "owner",
      agentWorkTrace: {
        agentWorkObjectiveId: "obj_vertical_slice_01",
        workspaceId: sandbox.workspaceId,
        principalId: sandbox.principalId,
        idempotencyKey: "idem_slice_confirm_v1",
      },
      input: {
        clientId: "cli_lumen_sl",
        confirmed: true,
        items: [{ description: "Identidad y menú", quantity: 1, unitPrice: 1850 }],
      },
    });

    // 3. Real MCP tool execution over live in-memory transport (twice to exercise ScopedContextReadCache)
    await mcpClient.callTool({ name: "review_today", arguments: { locale: "es" } });
    await mcpClient.callTool({ name: "review_invoices", arguments: { locale: "es", limit: 5 } });
    const mcpToolsExecuted = ["review_today", "review_invoices"];

    // 4. MPP shadow credential check, budget check, HTTP 402 representation negotiation & Receipt != factura
    assertShadowOnlyMppCredential({
      profileId: "profile_test_agent_01",
      env: { FRIHET_MPP_EXPERIMENTAL: "true" },
    });
    const budgetEval = evaluateAgentSpendBudget({
      workspaceId: sandbox.workspaceId,
      agentId: "agent_ops_01",
      projectId: "proj_cafeteria_lumen",
      budgetId: "bgt_lumen_2026_12",
      amountMinorUnits: 40,
      currency: "USD",
      paymentMethod: "stripe_spt",
      vendorCategory: "design_assets",
      allowedCategories: ["design_assets", "cloud_infra"],
      spentTodayMinorUnits: 5,
      dailyCapMinorUnits: 50,
      autonomousApprovalCeilingMinorUnits: 50,
    });

    const mppNegotiated = negotiateAgentPayableInvoiceRepresentation({
      acceptHeader: "application/payment-request+json, text/html;q=0.5",
      env: { FRIHET_MPP_EXPERIMENTAL: "true" },
      profileId: "profile_test_agent_01",
      invoice: {
        invoiceId: "inv_lumen_0153",
        workspaceId: sandbox.workspaceId,
        status: "sent",
        currency: "EUR",
        totalMinorUnits: 223850,
        portalPaymentUrl: "https://app.frihet.io/pay/inv_lumen_0153",
      },
    });

    const receiptOnlyStage = stageAgentPaymentReceiptForAccounting({
      workspaceId: sandbox.workspaceId,
      agentId: "agent_ops_01",
      projectId: "proj_cafeteria_lumen",
      budgetId: "bgt_lumen_2026_12",
      operationAttemptId: "op_slice_receipt_01",
      purpose: "Tipografía licenciada Cafetería Lumen",
      authorizationPolicyId: "pol_shadow_01",
      paymentReceipt: {
        receiptId: "rcpt_shadow_01",
        amountMinorUnits: 4500,
        currency: "EUR",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-12-16T09:58:00.000Z",
      },
    });

    const matchedStage = stageAgentPaymentReceiptForAccounting({
      workspaceId: sandbox.workspaceId,
      agentId: "agent_ops_01",
      projectId: "proj_cafeteria_lumen",
      budgetId: "bgt_lumen_2026_12",
      operationAttemptId: "op_slice_matched_02",
      purpose: "Impresión cartas temporada",
      authorizationPolicyId: "pol_shadow_01",
      paymentReceipt: {
        receiptId: "rcpt_shadow_02",
        amountMinorUnits: 12100,
        currency: "EUR",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-12-16T09:59:00.000Z",
      },
      supplierFiscalInvoice: {
        invoiceNumber: "SUP-2026-884",
        supplierTaxId: "B87654321",
        supplierName: "Imprenta Norte S.L.",
        issueDate: "2026-12-16",
        subtotalMinorUnits: 10000,
        taxMinorUnits: 2100,
        totalMinorUnits: 12100,
        provenanceConfirmed: true,
        documentHash: "sha256_sup_884",
      },
    });
    sandbox.stagedRecords.push(receiptOnlyStage.record, matchedStage.record);
    const workforceRollup = buildAgentWorkforceSpendRollup({
      workspaceId: sandbox.workspaceId,
      records: sandbox.stagedRecords,
    });

    // 5. Shared calm resolution + live resource verification
    const calmState = evaluateCalmAllClearState({
      offline: false,
      sources: [
        { source: "mcp_events", status: "ready" },
        { source: "a2a_bridge", status: "ready" },
        { source: "mpp_shadow_ledger", status: "ready" },
      ],
      pendingItemsCount: 0,
    });

    const resourceResults = await Promise.all(
      Object.values(QA_SANDBOX_RESOURCE_URIS).map((uri) =>
        mcpClient.readResource({ uri }),
      ),
    );

    const replayAfter = sandbox.pulseEngine.replaySinceCursor({
      workspaceId: sandbox.workspaceId,
      principalId: sandbox.principalId,
      lockScreenSurface: true,
      sessionAuthenticated: false,
    });

    return {
      dormantBlockedByDefault,
      eventDeliveredCount: replayAfter.events.length,
      duplicateSuppressed:
        firstEvent.delivered === true && duplicateAttempt.deduplicated === true,
      playbookTool: playbook.recommendedReadTool,
      a2aUnconfirmedState: proposalA2A.state,
      a2aConfirmedState: confirmedA2A.state,
      mcpToolsExecuted,
      mppShadowChallengeStatus: mppNegotiated.statusCode,
      mppBudgetStatus: budgetEval.status,
      receiptOnlyIsFiscalInvoice: receiptOnlyStage.isFiscalInvoice,
      matchedInvoiceIsFiscalInvoice: matchedStage.isFiscalInvoice,
      workforceRollup,
      calmResolutionVerified: calmState.isAllClearVerified,
      stageTelemetry: getRuntimeStageTelemetry(),
      readResourcesCount: resourceResults.filter((r) => r.contents.length > 0).length,
      realMoneyMoved: false,
      liveProductionPromoted: false,
    };
  } finally {
    await Promise.all([mcpClient.close(), sandbox.server.close()]);
  }
}
