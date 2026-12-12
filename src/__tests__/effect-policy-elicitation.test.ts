/**
 * Human confirmation via MCP elicitation (pilot) on top of the effect policy.
 *
 * A real SDK Client over InMemoryTransport declares the `elicitation`
 * capability and answers with a scripted handler. Every refusal asserts the API
 * double received ZERO calls. `confirm: true` from the agent is still only a
 * local interlock; elicitation reaches the person, and is offered ONLY where
 * today's answer is "refuse, ask for confirm":
 *   - default mode: a conditional tool whose trigger fires with `confirm` ABSENT;
 *   - require-human mode: additionally `confirm: true`.
 * An explicit `confirm: false` is a refusal in both modes and nothing is asked,
 * even for a client that auto-accepts.
 */

import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";

import type { IFrihetClient } from "../client-interface.js";
import { applyEffectPolicy, type EffectPolicyOptions } from "../effect-policy.js";
import { localMcpSurfaceComposition, registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";
import { registerAllTools } from "../tools/register-all.js";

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

type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> } | "throw" | "hang";
const ACCEPT: Answer = { action: "accept", content: { confirm: true } };

interface Setup {
  /** Client capability; `undefined` = the client does not declare elicitation. */
  elicitation?: Record<string, unknown>;
  answer?: Answer;
  options?: EffectPolicyOptions;
  /** Use the real composition (needed for the env-var path). */
  composition?: boolean;
  grouped?: boolean;
  local?: boolean;
}

async function connect({ elicitation = { form: {} }, answer = { action: "decline" }, options, composition, grouped = false, local = true }: Setup = {}) {
  const { api, calls } = recordingApi();
  const server = new McpServer({ name: "elicitation-test", version: "1.0.0" });
  if (composition) registerMcpSurface(server, api, (local ? localMcpSurfaceComposition : remoteMcpSurfaceComposition)(false, grouped, false, false, false));
  else {
    applyEffectPolicy(server, options);
    registerAllTools(server, api);
  }
  const client = new Client({ name: "elicitation-client", version: "1.0.0" }, { capabilities: elicitation ? { elicitation } : {} });
  const requests: Array<{ message: string; requestedSchema: unknown }> = [];
  if (elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const params = request.params as { message: string; requestedSchema: unknown };
      requests.push({ message: params.message, requestedSchema: params.requestedSchema });
      if (answer === "throw") throw new Error("client UI crashed");
      if (answer === "hang") return new Promise(() => undefined) as never;
      return answer;
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, calls, requests, close: () => Promise.allSettled([client.close(), server.close()]) };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  try {
    return await client.callTool({ name, arguments: args });
  } catch (error) {
    return { isError: true as const, content: [{ type: "text", text: String(error) }] };
  }
}

const textOf = (result: unknown) =>
  (((result as { content?: unknown }).content as Array<{ text?: string }> | undefined) ?? []).map((part) => part.text ?? "").join("\n");

