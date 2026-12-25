/**
 * Live QA, host acceptance and multi-process verification suite:
 *   1. Lumen Live QA multi-boundary continuity (`verify-lumen-live-qa-integration.mjs --check`):
 *      7 executable boundaries (real %PDF-1.4 binary byte hash, HTTP REST server, @frihet/sdk,
 *      RFC 5322 MIME mailbox, Portal HTML DOM, stdio dist/index.js MCP client, SSE Pulse events)
 *   2. Isolated OpenAI v8 17-locale host acceptance (`verify-v8-host-acceptance.mjs --check`):
 *      68 app x locale renders, <= 47.5 KB HTML, WCAG AA contrast, zero writes on render,
 *      OAuth 401 reconnect, Claude 129 + #333 confirm interlocks, and Codex text fallback
 *   3. Cross-process Agentic Platform (`verify-cross-process-agentic-platform.mjs --check`):
 *      4 distinct OS child PIDs executing Pulse SSE -> A2A dormant-contained delegation ->
 *      Approval -> MCP stdio -> MPP HTTP 402 Shadow receipt -> Receipt != factura accounting rollup
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("Lumen Live QA, Isolated v8 Host Acceptance & 4-Process Agentic Platform", () => {
  test("Lumen F-2026-0153 passes all 7 live QA boundaries and byte-hash immutability (--check)", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/verify-lumen-live-qa-integration.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 45_000 },
    );
    assert.match(out, /GREEN|PASS/iu);

    const doc = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "docs/conformance/lumen-live-qa-2027.json"), "utf8"),
    );
    assert.equal(doc.boundariesExecuted, 7);
    assert.equal(doc.momentsVerified.length, 6);
    assert.match(doc.boundary1_pdfBinary.pdfBytesSha256, /^[a-f0-9]{64}$/u);
    assert.equal(doc.boundary1_pdfBinary.immutableAcrossIssuedPartialPaid, true);
    assert.equal(doc.boundary4_qaMimeMailbox.duplicateInvoicesCount, 0);
    assert.equal(doc.boundary7_ssePulseEvents.duplicateEventsCount, 0);
  });

  test("Isolated v8 candidate renders all 4 MCP Apps across 17 locales with zero render writes and passes --check", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/verify-v8-host-acceptance.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 45_000 },
    );
    assert.match(out, /GREEN|PASS/iu);

    const doc = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "docs/conformance/v8-host-acceptance-2027.json"), "utf8"),
    );
    const v8 = doc.profiles.openaiV8Candidate;
    assert.equal(v8.toolCount, 52);
    assert.deepEqual(v8.mcpAppTools, [
      "review_expenses",
      "review_invoices",
      "review_monthly_billing",
      "review_today",
    ]);
    assert.equal(v8.supportedLocalesCount, 17);
    assert.equal(v8.totalMatrixRenders, 68);
    assert.equal(v8.writesDuringRender, 0);
    assert.equal(v8.lookNextPromoted, false);
    assert.equal(v8.reconciliationExcluded, true);
  });

  test("Cross-process 4-PID Events -> A2A -> Approval -> MCP -> MPP 402 Shadow platform passes --check", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/verify-cross-process-agentic-platform.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 45_000 },
    );
    assert.match(out, /PASS cross-process-agentic-platform-2027/u);

    const doc = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "docs/conformance/cross-process-agentic-platform-2027.json"), "utf8"),
    );
    assert.equal(doc.schemaVersion, "2027-cross-process-agentic-platform-v1");
    assert.equal(doc.executionTopology.distinctChildOsPidsVerified, 4);
    assert.equal(doc.pulseAndA2aContainmentProof.a2aPublicLive, false);
    assert.equal(doc.pulseAndA2aContainmentProof.deliveredEvents, 1);
    assert.equal(doc.pulseAndA2aContainmentProof.duplicateEventsSuppressed, 1);
    assert.equal(doc.mppShadow402GatewayProof.executionMode, "shadow_only");
    assert.equal(doc.mppShadow402GatewayProof.realMoneyMoved, 0);
    assert.equal(doc.mcpStdioAndErpAccountingProof.receiptOnlyRecord.isFiscalInvoice, false);
    assert.equal(doc.mcpStdioAndErpAccountingProof.matchedFiscalInvoiceRecord.isFiscalInvoice, true);
    assert.equal(doc.crossProcessReconciliation.zeroDuplicatesVerified, true);
  });
});
