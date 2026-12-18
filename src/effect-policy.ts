/**
 * Effect policy: which tools may change the world, and the interlock each one
 * must satisfy before the handler (and so the API client) runs.
 *
 * What this module guarantees, and what it does not:
 *
 * - `confirm: true` is a LOCAL INTERLOCK. It stops a tool call that never
 *   carried the flag (a guessed call, a retry, a stale plan) from reaching the
 *   API. It is NOT proof that a person approved anything: the model fills the
 *   field itself, so a model that wants to can always send `true`. Do not read
 *   it as consent, and do not add a "consent token" the model could forge.
 * - Annotations (`destructiveHint`, `openWorldHint`, ...) are advisory hints for
 *   clients. They authorize nothing and are not checked here. `openWorldHint`
 *   alone does not make a tool destructive (`test_webhook` is open-world and
 *   deliberately has no interlock).
 * - `tools/list` is a projection of the registry, not an ACL. Whatever is
 *   registered is callable by name; profiles that withhold a tool never
 *   register it, so the SDK refuses the call before any handler runs.
 * - Authentication, scope, tenant and per-resource authorization are the
 *   backend's job (Frihet ERP). The MCP server forwards the caller's
 *   credential and surfaces the API's refusal as a sanitized error.
 *
 * Where it applies: every composition except the reviewed OpenAI and Claude
 * profiles. Those two have frozen reviewed descriptors, so this module adds no
 * input field there; OpenAI's profile enforces its own `confirm` on every
 * write, and the Claude profile has NO MCP-side interlock for the tools that
 * lack one (a pending contract decision, see docs/effect-policy.md).
 *
 * Human confirmation (pilot, general compositions only): when the connected
 * client declared the MCP `elicitation` capability, a guarded call that reaches
 * the handler without `confirm === true` asks the HUMAN through the client UI
 * (one boolean "confirm") instead of being refused, but only where today's answer is "refuse, ask for
 * confirm" (a conditional tool whose trigger fires with `confirm` ABSENT). An explicit `confirm: false` stays
 * a refusal with nothing asked. Tools that declare their own `confirm` keep their own handler and are
 * covered only by the stronger mode. `confirm: true` from the
 * agent still proceeds exactly as before, so nothing here is weaker than the
 * interlock. With FRIHET_REQUIRE_HUMAN_CONFIRM=true the human answer is required
 * even when the agent sent `confirm: true`, and a client that cannot elicit is
 * refused. See docs/effect-policy.md "Human confirmation via elicitation".
 *
 * Ordering: the check runs before the handler and so before the API client.
 * Tracing (`traceMCPTool`) wraps the handler inside this check, so a refused
 * call is not traced; only calls that reach the handler are.
 */

import { ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import { confirmationRequiredError } from "./tools/shared.js";
import { WRITE_EFFECTS, type EffectClass, type Trigger, type WriteEffect } from "./write-effects.js";

// Re-exported so every existing importer of `./effect-policy.js` keeps working.
export { WRITE_EFFECTS, type EffectClass, type WriteEffect };

const EFFECT_TEXT: Readonly<Record<EffectClass, string>> = {
  reversible_modify: "it changes a Frihet record",
  permanent_delete: "it permanently deletes data",
  external_communication: "it sends or triggers communication outside Frihet",
  fiscal_effect: "it has a fiscal or accounting effect",
  privilege_change: "it changes who can access the workspace",
};


const SAFE_USE =
  "A local interlock, not proof of human approval: set it only after the user has explicitly authorized this exact action. " +
  "/ Cierre local, no prueba de aprobacion humana: usalo solo tras la autorizacion expresa del usuario para esta accion.";

const CONFIRM_FIELD = z.boolean().describe(`Must be true to proceed. ${SAFE_USE}`);

const describeTrigger = (trigger: Trigger) =>
  trigger.rule === "present"
    ? `${trigger.field} is supplied`
    : trigger.rule === "in"
      ? `${trigger.field} is set to ${trigger.values.join(" or ")}`
      : `${trigger.field} is set to anything other than ${trigger.values.join(" or ")}`;

function conditionalField(when: readonly Trigger[]) {
  return z
    .boolean()
    .optional()
    .describe(
      `Optional; must be true only when ${when.map(describeTrigger).join(" or ")}. Omit it otherwise. ${SAFE_USE}`,
    );
}

type Shape = Record<string, unknown>;

// Structural checks only: the Worker bundle can carry its own copy of zod, so
// `instanceof z.ZodObject` is not reliable across hosts.
function shapeOf(schema: unknown): Shape | undefined {
  if (schema === null || typeof schema !== "object") return undefined;
  const shape = (schema as { shape?: unknown }).shape;
  if (shape !== null && typeof shape === "object") return shape as Shape;
  return Object.getPrototypeOf(schema) === Object.prototype ? (schema as Shape) : undefined;
}

function withConfirm(name: string, schema: unknown, field: unknown): unknown {
  const extend = (schema as { extend?: unknown } | null)?.extend;
  if (typeof extend === "function") {
    return (extend as (shape: Shape) => unknown).call(schema, { confirm: field });
  }
  if (schema !== undefined && shapeOf(schema) === schema) return { ...(schema as Shape), confirm: field };
  // Fail closed: skipping would leave a guarded tool open, and a synthesized
  // schema would not match a handler written for no input.
  throw new Error(`effect-policy: cannot add a confirm input to ${name}`);
}

// Compare the way a backend that normalizes would: "DRAFT" or " draft " is still draft.
const normalized = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : value);

