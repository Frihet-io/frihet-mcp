/**
 * Contract verification for #333 (next Claude connector candidate confirm interlocks).
 *
 * Proves two invariants:
 * 1. Default (`claudeCandidateNext` omitted/false) preserves the frozen preview.5
 *    descriptor and onboarding fixture byte-for-byte.
 * 2. When `claudeCandidateNext: true`, the 15 tools formerly pending contract
 *    decision (#329) plus conditional invoice/quote paths (#332) require confirm=true
 *    and achieve parity with the general profile for destructive and fiscal classes.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  captureAgentOnboardingDescriptor,
  serializeAgentOnboardingDescriptor,
} from "../agent-onboarding.js";
import {
  captureClaudeCandidateContract,
  serializeClaudeCandidateContract,
} from "../claude-candidate-contract.js";
import type { IFrihetClient } from "../client-interface.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, "..", "..");

const PENDING_15_TOOLS = [
  "create_webhook",
  "delete_client_contact",
  "delete_client_note",
  "delete_deposit",
  "delete_product",
  "delete_vendor",
  "delete_webhook",
  "frihet_gl_entry_approve",
  "frihet_gl_entry_reject",
  "frihet_portal_domain_remove",
  "invite_team_member",
  "leave_approve",
  "leave_reject",
  "update_team_member_role",
  "update_webhook",
] as const;

describe("Claude next candidate (#333) keeps preview.5 intact while gating confirm parity", () => {
  test("default capture preserves preview.5 claude-candidate-contract and docs/agent-onboarding byte-for-byte", async () => {
    const frozenCandidate = readFileSync(
      join(REPO_ROOT, "src", "__tests__", "fixtures", "claude-candidate-contract.json"),
      "utf8",
    );
    const frozenOnboarding = readFileSync(
      join(REPO_ROOT, "docs", "agent-onboarding.json"),
      "utf8",
    );

    const [candidate, onboarding] = await Promise.all([
      captureClaudeCandidateContract(),
      captureAgentOnboardingDescriptor(),
    ]);

    assert.equal(serializeClaudeCandidateContract(candidate), frozenCandidate);
    assert.equal(serializeAgentOnboardingDescriptor(onboarding), frozenOnboarding);
  });

  test("claudeCandidateNext closes all 15 unguarded tools and matches general confirm parity for destructive/fiscal classes", async () => {
    const [nextContract, nextOnboarding] = await Promise.all([
      captureClaudeCandidateContract({ nextCandidate: true }),
      captureAgentOnboardingDescriptor({ claudeCandidateNext: true }),
    ]);

    const claudeToolNames = new Set(nextContract.tools.full.map((tool) => tool.name));
    const claudeRequired = new Set(nextOnboarding.humanAuthority.confirmByProfile.claude.required);
    const generalRequired = new Set(nextOnboarding.humanAuthority.confirmByProfile.general.required);

    // Every tool exposed by the Claude profile that general marks as confirm-required
    // must now also be required in the next Claude candidate.
    for (const toolName of generalRequired) {
      if (claudeToolNames.has(toolName)) {
        assert.ok(claudeRequired.has(toolName), `expected ${toolName} to require confirm in next Claude candidate`);
      }
    }
    for (const toolName of PENDING_15_TOOLS) {
      assert.ok(claudeRequired.has(toolName), `${toolName} remained unguarded`);
    }

    // Conditional tools match general triggers verbatim for tools present in Claude.
    const generalCond = new Map(
      nextOnboarding.humanAuthority.confirmByProfile.general.conditional.map((entry) => [entry.tool, entry.triggers]),
    );
    const claudeCond = new Map(
      nextOnboarding.humanAuthority.confirmByProfile.claude.conditional.map((entry) => [entry.tool, entry.triggers]),
    );
    for (const toolName of ["create_invoice", "update_invoice", "create_quote", "update_quote"]) {
      assert.deepEqual(claudeCond.get(toolName), generalCond.get(toolName), `${toolName} conditional parity`);
    }
  });

  test("claudeCandidateNext runtime blocks unconfirmed destructive/fiscal/conditional calls with zero API writes", async () => {
    const apiCalls: string[] = [];
    const api = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) return undefined;
          return () => {
            apiCalls.push(prop);
            return Promise.resolve({ id: "rec_1", status: "draft" });
          };
        },
      },
    ) as unknown as IFrihetClient;

    const server = new McpServer({ name: "claude-next-test", version: "1.0.0" });
    registerMcpSurface(
      server,
      api,
      localMcpSurfaceComposition(false, false, true, false, false, { claudeCandidateNext: true }),
    );
    const client = new Client({ name: "claude-next-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const checks: Array<[string, Record<string, unknown>]> = [
        ["delete_product", { id: "prod_1" }],
        ["invite_team_member", { email: "user@example.com", role: "member" }],
        ["frihet_gl_entry_approve", { entryId: "gl_1" }],
        ["update_invoice", { id: "inv_1", status: "sent" }],
        ["update_invoice", { id: "inv_1", status: "cancelled" }],
        ["create_invoice", { clientName: "Acme", items: [{ description: "Svc", quantity: 1, unitPrice: 100 }], documentNumber: "EXT-1" }],
        ["update_quote", { id: "quo_1", status: "sent" }],
      ];
      for (const [name, args] of checks) {
        const res = await client.callTool({ name, arguments: args });
        assert.equal(res.isError, true, `${name} should reject without confirm=true`);
      }
      assert.deepEqual(apiCalls, [], "refused candidate calls must never reach IFrihetClient");

      // Safe draft creation stays frictionless without confirm.
      await client.callTool({
        name: "create_invoice",
        arguments: { clientName: "Acme", items: [{ description: "Svc", quantity: 1, unitPrice: 100 }] },
      });
      assert.deepEqual(apiCalls, ["createInvoice"]);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
