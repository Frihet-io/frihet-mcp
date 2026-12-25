/**
 * Effect policy: classification gate, zero-effect refusals, containment.
 *
 * Every refusal asserts the API client received ZERO calls of any kind (not
 * just zero mutating ones). Everything runs through the real MCP SDK client
 * and `registerMcpSurface`, the same path stdio and the Worker use.
 *
 * `confirm: true` is a local interlock, not proof of human approval; nothing
 * here claims otherwise. Auth/scope/tenant checks belong to the backend: the
 * HTTP-level tests only prove the MCP surfaces its refusals without echoing
 * credentials or foreign identifiers.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";

import { FrihetClient } from "../client.js";
import type { IFrihetClient } from "../client-interface.js";
import { callabilityFor } from "../capability-truth.js";
import { applyEffectPolicy, WRITE_EFFECTS, type EffectClass } from "../effect-policy.js";
import { localMcpSurfaceComposition, registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";
import { registerAllTools } from "../tools/register-all.js";

type Mode = "general" | "claude" | "openai" | "google" | "muse";
type ToolDescriptor = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

function composition(mode: Mode, local: boolean, grouped: boolean) {
  const make = local ? localMcpSurfaceComposition : remoteMcpSurfaceComposition;
  return make(mode === "openai", grouped, mode === "claude", mode === "google", mode === "muse");
}

/** An API double that records every call and answers `{}`. */
function recordingApi() {
  const calls: string[] = [];
  const api = new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) return undefined;
      return (...args: unknown[]) => {
        calls.push(`${prop}(${JSON.stringify(args)})`);
        return Promise.resolve({});
      };
    },
  }) as unknown as IFrihetClient;
  return { api, calls };
}

async function connect(api: IFrihetClient, mode: Mode, local = true, grouped = false) {
  const server = new McpServer({ name: "effect-policy-test", version: "1.0.0" });
  registerMcpSurface(server, api, composition(mode, local, grouped));
  const client = new Client({ name: "effect-policy-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    server,
    client,
    tools: (await client.listTools()).tools,
    close: () => Promise.allSettled([client.close(), server.close()]),
  };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  try {
    return await client.callTool({ name, arguments: args });
  } catch (error) {
    // The SDK may reject instead of returning isError for unknown tools.
    return { isError: true as const, content: [{ type: "text", text: String(error) }] };
  }
}

const textOf = (result: unknown) =>
  (((result as { content?: unknown }).content as Array<{ text?: string }> | undefined) ?? []).map((part) => part.text ?? "").join("\n");

/** Minimal valid arguments from a JSON schema; `confirm` is set by the caller. */
function sample(schema: Record<string, unknown>): unknown {
  const enumValues = schema.enum as unknown[] | undefined;
  if (enumValues) return enumValues[0];
  if (schema.const !== undefined) return schema.const;
  const anyOf = (schema.anyOf ?? schema.oneOf) as Array<Record<string, unknown>> | undefined;
  if (anyOf) return sample(anyOf[0]!);
  switch (schema.type) {
    case "string": {
      if (schema.format === "email") return "ana@example.test";
      if (schema.format === "date") return "2026-01-15";
      if (schema.format === "date-time") return "2026-01-15T10:00:00.000Z";
      if (schema.format === "uri") return "https://example.test/hook";
      return "x".repeat(Math.max(2, Number(schema.minLength ?? 0)));
    }
    case "number":
    case "integer":
      return Math.max(1, Number(schema.minimum ?? 1));
    case "boolean":
      return true;
    case "array":
      return Array.from({ length: Number(schema.minItems ?? 0) }, () => sample((schema.items ?? {}) as Record<string, unknown>));
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = (schema.required ?? []) as string[];
      return Object.fromEntries(required.map((key) => [key, sample(properties[key] ?? {})]));
    }
    default:
      return "x1";
  }
}

function validArgs(tool: ToolDescriptor, confirm: unknown): Record<string, unknown> {
  const args = sample(tool.inputSchema as Record<string, unknown>) as Record<string, unknown>;
  // #4299 / #344: create_invoice and create_quote need a client, but clientName and clientId are each optional in the schema.
  if ((tool.name === "create_invoice" || tool.name === "create_quote") && args.clientName === undefined && args.clientId === undefined) args.clientName = "Cliente Ejemplo";
  if (confirm === undefined) delete args.confirm;
  else args.confirm = confirm;
  return args;
}

const GUARDED = Object.entries(WRITE_EFFECTS).filter(([, v]) => v.interlock === "confirm").map(([name]) => name).sort();

/** Tools whose own descriptor already carried `confirm` before this policy existed. */
const NATIVE_CONFIRM = [
  "delete_invoice", "delete_quote", "delete_recurring_invoice", "delete_time_entry", "face_submit",
  "issue_invoice", "match_transaction_to_invoice", "period_close", "period_reopen", "refund_deposit",
  "refund_sale", "remove_team_member", "run_recurring_now", "send_invoice", "send_quote",
  "ticketbai_submit", "verifactu_resubmit",
].sort();

