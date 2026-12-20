/**
 * Wave 1 Integration Tests:
 * 1. Real runtime pipeline stage telemetry + ScopedContextReadCache across MCP tools and Apps
 * 2. Integrated Event -> Proposal -> A2A Delegation -> MCP Execution -> MPP Shadow Receipt -> Calm Resolution slice
 * 3. Permanent transversal Estudio Norte <-> Cafetería Lumen F-2026-0153 9-surface continuity journey
 * 4. End-to-end latency conformance check (`--check`) & P3 `cards[2].note` semantic guard
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import type { IFrihetClient } from "../client-interface.js";
import { DemoFrihetClient } from "../demo-client.js";
import { runEstudioNorteLumenTransversalJourney } from "../journeys/estudio-norte-lumen-f0153.js";
import { buildInvoiceReview } from "../mcp-apps/invoice-review.js";
import {
  getCachedBusinessContext,
  getClientContextCacheStats,
  invalidateCachedBusinessContext,
} from "../mcp-apps/cached-context.js";
import { getRuntimeStageTelemetry, resetRuntimeStageTelemetry } from "../metrics.js";
import { runIntegratedEventToA2AToMppVerticalSlice } from "../qa-sandbox-runtime.js";

describe("Wave 1 Runtime Integration, Lumen 9-Surface Continuity & Performance", () => {
  test("ScopedContextReadCache deduplicates DemoFrihetClient getBusinessContext reads within TTL", async () => {
    const client = new DemoFrihetClient();
    invalidateCachedBusinessContext(client);
    const a = await getCachedBusinessContext(client);
    const b = await getCachedBusinessContext(client);
    const cacheStats = getClientContextCacheStats(client);
    assert.deepEqual(a, b);
    assert.ok((cacheStats?.misses ?? 0) >= 1);
    assert.ok((cacheStats?.hits ?? 0) >= 1);
  });

  test("integrated vertical slice composes Events + A2A + MCP + MPP shadow + resources with zero real money", async () => {
    resetRuntimeStageTelemetry();
    const outcome = await runIntegratedEventToA2AToMppVerticalSlice();
    assert.equal(outcome.dormantBlockedByDefault, true);
    assert.equal(outcome.eventDeliveredCount, 1);
    assert.equal(outcome.duplicateSuppressed, true);
    assert.equal(outcome.playbookTool, "get_quote");
    assert.equal(outcome.a2aUnconfirmedState, "input-required");
    assert.equal(outcome.a2aConfirmedState, "completed");
    assert.deepEqual(outcome.mcpToolsExecuted, ["review_today", "review_invoices"]);
    assert.equal(outcome.mppShadowChallengeStatus, 402);
    assert.equal(outcome.mppBudgetStatus, "approved_shadow");
    assert.equal(outcome.receiptOnlyIsFiscalInvoice, false);
    assert.equal(outcome.matchedInvoiceIsFiscalInvoice, true);
    assert.equal(outcome.workforceRollup.totalRecords, 2);
    assert.equal(outcome.calmResolutionVerified, true);
    assert.equal(outcome.readResourcesCount, 4);
    assert.equal(outcome.realMoneyMoved, false);
    assert.equal(outcome.liveProductionPromoted, false);
    assert.ok(outcome.stageTelemetry.stages.upstream_api.count >= 2);
    assert.ok(outcome.stageTelemetry.stages.mcp_wire_serialize.count >= 2);
    assert.ok(outcome.stageTelemetry.stages.domain_fiscal_transform.count >= 1);
  });

  test("Estudio Norte <-> Cafetería Lumen F-2026-0153 preserves 2.238,50 / 1.000,00 / 1.238,50 across 9 surfaces + CAS 409 + 401", async () => {
    const res = await runEstudioNorteLumenTransversalJourney();
    assert.equal(res.syntheticOnly, true);
    assert.equal(res.surfacesCovered.length, 9);
    assert.equal(res.totalFormatted, "2.238,50\u00a0€");
    assert.equal(res.payment1Formatted, "1.000,00\u00a0€");
    assert.equal(res.remainingAfter1Formatted, "1.238,50\u00a0€");
    assert.equal(res.finalRemainingFormatted, "0,00\u00a0€");
    assert.equal(res.duplicateInvoicesCount, 0);
    assert.equal(res.duplicateEmailRetriedSafely, true);
    assert.equal(res.cas409ConflictCaughtAndRecovered, true);
    assert.equal(res.auth401RefreshedAndResumed, true);
    assert.equal(res.partialRatioAfter1000, 0.447);
    assert.equal(res.unknownPartialFailedClosed, true);
    assert.equal(res.pdfHistoryImmutable, true);
    assert.equal(res.deduplicatedEventsCount, 2);
  });

  test("invoice-review P3 cards[2].note suppresses authoritySource when semantics !== canonical_server_balance", async () => {
    const client = {
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      getInvoice: async () => ({
        id: "inv_p3",
        documentNumber: "F-P3",
        clientName: "Cliente",
        status: "partial",
        total: 1000,
        paidAmount: 250,
        currency: "EUR",
      }),
      getInvoicePaymentLink: async () => ({
        invoiceId: "inv_p3",
        invoiceNumber: "F-P3",
        status: "partial",
        currency: "EUR",
        totalAmount: 1000,
        amountPaid: 250,
        amountDue: 750,
        payable: true,
        unavailableReason: null,
        paymentState: "ready",
        authoritySource: "payment_authority_v1",
        authorityState: "unverified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-16T09:00:00.000Z",
        paymentUrl: null,
      }),
    } as unknown as IFrihetClient;
    const model = await buildInvoiceReview(client, { invoiceId: "inv_p3", locale: "es" });
    assert.equal(model.data.detail?.unpaidBalance.kind, "value");
    if (model.data.detail?.unpaidBalance.kind === "value") {
      assert.equal(model.data.detail.unpaidBalance.semantics, "partial_remaining_balance");
    }
    assert.notEqual(model.data.cards[2]?.note, "payment_authority_v1");
    assert.equal(model.data.cards[2]?.note, "Descuenta cobros parciales acreditados");
  });

  test("end-to-end-latency-2027.json matches live instrumentation (--check)", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts/measure-end-to-end-latency.mjs"), "--check"],
      { cwd: repoRoot, encoding: "utf8" },
    );
  });
});
