/**
 * Truth-in-descriptions + confirm-guard coverage regression tests.
 *
 * Pins the three defects found by the MCP audit (GAP-04, GAP-12, GAP-13, C38):
 *
 *   GAP-04 — five irreversible / third-party-visible tools (delete_invoice,
 *            delete_quote, refund_deposit, send_invoice, send_quote) carried NO confirm
 *            guard while eight less consequential tools did. The old C43 sweep
 *            checked `confirm-declared ⊆ confirm-enforced` and never asked
 *            `confirm-needed ⊆ confirm-declared`.
 *   GAP-12 — delete_invoice/delete_quote promised "Permanently delete … cannot
 *            be undone" while the backend soft-CANCELS any non-draft document
 *            (VeriFactu hash chain) and signals it with HTTP 200 + a body; the
 *            client typed the call `Promise<void>` and threw the body away.
 *   GAP-13 — period_close/period_reopen described a freeze + idempotency the
 *            backend does not implement (POST /v1/periods/close → HTTP 501).
 *   C38    — the "Expenses (with OCR)" group blurb advertised a capability with
 *            no tool behind it (`grep -rni ocr src/` = the blurb itself, once).
 *
 * Run: npm test (after build). Node built-in runner, no framework.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";

import type { IFrihetClient } from "../client-interface.js";
import { FrihetApiError, FrihetClient } from "../client.js";
import { handleToolError } from "../tools/shared.js";
import { getMetrics } from "../metrics.js";
import { ticketbaiStatusOutput, ticketbaiSubmitOutput } from "../tools/einvoice.js";
import { registerAllTools } from "../tools/register-all.js";
import { applyToolExposureProfile, GROUPS } from "../tool-exposure.js";
import { buildPublicCapabilityTruth } from "../capability-truth.js";
import {
  applyOpenAIReviewProfiles,
  OPENAI_REVIEW_CONFIRM_REQUIRED_TOOLS,
  OPENAI_WORKSPACE_WEBHOOK_EVENT_TOOLS,
} from "../openai-profile.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
} from "../server-composition.js";

/** dist/__tests__/x.test.js → repo root. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readRepoFile = (rel: string): string =>
  readFileSync(resolve(REPO_ROOT, rel), "utf8");

/* ------------------------------------------------------------------ */
/*  Stub server + recording client                                     */
/* ------------------------------------------------------------------ */

interface ToolConfig {
  title?: string;
  description: string;
  annotations?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
}

type ToolHandler = (args?: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

interface RegisteredTool {
  name: string;
  config: ToolConfig;
  handler: ToolHandler;
}

class StubMcpServer {
  tools: Map<string, RegisteredTool> = new Map();

  registerTool(name: string, config: ToolConfig, handler: ToolHandler): void {
    this.tools.set(name, { name, config, handler });
  }
  registerPrompt(): void {}
  registerResource(): void {}
}

const asMcp = (s: StubMcpServer) =>
  s as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer;

/**
 * Client proxy that RECORDS every method invoked. `calls` staying empty is the
 * load-bearing assertion for the confirm guards: `isError` alone is not proof,
 * because withToolLogging turns a thrown client error into isError=true too.
 */
function makeRecordingClient(overrides: Record<string, unknown> = {}): {
  client: IFrihetClient;
  calls: string[];
} {
  const calls: string[] = [];
  const client = new Proxy(
    {},
    {
      get: (_target, prop) => {
        const name = String(prop);
        return async (..._args: unknown[]) => {
          calls.push(name);
          if (Object.prototype.hasOwnProperty.call(overrides, name)) {
            const value = overrides[name];
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown)(..._args)
              : value;
          }
          return { data: [], total: 0, limit: 10, offset: 0 };
        };
      },
    },
  ) as IFrihetClient;
  return { client, calls };
}

function makeServer(overrides: Record<string, unknown> = {}): {
  server: StubMcpServer;
  calls: string[];
} {
  const { client, calls } = makeRecordingClient(overrides);
  const server = new StubMcpServer();
  registerAllTools(asMcp(server), client);
  return { server, calls };
}

/** The semantic public surface agents actually receive, including the
 * post-registration annotation corrections from applyPublicCapabilityTruth. */
function makePublicServer(overrides: Record<string, unknown> = {}): {
  server: StubMcpServer;
  calls: string[];
} {
  const { client, calls } = makeRecordingClient(overrides);
  const server = new StubMcpServer();
  registerMcpSurface(asMcp(server), client, localMcpSurfaceComposition(false, false));
  return { server, calls };
}

function makeGroupedServer(): StubMcpServer {
  const { client } = makeRecordingClient();
  const server = new StubMcpServer();
  applyToolExposureProfile(server);
  registerAllTools(asMcp(server), client);
  return server;
}

/** The composed ChatGPT surface: grouped exposure + OpenAI review profile. */
function makeOpenAIServer(): StubMcpServer {
  const { client } = makeRecordingClient();
  const server = new StubMcpServer();
  applyOpenAIReviewProfiles(server);
  registerAllTools(asMcp(server), client);
  return server;
}

/** zod-version-agnostic "is this field required?" probe. */
function isRequired(schemaField: unknown): boolean {
  const parser = schemaField as { safeParse?: (v: unknown) => { success: boolean } };
  if (typeof parser?.safeParse !== "function") return false;
  return parser.safeParse(undefined).success === false;
}

/** Does this tool declare `confirm` as a REQUIRED input? */
function declaresRequiredConfirm(t: RegisteredTool): boolean {
  const inputSchema = t.config.inputSchema;
  const shape = inputSchema instanceof z.ZodObject
    ? inputSchema.shape as Record<string, unknown>
    : inputSchema ?? {};
  return (
    Object.prototype.hasOwnProperty.call(shape, "confirm") && isRequired(shape["confirm"])
  );
}

/* ------------------------------------------------------------------ */
/*  GAP-04 (a) — BEHAVIOUR of the four guards this lane wrote           */
/* ------------------------------------------------------------------ */

/**
 * The four tools this lane adds guards to. Each entry names a word the refusal
 * message must contain, so the test pins "states the consequence", not merely
 * "refuses".
 *
 * ⚠️ This list is NOT the coverage gate and must never be mistaken for one — an
 * enumeration of the tools the author happened to fix is exactly the mistake
 * GAP-04 identified. The coverage gate is the derived risk predicate in
 * "GAP-04 — confirm COVERAGE over the whole registry" below; these tests only
 * assert the WORDING of the four refusals written here.
 */
const NEWLY_GUARDED: Array<{ tool: string; consequence: RegExp }> = [
  { tool: "delete_invoice", consequence: /cancel/i },
  { tool: "delete_quote", consequence: /cancel/i },
  { tool: "refund_deposit", consequence: /refund/i },
  { tool: "send_invoice", consequence: /email/i },
  { tool: "send_quote", consequence: /email/i },
];

describe("GAP-04 — irreversible tools declare a required confirm", () => {
  for (const { tool } of NEWLY_GUARDED) {
    test(`${tool} declares confirm as a REQUIRED boolean`, () => {
      const { server } = makeServer();
      const entry = server.tools.get(tool);
      assert.ok(entry, `${tool} must be registered`);
      const inputSchema = entry.config.inputSchema;
      const shape = inputSchema instanceof z.ZodObject ? inputSchema.shape : inputSchema ?? {};
      assert.ok(
        Object.prototype.hasOwnProperty.call(shape, "confirm"),
        `${tool} must declare a confirm field`,
      );
      assert.equal(
        isRequired(shape["confirm"]),
        true,
        `${tool}.confirm must be required (not .optional()) so omitting it fails schema validation`,
      );
    });
  }

  for (const { tool, consequence } of NEWLY_GUARDED) {
    test(`${tool} refuses confirm=false, states the consequence, calls no API`, async () => {
      const { server, calls } = makeServer();
      const entry = server.tools.get(tool)!;
      const result = await entry.handler({
        id: "test_id_1",
        transactionId: "test_id_1",
        confirm: false,
      });

      assert.equal(result.isError, true, `${tool} must return isError with confirm=false`);
      const text = result.content[0]!.text;
      assert.ok(text.includes("confirm=true"), `${tool} refusal must name confirm=true`);
      assert.match(
        text,
        consequence,
        `${tool} refusal must state what would happen (expected ${consequence})`,
      );
      assert.deepEqual(
        calls,
        [],
        `${tool} must not touch the API when confirm=false (called: ${calls.join(",")})`,
      );
    });
  }
});

/* ------------------------------------------------------------------ */
/*  GAP-04 — the actual COVERAGE gate (derived risk predicate)          */
/* ------------------------------------------------------------------ */

/**
 * The RISK predicate. Derived from what the tool IS, never from a list of tools
 * someone remembered to update — that enumeration-instead-of-risk mistake is
 * literally what GAP-04 named as the root cause of the original miss.
 *
 * A tool is risky when it is annotated destructive, or when its name declares an
 * irreversible / third-party-visible verb.
 */
const RISKY_NAME_PREFIX = /^(delete|refund|send|void|cancel)_/;

function isRisky(t: RegisteredTool): boolean {
  const destructive = (t.config.annotations ?? {})["destructiveHint"] === true;
  return destructive || RISKY_NAME_PREFIX.test(t.name);
}