/** Tools whose interlock depends on an argument (status): optional confirm, required only on the risky values. */
const CONDITIONAL = Object.entries(WRITE_EFFECTS).filter(([, v]) => v.interlock === "conditional").map(([name]) => name).sort();

/** Guarded tools that the frozen Claude contract exposes WITHOUT a confirm input. */
const CLAUDE_PENDING_CONTRACT_DECISION = [
  "create_webhook", "delete_client_contact", "delete_client_note", "delete_deposit", "delete_product", "delete_vendor",
  "delete_webhook", "frihet_gl_entry_approve", "frihet_gl_entry_reject", "frihet_portal_domain_remove",
  "invite_team_member", "leave_approve", "leave_reject", "update_team_member_role", "update_webhook",
].sort();

const hasConfirmProperty = (tool: ToolDescriptor) =>
  Boolean((tool.inputSchema.properties as Record<string, unknown> | undefined)?.confirm);

const META_TOOLS = new Set(["list_tool_groups", "search_tools", "describe_tool"]);

const requiresConfirm = (tool: ToolDescriptor) =>
  Boolean((tool.inputSchema.properties as Record<string, unknown> | undefined)?.confirm)
  && ((tool.inputSchema.required as string[] | undefined) ?? []).includes("confirm");

describe("effect classification is a gate", () => {
  test("every non-read tool of the general composition is classified, and the counts add up", async () => {
    const { api } = recordingApi();
    const { tools, close } = await connect(api, "general");
    try {
      const writes = tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name).sort();
      assert.deepEqual(writes, Object.keys(WRITE_EFFECTS).sort(), "unclassified or stale WRITE_EFFECTS entry");
      const reads = tools.length - writes.length;
      const counts: Record<EffectClass | "read", number> = {
        read: reads, reversible_modify: 0, permanent_delete: 0, external_communication: 0, fiscal_effect: 0, privilege_change: 0,
      };
      for (const name of writes) counts[WRITE_EFFECTS[name]!.effect]++;
      assert.deepEqual(counts, {
        read: 87, reversible_modify: 38, permanent_delete: 13, external_communication: 12, fiscal_effect: 15, privilege_change: 3,
      });
      assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), tools.length);
      assert.equal(GUARDED.length, 38);
      assert.deepEqual(CONDITIONAL, ["create_invoice", "create_quote", "update_invoice", "update_quote"]);
      assert.equal(Object.values(WRITE_EFFECTS).filter((entry) => entry.interlock === "none").length, 39);
    } finally {
      await close();
    }
  });

  test("guarded tools declare a required confirm, conditional ones an optional one; no other tool grew one", async () => {
    const { api } = recordingApi();
    for (const [local, grouped] of [[true, false], [true, true], [false, false], [false, true]] as const) {
      const { client, tools, close } = await connect(api, "general", local, grouped);
      try {
        const withConfirm = tools.filter((tool) => (tool.inputSchema.properties as Record<string, unknown> | undefined)?.confirm);
        assert.deepEqual(withConfirm.map((tool) => tool.name).sort(), [...GUARDED, ...CONDITIONAL].sort(), `local=${local} grouped=${grouped}`);
        assert.ok(withConfirm.filter((tool) => GUARDED.includes(tool.name)).every(requiresConfirm), "confirm must be required, not optional");
        assert.ok(withConfirm.filter((tool) => CONDITIONAL.includes(tool.name)).every((tool) => !requiresConfirm(tool)), "conditional confirm must be optional (drafts stay frictionless)");
        // Discovery must tell the agent up front, or its first call dies on validation.
        if (grouped) {
          // A tool that cannot run (deferred or unavailable) gets no confirm note: confirming a call that answers 501 or "unavailable" leads nowhere (#447).
          const cannotRun = (name: string) => ["deferred", "unavailable"].includes(callabilityFor(name));
          for (const tool of withConfirm.filter((candidate) => GUARDED.includes(candidate.name))) {
            if (cannotRun(tool.name)) assert.doesNotMatch(tool.description ?? "", /Requires confirm=true/u, tool.name);
            else assert.match(tool.description ?? "", /Requires confirm=true/u, tool.name);
          }
          // Conditional tools are not collapsed with a marker (confirm is optional); describe_tool carries the rule.
          const described = await call(client, "describe_tool", { name: "create_invoice" });
          assert.match(textOf(described), /Requires confirm=true when status is set to sent or cancelled or documentNumber is supplied/u);
        }
      } finally {
        await close();
      }
    }
  });

  test("17 guarded tools carried their own confirm; 21 are added by the policy", () => {
    const raw: Record<string, { inputSchema?: unknown }> = {};
    registerAllTools({ registerTool: (name: string, config: { inputSchema?: unknown }) => { raw[name] = config; } } as unknown as McpServer, recordingApi().api);
    const shapeOf = (schema: unknown) => ((schema as { shape?: object })?.shape ?? schema ?? {}) as Record<string, unknown>;
    const native = Object.keys(raw).filter((name) => "confirm" in shapeOf(raw[name]!.inputSchema)).sort();
    assert.deepEqual(native, NATIVE_CONFIRM);
    assert.deepEqual(native.filter((name) => !GUARDED.includes(name)), [], "a native confirm outside the map is unclassified");
    assert.equal(GUARDED.length - native.length, 21);
    assert.deepEqual(native.filter((name) => CONDITIONAL.includes(name)), []);
  });
});

