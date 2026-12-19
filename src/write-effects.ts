/**
 * Write-effect classification table, split out of `effect-policy.ts` so that
 * dependency-free consumers (tool discovery, which the remote Worker loads) can
 * read it without pulling `./tools/shared.js` and, through it, `client.ts`.
 * Pure move: the table is unchanged. Keep this module free of runtime imports.
 */

export type EffectClass =
  | "reversible_modify"
  | "permanent_delete"
  | "external_communication"
  | "fiscal_effect"
  | "privilege_change";

export interface WriteEffect {
  readonly effect: EffectClass;
  /**
   * `confirm`: a call without `confirm === true` is refused before the handler.
   * `conditional`: the same refusal, but only when one `when` trigger fires;
   * every other call is untouched and `confirm` stays optional. Triggers fail
   * closed: "any status except draft" rather than a list of known-bad statuses,
   * because the backend's behaviour for the unlisted ones is not documented.
   */
  readonly interlock: "confirm" | "conditional" | "none";
  readonly when?: readonly Trigger[];
}

/**
 * `except`: the field is present with any value outside `values` (fail closed).
 * `in`: the field is present with one of `values` (only for values with documented backend evidence).
 * `present`: the field is supplied at all.
 */
export type Trigger =
  | { readonly field: string; readonly rule: "except"; readonly values: readonly string[] }
  | { readonly field: string; readonly rule: "in"; readonly values: readonly string[] }
  | { readonly field: string; readonly rule: "present" };
const notDraft: Trigger = { field: "status", rule: "except", values: ["draft"] };
// Invoices: "sent" issues (numbering, hash chain); "cancelled" annuls. partial/paid/overdue are
// rejected by the backend with a 409 and no write (API owner, 12 Dec 2026, see #330), so they
// reach the API without friction. The tool schema's status enum bounds the other values.
const issuesOrCancels: Trigger = { field: "status", rule: "in", values: ["sent", "cancelled"] };
const supplied = (field: string): Trigger => ({ field, rule: "present" });

const rm = (): WriteEffect => ({ effect: "reversible_modify", interlock: "none" });
const guarded = (effect: EffectClass): WriteEffect => ({ effect, interlock: "confirm" });
const unguarded = (effect: EffectClass): WriteEffect => ({ effect, interlock: "none" });
const conditional = (effect: EffectClass, ...when: Trigger[]): WriteEffect => ({ effect, interlock: "conditional", when });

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
  // Open-world but no interlock in this slice: a synthetic event to an endpoint
  // the workspace already configured; sync_channel pushes/pulls with an external
  // booking channel and is left open for a later decision (see the PR).
  test_webhook: unguarded("external_communication"),
  sync_channel: unguarded("external_communication"),
  // Any non-draft status moves the quote through its lifecycle (sent, accepted,
  // ...), bypassing send_quote's recipient-bound path.
  create_quote: conditional("external_communication", notDraft),
  update_quote: conditional("external_communication", notDraft),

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
  // Backend claim, not verified here: the OpenAPI description of PATCH
  // /v1/invoices/{invoiceId} (workers/remote-mcp/public/openapi.json) says
  // "Setting status to sent on an unfinal placeholder draft performs synchronous
  // issuance: numbering, counter advancement and field updates commit in one
  // transaction". "cancelled" is the effect delete_invoice guards (VeriFactu
  // annulment when an issuance hash exists). Per the API owner, 12 Dec 2026, see
  // #330: partial/paid/overdue are refused with a 409 and nothing is written, so
  // only "sent" and "cancelled" are interlocked (create with "cancelled" is also
  // 409 backend-side; keeping it guarded costs nothing and fails closed). A
  // caller-supplied documentNumber is stored verbatim and a number ahead of the
  // series makes the counter jump (a gap): irreversible, so it stays interlocked.
  create_invoice: conditional("fiscal_effect", issuesOrCancels, supplied("documentNumber")),
  update_invoice: conditional("fiscal_effect", issuesOrCancels, supplied("documentNumber")),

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