/**
 * DEBT REGISTER — risky tools that ship WITHOUT a confirm guard as of this
 * commit. This is not an exemption policy and not a whitelist of "safe" tools:
 * every entry is a known, accepted gap, deliberately made visible.
 *
 * Rules enforced by the two tests below:
 *   • It may only SHRINK. Gating a tool means DELETING its line here, in the
 *     same diff — the register is asserted exact, so a stale entry fails.
 *   • A NEW risky tool may never be added here to make CI green. Adding a
 *     destructive tool without confirm turns this suite red, which is the whole
 *     point of the gate; the fix is the guard, not the register.
 *
 * Out of scope for the truth-in-descriptions lane (which gated the four highest-
 * stakes tools: delete_invoice, delete_quote, refund_deposit, send_invoice).
 * Tracked as follow-up work.
 */
const UNGATED_RISK_DEBT: ReadonlySet<string> = new Set([
  // destructiveHint: true, hard delete, no confirm
  "delete_client",
  "delete_client_contact",
  "delete_client_note",
  "delete_deposit",
  "delete_expense",
  "delete_product",
  "delete_vendor",
  "delete_webhook",
  "frihet_portal_domain_remove",
  // third-party dispatch, no confirm
  "send_einvoice",
]);

describe("GAP-04 — confirm COVERAGE over the whole registry", () => {
  test("no risky tool ships ungated outside the debt register", (t) => {
    const { server } = makeServer();
    const all = [...server.tools.values()];
    const risky = all.filter(isRisky);
    const ungated = risky.filter((x) => !declaresRequiredConfirm(x)).map((x) => x.name);
    const undeclaredDebt = ungated.filter((n) => !UNGATED_RISK_DEBT.has(n)).sort();

    t.diagnostic(
      `scan scope: ${all.length} registered tools; ${risky.length} matched the risk ` +
        `predicate (annotations.destructiveHint === true OR name ~ ${RISKY_NAME_PREFIX}); ` +
        `${risky.length - ungated.length} confirm-gated, ${ungated.length} ungated ` +
        `(all ${UNGATED_RISK_DEBT.size} accounted for in UNGATED_RISK_DEBT).`,
    );

    assert.deepEqual(
      undeclaredDebt,
      [],
      `risky tools with NO required confirm and NO entry in UNGATED_RISK_DEBT: ` +
        `${undeclaredDebt.join(", ")}. Scanned ${all.length} tools, ${risky.length} risky. ` +
        `Add the confirm guard — do NOT add the tool to UNGATED_RISK_DEBT to go green.`,
    );
  });

  test("the debt register is EXACT — no stale entry, no phantom entry", () => {
    const { server } = makeServer();
    const stale: string[] = [];
    const phantom: string[] = [];
    const notRisky: string[] = [];

    for (const name of UNGATED_RISK_DEBT) {
      const entry = server.tools.get(name);
      if (!entry) {
        phantom.push(name);
        continue;
      }
      if (!isRisky(entry)) notRisky.push(name);
      if (declaresRequiredConfirm(entry)) stale.push(name);
    }

    assert.deepEqual(
      phantom,
      [],
      `UNGATED_RISK_DEBT names tools that no longer exist: ${phantom.join(", ")}`,
    );
    assert.deepEqual(
      notRisky,
      [],
      `UNGATED_RISK_DEBT names tools the risk predicate no longer matches: ${notRisky.join(", ")}`,
    );
    assert.deepEqual(
      stale,
      [],
      `these tools are confirm-gated now — delete them from UNGATED_RISK_DEBT: ${stale.join(", ")}`,
    );
  });

  test("post-truth destructive submit tools cannot evade the raw registry predicate", (t) => {
    const { server } = makePublicServer();
    const publicSubmitRisks = [...server.tools.values()].filter((entry) =>
      entry.name.endsWith("_submit") &&
      (entry.config.annotations ?? {})["destructiveHint"] === true,
    );
    t.diagnostic(
      `scan scope: ${server.tools.size} tools after applyPublicCapabilityTruth; ` +
        `${publicSubmitRisks.length} destructive *_submit operations.`,
    );
    assert.ok(publicSubmitRisks.length > 0, "post-truth submit-risk probe found no tools");
    assert.deepEqual(
      publicSubmitRisks
        .filter((entry) => !declaresRequiredConfirm(entry))
        .map((entry) => entry.name)
        .sort(),
      [],
      "a destructive submit tool reached the agent-facing semantic surface without required confirm",
    );
  });
});

/* ------------------------------------------------------------------ */
/*  GAP-04 — the confirm requirement must SURVIVE description collapse  */
/* ------------------------------------------------------------------ */

/**
 * A required `confirm` that the loaded description never mentions is a schema
 * contradicting its own prose: the model calls the tool, the SDK rejects the
 * arguments, and there is no prose basis to recover. Both live surfaces collapse
 * descriptions (grouped mode keeps only the first sentence), and the ChatGPT
 * surface additionally REPLACES some descriptions via descriptionOverrides — so
 * the invariant is asserted on the composed output, not on the source string.
 */
/** Deferred or unavailable: the call answers 501 or "unavailable", so no confirmation can lead anywhere. */
function cannotRun(t: RegisteredTool): boolean {
  const callability = buildPublicCapabilityTruth(t.name, {}).callability;
  return callability === "deferred" || callability === "unavailable";
}

function assertConfirmAnnouncedOn(server: StubMcpServer, surface: string, exempt: (t: RegisteredTool) => boolean = () => false): void {
  const gated = [...server.tools.values()].filter(declaresRequiredConfirm).filter((t) => !exempt(t));
  assert.ok(gated.length > 0, `${surface}: found no confirm-gated tool — probe is broken`);
  const silent = gated
    .filter((x) => !/confirm/i.test(x.config.description))
    .map((x) => `${x.name} → ${JSON.stringify(x.config.description.slice(0, 120))}`);
  assert.deepEqual(
    silent,
    [],
    `${surface}: ${gated.length} tools REQUIRE confirm but their loaded description ` +
      `never says so:\n  ${silent.join("\n  ")}`,
  );
}

describe("GAP-04 — every confirm-gated tool announces confirm where the agent reads it", () => {
  test("open grouped surface (mcp.frihet.io)", (t) => {
    const server = makeGroupedServer();
    const n = [...server.tools.values()].filter(declaresRequiredConfirm).length;
    t.diagnostic(`scan scope: grouped surface, ${server.tools.size} tools, ${n} confirm-gated.`);
    assertConfirmAnnouncedOn(server, "grouped surface", cannotRun);
  });

  test("a confirm-gated tool that cannot run carries no confirm note on the grouped line (#447)", () => {
    // makeGroupedServer reads the name-based truth; makeLocalSurface(true) reads the attached capability metadata.
    for (const [surface, server] of [["grouped", makeGroupedServer()], ["composed grouped", makeLocalSurface(true)]] as const) {
      const gated = [...server.tools.values()].filter(declaresRequiredConfirm);
      const idle = gated.filter(cannotRun);
      // ksef_submit gets its confirm from the effect policy, which only the composed surface applies.
      assert.ok(idle.length >= 2, `${surface}: expected at least period_close and period_reopen, got ${idle.map((t) => t.name).join(", ")}`);
      for (const t of idle) assert.doesNotMatch(t.config.description, /Requires confirm=true/, `${surface}: ${t.name}`);
      const callable = gated.filter((t) => !cannotRun(t));
      assert.ok(callable.length > 10, `${surface}: probe found ${callable.length} callable confirm-gated tools`);
      for (const t of callable) assert.match(t.config.description, /Requires confirm=true\. — full description/, `${surface}: ${t.name}`);
    }
  });

  test("describe_tool on the open surface does not drop the confirm requirement", async (t) => {
    const server = makeGroupedServer();
    const describe_ = server.tools.get("describe_tool")!;
    const gated = [...server.tools.values()].filter(declaresRequiredConfirm);
    assert.ok(gated.length > 0, "found no confirm-gated tool on the open surface — probe is broken");
    t.diagnostic(`scan scope: describe_tool() for all ${gated.length} confirm-gated tools.`);
    const silent: string[] = [];

    for (const entry of gated) {
      const res = await describe_.handler({ name: entry.name });
      const payload = JSON.parse(res.content[0]!.text) as {
        description?: string;
        inputFields?: string[];
      };
      assert.ok(
        payload.inputFields?.includes("confirm"),
        `describe_tool('${entry.name}') omits confirm from inputFields`,
      );
      if (!/confirm/i.test(payload.description ?? "")) silent.push(entry.name);
    }

    assert.deepEqual(
      silent,
      [],
      `describe_tool returns a description that never names confirm for: ${silent.join(", ")}. ` +
        `A descriptionOverride in openai-profile.ts REPLACES the source description — ` +
        `the override must carry the confirm requirement too.`,
    );
  });
});

/* ------------------------------------------------------------------ */
/*  Reviewed ChatGPT surface — confirmation and description parity     */
/* ------------------------------------------------------------------ */

const REVIEWED_PERMANENT_DELETES = new Set([
  "delete_client_contact",
  "delete_client_note",
]);