describe("zero effect without the interlock", () => {
  for (const [local, grouped] of [[true, false], [false, true]] as const) {
    test(`all ${GUARDED.length} guarded tools refuse before any API call (local=${local}, grouped=${grouped})`, async () => {
      const { api, calls } = recordingApi();
      const { client, tools, close } = await connect(api, "general", local, grouped);
      try {
        for (const name of GUARDED) {
          const tool = tools.find((candidate) => candidate.name === name)!;
          const refusals: Array<[string, Record<string, unknown>]> = [
            ["confirm missing", validArgs(tool, undefined)],
            ["confirm false", validArgs(tool, false)],
            ["confirm as string", validArgs(tool, "true")],
            ["confirm as number", validArgs(tool, 1)],
            ["confirm null", validArgs(tool, null)],
          ];
          const required = ((tool.inputSchema.required as string[]) ?? []).find((key) => key !== "confirm");
          if (required) refusals.push([`invalid ${required}`, { ...validArgs(tool, true), [required]: { not: "valid" } }]);
          for (const [label, args] of refusals) {
            // Twice with the same payload: a retry must not behave differently.
            for (const attempt of [1, 2]) {
              const result = await call(client, name, args);
              assert.equal(result.isError, true, `${name} ${label} #${attempt} must be refused`);
              assert.equal(calls.length, 0, `${name} ${label} #${attempt} reached the API: ${calls.join(" | ")}`);
            }
          }
          const refused = await call(client, name, validArgs(tool, false));
          assert.match(textOf(refused), /confirm=true/u);
          if (!NATIVE_CONFIRM.includes(name)) {
            assert.equal((refused as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], true, name);
            assert.match(textOf(refused), /not proof/u, `${name} must not present confirm as human approval`);
          }
        }
      } finally {
        await close();
      }
    });

    test(`confirm=true proceeds once, with no confirmation loop and no leaked flag (local=${local}, grouped=${grouped})`, async () => {
      const { api, calls } = recordingApi();
      const { client, tools, close } = await connect(api, "general", local, grouped);
      try {
        for (const name of GUARDED) {
          calls.length = 0;
          const result = await call(client, name, validArgs(tools.find((tool) => tool.name === name)!, true));
          assert.equal((result as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], undefined, `${name} re-asked for confirmation`);
          // ksef_submit is a stub that answers NOT_DEPLOYED without any API call.
          if (name !== "ksef_submit") assert.ok(calls.length >= 1, `${name} never reached its handler`);
          if (!NATIVE_CONFIRM.includes(name)) {
            assert.ok(calls.every((entry) => !entry.includes("confirm")), `${name} forwarded the interlock flag: ${calls.join(" | ")}`);
          }
        }
      } finally {
        await close();
      }
    });
  }

  test("low-risk writes and reads stay frictionless: no confirm, one call", async () => {
    const { api, calls } = recordingApi();
    const { client, tools, close } = await connect(api, "general");
    try {
      for (const name of ["create_client", "update_expense", "create_invoice", "list_clients", "get_invoice", "test_webhook", "create_credit_note"]) {
        calls.length = 0;
        const tool = tools.find((candidate) => candidate.name === name)!;
        assert.equal(requiresConfirm(tool), false, name);
        await call(client, name, validArgs(tool, undefined));
        assert.ok(calls.length >= 1, `${name} was blocked`);
      }
    } finally {
      await close();
    }
  });
});

