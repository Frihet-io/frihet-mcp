# Effect policy

Which tools can change the world, and which guarantee lives where.

## What `confirm: true` is

A **local interlock**. A guarded tool refuses any call without a literal `confirm: true`, before its handler or the API client runs. It is **not** proof that a person approved the action: the model supplies the field itself. Agents must set it only after the user has explicitly authorized that exact call; the server cannot verify that, and does not pretend to.

Annotations (`destructiveHint`, `openWorldHint`, ...) are hints for clients. They authorize nothing and are not enforced. `openWorldHint` alone does not make a tool destructive.

`tools/list` is a projection of the registry, not an access list. Anything registered is callable by name. Profiles withhold a tool by never registering it, so the SDK refuses the call before any handler runs.

## Where it applies

The policy is installed in the general composition: the npm/stdio server and the remote full host. **It is not installed in the hosted Claude and OpenAI profiles**, whose reviewed descriptors are frozen. Nothing in this document applies to a Claude-profile agent unless its own tool schema carries a `confirm` input; `docs/agent-onboarding.json` lists, per profile, exactly which tools do.

This is a behaviour change for clients of the general composition: 21 tools that used to run without `confirm` (for example `delete_client`, `delete_expense`, `send_einvoice`, `create_webhook`) now refuse until `confirm: true` is passed.

## Classification

`WRITE_EFFECTS` in `src/effect-policy.ts` classifies every non-read tool of the general composition; `src/__tests__/effect-policy.test.ts` fails, in every composition, if a write tool is unclassified or the map goes stale.

| Class | Tools | Interlocked |
|---|---|---|
| read | 87 | n/a |
| reversible_modify | 38 | 2 (`leave_approve`, `leave_reject`) |
| permanent_delete | 13 | 13 |
| external_communication | 12 | 8, plus 2 conditional (`create_quote`, `update_quote`) |
| fiscal_effect | 15 | 12, plus 2 conditional (`create_invoice`, `update_invoice`) |
| privilege_change | 3 | 3 |

38 tools always require `confirm`: 17 already declared it and enforce it in their own handler (the policy leaves those untouched, so their own refusal text runs), 21 gain it from the policy (`applyEffectPolicy`, wired in `registerMcpSurface`). 4 tools are **argument-conditional** and fail closed: `create_invoice` and `update_invoice` require `confirm: true` when `status` is `sent` or `cancelled`, or when `documentNumber` is supplied; `create_quote` and `update_quote` when `status` is present and is not `draft`. For them `confirm` is an optional input; a call with no status, `draft`, `paid` or `overdue`, and no `documentNumber`, runs with no friction.