describe("reviewed ChatGPT surface — explicit confirmation parity", () => {
  test("the reviewed confirmation set is exact on both base and OpenAI surfaces", (t) => {
    const { server: base } = makeServer();
    const openai = makeOpenAIServer();
    const expected = [...OPENAI_REVIEW_CONFIRM_REQUIRED_TOOLS].sort();
    const baseConfirmed = [...base.tools.values()]
      .filter(declaresRequiredConfirm)
      .filter((tool) => openai.tools.has(tool.name))
      .map((tool) => tool.name)
      .sort();
    const openAIConfirmed = [...openai.tools.values()]
      .filter(declaresRequiredConfirm)
      .map((tool) => tool.name)
      .sort();

    t.diagnostic(
      `scan scope: ${base.tools.size} base tools ∩ ${openai.tools.size} reviewed tools; ` +
        `${openAIConfirmed.length} reviewed tools require explicit confirm.`,
    );
    assert.deepEqual(baseConfirmed, ["delete_quote"]);
    assert.deepEqual(openAIConfirmed, expected);
  });

  test("reviewed descriptions state the consequence and never hide confirmation", async () => {
    const openai = makeOpenAIServer();

    for (const name of OPENAI_REVIEW_CONFIRM_REQUIRED_TOOLS) {
      const listed = openai.tools.get(name)!;
      assert.match(listed.config.description, /confirm=true/i, `${name} must advertise confirmation`);
      assert.equal(declaresRequiredConfirm(listed), true, `${name} schema must require confirm`);
      if (REVIEWED_PERMANENT_DELETES.has(name)) {
        assert.match(listed.config.description, /cannot be undone/i, `${name} must warn about permanence`);
      } else if (OPENAI_WORKSPACE_WEBHOOK_EVENT_TOOLS.has(name)) {
        assert.match(
          listed.config.description,
          /webhook|recipient outside|external endpoints/i,
          `${name} must disclose its external effect`,
        );
      } else {
        assert.match(listed.config.description, /record change/i, `${name} must disclose its write`);
      }
    }
  });

  test("confirm=false refuses every reviewed side effect before any API call", async () => {
    for (const name of OPENAI_REVIEW_CONFIRM_REQUIRED_TOOLS) {
      const { client, calls } = makeRecordingClient();
      const server = new StubMcpServer();
      applyOpenAIReviewProfiles(server);
      registerAllTools(asMcp(server), client);
      const result = await server.tools.get(name)!.handler({ id: "test_id_1", confirm: false });

      assert.equal(result.isError, true, `${name} accepted confirm=false`);
      assert.match(result.content[0]!.text, /confirm=true/i);
      assert.deepEqual(calls, [], `${name} touched the API without consent`);
    }
  });

  test("confirm=true reaches the intended closed-world write without forwarding confirm", async () => {
    const captured: unknown[][] = [];
    const { client, calls } = makeRecordingClient({
      createVendor: (...args: unknown[]) => {
        captured.push(args);
        return { id: "ven_1", name: "Supplier" };
      },
    });
    const server = new StubMcpServer();
    applyOpenAIReviewProfiles(server);
    registerAllTools(asMcp(server), client);
    const result = await server.tools.get("create_vendor")!.handler({ name: "Supplier", confirm: true });

    assert.notEqual(result.isError, true);
    assert.deepEqual(calls, ["createVendor"]);
    assert.equal("confirm" in (captured[0]![0] as Record<string, unknown>), false);
  });

  test("outbound quote email is excluded from the reviewed surface", () => {
    const openai = makeOpenAIServer();
    assert.equal(openai.tools.has("send_quote"), false);
  });

  test("NO impliedInputValues code pattern remains in openai-profile.ts", () => {
    const src = readRepoFile("src/openai-profile.ts");
    const start = src.search(/impliedInputValues\s*:\s*\{/);
    if (start === -1) return;
    let depth = 0;
    let i = src.indexOf("{", start);
    let end = -1;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) return;
    const block = src.slice(start, end + 1);
    assert.equal(
      /confirm\s*:\s*true/.test(block),
      false,
      `openai-profile.ts must never manufacture authorization: ${block}`,
    );
  });
});

describe("GAP-04/C43 — every tool that DECLARES confirm also ENFORCES it", () => {
  test("no confirm field is decorative", async (t) => {
    const { server } = makeServer();
    const declared = [...server.tools.values()].filter((x) =>
      Object.prototype.hasOwnProperty.call(x.config.inputSchema ?? {}, "confirm"),
    );
    t.diagnostic(
      `scan scope: ${server.tools.size} registered tools, ${declared.length} declare confirm; ` +
        `each is invoked with confirm=false and must refuse WITHOUT touching the client.`,
    );

    for (const entry of declared) {
      const { server: fresh, calls } = makeServer();
      const tool = fresh.tools.get(entry.name)!;
      const result = await tool.handler({
        id: "test_id_1",
        transactionId: "test_id_1",
        periodId: "test_id_1",
        memberId: "test_id_1",
        invoiceId: "test_id_1",
        type: "quarterly",
        reason: "test",
        confirm: false,
      });
      assert.equal(result.isError, true, `${entry.name} ignored confirm=false`);
      assert.deepEqual(
        calls,
        [],
        `${entry.name} hit the API despite confirm=false (called: ${calls.join(",")})`,
      );
    }
  });
});

/* ------------------------------------------------------------------ */
/*  GAP-12 — delete tells the truth about soft-cancel                   */
/* ------------------------------------------------------------------ */

const SOFT_CANCEL_BODY = {
  id: "inv_123",
  status: "cancelled",
  previousStatus: "sent",
  cancelledVia: "api",
};

describe("GAP-12 — delete_invoice distinguishes cancel from destroy", () => {
  test("description no longer promises a permanent, irreversible delete", () => {
    const { server } = makeServer();
    const desc = server.tools.get("delete_invoice")!.config.description;
    assert.doesNotMatch(desc, /permanently delete an invoice/i);
    assert.doesNotMatch(desc, /cannot be undone/i);
    assert.match(desc, /cancel/i, "description must say a non-draft invoice is cancelled");
    assert.match(desc, /verifactu/i, "description must name WHY it is cancelled");
  });

  test("HTTP 200 soft-cancel body → reports CANCELLED, not deleted", async () => {
    const { server } = makeServer({ deleteInvoice: () => ({ ...SOFT_CANCEL_BODY }) });
    const result = await server.tools
      .get("delete_invoice")!
      .handler({ id: "inv_123", confirm: true });

    assert.ok(!result.isError);
    const text = result.content[0]!.text;
    assert.match(text, /cancelled/i, "agent-facing text must say cancelled");
    assert.doesNotMatch(text, /deleted successfully/i);
    assert.equal(result.structuredContent!["outcome"], "cancelled");
    assert.equal(result.structuredContent!["status"], "cancelled");
    assert.equal(result.structuredContent!["previousStatus"], "sent");
  });

  test("HTTP 204 empty body → reports a real delete", async () => {
    const { server } = makeServer({ deleteInvoice: () => undefined });
    const result = await server.tools
      .get("delete_invoice")!
      .handler({ id: "inv_draft", confirm: true });

    assert.ok(!result.isError);
    assert.equal(result.structuredContent!["outcome"], "deleted");
    assert.equal(result.structuredContent!["success"], true);
    assert.equal(result.structuredContent!["id"], "inv_draft");
  });
});

describe("GAP-12 — delete_quote distinguishes cancel from destroy", () => {
  test("description no longer promises a permanent, irreversible delete", () => {
    const { server } = makeServer();
    const desc = server.tools.get("delete_quote")!.config.description;
    assert.doesNotMatch(desc, /permanently delete a quote/i);
    assert.doesNotMatch(desc, /cannot be undone/i);
    assert.match(desc, /cancel/i);
  });

  test("HTTP 200 soft-cancel body → reports CANCELLED, not deleted", async () => {
    const { server } = makeServer({
      deleteQuote: () => ({ id: "qt_1", status: "cancelled", previousStatus: "accepted" }),
    });
    const result = await server.tools
      .get("delete_quote")!
      .handler({ id: "qt_1", confirm: true });

    assert.ok(!result.isError);
    assert.match(result.content[0]!.text, /cancelled/i);
    assert.doesNotMatch(result.content[0]!.text, /deleted successfully/i);
    assert.equal(result.structuredContent!["outcome"], "cancelled");
  });

  test("HTTP 204 empty body → reports a real delete", async () => {
    const { server } = makeServer({ deleteQuote: () => undefined });
    const result = await server.tools
      .get("delete_quote")!
      .handler({ id: "qt_draft", confirm: true });

    assert.ok(!result.isError);
    assert.equal(result.structuredContent!["outcome"], "deleted");
  });
});

/* ------------------------------------------------------------------ */
/*  GAP-13 — period_close / period_reopen are honest about the 501      */
/* ------------------------------------------------------------------ */