describe("argument-conditional interlock: statuses that issue, cancel or send", () => {
  // Invoices: only the statuses the backend accepts AND that have an irreversible effect need confirm
  // (sent issues; cancelled annuls). paid / overdue (and partial, not in this tool's enum) are rejected by
  // the backend with a 409 and no write, so the interlock only added a round-trip (API owner, 12 Dec 2026,
  // see #330). Quotes keep the fail-closed rule: whether quote status "sent" emails the client is unknown.
  const RISKY: Record<string, string[]> = {
    create_invoice: ["sent", "cancelled"],
    update_invoice: ["sent", "cancelled"],
    create_quote: ["sent", "accepted", "rejected", "expired"],
    update_quote: ["sent", "accepted", "rejected", "expired"],
  };
  const SAFE: Record<string, string[]> = {
    create_invoice: ["draft", "paid", "overdue"],
    update_invoice: ["draft", "paid", "overdue"],
    create_quote: ["draft"],
    update_quote: ["draft"],
  };
  const withStatus = (tool: ToolDescriptor, status: string | undefined, confirm?: unknown) => {
    const args = validArgs(tool, confirm);
    if (status === undefined) delete args.status;
    else args.status = status;
    return args;
  };

  test("every status in each conditional tool's live enum is classified (a new status fails closed here, not in prod)", async () => {
    // The invoice rule lists only the statuses that issue or cancel (`in`), so it would let a NEW enum value
    // through without confirm. Pin the live enum to RISKY ∪ SAFE: adding a status must classify it first.
    const { api } = recordingApi();
    const { tools, close } = await connect(api, "general", true, false);
    try {
      for (const name of Object.keys(RISKY)) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        const status = (tool.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)?.status;
        assert.ok(status?.enum, `${name} has no status enum`);
        assert.deepEqual([...status.enum].sort(), [...RISKY[name]!, ...SAFE[name]!].sort(), `${name} status enum changed: classify the new value in RISKY or SAFE (with backend evidence for SAFE)`);
      }
    } finally {
      await close();
    }
  });

  for (const [local, grouped] of [[true, false], [false, true]] as const) {
    test(`risky status without confirm makes zero API calls, twice (local=${local}, grouped=${grouped})`, async () => {
      const { api, calls } = recordingApi();
      const { client, tools, close } = await connect(api, "general", local, grouped);
      try {
        for (const [name, statuses] of Object.entries(RISKY)) {
          const tool = tools.find((candidate) => candidate.name === name)!;
          for (const status of statuses) for (const confirm of [undefined, false]) for (const attempt of [1, 2]) {
            const result = await call(client, name, withStatus(tool, status, confirm));
            assert.equal(result.isError, true, `${name} status=${status} confirm=${String(confirm)} #${attempt}`);
            assert.equal(calls.length, 0, `${name} status=${status} reached the API: ${calls.join(" | ")}`);
          }
          const refused = await call(client, name, withStatus(tool, statuses[0], false));
          assert.match(textOf(refused), new RegExp(`status=${statuses[0]}.*confirm=true|confirm=true.*${statuses[0]}`, "su"));
          assert.match(textOf(refused), /not proof/u);
        }
      } finally {
        await close();
      }
    });

    test(`draft, other statuses and no status stay frictionless; confirm=true proceeds once (local=${local}, grouped=${grouped})`, async () => {
      const { api, calls } = recordingApi();
      const { client, tools, close } = await connect(api, "general", local, grouped);
      try {
        for (const name of CONDITIONAL) {
          const tool = tools.find((candidate) => candidate.name === name)!;
          for (const status of [undefined, ...SAFE[name]!]) {
            calls.length = 0;
            const result = await call(client, name, withStatus(tool, status, undefined));
            assert.equal((result as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], undefined, `${name} status=${String(status)} was asked to confirm`);
            assert.ok(calls.length >= 1, `${name} status=${String(status)} was blocked`);
          }
          for (const status of RISKY[name]!) {
            calls.length = 0;
            const result = await call(client, name, withStatus(tool, status, true));
            assert.equal((result as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], undefined, `${name} re-asked for confirmation`);
            assert.equal(calls.length, 1, `${name} status=${status} must make exactly one API call: ${calls.join(" | ")}`);
            assert.ok(!calls[0]!.includes("confirm"), `${name} forwarded the interlock flag: ${calls[0]}`);
          }
        }
      } finally {
        await close();
      }
    });
  }

  test("paid / overdue invoices reach the API exactly once without confirm: the backend refuses them with a 409 and writes nothing (API owner, 12 Dec 2026, see #330)", async () => {
    const { api, calls } = recordingApi();
    const { client, tools, close } = await connect(api, "general");
    try {
      for (const name of ["create_invoice", "update_invoice"]) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        for (const status of ["paid", "overdue"]) {
          calls.length = 0;
          const result = await call(client, name, withStatus(tool, status, undefined));
          assert.equal((result as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], undefined, `${name} status=${status} was asked to confirm`);
          assert.equal(calls.length, 1, `${name} status=${status} must reach the API client exactly once: ${calls.join(" | ")}`);
        }
      }
    } finally {
      await close();
    }
  });

  test("a caller-supplied documentNumber fixes the fiscal number: refused without confirm (0 calls), 1 call with it", async () => {
    const { api, calls } = recordingApi();
    const { client, tools, close } = await connect(api, "general");
    try {
      for (const name of ["create_invoice", "update_invoice"]) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        for (const confirm of [undefined, false]) for (const attempt of [1, 2]) {
          const result = await call(client, name, { ...validArgs(tool, confirm), documentNumber: "SECRET-NUM-1" });
          assert.equal(result.isError, true, `${name} #${attempt}`);
          assert.doesNotMatch(textOf(result), /SECRET-NUM-1/u, "a caller-supplied number must not be echoed");
        }
        assert.equal(calls.length, 0);
        // Also with a draft status: the number, not the status, is the trigger.
        assert.equal((await call(client, name, { ...validArgs(tool, undefined), status: "draft", documentNumber: "X-1" })).isError, true);
        assert.equal(calls.length, 0);
        const ok = await call(client, name, { ...validArgs(tool, true), documentNumber: "X-1" });
        assert.notEqual((ok as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], true);
        assert.equal(calls.length, 1, name);
        assert.ok(!calls[0]!.includes("confirm"));
        calls.length = 0;
        await call(client, name, validArgs(tool, undefined));
        assert.equal(calls.length, 1, `${name} without documentNumber stays frictionless`);
        calls.length = 0;
      }
    } finally {
      await close();
    }
  });

  test("over HTTP: a sent/cancelled invoice or sent quote sends no request without confirm, and the body never carries the flag", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ method: string; path: string; body: string }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ id: "x1" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const { client, tools, close } = await connect(new FrihetClient("fri_synthetic_not_a_credential", "https://api.example.test/v1"), "general");
    try {
      for (const [name, status] of [["create_invoice", "sent"], ["create_invoice", "cancelled"], ["update_invoice", "cancelled"], ["create_quote", "sent"], ["update_quote", "sent"]] as const) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        assert.equal((await call(client, name, withStatus(tool, status, undefined))).isError, true);
        assert.equal((await call(client, name, withStatus(tool, status, false))).isError, true);
      }
      assert.equal(requests.length, 0);
      const tool = tools.find((candidate) => candidate.name === "update_invoice")!;
      await call(client, "update_invoice", withStatus(tool, "sent", true));
      assert.equal(requests.length, 1);
      assert.ok(["PUT", "PATCH"].includes(requests[0]!.method));
      assert.doesNotMatch(requests[0]!.body, /confirm/u);
      assert.match(requests[0]!.body, /"status":"sent"/u);
    } finally {
      await close();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("a native boolean confirm is not pre-empted", () => {
  test("period_close and delete_invoice return their own refusal text, with zero calls", async () => {
    const { api, calls } = recordingApi();
    const { client, tools, close } = await connect(api, "general");
    try {
      const periodClose = await call(client, "period_close", validArgs(tools.find((tool) => tool.name === "period_close")!, false));
      assert.match(textOf(periodClose), /confirm=true is required to close an accounting period/u);
      assert.equal((periodClose as { _meta?: unknown })._meta, undefined, "the policy answered instead of the handler");
      const deleteInvoice = await call(client, "delete_invoice", validArgs(tools.find((tool) => tool.name === "delete_invoice")!, false));
      assert.match(textOf(deleteInvoice), /VeriFactu/u);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });
});

describe("every composition classifies its writes", () => {
  for (const mode of ["general", "claude", "openai", "google", "muse"] as const) {
    for (const [local, grouped] of [[true, false], [true, true], [false, false], [false, true]] as const) {
      test(`${mode} local=${local} grouped=${grouped}`, async () => {
        const { api } = recordingApi();
        const { tools, close } = await connect(api, mode, local, grouped);
        try {
          const real = tools.filter((tool) => !META_TOOLS.has(tool.name));
          const writes = real.filter((tool) => tool.annotations?.readOnlyHint !== true);
          assert.deepEqual(writes.filter((tool) => !Object.hasOwn(WRITE_EFFECTS, tool.name)).map((tool) => tool.name), [], "unclassified write tool");
          assert.deepEqual(real.filter((tool) => tool.annotations?.readOnlyHint === true && Object.hasOwn(WRITE_EFFECTS, tool.name)).map((tool) => tool.name), [], "classified write is advertised read-only");
          // OpenAI owns its confirm on every write (checked below); the per-entry rules cover the other profiles.
          for (const tool of mode === "openai" ? [] : real) {
            const entry = WRITE_EFFECTS[tool.name];
            if (entry?.interlock === "confirm") {
              const expected = mode === "claude" ? NATIVE_CONFIRM.includes(tool.name) : true;
              assert.equal(requiresConfirm(tool), expected, `${mode}: ${tool.name} required confirm`);
            } else if (entry?.interlock === "conditional") {
              assert.equal(hasConfirmProperty(tool), mode === "general" || mode === "google" || mode === "muse", `${mode}: ${tool.name} conditional confirm`);
              assert.equal(requiresConfirm(tool), false, `${mode}: ${tool.name} conditional confirm must not be required`);
            } else if (entry) {
              assert.equal(hasConfirmProperty(tool), false, `${mode}: unguarded ${tool.name} grew a confirm`);
            } else {
              assert.equal(hasConfirmProperty(tool), false, `${mode}: unclassified read ${tool.name} declares confirm`);
            }
          }
          if (mode === "openai") assert.ok(writes.every(requiresConfirm), "an OpenAI write lacks the reviewed confirm");
        } finally {
          await close();
        }
      });
    }
  }
});

describe("profiles with frozen descriptors", () => {
  test("OpenAI: every write already requires confirm (profile-owned); the policy adds nothing", async () => {
    const { api } = recordingApi();
    for (const grouped of [false, true]) {
      const { tools, close } = await connect(api, "openai", true, grouped);
      try {
        const writes = tools.filter((tool) => tool.annotations?.readOnlyHint !== true && !["list_tool_groups", "search_tools", "describe_tool"].includes(tool.name));
        assert.equal(writes.length, 16);
        assert.ok(writes.every(requiresConfirm), "an OpenAI write lacks the reviewed confirm");
      } finally {
        await close();
      }
    }
  });

  test("Claude: the 15 guarded tools and 4 status paths without a confirm input are the pending contract decision", async () => {
    const { api } = recordingApi();
    for (const grouped of [false, true]) {
      const { tools, close } = await connect(api, "claude", true, grouped);
      try {
        const guarded = tools.filter((tool) => GUARDED.includes(tool.name));
        assert.deepEqual(guarded.filter((tool) => !requiresConfirm(tool)).map((tool) => tool.name).sort(), CLAUDE_PENDING_CONTRACT_DECISION);
        assert.deepEqual(guarded.filter(requiresConfirm).map((tool) => tool.name).sort(), NATIVE_CONFIRM.filter((name) => guarded.some((tool) => tool.name === name)));
        // The status paths that issue/cancel/send have no MCP interlock in the frozen Claude contract either.
        const conditional = tools.filter((tool) => CONDITIONAL.includes(tool.name));
        assert.deepEqual(conditional.map((tool) => tool.name).sort(), CONDITIONAL);
        assert.deepEqual(conditional.filter(hasConfirmProperty), [], "Claude contract changed: update the pending decision");
      } finally {
        await close();
      }
    }
  });

  test("Google and Muse curated surfaces contain no guarded tool", async () => {
    const { api } = recordingApi();
    for (const mode of ["google", "muse"] as const) {
      const { tools, close } = await connect(api, mode);
      try {
        assert.deepEqual(tools.filter((tool) => GUARDED.includes(tool.name)), [], mode);
      } finally {
        await close();
      }
    }
  });
});

describe("the policy cannot be skipped by a host", () => {
  test("only the shared composition registers the tool catalogue", () => {
    const root = join(fileURLToPath(new URL("../../", import.meta.url)));
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "__tests__" ? [] : sources(path);
      return entry.name.endsWith(".ts") ? [path] : [];
    });
    const callers = [...sources(join(root, "src")), ...sources(join(root, "workers"))]
      .filter((path) => readFileSync(path, "utf8").split("\n").some((line) => !/^\s*(\/\/|\/?\*)/u.test(line) && /\bregisterAllTools\(/u.test(line)))
      .map((path) => path.slice(root.length));
    // register-all.ts defines it; server-composition.ts is the single call site that installs the policy first.
    assert.deepEqual(callers.sort(), ["src/server-composition.ts", "src/tools/register-all.ts"]);
  });
});

describe("tools/list is a projection of the registry, not an ACL", () => {
  test("every registered tool is listed, in every composition", async () => {
    const { api } = recordingApi();
    for (const mode of ["general", "claude", "openai", "google", "muse"] as const) {
      for (const [local, grouped] of [[true, false], [false, true]] as const) {
        const { server, tools, close } = await connect(api, mode, local, grouped);
        try {
          const registered = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
          assert.deepEqual(tools.map((tool) => tool.name).sort(), registered, `${mode} local=${local} grouped=${grouped}`);
        } finally {
          await close();
        }
      }
    }
  });

  test("a tool a profile withholds is refused by name before any handler or API call", async () => {
    const cases: Array<[Mode, string[]]> = [
      ["claude", ["delete_client", "delete_expense", "send_einvoice", "ksef_submit"]],
      ["openai", ["delete_invoice", "delete_client", "send_invoice", "issue_invoice"]],
      ["google", ["delete_client", "send_invoice", "update_team_member_role"]],
      ["muse", ["delete_client", "send_invoice", "update_team_member_role"]],
    ];
    for (const [mode, names] of cases) {
      for (const grouped of [false, true]) {
        const { api, calls } = recordingApi();
        const { client, tools, close } = await connect(api, mode, true, grouped);
        try {
          for (const name of names) {
            assert.equal(tools.some((tool) => tool.name === name), false, `${mode} lists ${name}`);
            for (const confirm of [true, undefined]) {
              const result = await call(client, name, { id: "x1", invoiceId: "x1", confirm });
              assert.equal(result.isError, true, `${mode} ${name}`);
              assert.match(textOf(result), /not found|unknown tool/iu, `${mode} ${name}`);
              assert.equal(calls.length, 0, `${mode} ${name} reached the API`);
            }
          }
        } finally {
          await close();
        }
      }
    }
  });
});

describe("backend refusals surface sanitized, without echoing secrets or foreign ids", () => {
  const KEY = "fri_synthetic_not_a_credential";
  const LEAK = "fri_LEAKED_SENTINEL_KEY";

  async function withFakeBackend<T>(
    respond: (request: { method: string; path: string }) => Response,
    run: (ctx: { client: Client; requests: Array<{ method: string; path: string; apiKey: string | null }> }) => Promise<T>,
  ): Promise<T> {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ method: string; path: string; apiKey: string | null }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const request = { method: init?.method ?? "GET", path: new URL(String(input)).pathname };
      requests.push({ ...request, apiKey: new Headers(init?.headers).get("x-api-key") });
      return respond(request);
    }) as typeof fetch;
    const api = new FrihetClient(KEY, "https://api.example.test/v1");
    const { client, close } = await connect(api, "general");
    try {
      return await run({ client, requests });
    } finally {
      await close();
      globalThis.fetch = originalFetch;
    }
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  test("without the interlock no HTTP request of any method leaves the process", async () => {
    await withFakeBackend(() => json(200, {}), async ({ client, requests }) => {
      for (const [name, args] of [
        ["delete_client", { id: "c1" }], ["delete_client", { id: "c1", confirm: false }],
        ["delete_expense", { id: "e1", confirm: false }],
        ["send_einvoice", { invoiceId: "i1", format: "facturae-3.2.2", dispatchMode: "mock", confirm: false }],
        ["update_team_member_role", { memberId: "m1", role: "admin", confirm: false }],
        ["delete_client", { id: "c1", confirm: false }], // same payload again
      ] as const) {
        const result = await call(client, name, { ...args });
        assert.equal(result.isError, true, name);
      }
      assert.deepEqual(requests, []);
    });
  });

  test("403 and insufficient scope: one request, no retry, no credential or stack echoed", async () => {
    await withFakeBackend(
      () => json(403, { error: "Forbidden", message: `missing scope for ${LEAK} at /srv/app/handler.js:42`, detail: `Authorization: Bearer ${LEAK}` }),
      async ({ client, requests }) => {
        for (const attempt of [1, 2]) {
          const result = await call(client, "delete_client", { id: "c1", confirm: true });
          assert.equal(result.isError, true);
          assert.doesNotMatch(JSON.stringify(result), new RegExp(`${LEAK}|/srv/app|Bearer|${KEY}`, "u"));
          assert.equal(requests.length, attempt, "a 403 must not be retried or looped");
        }
        assert.ok(requests.every((request) => request.method === "DELETE" && request.path === "/v1/clients/c1"));
      },
    );
  });

  test("foreign-workspace 404: refused as an error, other tenants' identifiers never echoed", async () => {
    await withFakeBackend(
      () => json(404, { error: "NOT_FOUND", message: "Client 'c_foreign' not found in workspace ws_other_PRIVATE" }),
      async ({ client, requests }) => {
        const result = await call(client, "delete_expense", { id: "e_foreign", confirm: true });
        assert.equal(result.isError, true);
        assert.doesNotMatch(JSON.stringify(result), /ws_other_PRIVATE|c_foreign|PRIVATE/u);
        assert.equal(requests.length, 1);
        assert.equal(requests[0]!.method, "DELETE");
      },
    );
  });

  test("confirm=true sends exactly one request per call and the credential goes only to the API origin", async () => {
    await withFakeBackend(() => new Response(null, { status: 204 }), async ({ client, requests }) => {
      const result = await call(client, "delete_client", { id: "c1", confirm: true });
      assert.notEqual(result.isError, true);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.apiKey, KEY);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY, "u"));
    });
  });
});

