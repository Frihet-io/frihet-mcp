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
 * write, and Claude's tools that lack one are tracked as a pending contract
 * decision (see docs/effect-policy.md).
 */

import { z } from "zod/v4";
import { confirmationRequiredError } from "./tools/shared.js";

export type EffectClass =
  | "reversible_modify"
  | "permanent_delete"
  | "external_communication"
  | "fiscal_effect"
  | "privilege_change";

interface WriteEffect {
  readonly effect: EffectClass;
  /**
   * `confirm`: a call without `confirm === true` is refused before the handler.
   * `conditional`: the same refusal, but only when `when.field` holds one of
   * `when.values` (status "sent" issues a numbered invoice); every other call,
   * drafts included, is untouched and `confirm` stays optional.
   */
  readonly interlock: "confirm" | "conditional" | "none";
  readonly when?: { readonly field: string; readonly values: readonly string[] };
}

const rm = (): WriteEffect => ({ effect: "reversible_modify", interlock: "none" });
const guarded = (effect: EffectClass): WriteEffect => ({ effect, interlock: "confirm" });
const unguarded = (effect: EffectClass): WriteEffect => ({ effect, interlock: "none" });
const whenStatus = (effect: EffectClass, ...values: string[]): WriteEffect => ({
  effect,
  interlock: "conditional",
  when: { field: "status", values },
});

/**
 * Every non-read tool of the general composition. A new write tool that is not
 * listed here fails `effect-policy.test.ts`, so it cannot ship unclassified.
 * Reads are not listed: they are identified by the effective `readOnlyHint`.
 */
export const WRITE_EFFECTS: Readonly<Record<string, WriteEffect>> = {
  // permanent_delete
  delete_invoice: guarded("permanent_delete"),
  delete_quote: guarded("permanent_delete"),
  delete_expense: guarded("permanent_delete"),
  delete_client: guarded("permanent_delete"),
  delete_client_contact: guarded("permanent_delete"),
  delete_client_note: guarded("permanent_delete"),
  delete_product: guarded("permanent_delete"),
  delete_vendor: guarded("permanent_delete"),
  delete_webhook: guarded("permanent_delete"),
  delete_deposit: guarded("permanent_delete"),
  delete_time_entry: guarded("permanent_delete"),
  delete_recurring_invoice: guarded("permanent_delete"),
  frihet_portal_domain_remove: guarded("permanent_delete"),

  // external_communication
  send_invoice: guarded("external_communication"),
  send_quote: guarded("external_communication"),
  send_einvoice: guarded("external_communication"),
  run_recurring_now: guarded("external_communication"),
  gestoria_message_send: guarded("external_communication"),
  gestoria_template_bulk_send: guarded("external_communication"),
  // A caller-supplied url receives business events: data egress to any endpoint.
  create_webhook: guarded("external_communication"),
  update_webhook: guarded("external_communication"),
  // Open-world but no interlock: a synthetic event to an endpoint the workspace
  // already configured, and an idempotent channel resync.
  test_webhook: unguarded("external_communication"),
  sync_channel: unguarded("external_communication"),
  // status "sent" marks a quote as sent, bypassing send_quote's recipient-bound path.
  create_quote: whenStatus("external_communication", "sent"),
  update_quote: whenStatus("external_communication", "sent"),

  // fiscal_effect
  issue_invoice: guarded("fiscal_effect"),
  verifactu_resubmit: guarded("fiscal_effect"),
  face_submit: guarded("fiscal_effect"),
  ticketbai_submit: guarded("fiscal_effect"),
  ksef_submit: guarded("fiscal_effect"),
  refund_deposit: guarded("fiscal_effect"),
  refund_sale: guarded("fiscal_effect"),
  match_transaction_to_invoice: guarded("fiscal_effect"),
  frihet_gl_entry_approve: guarded("fiscal_effect"),
  frihet_gl_entry_reject: guarded("fiscal_effect"),
  period_close: guarded("fiscal_effect"),
  period_reopen: guarded("fiscal_effect"),
  create_credit_note: unguarded("fiscal_effect"),
  // status "sent" makes the backend issue the invoice synchronously (numbering,
  // counter) and "cancelled" is the effect delete_invoice guards.
  create_invoice: whenStatus("fiscal_effect", "sent", "cancelled"),
  update_invoice: whenStatus("fiscal_effect", "sent", "cancelled"),

  // privilege_change
  invite_team_member: guarded("privilege_change"),
  update_team_member_role: guarded("privilege_change"),
  remove_team_member: guarded("privilege_change"),

  // reversible_modify: approvals that are decisions, not deletions.
  leave_approve: guarded("reversible_modify"),
  leave_reject: guarded("reversible_modify"),

  // reversible_modify: low risk, deliberately frictionless.
  duplicate_invoice: rm(),
  mark_invoice_paid: rm(),
  apply_late_fee: rm(),
  create_expense: rm(),
  update_expense: rm(),
  create_client: rm(),
  update_client: rm(),
  create_client_contact: rm(),
  log_client_activity: rm(),
  create_client_note: rm(),
  create_product: rm(),
  update_product: rm(),
  create_vendor: rm(),
  update_vendor: rm(),
  create_deposit: rm(),
  update_deposit: rm(),
  apply_deposit: rm(),
  einvoice_export: rm(),
  create_reservation: rm(),
  update_kitchen_ticket: rm(),
  categorize_transaction: rm(),
  create_time_entry: rm(),
  update_time_entry: rm(),
  create_recurring_invoice: rm(),
  update_recurring_invoice: rm(),
  pause_recurring_invoice: rm(),
  resume_recurring_invoice: rm(),
  gestoria_template_create: rm(),
  // Adding a domain asks the hosting provider to serve it and is undone by
  // frihet_portal_domain_remove, which is guarded because removal takes the
  // white-label portal down for clients. The onboarding-link tool only returns a
  // link and sends no email; the caller delivers it.
  frihet_portal_domain_add: rm(),
  frihet_portal_domain_verify: rm(),
  frihet_portal_onboard_link_generate: rm(),
  frihet_bank_rule_create: rm(),
  leave_request_create: rm(),
  leave_cancel: rm(),
  attendance_clock_in: rm(),
  attendance_clock_out: rm(),
};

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

