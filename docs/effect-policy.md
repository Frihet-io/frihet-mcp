# Effect policy

Which tools can change the world, and which guarantee lives where.

## What `confirm: true` is

A **local interlock**. A guarded tool refuses any call without a literal `confirm: true`, before its handler or the API client runs. It is **not** proof that a person approved the action: the model supplies the field itself. Agents must set it only after the user has explicitly authorized that exact call; the server cannot verify that, and does not pretend to.

Annotations (`destructiveHint`, `openWorldHint`, ...) are hints for clients. They authorize nothing and are not enforced. `openWorldHint` alone does not make a tool destructive.

`tools/list` is a projection of the registry, not an access list. Anything registered is callable by name. Profiles withhold a tool by never registering it, so the SDK refuses the call before any handler runs.

## Classification

`WRITE_EFFECTS` in `src/effect-policy.ts` classifies every non-read tool of the general composition; `src/__tests__/effect-policy.test.ts` fails if a write tool is unclassified or the map goes stale.

| Class | Tools | Interlocked |
|---|---|---|
| read | 87 | n/a |
| reversible_modify | 42 | 2 (`leave_approve`, `leave_reject`) |
| permanent_delete | 13 | 13 |
| external_communication | 10 | 6 |
| fiscal_effect | 13 | 12 |
| privilege_change | 3 | 3 |

36 tools are interlocked: 17 already declared `confirm` and enforce it in their own handler, 19 gain it from the policy (`applyEffectPolicy`, wired in `registerMcpSurface`). Deliberately without an interlock: `test_webhook`, `create_webhook`, `update_webhook`, `sync_channel` (configured endpoints, idempotent or synthetic) and `create_credit_note` (a draft document). These are open questions, not guarantees.

## Where each guarantee lives

| Guarantee | Lives in |
|---|---|
| Refuse a guarded call without `confirm === true`, before the handler | MCP server: `applyEffectPolicy` (`src/effect-policy.ts`) |
| `confirm` is a required boolean in the descriptor and in grouped discovery | MCP server: same module; grouped marker in `src/tool-exposure.ts` |
| Reviewed OpenAI surface: every write requires `confirm` | MCP server: `src/openai-profile.ts` (profile wrapper) |
| A profile's withheld tools are not callable | MCP server: profile `registerTool` interceptors never register them |
| Input validation, no secrets in errors | MCP server: SDK schema validation; `handleToolError` in `src/tools/shared.ts` |
| Authentication, API-key scope, workspace/tenant and per-resource authorization | Backend (Frihet ERP). The MCP forwards the credential and surfaces a 403/404 sanitized |
| Whether a delete is reversible, cascades, or is refused | Backend |

## Frozen profiles

The reviewed OpenAI and Claude descriptors are frozen, so the policy installs nothing there. OpenAI needs nothing (all 16 writes already require `confirm`). In the Claude profile, 13 guarded tools have no `confirm` input; adding one is a contract decision, tracked by `CLAUDE_PENDING_CONTRACT_DECISION` in the test: `delete_client_contact`, `delete_client_note`, `delete_deposit`, `delete_product`, `delete_vendor`, `delete_webhook`, `frihet_gl_entry_approve`, `frihet_gl_entry_reject`, `frihet_portal_domain_remove`, `invite_team_member`, `leave_approve`, `leave_reject`, `update_team_member_role`. Until then Claude relies on its host prompting for every write (every Claude write is annotated `destructiveHint: true`).