describe("GAP-13 — period tools describe what the code does today", () => {
  test("period_close does not claim a freeze or idempotency it cannot deliver", () => {
    const { server } = makeServer();
    const desc = server.tools.get("period_close")!.config.description;
    assert.match(desc, /501/, "description must state the backend answers HTTP 501");
    assert.doesNotMatch(desc, /Idempotent: re-closing/i);
    assert.doesNotMatch(desc, /Freezes invoices, expenses, journal entries/i);
    assert.doesNotMatch(desc, /Congela facturas/i);
  });

  test("period_reopen does not claim a reopen mechanism it cannot deliver", () => {
    const { server } = makeServer();
    const desc = server.tools.get("period_reopen")!.config.description;
    assert.match(desc, /501/, "description must state the backend answers HTTP 501");
    assert.doesNotMatch(desc, /Reopening allows backdated edits to invoices\/expenses/i);
  });

  test("period_close surfaces the 501 to the agent as a definite answer, through the real client", async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      return new Response(JSON.stringify({ error: "NOT_IMPLEMENTED", message: "PRIVATE_server_message" }), {
        status: 501,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const server = new StubMcpServer();
      registerAllTools(asMcp(server), new FrihetClient("fri_synthetic_not_a_credential", "https://api.example.test/v1", { maxRetries: 0 }));
      const result = await server.tools.get("period_close")!.handler({ type: "quarterly", confirm: true });
      assert.equal(requests, 1);
      assert.equal(result.isError, true);
      const text = result.content.map((c) => c.text).join("\n");
      assert.match(text, /HTTP 501/, "the description promises that the call surfaces the 501");
      assert.match(text, /so nothing was done/);
      assert.match(text, /Retrying will not help/);
      assert.doesNotMatch(text, /could not confirm|PRIVATE_/);
      const meta = (result as { _meta?: Record<string, unknown> })._meta ?? {};
      assert.equal(meta["io.frihet/operationOutcomeUnknown"], undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("the confirm guards on both period tools survive the rewrite", async () => {
    const { server, calls } = makeServer();
    for (const name of ["period_close", "period_reopen"]) {
      const result = await server.tools
        .get(name)!
        .handler({ type: "quarterly", periodId: "p_1", reason: "x", confirm: false });
      assert.equal(result.isError, true, `${name} lost its confirm guard`);
    }
    assert.deepEqual(calls, []);
  });
});

/* ------------------------------------------------------------------ */
/*  TicketBAI texts say what the code does, under which condition       */
/* ------------------------------------------------------------------ */

/**
 * The API sends a TicketBAI invoice to the Hacienda Foral only when the
 * workspace already has a TicketBAI integration, in the environment (test or
 * production) stored in it; Frihet's settings cannot create that integration,
 * and without one nothing reaches the Hacienda Foral. An accepted answer does not say
 * which environment answered, and ticketbai_status reads Frihet's stored record.
 * Earlier texts said both "Frihet does not submit" and "submits and returns a QR
 * for printing on the invoice".
 */
describe("TicketBAI texts say what the code does, under which condition", () => {
  test("ticketbai_submit names the stored integration, its environment and the refusal without one", () => {
    const { server } = makeServer();
    const desc = server.tools.get("ticketbai_submit")!.config.description;
    assert.match(desc, /environment \(test or production\) stored in the workspace's TicketBAI integration/);
    assert.match(desc, /Frihet's settings cannot create that integration/);
    assert.match(desc, /without one, nothing reaches the Hacienda: the API refuses the call, or returns the stored answer of an invoice it had accepted/);
    assert.match(desc, /sandbox=true is refused/);
    assert.doesNotMatch(desc, /certificate configured in workspace settings/i);
    assert.match(desc, /entorno \(pruebas o producción\) guardado en su integración TicketBAI/);
    assert.match(desc, /sin ella, no se envía nada: la API rechaza la llamada o devuelve la respuesta guardada de una factura ya aceptada/);
  });

  test("ticketbai_submit never tells the reader to print the QR without the production caveat", () => {
    const { server } = makeServer();
    const desc = server.tools.get("ticketbai_submit")!.config.description;
    assert.doesNotMatch(desc, /for printing on the invoice/i);
    assert.doesNotMatch(desc, /código QR para imprimir en la factura/i);
    assert.match(desc, /but not which environment answered/);
    assert.match(desc, /never report it as a tax filing or print the QR on an invoice unless a person confirms the environment is production/);
    assert.match(desc, /no imprimas el QR en una factura salvo que alguien confirme que el entorno es producción/);
  });

  test("ticketbai_status says it does not ask the Hacienda Foral or know the environment", () => {
    const { server } = makeServer();
    const desc = server.tools.get("ticketbai_status")!.config.description;
    assert.match(desc, /does not ask the Hacienda Foral/);
    assert.match(desc, /does not say whether the submission went to the test or the production environment/);
    assert.match(desc, /No consulta a la Hacienda Foral/);
    assert.doesNotMatch(desc, /each error of the hacienda/);
  });

  test("the send_einvoice workaround no longer calls the TicketBAI route live", async () => {
    const { server } = makeServer({
      sendEInvoice: async () => {
        throw new FrihetApiError(404, "not_found", "Not found");
      },
    });
    const result = await server.tools
      .get("send_einvoice")!
      .handler({ invoiceId: "inv_1", format: "ubl", dispatchMode: "download" });
    assert.equal(result.isError, true);
    const text = result.content.map((c) => c.text).join("\n");
    assert.doesNotMatch(text, /those endpoints are live/);
    assert.match(text, /ticketbai_submit sends nothing unless the workspace already has a TicketBAI integration/);
  });

  test("the Postman collection, Dify, Antigravity and remote-summary texts no longer call TicketBAI sandbox, preview or plain compliance", () => {
    const CONDITION = /TicketBAI submission only through a TicketBAI integration the workspace already has/;
    const postmanReadme = readRepoFile("marketplace/postman/README.md");
    assert.doesNotMatch(postmanReadme, /TicketBAI sandbox|preview submit/i);
    assert.match(postmanReadme, CONDITION);

    const collection = JSON.parse(readRepoFile("marketplace/postman/frihet-erp.postman_collection.json")) as { item: Array<{ item?: Array<{ name: string; request: { url: { raw: string }; description?: string } }> }> };
    const tbai = collection.item.flatMap((folder) => folder.item ?? []).filter((r) => r.request.url.raw.includes("/ticketbai/"));
    assert.equal(tbai.length, 2);
    for (const request of tbai) {
      assert.doesNotMatch(request.name, /preview|Sandbox Status/i, request.name);
      const description = request.request.description ?? "";
      assert.match(description, /environment \(test or production\) stored in the workspace's TicketBAI integration/, request.name);
      assert.match(description, /does not say which environment/, request.name);
    }
    const submit = tbai.find((r) => r.request.url.raw.endsWith("/submit"))!;
    // The request cannot choose the environment: no body, and the name says the workspace sets it.
    assert.equal(submit.name, "Submit to TicketBAI (environment set by the workspace)");
    assert.equal((submit.request as { body?: unknown }).body, undefined, "the API does not honour a test-mode flag, so the request sends no body");
    assert.match(submit.request.description ?? "", /Frihet's settings cannot create that integration, and without one nothing reaches the Hacienda Foral/);
    assert.match(submit.request.description ?? "", /print the QR on an invoice only when a person has confirmed that the environment is production/);
    assert.match(submit.request.description ?? "", /do not take this request for a test/);

    const dify = readRepoFile("marketplace/dify/provider.yaml");
    assert.doesNotMatch(dify, /TicketBAI/, "the short Dify description drops the TicketBAI claim");

    for (const rel of ["marketplace/antigravity/plugin.json", ".antigravity-plugin/plugin.json"]) {
      const description = (JSON.parse(readRepoFile(rel)) as { description: string }).description;
      assert.doesNotMatch(description, /TicketBAI/, rel);
    }
    for (const rel of ["marketplace/antigravity/README.md", ".antigravity-plugin/README.md"]) {
      const intro = readRepoFile(rel).split("\n")[2];
      assert.doesNotMatch(intro, /\(VeriFactu, TicketBAI, Facturae\)/, rel);
      assert.match(intro, CONDITION, rel);
    }

    const worker = readRepoFile("workers/remote-mcp/src/index.ts");
    assert.doesNotMatch(worker, /E-invoicing \(VeriFactu, TicketBAI,/);
    assert.match(worker, new RegExp(`E-invoicing \\(VeriFactu, Facturae, Factur-X, XRechnung, UBL, Peppol; ${CONDITION.source}\\)`));
    assert.doesNotMatch(worker, /fiscal compliance: VeriFactu, TicketBAI/);
  });

  test("no MCP-owned surface puts sandbox, preview, compliance, a confirmed submission or a safe retry next to TicketBAI", () => {
    const surfaces = [
      "marketplace/postman/README.md",
      "marketplace/postman/frihet-erp.postman_collection.json",
      "marketplace/antigravity/plugin.json",
      "marketplace/antigravity/README.md",
      "marketplace/antigravity/rules/AGENTS.md",
      ".antigravity-plugin/plugin.json",
      ".antigravity-plugin/README.md",
      "marketplace/dify/provider.yaml",
      "marketplace/README.md",
      "workers/remote-mcp/src/index.ts",
      "workers/remote-mcp/src/login-page.ts",
      "workers/api-proxy/worker.js",
      "rules/AGENTS.md",
      "docs/tool-exposure-modes.md",
      "plugins/frihet-erp/.cursor-plugin/plugin.json",
    ];
    const CONDITIONED = /TicketBAI submission only through a TicketBAI integration the workspace already has/g;
    const TBAI = /ticketbai/i; // also tool names such as ticketbai_submit
    const NEVER_NEXT_TO_TBAI = [
      /sandbox|preview/i,
      /compliant|compliance/i,
      /\b(?:is|are|was|were|been) confirmed\b/i,
      /safe(?:ly)? (?:to )?(?:re-?)?(?:try|send|submit)|retry is safe/i,
      /human confirmation/i,
    ];
    /** Paragraphs (blank-line separated, or one string of a JSON file) split into sentences and list items; plain line breaks do not split a claim. */
    const sentencesOf = (rel: string): string[] => {
      const text = readRepoFile(rel);
      const strings: string[] = [];
      if (rel.endsWith(".json")) {
        const walk = (v: unknown): void => {
          if (typeof v === "string") strings.push(v);
          else if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === "object") Object.values(v).forEach(walk);
        };
        walk(JSON.parse(text));
      } else {
        strings.push(...text.split(/\n\s*\n/));
      }
      return strings
        .flatMap((paragraph) => paragraph.split(/\n(?=\s*(?:[-*]|\d+\.)\s)/))
        .flatMap((item) => item.replace(/\s*\n\s*/g, " ").split(/(?<=[.!?])\s+(?=[A-Z"`*(])/));
    };
    for (const rel of surfaces) {
      for (const sentence of sentencesOf(rel)) {
        if (!TBAI.test(sentence)) continue;
        // Sandbox/preview is refused anywhere in a TicketBAI sentence; the others only outside the conditioned phrase.
        assert.doesNotMatch(sentence, NEVER_NEXT_TO_TBAI[0], `${rel}: ${sentence.slice(0, 90)}`);
        const rest = sentence.replace(CONDITIONED, "");
        if (!TBAI.test(rest)) continue;
        for (const pattern of NEVER_NEXT_TO_TBAI.slice(1)) assert.doesNotMatch(rest, pattern, `${rel}: ${sentence.slice(0, 90)}`);
      }
    }
    for (const rel of ["marketplace/antigravity/rules/AGENTS.md", "rules/AGENTS.md"]) {
      const rules = readRepoFile(rel);
      assert.match(rules, /TicketBAI integration the workspace already has, in the environment \(test or production\) stored in it/, rel);
      assert.match(rules, /never print its QR on an invoice unless a person confirms the environment is production/, rel);
      assert.doesNotMatch(rules, /Fiscal Compliance \(VeriFactu, TicketBAI/, rel);
    }
    assert.doesNotMatch(readRepoFile("docs/tool-exposure-modes.md"), /native\s+compliance\s*\(VeriFactu[^)]*TicketBAI/);
    const proxy = readRepoFile("workers/api-proxy/worker.js");
    assert.doesNotMatch(proxy, /E-invoicing \(VeriFactu, TicketBAI,/);
    assert.match(proxy, /TicketBAI submission only through a TicketBAI integration the workspace already has/);
  });

  test("the grouped catalogue's fiscal group text does not list TicketBAI as a capability without its condition", () => {
    // The group text is served on tools/list; the condition lives in the ticketbai_* tool descriptions, so the group text drops the name.
    assert.doesNotMatch(GROUPS.fiscal.blurb, /ticketbai/i);
    assert.match(GROUPS.fiscal.blurb, /VeriFactu/);
  });

  test("README, context7.json and the compliance guide no longer say Frihet does not submit through TicketBAI", () => {
    for (const rel of ["README.md", "context7.json", "docs/error-handling-and-compliance.md"]) {
      const text = readRepoFile(rel);
      assert.doesNotMatch(text, /does (?:\*\*)?not(?:\*\*)? submit (?:invoices )?through TicketBAI/i, rel);
      assert.doesNotMatch(text, /TicketBAI (?:submission|status) route in catalogue/i, rel);
    }
    assert.match(
      readRepoFile("README.md"),
      /\| `ticketbai_submit` \| Sends an invoice to the Basque TicketBAI service in the environment \(test or production\) stored in the workspace's TicketBAI integration\. Frihet's settings cannot create that integration; without it nothing is sent and a new submission is refused \|/,
    );
    assert.match(
      readRepoFile("README.md"),
      /\| `ticketbai_status` \| Reads Frihet's stored record of an accepted TicketBAI submission; does not ask the Hacienda Foral or say which environment it went to \|/,
    );
    for (const rel of ["context7.json", "docs/error-handling-and-compliance.md"]) {
      const text = readRepoFile(rel);
      assert.match(text, /Frihet does not offer TicketBAI\/BATUZ filing/, rel);
      assert.match(text, /Never present a TicketBAI result as a tax filing unless a person has confirmed that the submission went to the production environment/, rel);
    }
  });

  /** What every 422 of ticketbai_submit must say, whatever the body: no closed list, no invitation to retry blindly. */
  const assertFixed422 = (result: { content: Array<{ text: string }>; isError?: boolean; structuredContent?: unknown; _meta?: unknown }) => {
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result._meta, undefined, "no recovery claim such as not_started");
    const text = result.content.map((c) => c.text).join("\n");
    assert.doesNotMatch(text, /Semantic validation failed|Unprocessable/);
    assert.match(text, /among other causes/);
    assert.match(text, /no TicketBAI integration or that the record of the previous invoice in the chain is incomplete, and then nothing was sent/);
    assert.match(text, /the Hacienda Foral received the invoice and rejected it/);
    assert.match(text, /could not be reached or did not answer, and then it may have registered the invoice although Frihet stored nothing/);
    assert.match(text, /ticketbai_status will not show it/);
    assert.match(text, /do not submit it again until a person has confirmed with the Hacienda Foral whether this invoice is registered/);
    assert.match(text, /confirmado con la Hacienda Foral si esta factura está registrada/);
    assert.doesNotMatch(text, /before trying again\.?$/);
    return text;
  };

  test("a 422 from ticketbai_submit does not read as a plain validation failure", async () => {
    const { server, calls } = makeServer({
      ticketbaiSubmit: async () => {
        throw new FrihetApiError(422, "unprocessable", "PRIVATE_server_message", "PRIVATE_server_detail");
      },
    });
    const result = await server.tools
      .get("ticketbai_submit")!
      .handler({ invoiceId: "inv_1", confirm: true });
    assert.deepEqual(calls, ["ticketbaiSubmit"]);
    assert.doesNotMatch(assertFixed422(result), /PRIVATE_/);
  });

  test("a 422 from ticketbai_submit is recorded as a failed call, not a successful one", async () => {
    const { server } = makeServer({
      ticketbaiSubmit: async () => {
        throw new FrihetApiError(422, "unprocessable", "x");
      },
    });
    const before = getMetrics().tools.ticketbai_submit ?? { calls: 0, errors: 0 };
    const result = await server.tools
      .get("ticketbai_submit")!
      .handler({ invoiceId: "inv_1", confirm: true });
    const after = getMetrics().tools.ticketbai_submit;
    assertFixed422(result);
    assert.equal(after.calls, before.calls + 1);
    assert.equal(after.errors, before.errors + 1, "the refused submission must count as an error");
  });

  // Bodies the API can send with a 422 on this route (and one it should not), through the real client.
  const BODIES_422: Array<[string, string, string]> = [
    ["no integration or certificate", "application/json",
      JSON.stringify({ error: "TicketBAI certificate required", detail: "PRIVATE_detail_certificate" })],
    ["previous invoice of the chain incomplete", "application/json",
      JSON.stringify({ error: "TicketBAI chain broken", detail: "PRIVATE_detail_chain", previousInvoiceId: "PRIVATE_previous_invoice" })],
    ["rejected by the Hacienda Foral", "application/json",
      JSON.stringify({ error: "TicketBAI submission error", errors: [{ codigo: "B4_2000003", descripcion: "PRIVATE_rejection_reason" }] })],
    ["no answer from the Hacienda Foral after retries (errors[] code TIMEOUT)", "application/json",
      JSON.stringify({ error: "TicketBAI submission error", errors: [{ codigo: "TIMEOUT", descripcion: "PRIVATE_timeout_detail" }, "TIMEOUT: PRIVATE_timeout_text"] })],
    ["an unexpected body", "text/html", "<html>PRIVATE_unexpected_body</html>"],
  ];
  for (const [label, contentType, body] of BODIES_422) {
    test(`a 422 from ticketbai_submit gives the same fixed answer and nothing from the body: ${label}`, async () => {
      const originalFetch = globalThis.fetch;
      let requests = 0;
      globalThis.fetch = async () => {
        requests++;
        return new Response(body, { status: 422, headers: { "content-type": contentType } });
      };
      try {
        const server = new StubMcpServer();
        registerAllTools(asMcp(server), new FrihetClient("fri_synthetic_not_a_credential", "https://api.example.test/v1"));
        const result = await server.tools.get("ticketbai_submit")!.handler({ invoiceId: "inv_1", confirm: true });
        const text = assertFixed422(result);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|TIMEOUT|B4_2000003|chain broken|certificate required/);
        assert.match(text, /^Error: the API refused this TicketBAI submission \(HTTP 422\)/);
        assert.equal(requests, 1, "a 422 is not retried by the client");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  /** What every outcome-unknown answer of ticketbai_submit must say: no "read the current record", no retry. */
  const assertUnknownOutcome = (result: { content: Array<{ text: string }>; isError?: boolean; structuredContent?: unknown; _meta?: unknown }) => {
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result._meta, undefined, "no recovery claim that points to a record");
    const text = result.content.map((c) => c.text).join("\n");
    assert.doesNotMatch(text, /Read the current record|Consulta el estado actual|among other causes|Try again later/);
    assert.match(text, /^Error: the outcome of this TicketBAI submission is unknown/);
    assert.match(text, /the Hacienda Foral may have registered the invoice/);
    assert.match(text, /ticketbai_status may show nothing even then/);
    assert.match(text, /do not submit it again until a person has confirmed with the Hacienda Foral whether this invoice is registered/);
    assert.match(text, /no la envíes de nuevo hasta que una persona haya confirmado con la Hacienda Foral si esta factura está registrada/);
    return text;
  };

  const OUTCOME_UNKNOWN = ["request_timeout", "network_error", "response_timeout", "invalid_response_after_success"];
  for (const code of OUTCOME_UNKNOWN) {
    test(`a 422 whose code the shared handler reads as outcome unknown gets the TicketBAI outcome-unknown answer: ${code}`, async () => {
      const shared = handleToolError(new FrihetApiError(422, code, "x"), "ticketbai_submit");
      assert.equal(shared._meta?.["io.frihet/operationOutcomeUnknown"], true, "the shared handler no longer reads this code as outcome unknown");
      const { server } = makeServer({
        ticketbaiSubmit: async () => {
          throw new FrihetApiError(422, code, "PRIVATE_server_message");
        },
      });
      const result = await server.tools
        .get("ticketbai_submit")!
        .handler({ invoiceId: "inv_1", confirm: true });
      assert.doesNotMatch(assertUnknownOutcome(result), /PRIVATE_/);
    });
  }

  // Outcome-unknown answers through the real client (no retries, so one request each).
  const UNKNOWN_SHAPES: Array<[string, number | "throw", string]> = [
    ["HTTP 500", 500, JSON.stringify({ error: "internal", message: "PRIVATE_server_message", detail: "PRIVATE_detail" })],
    ["HTTP 502", 502, "<html>PRIVATE_gateway</html>"],
    ["HTTP 503", 503, JSON.stringify({ error: "unavailable", message: "PRIVATE_unavailable" })],
    ["a network failure", "throw", ""],
    ["HTTP 409 with a request still in progress", 409, JSON.stringify({ error: "IDEMPOTENCY_REQUEST_IN_PROGRESS", message: "PRIVATE_in_progress" })],
    ...OUTCOME_UNKNOWN.map((code): [string, number, string] => [
      `HTTP 400 with code ${code}`, 400, JSON.stringify({ error: code, message: "PRIVATE_server_message", detail: "PRIVATE_detail" }),
    ]),
  ];
  for (const [label, status, body] of UNKNOWN_SHAPES) {
    test(`an outcome-unknown answer to ticketbai_submit asks to confirm with the Hacienda Foral, not to read a record: ${label}`, async () => {
      if (typeof status === "number") {
        const code = (JSON.parse(body.startsWith("{") ? body : "{}") as { error?: string }).error ?? "";
        const shared = handleToolError(new FrihetApiError(status, code, "x"), "ticketbai_submit");
        assert.equal(shared._meta?.["io.frihet/operationOutcomeUnknown"], true, "the shared handler no longer reads this shape as outcome unknown");
      }
      const originalFetch = globalThis.fetch;
      let requests = 0;
      globalThis.fetch = async () => {
        requests++;
        if (status === "throw") throw new TypeError("PRIVATE_transport_detail");
        return new Response(body, { status, headers: { "content-type": body.startsWith("{") ? "application/json" : "text/html" } });
      };
      try {
        const server = new StubMcpServer();
        registerAllTools(asMcp(server), new FrihetClient("fri_synthetic_not_a_credential", "https://api.example.test/v1", { maxRetries: 0 }));
        const before = getMetrics().tools.ticketbai_submit ?? { calls: 0, errors: 0 };
        const result = await server.tools.get("ticketbai_submit")!.handler({ invoiceId: "inv_1", confirm: true });
        const after = getMetrics().tools.ticketbai_submit;
        assertUnknownOutcome(result);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|IDEMPOTENCY|internal|unavailable/);
        assert.equal(requests, 1);
        assert.equal(after.errors, before.errors + 1, "an unknown outcome counts as a failed call");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  // A fiscal submission stays fail-closed: the shared handler reads a 501 as definite, but nothing in this
  // repository proves that a 501 of this route came before anything reached the Hacienda Foral.
  test("a 501 from ticketbai_submit keeps the TicketBAI outcome-unknown answer, not the shared definite one", async () => {
    const { server } = makeServer({
      ticketbaiSubmit: async () => {
        throw new FrihetApiError(501, "NOT_IMPLEMENTED", "PRIVATE_server_message");
      },
    });
    const before = getMetrics().tools.ticketbai_submit ?? { calls: 0, errors: 0 };
    const result = await server.tools
      .get("ticketbai_submit")!
      .handler({ invoiceId: "inv_1", confirm: true });
    const after = getMetrics().tools.ticketbai_submit;
    const text = assertUnknownOutcome(result);
    assert.doesNotMatch(text, /HTTP 501|nothing was done|PRIVATE_/);
    assert.equal(after.errors, before.errors + 1);
  });

  for (const [status, code] of [[400, "bad_request"], [403, "forbidden"], [409, "conflict"], [429, "rate_limited"]] as const) {
    test(`a ${status} from ticketbai_submit stays on the shared answer`, async () => {
      const { server } = makeServer({
        ticketbaiSubmit: async () => {
          throw new FrihetApiError(status, code, "x");
        },
      });
      const result = await server.tools
        .get("ticketbai_submit")!
        .handler({ invoiceId: "inv_1", confirm: true });
      assert.equal(result.isError, true);
      const text = result.content.map((c) => c.text).join("\n");
      assert.doesNotMatch(text, /outcome of this TicketBAI submission is unknown|among other causes/);
    });
  }

  // Refusals answered with a fixed text, before any request (confirm, sandbox) or after a 404: each is logged
  // and counted as a failed call, and the agent gets exactly this text, nothing else.
  const FIXED_REFUSALS: Array<[string, string, Record<string, unknown>, string]> = [
    ["einvoice_export: the invoice is not found", "einvoice_export", {"invoiceId": "inv_1", "format": "ubl"}, "Error: the API did not find this invoice, so this call exported nothing. Check the id. / La API no ha encontrado esta factura, así que esta llamada no ha exportado nada. Revisa el id."],
    ["face_submit: confirm is missing", "face_submit", {"invoiceId": "inv_1", "confirm": false}, "Error: face_submit requires confirm=true before any FACe submission or simulation. It is a local client/agent interlock, not server-verifiable human attestation. / Se requiere confirm=true antes de cualquier envío o simulación FACe."],
    ["face_submit: the invoice is not found", "face_submit", {"invoiceId": "inv_1", "confirm": true}, "Error: the API did not find this invoice, so this call sent nothing to FACe. Check the id. / La API no ha encontrado esta factura, así que esta llamada no ha enviado nada a FACe. Revisa el id."],
    ["face_status: no submission is stored", "face_status", {"invoiceId": "inv_1"}, "Error: the API did not find a FACe submission that it can read for this invoice. Usually none is stored, or the id is wrong. This does not prove that nothing was sent. / La API no ha encontrado un envío a FACe de esta factura que pueda leer. Lo habitual es que no haya ninguno guardado o que el id sea incorrecto. Esto no prueba que no se envió nada."],
    ["ticketbai_submit: confirm is missing", "ticketbai_submit", {"invoiceId": "inv_1", "confirm": false}, "Error: ticketbai_submit requires confirm=true before any TicketBAI submission. It is a local client/agent interlock, not server-verifiable human attestation. / Se requiere confirm=true antes de cualquier envío TicketBAI."],
    ["ticketbai_submit: sandbox=true", "ticketbai_submit", {"invoiceId": "inv_1", "confirm": true, "sandbox": true}, "Error: ticketbai_submit cannot choose the test environment. The API uses the one set in the workspace, so this submission could be a real one. No request was sent. Ask a person which environment that is, and repeat without 'sandbox' only if the invoice must be sent there. / Error: ticketbai_submit no puede elegir el entorno de pruebas. La API usa el configurado en el espacio de trabajo, así que este envío podría ser real. No se envió ninguna petición. Pregunta a una persona cuál es ese entorno y repite sin 'sandbox' solo si la factura debe enviarse ahí."],
    ["ticketbai_submit: the invoice is not found", "ticketbai_submit", {"invoiceId": "inv_1", "confirm": true}, "Error: the API did not find this invoice, so this call sent nothing to TicketBAI. Check the id. / La API no ha encontrado esta factura, así que esta llamada no ha enviado nada a TicketBAI. Revisa el id."],
    ["ticketbai_status: no submission is stored", "ticketbai_status", {"invoiceId": "inv_1"}, "Error: no accepted TicketBAI submission is stored for this invoice, or the id is wrong. A rejected or interrupted submission is not stored, so this does not prove that nothing was sent. / No hay ningún envío TicketBAI aceptado guardado para esta factura, o el id es incorrecto. Uno rechazado o interrumpido no se guarda, así que esto no prueba que no se envió nada."],
  ];
  for (const [label, name, input, text] of FIXED_REFUSALS) {
    test(`an e-invoice refusal is counted as a failed call and keeps its exact text: ${label}`, async () => {
      const { server, calls } = makeServer(Object.fromEntries(
        ["exportEInvoice", "faceSubmit", "faceStatus", "ticketbaiSubmit", "ticketbaiStatus"].map((method) => [method, async () => {
          throw new FrihetApiError(404, "not_found", "PRIVATE_server_message", "PRIVATE_server_detail");
        }]),
      ));
      const before = getMetrics().tools[name] ?? { calls: 0, errors: 0 };
      const result = await server.tools.get(name)!.handler(input);
      const after = getMetrics().tools[name];
      assert.deepEqual(result, { content: [{ type: "text", text }], isError: true });
      assert.equal(after.calls, before.calls + 1);
      assert.equal(after.errors, before.errors + 1, "the refusal must count as a failed call");
      if (input.confirm === false || input.sandbox === true) assert.deepEqual(calls, [], "a local refusal sends no request");
    });
  }

  test("the TicketBAI output schemas put the production condition on qrUrl and no unstorable estado example", () => {
    const submitQr = ticketbaiSubmitOutput.shape.qrUrl.description ?? "";
    const statusQr = ticketbaiStatusOutput.shape.qrUrl.description ?? "";
    const estado = ticketbaiStatusOutput.shape.estado.description ?? "";
    for (const [name, desc] of [["submit qrUrl", submitQr], ["status qrUrl", statusQr]] as const) {
      assert.doesNotMatch(desc, /to print on the invoice/i, name);
      assert.match(desc, /does not say whether the test or the production environment issued it/, name);
      assert.match(desc, /print it on an invoice only when a person has confirmed that this submission went to the production environment/, name);
      assert.doesNotMatch(desc, /integration is in production/, name);
    }
    assert.doesNotMatch(estado, /'rejected'/);
    assert.match(estado, /Only accepted submissions are stored/);
  });

  test("the ticketbai_status errors field does not promise the errors of a rejection", () => {
    const errors = ticketbaiStatusOutput.shape.errors.description ?? "";
    assert.doesNotMatch(errors, /if rejected/i);
    assert.match(errors, /Rejected submissions are not stored, so this field does not show why a submission was rejected/);
  });

  test("the send_einvoice workaround says face_submit files for real by default", async () => {
    const { server } = makeServer({
      sendEInvoice: async () => {
        throw new FrihetApiError(404, "not_found", "Not found");
      },
    });
    const result = await server.tools
      .get("send_einvoice")!
      .handler({ invoiceId: "inv_1", format: "ubl", dispatchMode: "download" });
    const text = result.content.map((c) => c.text).join("\n");
    assert.match(text, /face_submit defaults to production mode, which files the invoice with FACe for real when the workspace has a certificate loaded/);
    assert.match(text, /confirm with a person before calling it/);
  });

  test("the e-invoice tools source names no private pull request, backend source path or milestone label", () => {
    const source = readRepoFile("src/tools/einvoice.ts");
    assert.doesNotMatch(source, /PR #\d+/);
    // Built at run time so this file carries no literal path or label either.
    assert.doesNotMatch(source, new RegExp(["functions", "src"].join("\\/") + "\\/"));
    assert.doesNotMatch(source, new RegExp(["Day", "\\d+", "Wave"].join(" "), "i"));
  });
});

/* ------------------------------------------------------------------ */
/*  Not-available tools say so in the FIRST sentence                    */
/* ------------------------------------------------------------------ */

/**
 * Byte-for-byte mirror of the private `firstSentence()` in src/tool-exposure.ts
 * (not exported). The "mirror stays exact" test below proves on the whole
 * registry that this copy produces the very summary the grouped catalogue
 * builds, so a looser or stale copy cannot pass silently.
 */
function firstSentenceMirror(desc: string): string {
  if (!desc) return "";
  const englishHalf = desc.split(" / ")[0];
  const match = englishHalf.match(/^(.*?[.!?])(\s|$)/);
  const sentence = (match ? match[1] : englishHalf).trim();
  return sentence.length > 160 ? sentence.slice(0, 158).trimEnd() + "…" : sentence;
}

/**
 * Taken from the descriptions that were already honest (period_close:
 * "NOT IMPLEMENTED SERVER-SIDE TODAY"; the modelo tools: "NOT DEPLOYED").
 * Anchored and case-sensitive on purpose: the sentence must OPEN with the
 * marker, so a passing "not deployed" about something else never counts.
 * "NOT DEPLOYED" is reserved for unavailable tools (tool-discovery.test.ts
 * classifies every NOT DEPLOYED summary as unavailable); deferred tools that
 * answer HTTP 501 open with "NOT IMPLEMENTED".
 */
const NOT_AVAILABLE_MARKER = /^NOT (?:IMPLEMENTED|DEPLOYED)\b/;

/**
 * Named exceptions: none. The last one, gestoria_aging_consolidated, carried a
 * stale `deferred` label while its route, POST /v1/gestoria/aging, is live in
 * the public OpenAPI; #440 relabelled it `runtime_checked`. A new entry needs
 * the same kind of reason, and the test below fails once its label is fixed.
 */
const NOT_AVAILABLE_MARKER_EXCEPTIONS = new Set<string>();

function makeLocalSurface(grouped: boolean): StubMcpServer {
  const { client } = makeRecordingClient();
  const server = new StubMcpServer();
  registerMcpSurface(asMcp(server), client, localMcpSurfaceComposition(false, grouped));
  return server;
}

function callabilityOf(t: RegisteredTool): unknown {
  const meta = (t.config as { _meta?: Record<string, { callability?: unknown }> })._meta;
  return meta?.["io.frihet/capability"]?.callability;
}

function notAvailableTools(server: StubMcpServer): RegisteredTool[] {
  return [...server.tools.values()].filter((t) => {
    const c = callabilityOf(t);
    return c === "deferred" || c === "unavailable";
  });
}

describe("not-available tools say so in their first sentence", () => {
  test("the firstSentence mirror stays exact against the grouped catalogue", () => {
    const general = makeLocalSurface(false);
    const grouped = makeLocalSurface(true);
    let compared = 0;
    for (const [name, t] of general.tools) {
      const collapsed = grouped.tools.get(name)?.config.description;
      assert.ok(collapsed !== undefined, `${name} missing from the grouped surface`);
      const match = collapsed.match(/^\[[a-z_]+\] /);
      assert.ok(match, `${name}: collapsed line has no [group] prefix: ${collapsed}`);
      assert.ok(
        collapsed.startsWith(`${match[0]}${firstSentenceMirror(t.config.description)} `),
        `${name}: mirror drifted from firstSentence(). collapsed=${JSON.stringify(collapsed)}`,
      );
      compared++;
    }
    assert.ok(compared > 100, `only ${compared} tools compared`);
  });

  test("the not-available set is derived from capability metadata and non-empty", () => {
    const names = notAvailableTools(makeLocalSurface(false)).map((t) => t.name);
    assert.ok(names.length >= 8, `suspiciously small not-available set: ${names.join(", ")}`);
  });

  test("general surface: every deferred/unavailable tool carries the marker in its first sentence", () => {
    const offenders = notAvailableTools(makeLocalSurface(false))
      .filter((t) => !NOT_AVAILABLE_MARKER_EXCEPTIONS.has(t.name))
      .filter((t) => !NOT_AVAILABLE_MARKER.test(firstSentenceMirror(t.config.description)))
      .map((t) => `${t.name}: ${firstSentenceMirror(t.config.description)}`);
    assert.deepEqual(offenders, [], `first sentence hides that the action is not available:\n${offenders.join("\n")}`);
  });

  test("grouped surface (FRIHET_TOOL_MODE=grouped): the collapsed line carries the marker", () => {
    const offenders = notAvailableTools(makeLocalSurface(true))
      .filter((t) => !NOT_AVAILABLE_MARKER_EXCEPTIONS.has(t.name))
      .filter((t) => {
        // Only the summary counts: drop the "[group] " prefix and the trailing describe_tool pointer.
        const summary = t.config.description
          .replace(/^\[[a-z_]+\] /, "")
          .split(" — full description and input fields via describe_tool(")[0];
        return !NOT_AVAILABLE_MARKER.test(summary);
      })
      .map((t) => `${t.name}: ${t.config.description}`);
    assert.deepEqual(offenders, [], `collapsed line hides that the action is not available:\n${offenders.join("\n")}`);
  });

  test("the first sentence of a deferred/unavailable tool is not cut by the 160-character cap, on either surface", () => {
    // firstSentence() cuts past 160 characters and appends "…"; what is lost first is the
    // end of the sentence, i.e. what the tool does instead. The marker alone is not enough.
    const generalCut = notAvailableTools(makeLocalSurface(false))
      .filter((t) => firstSentenceMirror(t.config.description).endsWith("…"))
      .map((t) => `${t.name}: ${firstSentenceMirror(t.config.description)}`);
    const groupedCut = notAvailableTools(makeLocalSurface(true))
      .filter((t) => t.config.description
        .replace(/^\[[a-z_]+\] /, "")
        .split(" — full description and input fields via describe_tool(")[0]
        .replace(/ Requires confirm=true\.$/, "")
        .endsWith("…"))
      .map((t) => `${t.name}: ${t.config.description}`);
    assert.deepEqual([...generalCut, ...groupedCut], [], "first sentence truncated");
  });

  test("every named exception is still in the deferred/unavailable set; gestoria_aging_consolidated no longer is (#440)", () => {
    const names = new Set(notAvailableTools(makeLocalSurface(false)).map((t) => t.name));
    for (const name of NOT_AVAILABLE_MARKER_EXCEPTIONS) {
      assert.ok(
        names.has(name),
        `${name} is no longer deferred/unavailable: remove it from NOT_AVAILABLE_MARKER_EXCEPTIONS`,
      );
    }
    assert.ok(!names.has("gestoria_aging_consolidated"), "its route is live and its contract is tested: runtime_checked, not deferred");
  });
});

/* ------------------------------------------------------------------ */
/*  GAP-12 — the same claim on every PUBLISHED surface, not just the    */
/*           tool description                                           */
/* ------------------------------------------------------------------ */

/**
 * Fixing the tool description while four published copies of the identical
 * sentence stay live is not "truth in descriptions" — it just moves the lie.
 * These are every in-repo surface that restates what delete_invoice /
 * delete_quote do, including the two that leave this machine:
 * README.md ships inside the npm tarball (package.json `files`) and the
 * marketplace JSON is what OpenAI app review reads.
 */
const PUBLISHED_PROSE_SURFACES = [
  "README.md",
  "docs/openai-tool-justifications.md",
  "skill/references/api-patterns.md",
  "skills/frihet-mcp/references/api-patterns.md",
];

/** The two tools whose backend soft-CANCELS instead of destroying (GAP-12). */
const SOFT_CANCEL_TOOLS = ["delete_quote"];

/** Reviewed delete tools that really destroy the row — their warnings must stay explicit. */
const REVIEWED_HARD_DELETE_TOOLS = [
  "delete_client_contact",
  "delete_client_note",
];

const PERMANENCE_CLAIM = /permanently delete|cannot be undone|permanent(ly)? (removed|destroy)/i;

describe("GAP-12 — no published surface still promises a permanent delete", () => {
  test("prose surfaces: no line about the soft-cancel tools claims permanence", (t) => {
    const offenders: string[] = [];
    for (const rel of PUBLISHED_PROSE_SURFACES) {
      const lines = readRepoFile(rel).split("\n");
      lines.forEach((line, i) => {
        if (!SOFT_CANCEL_TOOLS.some((name) => line.includes(name))) return;
        if (PERMANENCE_CLAIM.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    t.diagnostic(
      `scan scope: ${PUBLISHED_PROSE_SURFACES.length} files ` +
        `(${PUBLISHED_PROSE_SURFACES.join(", ")}), every line naming ` +
        `${SOFT_CANCEL_TOOLS.join(" or ")}, matched against ${PERMANENCE_CLAIM}.`,
    );
    assert.deepEqual(
      offenders,
      [],
      `published surfaces still promise a permanent delete for a tool that soft-cancels:\n  ${offenders.join("\n  ")}`,
    );
  });

  test("prose surfaces: the truthful cancel wording is actually present", () => {
    const missing: string[] = [];
    for (const rel of PUBLISHED_PROSE_SURFACES) {
      const text = readRepoFile(rel);
      for (const name of SOFT_CANCEL_TOOLS) {
        if (!text.includes(name)) continue;
        // Every file that documents the tool must say somewhere that a non-draft
        // document is cancelled, not destroyed.
        if (!/cancel/i.test(text)) missing.push(`${rel} documents ${name} but never says "cancel"`);
      }
    }
    assert.deepEqual(missing, [], missing.join("\n  "));
  });

  test("skill parameter tables list confirm for the confirm-gated tools", () => {
    const { server } = makeServer();
    const gapRows: string[] = [];
    for (const rel of ["skill/references/api-patterns.md", "skills/frihet-mcp/references/api-patterns.md"]) {
      const lines = readRepoFile(rel).split("\n");
      lines.forEach((line, i) => {
        if (!line.trim().startsWith("| `")) return;
        const m = line.match(/^\|\s*`([a-z0-9_]+)`/);
        if (!m) return;
        const entry = server.tools.get(m[1]!);
        if (!entry || !declaresRequiredConfirm(entry)) return;
        if (!/confirm/i.test(line)) gapRows.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.deepEqual(
      gapRows,
      [],
      `these skill-reference parameter rows document a confirm-gated tool without naming ` +
        `confirm — an agent primed by the skill will call it and get an input-validation ` +
        `error:\n  ${gapRows.join("\n  ")}`,
    );
  });

  test("OpenAI submission JSON: fiscal-document deletes tell the truth", (t) => {
    const submission = JSON.parse(
      readRepoFile("marketplace/openai/chatgpt-app-submission.json"),
    ) as { tools: Record<string, { justifications?: Record<string, string> }> };

    t.diagnostic(
      `scan scope: ${Object.keys(submission.tools).length} tools in the submission; ` +
        `${SOFT_CANCEL_TOOLS.length} asserted truthful, ` +
        `${REVIEWED_HARD_DELETE_TOOLS.length} asserted UNCHANGED (they really are hard deletes).`,
    );

    for (const name of SOFT_CANCEL_TOOLS) {
      const j = submission.tools[name]?.justifications ?? {};
      for (const [field, value] of Object.entries(j)) {
        assert.doesNotMatch(
          value,
          PERMANENCE_CLAIM,
          `${name}.${field} still claims permanence: ${JSON.stringify(value)}`,
        );
      }
      assert.match(
        j["destructive_justification"] ?? "",
        /cancel/i,
        `${name}.destructive_justification must say a non-draft document is CANCELLED`,
      );
    }

    // Guard against over-correction: the reviewed genuine hard deletes must KEEP
    // their accurate irreversibility warning.
    for (const name of REVIEWED_HARD_DELETE_TOOLS) {
      assert.match(
        submission.tools[name]?.justifications?.["destructive_justification"] ?? "",
        /cannot be undone/i,
        `${name} really is a hard delete — its warning must not be softened`,
      );
    }
  });
});

/* ------------------------------------------------------------------ */
/*  C38 — no group blurb advertises a capability search cannot find     */
/* ------------------------------------------------------------------ */

describe("C38 — group blurbs only claim capabilities that have tools", () => {
  test("every ALL-CAPS capability token in a group blurb is findable", async () => {
    const server = makeGroupedServer();
    const search = server.tools.get("search_tools")!;
    const failures: string[] = [];

    for (const [groupId, meta] of Object.entries(GROUPS)) {
      const tokens = [...new Set(meta.blurb.match(/\b[A-Z]{2,}\b/g) ?? [])];
      for (const token of tokens) {
        const res = await search.handler({ query: token, limit: 200 });
        const payload = JSON.parse(res.content[0]!.text) as { count: number };
        if (payload.count === 0) failures.push(`${groupId}: "${token}" → 0 tools`);
      }
    }

    assert.deepEqual(
      failures,
      [],
      `group blurbs advertise capabilities no tool implements:\n  ${failures.join("\n  ")}`,
    );
  });

  test("no surface claims OCR while no tool does OCR", async () => {
    const server = makeGroupedServer();
    const res = await server.tools.get("search_tools")!.handler({ query: "ocr", limit: 200 });
    const payload = JSON.parse(res.content[0]!.text) as { count: number };
    if (payload.count === 0) {
      for (const [groupId, meta] of Object.entries(GROUPS)) {
        assert.doesNotMatch(
          meta.blurb,
          /\bOCR\b/i,
          `group "${groupId}" advertises OCR but zero tools implement it`,
        );
      }
    }
  });
});

test("supplier receipt guidance routes capture to Frihet and reads only recorded expenses in MCP", () => {
  const readme = readRepoFile("README.md");
  const claude = readRepoFile("plugins/claude/operational/skills/gastos/SKILL.md");
  assert.match(readme, /\]\(https:\/\/app\.frihet\.io\/expenses\)/u);
  assert.match(readme, /\]\(https:\/\/docs\.frihet\.io\/gastos\/escaneo-ocr\)/u);
  assert.match(readme, /\]\(https:\/\/docs\.frihet\.io\/en\/gastos\/escaneo-ocr\)/u);
  // The Claude plugin skill carries no web address: the directory policy refuses them in skills.
  assert.doesNotMatch(claude, /https?:\/\//u);
  assert.doesNotMatch(readme, /vision model, an OCR service/u);

  const english = readme.replace(/\s+/gu, " ");
  const spanish = claude.replace(/\s+/gu, " ");
  assert.match(english, /Already recorded\.\*\* Use `get_expense`[^.]+`list_expenses`/u);
  assert.match(spanish, /Gasto registrado\.\*\* Usa `get_expense`[^.]+`list_expenses`/u);
  assert.match(english, /Pending or uncertain\.\*\* Continue the capture in Expenses/u);
  assert.match(spanish, /Captura pendiente o estado incierto\.\*\* Retoma la captura en Gastos/u);
});

/* ------------------------------------------------------------------ */
/*  Unavailable tools are never advertised as working                  */
/* ------------------------------------------------------------------ */

/**
 * Derived, not enumerated: the `unavailable` set comes from the same
 * capability truth the runtime publishes (src/capability-truth.ts), so a tool
 * moved into UNAVAILABLE without fixing its public copy turns this red.
 */
describe("UNAVAILABLE tools — README and group blurbs do not claim they work", () => {
  const unavailable = [...makeServer().server.tools.keys()]
    .filter((name) => buildPublicCapabilityTruth(name, {}).callability === "unavailable")
    .sort();

  test("the unavailable set is non-empty (guards against a vacuous pass)", () => {
    assert.ok(unavailable.length > 0);
  });

  for (const tool of unavailable) {
    test(`README: every row for ${tool} is marked NOT_DEPLOYED`, () => {
      const rows = readRepoFile("README.md")
        .split("\n")
        .filter((line) => line.startsWith(`| \`${tool}\` |`));
      assert.ok(rows.length > 0, `README has no table row for ${tool}`);
      for (const row of rows) {
        assert.match(row, /NOT_DEPLOYED/, `README row advertises ${tool} as working: ${row}`);
      }
    });
  }

  /** The token a blurb would use to advertise the tool. */
  function blurbToken(tool: string): RegExp {
    const modelo = /_(\d{3})_summary$/.exec(tool);
    if (modelo) return new RegExp(`(?<!\\d)${modelo[1]}(?!\\d)`);
    if (tool.includes("aiem")) return /AIEM/i;
    if (tool.includes("ksef")) return /KSeF/i;
    if (tool === "export_datev") return /DATEV/i;
    if (tool === "validate_einvoice_xml") return /validat/i;
    if (tool === "send_einvoice" || tool === "get_einvoice_status") return /dispatch/i;
    throw new Error(`No blurb token mapping for unavailable tool ${tool}; extend blurbToken`);
  }

  test("group blurbs mention unavailable tools only inside a 'not deployed' clause", () => {
    for (const [groupId, meta] of Object.entries(GROUPS)) {
      const advertised = meta.blurb.replace(/\([^)]*not deployed[^)]*\)/gi, "");
      for (const tool of unavailable) {
        assert.doesNotMatch(
          advertised,
          blurbToken(tool),
          `${groupId} blurb advertises unavailable ${tool}: ${meta.blurb}`,
        );
      }
    }
  });
});