function conditionalField(when: NonNullable<WriteEffect["when"]>) {
  const values = when.values.join(" or ");
  return z
    .boolean()
    .optional()
    .describe(
      `Optional; must be true only when ${when.field} is ${values}. Omit it for drafts and every other value. ${SAFE_USE}`,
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

// Compare the way a backend that normalizes would: "SENT" or " sent " is still sent.
const normalized = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : value);

/**
 * Wrap `server.registerTool` so every guarded tool refuses a call without
 * `confirm === true` BEFORE its handler runs. Install it last (just before the
 * tools are registered): it then sees each tool's config first, so the
 * `confirm` field it adds is visible to grouped discovery, and its check is the
 * innermost one, so nothing downstream can strip the flag first.
 *
 * - `confirm` tools: required boolean, refused unless exactly `true`.
 * - `conditional` tools: optional boolean, required only when the status holds a
 *   risky value; drafts and other values pass with no friction.
 * - A tool that already declares its own `confirm` is registered untouched: its
 *   handler keeps its own refusal text (the SDK already rejects non-booleans).
 * - A guarded tool whose schema cannot take the field fails registration.
 */
export function applyEffectPolicy(server: unknown): void {
  const target = server as {
    registerTool: (name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => unknown;
  };
  const registerTool = target.registerTool.bind(target);
  target.registerTool = (name, config, handler) => {
    const entry = Object.hasOwn(WRITE_EFFECTS, name) ? WRITE_EFFECTS[name] : undefined;
    if (entry === undefined || entry.interlock === "none") return registerTool(name, config, handler);
    if ("confirm" in (shapeOf(config.inputSchema) ?? {})) return registerTool(name, config, handler);

    const when = entry.interlock === "conditional" ? entry.when : undefined;
    if (entry.interlock === "conditional" && when === undefined) {
      throw new Error(`effect-policy: ${name} is conditional without a condition`);
    }
    const suffix = when
      ? ` Setting ${when.field} to ${when.values.join(" or ")} requires confirm=true (local interlock; set only after the user authorizes this exact action). ` +
        `/ Poner ${when.field} en ${when.values.join(" o ")} requiere confirm=true (cierre local; solo tras la autorizacion expresa del usuario).`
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

    return registerTool(name, finalConfig, (args: unknown, extra: unknown) => {
      const input = (args ?? {}) as Record<string, unknown>;
      const risky = when === undefined || when.values.includes(normalized(input[when.field]) as string);
      if (risky && input.confirm !== true) {
        return confirmationRequiredError(refusal(when ? ` with ${when.field}=${String(normalized(input[when.field]))}` : ""));
      }
      // The flag belongs to this layer; handlers that forward their input must not see it.
      const forwarded = { ...input };
      delete forwarded.confirm;
      return handler(forwarded, extra);
    });
  };
}