Why these triggers (backend claims, cited and not verified in this repo): the OpenAPI description of `PATCH /v1/invoices/{invoiceId}` in `workers/remote-mcp/public/openapi.json` says "Setting status to sent on an unfinal placeholder draft performs synchronous issuance: numbering, counter advancement and field updates commit in one transaction"; `cancelled` is the effect `delete_invoice` guards. Calibrated with backend evidence (API owner, 12 Dec 2026, see #330): `partial`, `paid` and `overdue` are refused by the backend with a 409 and nothing is written, so the interlock would only add a round-trip before the 409 and they pass without `confirm` (the backend, not this layer, refuses them; the call reaches the API client once). `cancelled` stays guarded on create too: it is also a 409 there, but failing closed costs nothing. A caller-supplied `documentNumber` is stored verbatim and a number ahead of the series makes the counter jump (a gap), which is irreversible, so it stays guarded. Quotes keep the fail-closed rule (any non-draft status): it is unknown whether quote status `sent` emails the client, so the interlock stays until that is confirmed.

Deliberately without an interlock in this slice (39 tools: the low-risk creates and updates, plus): `test_webhook` (a synthetic event to an endpoint the workspace already configured), `create_credit_note` (a draft document), `frihet_portal_domain_add` (its inverse `frihet_portal_domain_remove` is guarded because removal takes the white-label portal down for clients) and `frihet_portal_onboard_link_generate`. Per the ERP callable `functions/src/clientSelfOnboard.ts` (the backend repository, an external repository, read on 12 Dec 2026 and not verified here), that tool returns a link and sends no email. Left open on purpose, to decide later: `sync_channel` (exchanges data with an external booking channel; its retry semantics are not documented in this repo), `create_recurring_invoice` and `resume_recurring_invoice` (they arm a schedule that later issues invoices; no source here says whether a run needs further authorization). These are open questions, not guarantees. `create_webhook` and `update_webhook` are guarded because they take a caller-supplied URL that then receives business events.

## Human confirmation via elicitation

`confirm: true` is set by the agent, so it is not proof that a person approved. MCP elicitation asks the person through the client UI instead. It is a pilot, in the same compositions as the policy (npm/stdio and the remote full host); the frozen Claude and OpenAI profiles are untouched.

**Floor: an explicit `confirm: false` is a refusal, in both modes.** The person is asked only where today's answer is already "refuse, ask for confirm". An agent that sends `confirm: false` gets the existing refusal text, with no elicitation and no API call, even when the client would auto-accept.

**Default behaviour (no setting needed).** A person is asked when the connected client declared the `elicitation` capability (form mode; an empty `elicitation: {}` counts as form, a url-only client does not) **and** the call is to a conditional tool (`create_invoice`, `update_invoice`, `create_quote`, `update_quote`) whose trigger fired with `confirm` ABSENT. The server sends ONE elicitation request with a single boolean field `confirm`, instead of refusing:

| Client answer | Result |
|---|---|
| `accept` with `confirm: true` | the call proceeds exactly once |
| `decline`, `cancel`, `accept` with `confirm: false` or without content, a client error, an abort, or no answer in 120 s | the existing refusal, no API call |

A client without the capability gets today's refusal text, unchanged. `confirm: true` sent by the agent still proceeds without asking: that contract is unchanged. For the always-guarded tools `confirm` is a required boolean in the descriptors (unchanged on purpose), so an omitted `confirm` is rejected by schema validation before any handler runs and nothing is asked; in default mode those tools are therefore never elicited. The 17 tools that declare their own `confirm` (for example `verifactu_resubmit`, `period_close`) keep their own handler and refusal text and are not offered elicitation in default mode; only the stronger mode below covers them.

**What the person sees.** The tool name, the effect class (for example "it has a fiscal or accounting effect") and the argument KEY NAMES the tool declares (a key the agent invents on a loose schema is never named). The trigger(s) that fired come first (`status=sent`, `documentNumber supplied`, never the document number), then the other key names, then "(+N more)" when the list is truncated at 12, so the prompt cannot hide why it was asked. The value of `status` is shown when it is one of the tool's enum values. No other value is shown, ids included, and no free text, URL or payload. A key name such as `secret` can appear; its value never does.

**Stronger mode, default OFF: `FRIHET_REQUIRE_HUMAN_CONFIRM`.** Only the exact values `true` and `1` enable it; unset, empty, `false` and `0` leave it off. Any other value (`yes`, `TRUE`, ...) writes one warning to stderr on the first server composition ("unrecognized value, human-confirm mode OFF", never the value itself) and leaves it off, so a typo fails open: check the warning. `applyEffectPolicy(server, { requireHumanConfirm: true })` is the programmatic form. When on, the person's answer is required even when the agent sent `confirm: true`: accept proceeds, any other outcome refuses, and a client without the `elicitation` capability is refused (fail closed, no API call). It covers every guarded tool, the native-confirm ones included. Conditional tools are asked only when their trigger fires; `confirm: false` is still refused without asking. Use it where a client that supports elicitation is guaranteed and a human is present; it blocks unattended agents.

**Worker host: not verified.** The variable is read from `process.env` when the server is composed. Under `nodejs_compat` the remote Worker may read it as a var; this is not verified on workerd, and it fails closed (stronger mode) if it is set. `workers/**` is untouched by this pilot, and wiring an explicit Worker binding is a follow-up (#336).

**Limits.** The answer comes from the client, which this server cannot authenticate: a client that auto-accepts, or a hostile one, answers "yes" for the person. Elicitation therefore never lowers the floor (the agent could already send `confirm: true`, and a refusal for `confirm: false` is never turned into a prompt), and it only raises it to the extent the client really shows the prompt to a human. The approval is not bound to the full payload, and there is no prompt rate limit. Stateless HTTP hosts that cannot send a request back to the client report no capability, so they behave as before (or refuse, in the stronger mode).

## Where each guarantee lives

| Guarantee | Lives in |
|---|---|
| Refuse a guarded call without `confirm === true`, before the handler | MCP server, general composition: `applyEffectPolicy` (`src/effect-policy.ts`) |
| `confirm` is a required boolean in the descriptor and in grouped discovery | MCP server, general composition: same module; grouped marker in `src/tool-exposure.ts` |
| Reviewed OpenAI surface: every write requires `confirm`; invoices and quotes are forced to draft | MCP server: `src/openai-profile.ts` (profile wrapper) |
| Claude profile | No MCP-side interlock for the tools listed below |
| A profile's withheld tools are not callable | MCP server: profile `registerTool` interceptors never register them |
| Input validation, no secrets in errors | MCP server: SDK schema validation; `handleToolError` in `src/tools/shared.ts` |
| Authentication, API-key scope, workspace/tenant and per-resource authorization | Backend (Frihet ERP). The MCP forwards the credential and surfaces a 403/404 sanitized |
| Whether a delete is reversible, cascades, or is refused | Backend |

## Claude profile: no MCP-side interlock, pending a contract decision

The Claude descriptors are frozen, so no `confirm` input is added there. The Claude profile therefore has **no MCP-side interlock** for these 15 tools: `create_webhook`, `delete_client_contact`, `delete_client_note`, `delete_deposit`, `delete_product`, `delete_vendor`, `delete_webhook`, `frihet_gl_entry_approve`, `frihet_gl_entry_reject`, `frihet_portal_domain_remove`, `invite_team_member`, `leave_approve`, `leave_reject`, `update_team_member_role`, `update_webhook`; nor for the `sent` / `cancelled` status paths and the `documentNumber` path of `create_invoice` and `update_invoice`, nor for the non-draft status path of `create_quote` and `update_quote`. Adding a `confirm` input to the Claude contract is an open decision, tracked in [issue #214](https://github.com/Frihet-io/frihet-mcp/issues/214) and pinned by `CLAUDE_PENDING_CONTRACT_DECISION` in the test. OpenAI is not affected: its reviewed schemas have no `status` input and every write requires `confirm`.
