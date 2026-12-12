/**
 * Human confirmation via MCP elicitation (pilot) on top of the effect policy.
 *
 * A real SDK Client over InMemoryTransport declares the `elicitation`
 * capability and answers with a scripted handler. Every refusal asserts the API
 * double received ZERO calls and that exactly one elicitation request was made.
 * `confirm: true` from the agent is still only a local interlock; elicitation
 * is the path that reaches the person. Nothing here is weaker than that floor.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import type { IFrihetClient } from "../client-interface.js";
import { applyEffectPolicy, type EffectPolicyOptions } from "../effect-policy.js";
import { registerAllTools } from "../tools/register-all.js";
import { localMcpSurfaceComposition, registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";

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

const DELETE = { id: "c1", confirm: false };

describe("elicitation replaces the refusal when the client can ask a person", () => {
  test("accept with confirm=true proceeds exactly once and never forwards the flag", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "accept", content: { confirm: true } } });
    try {
      const result = await call(client, "delete_client", DELETE);
      assert.equal(refusedByInterlock(result), false);
      assert.equal(requests.length, 1, "exactly one elicitation request");
      assert.equal(calls.length, 1);
      assert.ok(!calls[0]!.includes("confirm"), calls[0]);
      const message = requests[0]!.message;
      assert.match(message, /delete_client/u);
      assert.match(message, /permanently deletes data/u);
      assert.match(message, /id=c1/u);
      const schema = requests[0]!.requestedSchema as { properties: Record<string, { type: string }>; required: string[] };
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
        const result = await call(client, "delete_client", DELETE);
        assert.equal(result.isError, true);
        assert.match(textOf(result), /requires confirm=true because it permanently deletes data/u);
        assert.equal((result as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], true);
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
      const result = await call(client, "delete_client", DELETE);
      assert.equal(result.isError, true);
      assert.match(textOf(result), /requires confirm=true/u);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  test("an omitted confirm on an always-guarded tool is still rejected by schema validation, before any elicitation", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "accept", content: { confirm: true } } });
    try {
      const result = await call(client, "delete_client", { id: "c1" });
      assert.equal(result.isError, true);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  test("conditional tool: a risky status asks the person; a safe one never does", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "accept", content: { confirm: true } } });
    try {
      assert.equal(refusedByInterlock(await call(client, "update_invoice", { id: "i1", status: "sent" })), false);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 1);
      assert.match(requests[0]!.message, /update_invoice/u);
      assert.match(requests[0]!.message, /status=sent/u);
      await call(client, "update_invoice", { id: "i1", status: "paid" });
      assert.equal(requests.length, 1, "no elicitation for a status without an interlock");
      assert.equal(calls.length, 2);
    } finally {
      await close();
    }
  });

  test("conditional tool: decline refuses with zero API calls", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      const result = await call(client, "update_invoice", { id: "i1", status: "sent" });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /requires confirm=true/u);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  test("a tool with its own native confirm is not wrapped in default mode: its own refusal, nothing asked", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "accept", content: { confirm: true } } });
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

  test("the elicitation message carries no secret, token or payload field", async () => {
    const TOKEN = "FAKETOKEN-9f8e7d6c5b4a";
    const { client, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      await call(client, "update_webhook", {
        id: `fri_${TOKEN}${TOKEN}`, // an id that looks like a credential is withheld
        url: `https://hooks.example.test/in?token=${TOKEN}`,
        secret: `whsec_${TOKEN}`,
        name: `Bearer ${TOKEN}`,
        metadata: { apiKey: TOKEN },
        confirm: false,
      });
      await call(client, "create_webhook", {
        name: TOKEN, url: `https://hooks.example.test/?k=${TOKEN}`, events: ["invoice.created"], secret: `whsec_${TOKEN}`, confirm: false,
      });
      await call(client, "delete_webhook", { id: "wh_1", confirm: false });
      // Known credential prefixes and over-long values in an id field are withheld too.
      for (const id of [`sk_live_${TOKEN}`.slice(0, 30), `ghp_${TOKEN}`, `eyJhbGciOi.${TOKEN}`, "x".repeat(33)]) {
        await call(client, "delete_webhook", { id, confirm: false });
      }
      assert.equal(requests.length, 7);
      for (const request of requests) {
        assert.doesNotMatch(JSON.stringify(request), /FAKETOKEN|whsec_|hooks\.example|Bearer/u);
      }
      assert.match(requests[2]!.message, /id=wh_1/u, "a plain id is still shown");
      for (const request of requests.slice(3)) assert.doesNotMatch(request.message, /id=/u);
    } finally {
      await close();
    }
  });
});

describe("a client without the capability behaves as before", () => {
  test("confirm=false refuses with the existing text and sends no elicitation; confirm=true proceeds", async () => {
    const { client, calls, close } = await connect({ elicitation: undefined });
    try {
      const refused = await call(client, "delete_client", DELETE);
      assert.equal(refused.isError, true);
      assert.match(textOf(refused), /requires confirm=true because it permanently deletes data/u);
      assert.equal((refused as { _meta?: Record<string, unknown> })._meta?.["io.frihet/confirmationRequired"], true);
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
      assert.equal((await call(client, "delete_client", DELETE)).isError, true);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });
});

describe("confirm=true from the agent keeps working without asking", () => {
  test("default mode: no elicitation request, one API call", async () => {
    const { client, calls, requests, close } = await connect({ answer: { action: "decline" } });
    try {
      assert.equal(refusedByInterlock(await call(client, "delete_client", { id: "c1", confirm: true })), false);
      assert.equal(refusedByInterlock(await call(client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), false);
      assert.equal(requests.length, 0);
      assert.ok(calls.length >= 2);
    } finally {
      await close();
    }
  });
});

describe("require-human mode (FRIHET_REQUIRE_HUMAN_CONFIRM)", () => {
  const human: EffectPolicyOptions = { requireHumanConfirm: true };

  test("confirm=true is not enough: the person is asked, accept proceeds once", async () => {
    const { client, calls, requests, close } = await connect({ options: human, answer: { action: "accept", content: { confirm: true } } });
    try {
      assert.equal(refusedByInterlock(await call(client, "delete_client", { id: "c1", confirm: true })), false);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 1);
      assert.equal(refusedByInterlock(await call(client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), false);
      assert.equal(requests.length, 2);
    } finally {
      await close();
    }
  });

  for (const [label, answer] of [["decline", { action: "decline" }], ["cancel", { action: "cancel" }], ["accept false", { action: "accept", content: { confirm: false } }], ["error", "throw"]] as Array<[string, Answer]>) {
    test(`${label} refuses even with confirm=true, zero API calls`, async () => {
      const { client, calls, requests, close } = await connect({ options: human, answer });
      try {
        for (const [name, args] of [["delete_client", { id: "c1", confirm: true }], ["verifactu_resubmit", { invoiceId: "i1", confirm: true }], ["update_invoice", { id: "i1", status: "sent", confirm: true }]] as const) {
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
    const { client, calls, close } = await connect({ options: human, elicitation: undefined });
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
    const { client, calls, requests, close } = await connect({ options: human, answer: { action: "decline" } });
    try {
      assert.equal(refusedByInterlock(await call(client, "update_invoice", { id: "i1", status: "paid" })), false);
      assert.equal(requests.length, 0);
      assert.equal(calls.length, 1);
    } finally {
      await close();
    }
  });

  test("the env var turns it on through the real composition; any other value leaves it off", async () => {
    const previous = process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
    try {
      process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = "true";
      const on = await connect({ composition: true, elicitation: undefined });
      try {
        const result = await call(on.client, "delete_client", { id: "c1", confirm: true });
        assert.equal(result.isError, true);
        assert.equal(on.calls.length, 0);
      } finally {
        await on.close();
      }
      process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = "yes";
      const off = await connect({ composition: true, elicitation: undefined });
      try {
        assert.equal(refusedByInterlock(await call(off.client, "delete_client", { id: "c1", confirm: true })), false);
        assert.equal(off.calls.length, 1);
      } finally {
        await off.close();
      }
    } finally {
      if (previous === undefined) delete process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
      else process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = previous;
    }
  });
});

describe("through the real composition (output policy, tracing, grouped discovery)", () => {
  for (const [local, grouped] of [[true, false], [true, true], [false, false], [false, true]] as const) {
    test(`accept proceeds once; decline refuses with zero calls (local=${local}, grouped=${grouped})`, async () => {
      const accepted = await connect({ composition: true, local, grouped, answer: { action: "accept", content: { confirm: true } } });
      try {
        assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", DELETE)), false);
        assert.equal(accepted.requests.length, 1);
        assert.equal(accepted.calls.length, 1);
        assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", { id: "c1", confirm: true })), false);
        assert.equal(accepted.requests.length, 1, "confirm=true still proceeds without asking");
      } finally {
        await accepted.close();
      }
      const declined = await connect({ composition: true, local, grouped, answer: { action: "decline" } });
      try {
        assert.equal(refusedByInterlock(await call(declined.client, "delete_client", DELETE)), true);
        assert.equal(declined.requests.length, 1);
        assert.equal(declined.calls.length, 0);
      } finally {
        await declined.close();
      }
    });

    test(`require-human: confirm=true needs the answer, native and policy tools alike (local=${local}, grouped=${grouped})`, async () => {
      const previous = process.env.FRIHET_REQUIRE_HUMAN_CONFIRM;
      process.env.FRIHET_REQUIRE_HUMAN_CONFIRM = "true";
      try {
        const accepted = await connect({ composition: true, local, grouped, answer: { action: "accept", content: { confirm: true } } });
        try {
          assert.equal(refusedByInterlock(await call(accepted.client, "delete_client", { id: "c1", confirm: true })), false);
          assert.equal(refusedByInterlock(await call(accepted.client, "verifactu_resubmit", { invoiceId: "i1", confirm: true })), false);
          assert.equal(accepted.requests.length, 2);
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