/** The first trigger that fires for this input, or undefined. Absent (undefined) never fires `except`. */
function firedTrigger(when: readonly Trigger[], input: Record<string, unknown>): Trigger | undefined {
  return when.find((trigger) => {
    const value = input[trigger.field];
    if (value === undefined) return false;
    if (trigger.rule === "present") return true;
    const listed = trigger.values.includes(normalized(value) as string);
    return trigger.rule === "in" ? listed : !listed;
  });
}

export interface EffectPolicyOptions {
  /** Stronger mode: a human answer via elicitation is required even when the agent sent confirm=true. Default: env FRIHET_REQUIRE_HUMAN_CONFIRM is exactly "true" or "1", else off (any other non-empty value other than "false"/"0" warns once and stays off). */
  readonly requireHumanConfirm?: boolean;
  /** How long to wait for the human before refusing. Default 120000. */
  readonly elicitationTimeoutMs?: number;
}

let warnedEnv = false;
/** Exactly "true"/"1" enable; unset, "", "false", "0" disable; anything else warns once (never echoing the value) and stays OFF. */
function envRequiresHuman(): boolean {
  // Same env access as tool-exposure.ts: this module is also compiled for the Worker (no Node types).
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  const raw = g.process?.env?.FRIHET_REQUIRE_HUMAN_CONFIRM;
  if (raw === "true" || raw === "1") return true;
  if (raw !== undefined && raw !== "" && raw !== "false" && raw !== "0" && !warnedEnv) {
    warnedEnv = true;
    console.warn("frihet-mcp: FRIHET_REQUIRE_HUMAN_CONFIRM has an unrecognized value, human-confirm mode OFF.");
  }
  return false;
}

const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/u;

/** The enum values of a schema field (through optional/nullable wrappers), or undefined when it is not an enum. */
function enumValues(field: unknown): readonly string[] | undefined {
  let current = field as { unwrap?: () => unknown; options?: unknown } | undefined;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    if (Array.isArray(current.options) && current.options.every((value) => typeof value === "string")) return current.options as string[];
    if (typeof current.unwrap !== "function") return undefined;
    current = current.unwrap() as typeof current;
  }
  return undefined;
}

interface SummaryView {
  /** Keys the tool's own schema declares: anything else the agent sends is never named. */
  readonly declared: ReadonlySet<string>;
  readonly statusValues: readonly string[] | undefined;
  /** Triggers that fired for this call; they are listed FIRST so the prompt can never hide why it was asked. */
  readonly fired: readonly Trigger[];
}

const MAX_SUMMARY_PARTS = 12;

/**
 * What the person is shown: the FIRED trigger(s) first (`status=sent` when the value is one of the tool's enum
 * values, `documentNumber supplied` without its value), then the other argument KEY NAMES the tool declares, then
 * "(+N more)" when truncated. No other value is shown, ids included.
 */