describe("applyEffectPolicy unit contract", () => {
  function stub() {
    const registered: Record<string, { config: Record<string, unknown>; handler: (...args: unknown[]) => unknown }> = {};
    const server = { registerTool: (name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => { registered[name] = { config, handler }; } };
    applyEffectPolicy(server);
    return { server, registered };
  }

  test("only a literal true passes; every truthy look-alike is refused before the handler", async () => {
    const { server, registered } = stub();
    let reached = 0;
    server.registerTool("delete_client", { description: "d", inputSchema: { id: z.string() } }, () => { reached++; return { ok: true }; });
    for (const confirm of ["true", 1, {}, [], "yes", null, undefined, false, 0, ""]) {
      const result = await registered.delete_client!.handler({ id: "c1", confirm }, {}) as { isError?: boolean };
      assert.equal(result.isError, true, String(confirm));
    }
    assert.equal(((await registered.delete_client!.handler(undefined, {})) as { isError?: boolean }).isError, true);
    assert.equal(reached, 0);
    assert.deepEqual(await registered.delete_client!.handler({ id: "c1", confirm: true }, {}), { ok: true });
    assert.equal(reached, 1);
  });

  test("the added flag is stripped before the handler", async () => {
    const { server, registered } = stub();
    const seen: unknown[] = [];
    server.registerTool("delete_client", { inputSchema: { id: z.string() } }, (args: unknown) => { seen.push(args); });
    await registered.delete_client!.handler({ id: "c1", confirm: true }, {});
    assert.deepEqual(seen, [{ id: "c1" }]);
  });

  test("a tool with its own boolean confirm is not wrapped: its handler and refusal text run", () => {
    const { server, registered } = stub();
    const config = { inputSchema: { id: z.string(), confirm: z.boolean() } };
    const handler = () => undefined;
    server.registerTool("delete_invoice", config, handler);
    assert.equal(registered.delete_invoice!.config, config);
    assert.equal(registered.delete_invoice!.handler, handler);
  });

  test("z.object and raw-shape schemas both gain a required confirm; strictness survives", () => {
    const { server, registered } = stub();
    server.registerTool("delete_client", { inputSchema: z.object({ id: z.string() }).strict() }, () => undefined);
    server.registerTool("delete_expense", { inputSchema: { id: z.string() } }, () => undefined);
    const strict = registered.delete_client!.config.inputSchema as z.ZodObject;
    assert.equal(strict.safeParse({ id: "c1" }).success, false, "confirm must be required");
    assert.equal(strict.safeParse({ id: "c1", confirm: true }).success, true);
    assert.equal(strict.safeParse({ id: "c1", confirm: true, extra: 1 }).success, false, ".strict() must survive extend");
    const raw = registered.delete_expense!.config.inputSchema as Record<string, z.ZodType>;
    assert.deepEqual(Object.keys(raw), ["id", "confirm"]);
    assert.equal(raw.confirm!.safeParse(undefined).success, false);
  });

  test("a guarded tool whose schema cannot take the flag fails registration loudly", () => {
    const { server } = stub();
    assert.throws(() => server.registerTool("delete_expense", { inputSchema: new (class Odd {})() }, () => undefined), /cannot add a confirm input/u);
  });

  test("a guarded tool with no input schema fails registration instead of getting a synthesized one", () => {
    const { server } = stub();
    for (const name of ["delete_client", "create_invoice"]) {
      assert.throws(() => server.registerTool(name, { description: "d" }, () => undefined), /cannot add a confirm input/u, name);
    }
  });

  test("conditional tools: confirm is optional, required only for the risky status, and never forwarded", async () => {
    const { server, registered } = stub();
    const seen: unknown[] = [];
    server.registerTool("create_invoice", { description: "d", inputSchema: { status: z.string().optional(), documentNumber: z.string().optional() } }, (args: unknown) => { seen.push(args); return { ok: true }; });
    const schema = registered.create_invoice!.config.inputSchema as Record<string, z.ZodType>;
    assert.equal(schema.confirm!.safeParse(undefined).success, true, "confirm must be optional");
    const handler = registered.create_invoice!.handler;
    for (const status of ["sent", "cancelled", "SENT", " Cancelled "]) {
      for (const confirm of [undefined, false, "true", 1, null]) {
        assert.equal(((await handler({ status, confirm }, {})) as { isError?: boolean }).isError, true, `${status}/${String(confirm)}`);
      }
    }
    for (const documentNumber of ["A-1", ""]) {
      assert.equal(((await handler({ documentNumber }, {})) as { isError?: boolean }).isError, true, `documentNumber=${documentNumber}`);
    }
    assert.equal(seen.length, 0);
    // partial / paid / overdue: the backend answers 409 and writes nothing (API owner, 12 Dec 2026, see #330),
    // so they reach the handler (and the API client) once each, with no confirm.
    for (const args of [{}, { status: "draft" }, { status: " DRAFT " }, { status: undefined, confirm: false }, { status: "partial" }, { status: "paid" }, { status: "overdue" }, { status: "PAID" }]) {
      assert.deepEqual(await handler(args, {}), { ok: true });
    }
    assert.equal(seen.length, 8, "each backend-rejected status reaches the handler exactly once");
    for (const args of [{ status: "sent", confirm: true }, { status: "cancelled", confirm: true }, { documentNumber: "A-1", confirm: true }]) {
      assert.deepEqual(await handler(args, {}), { ok: true });
    }
    assert.ok(seen.every((args) => !("confirm" in (args as object))), "the interlock flag leaked to the handler");
    assert.equal(seen.length, 11);
  });

  test("unguarded and unknown tools pass through untouched", () => {
    const { server, registered } = stub();
    const config = { description: "d", inputSchema: { id: z.string() } };
    const handler = () => undefined;
    server.registerTool("create_client", config, handler);
    server.registerTool("not_a_real_tool", config, handler);
    for (const name of ["create_client", "not_a_real_tool"]) {
      assert.equal(registered[name]!.config, config);
      assert.equal(registered[name]!.handler, handler);
    }
  });
});
