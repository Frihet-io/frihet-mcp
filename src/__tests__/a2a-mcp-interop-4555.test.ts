/**
 * Verification tests for A2A 1.0 <-> MCP & Agent Work Bridge (Frihet-ERP #4555).
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  A2A_AGENT_CARD_PATH,
  A2A_CANONICAL_SKILLS,
  A2A_LIMITS,
  A2A_PROTOCOL_VERSION,
  A2A_PUBLIC_LIVE,
  A2ABridgeValidationError,
  A2ADormantContainmentError,
  A2AMcpBridge,
  assertValidA2ACallbackUrl,
  buildDormantAgentCard,
  resolveA2AGrantedScopes,
  validateA2ACallbackUrl,
  type AgentWorkTrace,
} from "../a2a/a2a-mcp-bridge.js";

const VALID_TRACE: AgentWorkTrace = {
  agentWorkObjectiveId: "obj_2026_12_15_alpha",
  workspaceId: "ws_frihet_demo",
  principalId: "user_accountant_01",
  idempotencyKey: "idem_a2a_4555_001",
};

describe("A2A 1.0 <-> MCP & Agent Work Bridge (#4555)", () => {
  test("1. dormant fail-closed Agent Card and runtime containment", () => {
    assert.equal(A2A_PROTOCOL_VERSION, "1.0");
    assert.equal(A2A_PUBLIC_LIVE, false);
    assert.equal(A2A_AGENT_CARD_PATH, "/.well-known/agent-card.json");
    assert.deepEqual(A2A_CANONICAL_SKILLS, [
      "prepare_financial_summary",
      "create_invoice_draft",
      "reconcile_bank_transactions_assisted",
    ]);

    const defaultCard = buildDormantAgentCard();
    assert.equal(defaultCard.protocolVersion, "1.0");
    assert.equal(defaultCard.name, "Frihet");
    assert.equal(defaultCard.dormant, true);
    assert.equal(defaultCard.publicLive, false);
    assert.deepEqual(defaultCard.capabilities, {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    });
    assert.deepEqual(defaultCard.supportedInterfaces, []);
    assert.deepEqual(
      defaultCard.skills.map((s) => s.id),
      [
        "prepare_financial_summary",
        "create_invoice_draft",
        "reconcile_bank_transactions_assisted",
      ],
    );

    // Even when a valid URL is passed, without allowSandboxPreview=true interfaces stay empty
    const noPreviewCard = buildDormantAgentCard({
      allowSandboxPreview: false,
      sandboxUrl: "https://agent.example.com/a2a",
    });
    assert.deepEqual(noPreviewCard.supportedInterfaces, []);

    // With allowSandboxPreview=true and an SSRF URL, interfaces stay empty (fail-closed)
    const ssrfPreviewCard = buildDormantAgentCard({
      allowSandboxPreview: true,
      sandboxUrl: "https://127.0.0.1/a2a",
    });
    assert.deepEqual(ssrfPreviewCard.supportedInterfaces, []);

    // With allowSandboxPreview=true and valid HTTPS URL, sandbox interface is emitted
    const validPreviewCard = buildDormantAgentCard({
      allowSandboxPreview: true,
      sandboxUrl: "https://agent.example.com/a2a",
    });
    assert.equal(validPreviewCard.publicLive, false);
    assert.equal(validPreviewCard.dormant, true);
    assert.deepEqual(validPreviewCard.supportedInterfaces, [
      {
        url: "https://agent.example.com/a2a",
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ]);

    // Runtime bridge without sandboxMode fails closed immediately
    const dormantBridge = new A2AMcpBridge();
    assert.throws(
      () =>
        dormantBridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ADormantContainmentError &&
        err.code === "A2A_DORMANT_CONTAINMENT",
    );
  });

  test("2. viewer role strips invoices:draft and rejects write/assist skills with 403 INSUFFICIENT_ROLE_SCOPE", () => {
    const bridge = new A2AMcpBridge({ sandboxMode: true });

    // Viewer scopes strip invoices:draft even when keyPermissions asks for it
    const viewerScopes = resolveA2AGrantedScopes("viewer", [
      "financial_summary:read",
      "invoices:draft",
      "bank_reconciliation:assist",
    ]);
    assert.deepEqual(viewerScopes, ["financial_summary:read"]);
    assert.equal(viewerScopes.includes("invoices:draft" as never), false);

    // Viewer can execute read-only prepare_financial_summary
    const readResult = bridge.dispatchTask({
      skillId: "prepare_financial_summary",
      role: "viewer",
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(readResult.state, "completed");
    assert.equal(readResult.mcpWritesBlocked, true);
    assert.deepEqual(readResult.mcpToolSequence, [
      "get_business_context",
      "get_monthly_summary",
      "review_today",
    ]);

    // Viewer is rejected with 403 INSUFFICIENT_ROLE_SCOPE on create_invoice_draft
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "create_invoice_draft",
          role: "viewer",
          scopes: ["invoices:draft"],
          input: { clientId: "cli_1", confirmed: true, items: [] },
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "INSUFFICIENT_ROLE_SCOPE" &&
        err.httpStatus === 403,
    );

    // Viewer is also rejected with 403 INSUFFICIENT_ROLE_SCOPE on reconcile_bank_transactions_assisted
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "reconcile_bank_transactions_assisted",
          role: "viewer",
          scopes: ["bank_reconciliation:assist"],
          input: { confirmed: false },
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "INSUFFICIENT_ROLE_SCOPE" &&
        err.httpStatus === 403,
    );
  });

  test("3. input-required gate blocks writes until confirmed=true and clientId are present", () => {
    const bridge = new A2AMcpBridge({ sandboxMode: true });

    // Unconfirmed create_invoice_draft returns input-required with zero write plan
    const unconfirmedDraft = bridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "accountant",
      input: {
        clientId: "cli_acme",
        items: [{ description: "Advisory", quantity: 2, unitPrice: 150 }],
        confirmed: false,
      },
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(unconfirmedDraft.state, "input-required");
    assert.equal(unconfirmedDraft.mcpWritesBlocked, true);
    assert.deepEqual(unconfirmedDraft.mcpCalls, []);
    assert.deepEqual(unconfirmedDraft.mcpEnvelope.calls, []);
    assert.deepEqual(unconfirmedDraft.missingInputs, ["confirmed"]);

    // Missing clientId even with confirmed=true stays input-required with zero writes
    const missingClientDraft = bridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "accountant",
      input: {
        clientId: "   ",
        confirmed: true,
        items: [{ description: "Advisory", quantity: 1, unitPrice: 100 }],
      },
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(missingClientDraft.state, "input-required");
    assert.equal(missingClientDraft.mcpWritesBlocked, true);
    assert.deepEqual(missingClientDraft.mcpCalls, []);
    assert.deepEqual(missingClientDraft.missingInputs, ["clientId"]);

    // Confirmed + valid clientId + non-viewer role produces create_invoice provisionalDraft plan
    const items = [{ description: "Advisory", quantity: 2, unitPrice: 150 }];
    const confirmedDraft = bridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "accountant",
      input: {
        clientId: "cli_acme",
        items,
        confirmed: true,
        provisionalDraft: false, // must always be forced true
      },
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(confirmedDraft.state, "completed");
    assert.equal(confirmedDraft.mcpWritesBlocked, false);
    assert.deepEqual(confirmedDraft.mcpToolSequence, ["create_invoice"]);
    assert.deepEqual(confirmedDraft.mcpCalls[0], {
      tool: "create_invoice",
      args: {
        clientId: "cli_acme",
        items,
        provisionalDraft: true,
        idempotencyKey: VALID_TRACE.idempotencyKey,
      },
      readOnly: false,
    });

    // reconcile_bank_transactions_assisted without confirmed=true emits read-only review_reconciliation
    const reconProposal = bridge.dispatchTask({
      skillId: "reconcile_bank_transactions_assisted",
      role: "owner",
      input: {
        accountId: "acc_1",
        transactionId: "tx_1",
        confirmed: false,
      },
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(reconProposal.state, "input-required");
    assert.equal(reconProposal.mcpWritesBlocked, true);
    assert.equal(reconProposal.mcpCalls.length, 1);
    assert.equal(reconProposal.mcpCalls[0]?.tool, "review_reconciliation");
    assert.equal(reconProposal.mcpCalls[0]?.readOnly, true);
  });

  test("4. enforces 64 KiB request, 32 KiB part, and 128 KiB taskContext payload bounds", () => {
    const bridge = new A2AMcpBridge({ sandboxMode: true });

    assert.deepEqual(A2A_LIMITS, {
      maxRequestPayloadBytes: 65536,
      maxMessagePartBytes: 32768,
      maxTaskContextBytes: 131072,
    });

    // Single message part exceeding 32 KiB (32,768 bytes)
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          parts: [{ type: "text", text: "a".repeat(32769) }],
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "PAYLOAD_TOO_LARGE" &&
        err.httpStatus === 413,
    );

    // Multiple parts each <= 32 KiB whose total request payload exceeds 64 KiB (65,536 bytes)
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          parts: [
            { type: "text", text: "a".repeat(25_000) },
            { type: "text", text: "b".repeat(25_000) },
            { type: "text", text: "c".repeat(25_000) },
          ],
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "PAYLOAD_TOO_LARGE",
    );

    // taskContext within 128 KiB (100,000 bytes) succeeds while request envelope is small
    const withinContextLimit = bridge.dispatchTask({
      skillId: "prepare_financial_summary",
      role: "owner",
      taskContext: { summaryNotes: "x".repeat(100_000) },
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(withinContextLimit.state, "completed");

    // taskContext exceeding 128 KiB (131,072 bytes) fails closed
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          taskContext: { summaryNotes: "x".repeat(131_073) },
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "PAYLOAD_TOO_LARGE",
    );
  });

  test("5. SSRF validator rejects private/loopback/metadata/hex/octal/integer/IPv6 and accepts valid HTTPS", () => {
    const blockedUrls = [
      "http://agent.example.com/a2a",
      "ftp://agent.example.com/a2a",
      "https://user:pass@agent.example.com/a2a",
      "https://localhost/a2a",
      "https://localhost./a2a",
      "https://sub.localhost/a2a",
      "https://printer.local/a2a",
      "https://service.internal/a2a",
      "https://intranet/a2a",
      "https://127.0.0.1/a2a",
      "https://127.255.255.1/a2a",
      "https://10.0.0.1/a2a",
      "https://172.16.0.1/a2a",
      "https://172.31.255.254/a2a",
      "https://192.168.1.10/a2a",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/a2a",
      "https://100.127.255.254/a2a",
      "https://0.0.0.0/a2a",
      "https://2130706433/a2a",
      "https://0x7f000001/a2a",
      "https://0177.0.0.1/a2a",
      "https://0x7f.0.0.1/a2a",
      "https://[::1]/a2a",
      "https://[::]/a2a",
      "https://[fc00::1]/a2a",
      "https://[fd12:3456::1]/a2a",
      "https://[fe80::1]/a2a",
      "https://[::ffff:127.0.0.1]/a2a",
      "https://[::ffff:10.0.0.1]/a2a",
      "https://[::ffff:7f00:1]/a2a",
      "https://[::ffff:0:127.0.0.1]/a2a",
      "https://[2002:7f00:1::]/a2a",
      "https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/a2a",
      "https://[64:ff9b:1::10.0.0.1]/a2a",
      "https://[100::1]/a2a",
    ];

    for (const candidate of blockedUrls) {
      const res = validateA2ACallbackUrl(candidate);
      assert.equal(res.valid, false, `Expected SSRF block for ${candidate}`);
      assert.throws(
        () => assertValidA2ACallbackUrl(candidate),
        (err: unknown) =>
          err instanceof A2ABridgeValidationError && err.code === "SSRF_BLOCKED",
      );
    }

    const validResult = validateA2ACallbackUrl("https://agent.example.com/a2a");
    assert.equal(validResult.valid, true);
    assert.equal(validResult.normalizedUrl, "https://agent.example.com/a2a");

    // Non-private IPv4 boundaries just outside blocked ranges remain valid
    assert.equal(validateA2ACallbackUrl("https://172.32.0.1/a2a").valid, true);
    assert.equal(validateA2ACallbackUrl("https://100.128.0.1/a2a").valid, true);
    assert.equal(
      validateA2ACallbackUrl("https://[2606:4700:4700::1111]/a2a").valid,
      true,
    );

    const bridge = new A2AMcpBridge({ sandboxMode: true });
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          callbackUrl: "https://169.254.169.254/callback",
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError && err.code === "SSRF_BLOCKED",
    );
  });

  test("6. Agent Work trace propagates end-to-end and malformed trace or unknown skill fails closed", () => {
    const bridge = new A2AMcpBridge({ sandboxMode: true });

    const result = bridge.dispatchTask({
      skillId: "prepare_financial_summary",
      role: "admin",
      input: { month: "2026-12", locale: "es" },
      callbackUrl: "https://agent.example.com/a2a",
      agentWorkTrace: VALID_TRACE,
    });

    assert.deepEqual(result.agentWorkTrace, VALID_TRACE);
    assert.deepEqual(result.mcpEnvelope.agentWorkTrace, VALID_TRACE);
    assert.equal(
      result.mcpEnvelope.agentWorkObjectiveId,
      VALID_TRACE.agentWorkObjectiveId,
    );
    assert.equal(result.mcpEnvelope.workspaceId, VALID_TRACE.workspaceId);
    assert.equal(result.mcpEnvelope.principalId, VALID_TRACE.principalId);
    assert.equal(result.mcpEnvelope.idempotencyKey, VALID_TRACE.idempotencyKey);
    assert.equal(result.callbackUrl, "https://agent.example.com/a2a");
    assert.deepEqual(result.mcpCalls, [
      {
        tool: "get_business_context",
        args: { workspaceId: VALID_TRACE.workspaceId },
        readOnly: true,
      },
      {
        tool: "get_monthly_summary",
        args: { month: "2026-12" },
        readOnly: true,
      },
      {
        tool: "review_today",
        args: { locale: "es" },
        readOnly: true,
      },
    ]);

    // Missing trace field fails with INVALID_AGENT_WORK_TRACE
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          agentWorkTrace: {
            ...VALID_TRACE,
            idempotencyKey: "   ",
          },
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "INVALID_AGENT_WORK_TRACE",
    );

    // Unknown skill fails with INVALID_SKILL
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "delete_all_invoices",
          role: "owner",
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError && err.code === "INVALID_SKILL",
    );
  });

  test("7. confirmed reconciliation commits match_transaction_to_invoice and restricted scopes fail closed", () => {
    const bridge = new A2AMcpBridge({ sandboxMode: true });

    // Confirmed reconciliation with transactionId + documentId produces deterministic write plan
    const confirmedRecon = bridge.dispatchTask({
      skillId: "reconcile_bank_transactions_assisted",
      role: "accountant",
      input: {
        transactionId: "tx_2026_01",
        documentId: "inv_2026_09",
        documentType: "invoice",
        confirmed: true,
      },
      agentWorkTrace: VALID_TRACE,
    });
    assert.equal(confirmedRecon.state, "completed");
    assert.equal(confirmedRecon.mcpWritesBlocked, false);
    assert.deepEqual(confirmedRecon.mcpToolSequence, ["match_transaction_to_invoice"]);
    assert.deepEqual(confirmedRecon.mcpCalls[0], {
      tool: "match_transaction_to_invoice",
      args: {
        transactionId: "tx_2026_01",
        documentId: "inv_2026_09",
        documentType: "invoice",
        confirm: true,
        idempotencyKey: VALID_TRACE.idempotencyKey,
      },
      readOnly: false,
    });

    // Even a write-capable role fails closed if the API key scopes lack invoices:draft
    assert.throws(
      () =>
        bridge.dispatchTask({
          skillId: "create_invoice_draft",
          role: "owner",
          scopes: ["financial_summary:read"],
          input: { clientId: "cli_acme", confirmed: true, items: [] },
          agentWorkTrace: VALID_TRACE,
        }),
      (err: unknown) =>
        err instanceof A2ABridgeValidationError &&
        err.code === "INSUFFICIENT_ROLE_SCOPE" &&
        err.httpStatus === 403,
    );
  });
});