function summarize(input: Record<string, unknown>, view: SummaryView): string {
  const parts: string[] = [];
  const named = new Set<string>(["confirm"]);
  for (const trigger of view.fired) {
    const value = input[trigger.field];
    if (named.has(trigger.field) || !SAFE_KEY.test(trigger.field)) continue;
    named.add(trigger.field);
    if (trigger.rule === "present") parts.push(`${trigger.field} supplied`);
    else if (trigger.field === "status" && typeof value === "string" && view.statusValues?.includes(value) === true) parts.push(`status=${value}`);
    else parts.push(trigger.field);
  }
  const others = Object.keys(input)
    .filter((key) => !named.has(key) && input[key] !== undefined && view.declared.has(key) && SAFE_KEY.test(key))
    .map((key) => (key === "status" && typeof input[key] === "string" && view.statusValues?.includes(input[key] as string) === true ? `status=${input[key] as string}` : key));
  const room = Math.max(0, MAX_SUMMARY_PARTS - parts.length);
  parts.push(...others.slice(0, room));
  if (others.length > room) parts.push(`(+${others.length - room} more)`);
  return parts.length ? parts.join(", ") : "(none)";
}

type Human = "approved" | "denied" | "unavailable";
type Extra = { sendRequest?: (...args: unknown[]) => Promise<unknown>; signal?: AbortSignal } | undefined;

/** Ask the person through the client. "unavailable": the client cannot elicit (no request was sent). Anything but an explicit accept with confirm === true is "denied". */
async function askHuman(server: unknown, name: string, effect: EffectClass, input: Record<string, unknown>, view: SummaryView, extra: Extra, timeoutMs: number): Promise<Human> {
  const caps = (server as { server?: { getClientCapabilities?: () => { elicitation?: { form?: unknown; url?: unknown } } | undefined } })
    .server?.getClientCapabilities?.()?.elicitation;
  // An empty elicitation object means form mode (spec); url-only clients cannot show this.
  if (!caps || typeof extra?.sendRequest !== "function" || (caps.form === undefined && caps.url !== undefined)) return "unavailable";
  const message =
    `Frihet MCP: the agent wants to run ${name} because ${EFFECT_TEXT[effect]}. Arguments: ${summarize(input, view)}. ` +
    "Approve only if you asked for exactly this action.";
  try {
    const result = (await extra.sendRequest(
      {
        method: "elicitation/create",
        params: {
          mode: "form",
          message,
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: "Approve this action", default: false } },
            required: ["confirm"],
          },
        },
      },
      ElicitResultSchema,
      { timeout: timeoutMs, signal: extra.signal },
    )) as { action: string; content?: Record<string, unknown> };
    return result.action === "accept" && result.content?.confirm === true ? "approved" : "denied";
  } catch {
    return "denied"; // client error, timeout, abort: never proceed
  }
}

/**
 * Wrap `server.registerTool` so every guarded tool refuses a call without
 * `confirm === true` BEFORE its handler, and so before the API client, runs.
 * Installed just before the tools register, it is the first wrapper to see each
 * tool's config, so the `confirm` field it adds is visible to grouped discovery.
 * At call time its check runs first; the tracing wrapper sits between it and the
 * handler, so a refused call is not traced (only calls that reach the handler are).
 *
 * - `confirm` tools: required boolean, refused unless exactly `true`.
 * - `conditional` tools: optional boolean, required when a trigger fires (invoices:
 *   status sent or cancelled; quotes: any status but draft; a supplied documentNumber).
 *   Everything else passes
 *   with no friction.
 * - A tool that already declares its own `confirm` is registered untouched: its
 *   handler keeps its own refusal text (the SDK already rejects non-booleans).
 * - A guarded tool whose schema cannot take the field fails registration.
 */