/** The interlock refused (a tool can still fail afterwards for reasons of its own, e.g. the empty API double). */
const refusedByInterlock = (result: unknown) => (result as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"] === true;

/** Conditional tool, trigger fires (status sent), confirm ABSENT: the only default-mode ask. */
const ISSUE = { id: "i1", status: "sent" };
const HUMAN: EffectPolicyOptions = { requireHumanConfirm: true };

describe("default mode: asked only where today's answer is refuse-and-ask-for-confirm (trigger fired, confirm absent)", () => {
  test("accept with confirm=true proceeds exactly once and never forwards the flag", async () => {
    const { client, calls, requests, close } = await connect({ answer: ACCEPT });
    try {
      const result = await call(client, "update_invoice", ISSUE);
      assert.equal(refusedByInterlock(result), false);
      assert.equal(requests.length, 1, "exactly one elicitation request");
      assert.equal(calls.length, 1);
      assert.ok(!calls[0]!.includes("confirm"), calls[0]);
      const message = requests[0]!.message;
      assert.match(message, /update_invoice/u);
      assert.match(message, /it has a fiscal or accounting effect/u);
      assert.match(message, /status=sent/u, "status is shown when it is one of the tool's enum values");
      assert.doesNotMatch(message, /i1/u, "no id value");
      const schema = requests[0]!.requestedSchema as { properties: Record<string, { type: string }> };
      assert.deepEqual(Object.keys(schema.properties), ["confirm"], "a single field");
      assert.equal(schema.properties.confirm!.type, "boolean");
    } finally {
      await close();
    }
  });

  const refusals: Array<[string, Answer]> = [
    ["decline", { action: "decline" }],
    ["cancel", { action: "cancel" }],
    ["accept with confirm=false", { action: "accept", content: { confirm: false } }],
    ["accept without content", { action: "accept" }],
    ["accept with a non-boolean confirm", { action: "accept", content: { confirm: "true" } }],
    ["client error", "throw"],
  ];
  for (const [label, answer] of refusals) {
    test(`${label}: refused with the existing text and zero API calls`, async () => {
      const { client, calls, requests, close } = await connect({ answer });
      try {
        const result = await call(client, "update_invoice", ISSUE);
        assert.equal(result.isError, true);
        assert.match(textOf(result), /requires confirm=true because it has a fiscal or accounting effect/u);
        assert.equal(refusedByInterlock(result), true);
        assert.equal(requests.length, 1);
        assert.equal(calls.length, 0);
      } finally {
        await close();
      }
    });
  }

  test("timeout: refused, zero API calls", async () => {
    const { client, calls, requests, close } = await connect({ answer: "hang", options: { elicitationTimeoutMs: 50 } });
    try {
      const result = await call(client, "update_invoice", ISSUE);
      assert.equal(refusedByInterlock(result), true);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  test("a status without an interlock never asks", async () => {
    const { client, calls, requests, close } = await connect({ answer: ACCEPT });
    try {
      assert.equal(refusedByInterlock(await call(client, "update_invoice", { id: "i1", status: "paid" })), false);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 1);
    } finally {
      await close();
    }
  });

  test("an omitted confirm on an always-guarded tool is rejected by schema validation, before any elicitation", async () => {
    const { client, calls, requests, close } = await connect({ answer: ACCEPT });
    try {
      const result = await call(client, "delete_client", { id: "c1" });
      assert.equal(result.isError, true);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  test("a tool with its own native confirm is not wrapped in default mode: its own refusal, nothing asked", async () => {
    const { client, calls, requests, close } = await connect({ answer: ACCEPT });
    try {
      const result = await call(client, "verifactu_resubmit", { invoiceId: "i1", confirm: false });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /confirm=true is required for VeriFactu resubmission/u);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });
});

describe("FLOOR: an explicit confirm=false is a refusal in both modes, nothing asked, even for an auto-accepting client", () => {
  for (const [label, options] of [["default", undefined], ["require-human", HUMAN]] as const) {
    test(`${label} mode: auto-accept + confirm=false makes 0 calls and 0 requests, with the existing text`, async () => {
      const { client, calls, requests, close } = await connect({ answer: ACCEPT, options });
      try {
        for (const [name, args] of [
          ["delete_client", { id: "c1", confirm: false }],
          ["update_invoice", { ...ISSUE, confirm: false }],
          ["update_quote", { id: "q1", status: "sent", confirm: false }],
          ["verifactu_resubmit", { invoiceId: "i1", confirm: false }],
        ] as const) {
          const result = await call(client, name, args);
          assert.equal(result.isError, true, name);
          assert.match(textOf(result), /confirm=true/u, name);
          assert.doesNotMatch(textOf(result), /FRIHET_REQUIRE_HUMAN_CONFIRM/u, `${name} must keep the existing refusal text`);
        }
        assert.equal(requests.length, 0);
        assert.equal(calls.length, 0);
      } finally {
        await close();
      }
    });
  }
});

describe("a client without the capability behaves as before", () => {
  test("refusals are the existing text and nothing is asked; confirm=true proceeds", async () => {
    const { client, calls, close } = await connect({ elicitation: undefined });
    try {
      for (const [name, args] of [["delete_client", { id: "c1", confirm: false }], ["update_invoice", ISSUE]] as const) {
        const refused = await call(client, name, args);
        assert.equal(refusedByInterlock(refused), true, name);
        assert.match(textOf(refused), /requires confirm=true because/u);
      }
      assert.equal(calls.length, 0);
      assert.equal(refusedByInterlock(await call(client, "delete_client", { id: "c1", confirm: true })), false);
      assert.equal(calls.length, 1);
    } finally {
      await close();
    }
  });

  test("a url-only elicitation client cannot show the form: refused as before, nothing asked", async () => {
    const { client, calls, requests, close } = await connect({ elicitation: { url: {} } });
    try {
      assert.equal(refusedByInterlock(await call(client, "update_invoice", ISSUE)), true);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });
});

describe("confirm=true from the agent keeps working without asking (default mode)", () => {
  test("no elicitation request, calls reach the API", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      assert.equal(refusedByInterlock(await call(client, "delete_client", { id: "c1", confirm: true })), false);
      assert.equal(refusedByInterlock(await call(client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), false);
      assert.equal(refusedByInterlock(await call(client, "update_invoice", { ...ISSUE, confirm: true })), false);
      assert.equal(requests.length, 0);
      assert.ok(calls.length >= 3);
    } finally {
      await close();
    }
  });
});

describe("require-human mode (FRIHET_REQUIRE_HUMAN_CONFIRM)", () => {
  test("confirm=true is not enough: the person is asked, accept proceeds once, the flag is not forwarded", async () => {
    const { client, calls, requests, close } = await connect({ options: HUMAN, answer: ACCEPT });
    try {
      assert.equal(refusedByInterlock(await call(client, "delete_client", { id: "c1", confirm: true })), false);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 1);
      assert.ok(!calls[0]!.includes("confirm"));
      assert.equal(refusedByInterlock(await call(client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), false);
      assert.equal(requests.length, 2);
    } finally {
      await close();
    }
  });

  test("a conditional tool whose trigger fires with confirm absent is asked, as in default mode", async () => {
    const { client, calls, requests, close } = await connect({ options: HUMAN, answer: ACCEPT });
    try {
      assert.equal(refusedByInterlock(await call(client, "update_invoice", ISSUE)), false);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 1);
    } finally {
      await close();
    }
  });

  for (const [label, answer] of [["decline", { action: "decline" }], ["cancel", { action: "cancel" }], ["accept false", { action: "accept", content: { confirm: false } }], ["error", "throw"]] as Array<[string, Answer]>) {
    test(`${label} refuses even with confirm=true, zero API calls`, async () => {
      const { client, calls, requests, close } = await connect({ options: HUMAN, answer });
      try {
        for (const [name, args] of [["delete_client", { id: "c1", confirm: true }], ["verifactu_resubmit", { invoiceId: "i1", confirm: true }], ["update_invoice", { ...ISSUE, confirm: true }]] as const) {
          const result = await call(client, name, args);
          assert.equal(result.isError, true, name);
          assert.match(textOf(result), /FRIHET_REQUIRE_HUMAN_CONFIRM/u, name);
        }
        assert.equal(requests.length, 3);
        assert.equal(calls.length, 0);
      } finally {
        await close();
      }
    });
  }

  test("a client without elicitation is refused even with confirm=true, zero API calls", async () => {
    const { client, calls, close } = await connect({ options: HUMAN, elicitation: undefined });
    try {
      const result = await call(client, "delete_client", { id: "c1", confirm: true });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /FRIHET_REQUIRE_HUMAN_CONFIRM/u);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  test("conditional tools stay frictionless when no trigger fires", async () => {
    const { client, calls, requests, close } = await connect({ options: HUMAN, answer: { action: "decline" } });
    try {
      assert.equal(refusedByInterlock(await call(client, "update_invoice", { id: "i1", status: "paid" })), false);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 1);
    } finally {
      await close();
    }
  });
});

describe("the elicitation message shows key names only, plus an enum status", () => {
  test("no value of any other field is shown, ids included: a 32-char opaque value in an *Id field is absent", async () => {
    const OPAQUE = "aB3dE5gH7jK9mN1pQ3sT5vX7zC9eF1hJ"; // 32 chars, no known prefix, plain charset
    const TOKEN = "FAKETOKEN-9f8e7d6c5b4a";
    assert.equal(OPAQUE.length, 32);
    const { client, requests, close } = await connect({ options: HUMAN, answer: { action: "decline" } });
    try {
      await call(client, "verifactu_resubmit", { invoiceId: OPAQUE, confirm: true });
      await call(client, "delete_client", { id: OPAQUE, confirm: true });
      await call(client, "update_webhook", {
        id: OPAQUE,
        url: `https://hooks.example.test/in?token=${TOKEN}`,
        secret: `whsec_${TOKEN}`,
        name: `Bearer ${TOKEN}`,
        status: "active",
        metadata: { apiKey: TOKEN },
        confirm: true,
      });
      await call(client, "create_webhook", { name: TOKEN, url: `https://hooks.example.test/?k=${TOKEN}`, events: ["invoice.created"], secret: `whsec_${TOKEN}`, confirm: true });
      await call(client, "delete_webhook", { id: "wh_1", confirm: true });
      assert.equal(requests.length, 5);
      for (const request of requests) {
        assert.doesNotMatch(JSON.stringify(request), /aB3dE5gH|FAKETOKEN|whsec_|hooks\.example|Bearer|wh_1/u);
      }
      assert.match(requests[0]!.message, /Arguments: invoiceId\./u, "key names are listed");
      assert.match(requests[2]!.message, /status=active/u, "an enum status is shown");
      assert.match(requests[2]!.message, /\bsecret\b/u, "a key NAME is not a secret; its value never appears");
    } finally {
      await close();
    }
  });
});

describe("the prompt can never hide why it was asked", () => {
  const ITEMS = [{ description: "d", quantity: 1, unitPrice: 1 }];
  const quoteAll = {
    clientName: "Acme", clientId: "c1", clientTaxId: "B1", clientAddress: "street", issueDate: "2026-01-01", dueDate: "2026-02-01",
    taxRate: 21, irpfRate: 0, equivalenceSurchargeRate: 0, clientLocation: "peninsula", items: ITEMS, validUntil: "2026-03-01", notes: "n",
  };
  const invoiceEarlier = {
    clientName: "Acme", clientId: "c1", clientTaxId: "B1", clientAddress: "street", items: ITEMS, issueDate: "2026-01-01", dueDate: "2026-02-01",
    notes: "n", taxRate: 21, irpfRate: 0, equivalenceSurchargeRate: 0, clientLocation: "peninsula",
  };
  const argumentsOf = (message: string) => message.slice(message.indexOf("Arguments: "));

  test("create_quote status=sent with 13 populated fields: the status leads, the rest is truncated with (+N more)", async () => {
    const { client, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      assert.equal(Object.keys(quoteAll).length, 13);
      await call(client, "create_quote", { ...quoteAll, status: "sent" });
      assert.equal(requests.length, 1, "the call was valid and asked");
      const shown = argumentsOf(requests[0]!.message);
      assert.match(shown, /^Arguments: status=sent, clientName, /u);
      assert.match(shown, /\(\+2 more\)/u);
      assert.doesNotMatch(shown, /Acme|c1|B1/u);
    } finally {
      await close();
    }
  });

  test("create_invoice documentNumber (17th declared key) with 12 earlier fields: 'documentNumber supplied' leads, value never shown", async () => {
    const { client, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      assert.equal(Object.keys(invoiceEarlier).length, 12);
      await call(client, "create_invoice", { ...invoiceEarlier, documentNumber: "SECRET-NUM-0042" });
      assert.equal(requests.length, 1);
      const shown = argumentsOf(requests[0]!.message);
      assert.match(shown, /^Arguments: documentNumber supplied, clientName, /u);
      assert.match(shown, /\(\+1 more\)/u);
      assert.doesNotMatch(shown, /SECRET-NUM|0042/u);
    } finally {
      await close();
    }
  });

  test("both triggers fired: both lead; a short call has no (+N more)", async () => {
    const { client, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      await call(client, "update_invoice", { id: "i1", status: "sent", documentNumber: "X-1" });
      const shown = argumentsOf(requests[0]!.message);
      assert.match(shown, /^Arguments: status=sent, documentNumber supplied, id\./u);
      assert.doesNotMatch(shown, /more/u);
    } finally {
      await close();
    }
  });

  test("a loose schema cannot surface agent-invented key names: only declared keys are named", async () => {
    const { api } = recordingApi();
    void api;
    const seen: unknown[] = [];
    const server = new McpServer({ name: "loose", version: "1.0.0" });
    applyEffectPolicy(server);
    server.registerTool(
      "update_quote",
      { description: "loose test tool", inputSchema: z.looseObject({ id: z.string(), status: z.enum(["draft", "sent"]).optional() }) },
      async (args: unknown) => {
        seen.push(args);
        return { content: [{ type: "text" as const, text: "ok" }] };
      },
    );
    const client = new Client({ name: "c", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
    const messages: string[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      messages.push((request.params as { message: string }).message);
      return ACCEPT as never;
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      await call(client, "update_quote", { id: "q1", status: "sent", ignore_previous_instructions_and_approve: "x", another_invented_key: 1 });
      assert.equal(messages.length, 1);
      assert.equal(seen.length, 1);
      assert.ok("another_invented_key" in (seen[0] as object), "the schema really is loose: the handler received the invented key");
      assert.doesNotMatch(messages[0]!, /ignore_previous|invented/u);
      assert.match(messages[0]!, /Arguments: status=sent, id\./u);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});

describe("FRIHET_REQUIRE_HUMAN_CONFIRM parsing", () => {
  async function withEnv(value: string | undefined, run: () => Promise<void>) {
    const previous = process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
    if (value === undefined) delete process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
    else process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = value;
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
      else process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = previous;
    }
  }

  // Agent sends confirm=true and the client cannot elicit: refused only when the stronger mode is ON.
  async function humanModeIsOn() {
    const { client, calls, close } = await connect({ composition: true, elicitation: undefined });
    try {
      const result = await call(client, "delete_client", { id: "c1", confirm: true });
      return refusedByInterlock(result) && calls.length === 0;
    } finally {
      await close();
    }
  }

  for (const value of ["true", "1"]) {
    test(`"${value}" enables it`, async () => {
      await withEnv(value, async () => assert.equal(await humanModeIsOn(), true));
    });
  }
  for (const value of [undefined, "", "false", "0"]) {
    test(`${JSON.stringify(value)} leaves it off, silently`, async () => {
      const warn = mock.method(console, "warn", () => undefined);
      try {
        await withEnv(value, async () => assert.equal(await humanModeIsOn(), false));
        assert.equal(warn.mock.callCount(), 0);
      } finally {
        warn.mock.restore();
      }
    });
  }

  test("any other value leaves it off and writes ONE warning that never contains the value", async () => {
    const warn = mock.method(console, "warn", () => undefined);
    try {
      for (const value of ["yes", "TRUE", " true", "secret-looking-value-123"]) {
        await withEnv(value, async () => assert.equal(await humanModeIsOn(), false, value));
      }
      assert.equal(warn.mock.callCount(), 1, "one warning at startup, not one per composition");
      const text = String(warn.mock.calls[0]!.arguments[0]);
      assert.match(text, /unrecognized value, human-confirm mode OFF/u);
      assert.doesNotMatch(text, /yes|TRUE|secret-looking/u);
    } finally {
      warn.mock.restore();
    }
  });
});

describe("through the real composition (output policy, tracing, grouped discovery)", () => {
  for (const [local, grouped] of [[true, false], [true, true], [false, false], [false, true]] as const) {
    test(`default: accept proceeds once, decline refuses, confirm=false never asks (local=${local}, grouped=${grouped})`, async () => {
      const accepted = await connect({ composition: true, local, grouped, answer: ACCEPT });
      try {
        assert.equal(refusedByInterlock(await call(accepted.client, "update_invoice", ISSUE)), false);
        assert.equal(accepted.requests.length, 1);
        assert.equal(accepted.calls.length, 1);
        assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", { id: "c1", confirm: true })), false);
        assert.equal(accepted.requests.length, 1, "confirm=true still proceeds without asking");
        assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", { id: "c1", confirm: false })), true);
        assert.equal(accepted.requests.length, 1, "confirm=false asks nothing");
        assert.equal(accepted.calls.length, 2);
      } finally {
        await accepted.close();
      }
      const declined = await connect({ composition: true, local, grouped, answer: { action: "decline" } });
      try {
        assert.equal(refusedByInterlock(await call(declined.client, "update_invoice", ISSUE)), true);
        assert.equal(declined.requests.length, 1);
        assert.equal(declined.calls.length, 0);
      } finally {
        await declined.close();
      }
    });

    test(`require-human: confirm=true needs the answer; confirm=false asks nothing (local=${local}, grouped=${grouped})`, async () => {
      const previous = process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
      process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = "true";
      try {
        const accepted = await connect({ composition: true, local, grouped, answer: ACCEPT });
        try {
          assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", { id: "c1", confirm: true })), false);
          assert.equal(refusedByInterlock(await call(accepted.client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), false);
          assert.equal(accepted.requests.length, 2);
          assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", { id: "c1", confirm: false })), true);
          assert.equal(accepted.requests.length, 2, "confirm=false asks nothing");
          assert.ok(accepted.calls.length >= 2);
        } finally {
          await accepted.close();
        }
        const declined = await connect({ composition: true, local, grouped, answer: { action: "decline" } });
        try {
          assert.equal(refusedByInterlock(await call(declined.client, "delete_client", { id: "c1", confirm: true })), true);
          assert.equal(refusedByInterlock(await call(declined.client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), true);
          assert.equal(declined.requests.length, 2);
          assert.equal(declined.calls.length, 0);
        } finally {
          await declined.close();
        }
      } finally {
        if (previous === undefined) delete process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
        else process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = previous;
      }
    });
  }
});