export function applyEffectPolicy(server: unknown, options: EffectPolicyOptions = {}): void {
  const humanMode = options.requireHumanConfirm ?? envRequiresHuman();
  const timeoutMs = options.elicitationTimeoutMs ?? 120_000;
  const target = server as {
    registerTool: (name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => unknown;
  };
  const registerTool = target.registerTool.bind(target);
  target.registerTool = (name, config, handler) => {
    const entry = Object.hasOwn(WRITE_EFFECTS, name) ? WRITE_EFFECTS[name] : undefined;
    if (entry === undefined || entry.interlock === "none") return registerTool(name, config, handler);
    const humanRefusal = (trigger: string) =>
      `Error: ${name}${trigger} requires the person to approve it in the client (MCP elicitation), and that approval was not given or this client cannot ask. ` +
      "This server runs with FRIHET_REQUIRE_HUMAN_CONFIRM=true: confirm=true from the agent is not enough. No request was sent. / " +
      `${name}${trigger} requiere la aprobacion de la persona en el cliente (elicitation) y no se dio o este cliente no puede pedirla. No se envio ninguna peticion.`;
    const declaredShape = shapeOf(config.inputSchema) ?? {};
    const statusValues = enumValues(declaredShape.status);
    const declared = new Set(Object.keys(declaredShape));
    if ("confirm" in (shapeOf(config.inputSchema) ?? {})) {
      // Native confirm: registered untouched (handler identity, own refusal text) unless the stronger
      // mode is on: only then does the person's answer also gate these tools, and only when the agent
      // sent confirm=true. Anything else (false, absent) keeps the handler's own refusal, nothing asked.
      if (entry.interlock !== "confirm" || !humanMode) return registerTool(name, config, handler);
      return registerTool(name, config, async (args: unknown, extra: unknown) => {
        const input = (args ?? {}) as Record<string, unknown>;
        if (input.confirm !== true) return handler(args, extra);
        const verdict = await askHuman(server, name, entry.effect, input, { declared, statusValues, fired: [] }, extra as Extra, timeoutMs);
        return verdict === "approved" ? handler(args, extra) : confirmationRequiredError(humanRefusal(""));
      });
    }
    const when = entry.interlock === "conditional" ? entry.when : undefined;
    if (entry.interlock === "conditional" && (when === undefined || when.length === 0)) {
      throw new Error(`effect-policy: ${name} is conditional without a condition`);
    }
    const suffix = when
      ? ` Requires confirm=true when ${when.map(describeTrigger).join(" or ")} (local interlock; set only after the user authorizes this exact action). ` +
        "/ Requiere confirm=true en ese caso (cierre local; solo tras la autorizacion expresa del usuario)."
      : " Requires confirm=true (local interlock; set only after the user authorizes this exact action). " +
        "/ Requiere confirm=true (cierre local; solo tras la autorizacion expresa del usuario para esta accion).";
    const finalConfig = {
      ...config,
      inputSchema: withConfirm(name, config.inputSchema, when ? conditionalField(when) : CONFIRM_FIELD),
      description: `${typeof config.description === "string" ? config.description : ""}${suffix}`,
    };
    const refusal = (trigger: string) =>
      `Error: ${name}${trigger} requires confirm=true because ${EFFECT_TEXT[entry.effect]}. ` +
      "confirm=true is a local interlock, not proof that a person approved this action: set it only after the user has explicitly authorized this exact call. " +
      "No request was sent. / " +
      `Se requiere confirm=true en ${name}${trigger}. confirm=true es un cierre local, no prueba de aprobacion humana: ` +
      "usalo solo tras la autorizacion expresa del usuario para esta llamada exacta. No se envio ninguna peticion.";

    return registerTool(name, finalConfig, async (args: unknown, extra: unknown) => {
      const input = (args ?? {}) as Record<string, unknown>;
      const fired = when === undefined ? undefined : firedTrigger(when, input);
      if (when === undefined || fired !== undefined) {
        const view: SummaryView = { declared, statusValues, fired: when === undefined ? [] : when.filter((trigger) => firedTrigger([trigger], input) !== undefined) };
        // Floor: an explicit confirm (false, null, a string...) is today's refusal and stays one, nothing asked.
        // A person is asked only where today's answer is "refuse, ask for confirm" (confirm absent), or, in the
        // stronger mode, where the agent sent confirm=true.
        const agentConfirmed = input.confirm === true;
        const mayAsk = input.confirm === undefined || (humanMode && agentConfirmed);
        if (!agentConfirmed || humanMode) {
          const verdict = mayAsk ? await askHuman(server, name, entry.effect, input, view, extra as Extra, timeoutMs) : "denied";
          if (verdict !== "approved") {
            // Never echo a caller-supplied value (a document number); a status is a short enum.
            const detail = fired === undefined ? "" : fired.rule === "present" ? ` with ${fired.field} set` : ` with ${fired.field}=${String(normalized(input[fired.field])).slice(0, 24)}`;
            return confirmationRequiredError(humanMode && agentConfirmed ? humanRefusal(detail) : refusal(detail));
          }
        }
      }
      // The flag belongs to this layer; handlers that forward their input must not see it.
      const forwarded = { ...input };
      delete forwarded.confirm;
      return handler(forwarded, extra);
    });
  };
}
