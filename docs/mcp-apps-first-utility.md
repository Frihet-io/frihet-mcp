# Frihet MCP Apps (`SEP-1865`) — First-Utility & Host Integration Guide

Frihet's visual MCP Apps layer (`FRIHET_MCP_APPS=1`) adds five opt-in, read-only visual review tools alongside the canonical 163 API tools without modifying the frozen Claude directory connector or OpenAI reviewer descriptor.

## 1. Visual review surfaces (`ui://frihet/*.html`)

| Tool | Resource URI | Purpose | Mutations executed |
| --- | --- | --- | --- |
| `review_today` | `ui://frihet/today-summary.html` | Operational "Today" summary separating drafts from issued activity, nominal unpaid totals, and `knownUnknowns` | `0` |
| `review_invoices` | `ui://frihet/invoice-review.html` | Invoice list/detail with currency-separated totals, overdue days, payment-link balance authority, and provenance | `0` |
| `review_monthly_billing` | `ui://frihet/monthly-billing-review.html` | Monthly billing preparation unifying habitual clients, recurring invoice templates, billable time, unbilled expenses and accepted quotes, plus series and period status; never invents rates | `0` |
| `review_reconciliation` | `ui://frihet/reconciliation-review.html` | Bank transactions and candidate match evidence (`amountDiff`, `dateDiff`, signals) with **zero auto-selection** (`autoSelected` is the constant `null`; there is no confidence threshold) and a missing `confidence`/`score` shown as `Missing`, never as `0%` | `0` |
| `review_expenses` | `ui://frihet/expense-review.html` | Expense inspection flagging missing vendor/category metadata and preserving tri-state `0` vs `missing` vs `unavailable` | `0` |

## 2. Quick local start (Demo & Authorized Live modes)

**Demo mode (no credentials required, deterministic synthetic data):**
```bash
FRIHET_DEMO=1 FRIHET_MCP_APPS=1 node dist/index.js
```

**Authorized live workspace mode (user-supplied API key / OAuth):**
```bash
FRIHET_API_KEY="frh_..." FRIHET_MCP_APPS=1 node dist/index.js
```

## 3. Client capability negotiation & platform separation

- **UI hosts (`io.modelcontextprotocol/ui`)** such as **Claude web / Desktop / Cowork / mobile** and **ChatGPT Apps** receive the sandboxed HTML5 resource (`text/html;profile=mcp-app`) with CSP `default-src 'none'; connect-src 'none'`, `postMessage` bridge (`ui/initialize`, `ui/notifications/tool-result`, `ui/update-model-context`), system `color-scheme` + host theme adaptation, and responsive `@container` mobile card stacking.
- **ChatGPT bounded hosts (`chatgpt-bounded`)** receive a compact row projection inside `structuredContent` because `structuredContent` is shared with the model context.
- **Non-UI hosts (`text-only`)** such as **Claude Code CLI** receive a structured text summary (`content[0].text`) with explicit provenance and counts so the CLI experience stays fast without relying on browser iframes. (Claude Code CLI OAuth/read verification is tracked separately from Claude web/Cowork/mobile UI acceptance.)

## 4. OpenAI Widget-Origin Migration Readiness (Dec 15, 2026)

- **Published OpenAI v6 connector (`https://openai-mcp.frihet.io/mcp`):** exposes `0` UI widgets (`N/A`, unaffected by the December 15, 2026 widget-origin cutover).
- **Opt-in MCP Apps (`ui://frihet/*.html`):** checked by `auditMcpAppWidgetOriginReadiness` (`src/mcp-apps/widget-origin.ts`):
  - Zero `_meta.ui.domain` or `openai/widgetDomain` legacy overrides.
  - Empty `_meta.ui.csp: {}` plus strict `default-src 'none'; connect-src 'none'; form-action 'none'`.
  - Zero `localStorage` / `sessionStorage` / `indexedDB` / cookie dependencies and zero external URLs, so deterministic origin switching (`https://mcp-endpoint-<sha256_32>.web-sandbox.oaiusercontent.com`) requires no wildcard allowlists.
- **Reproducible benchmark:** `node scripts/benchmark-mcp-apps.mjs --write` refreshes [`docs/conformance/mcp-apps-benchmark.json`](conformance/mcp-apps-benchmark.json).

## 5. Safety & write-boundary contract

- Rendering, paginating, switching locales (`es`/`en`), filtering, or opening a detail drawer **never executes workspace writes**.
- **What the UI can do.** Besides the `ui/initialize` handshake, the shell (`src/mcp-apps/html-shell.ts`) issues only four kinds of request: `rpc("tools/call",{name:CFG.toolName,...})` (re-calls its own read-only review tool; every review tool is registered with `READ_ONLY_ANNOTATIONS`, `src/mcp-apps/register.ts`), `rpc("ui/open-link",...)`, `rpc("ui/message",...)` and `rpc("ui/update-model-context",...)`; in OpenAI hosts `window.openai.setWidgetState` also persists the locale, search text, filters and the checked ids and labels (including ids that were hydrated but never fetched) together with the `bSum()` text as `modelContent`. `ui/message` and `ui/update-model-context` send **text only** (`bSum()`, the follow-up with a "confirm before any write" prefix). The UI holds no write capability and builds no write request.
- **What sent text contains.** Checked rows persist across search, filters, paging and the detail view; the chip says how many are hidden ("3 selected · 1 not shown"). A checked row is dropped only when a re-fetch of the *same list* no longer contains it; "same list" is exactly the same query + offset + limit (`sy(` in `html-shell.ts`), so an inserted row that shifts a page, or a different page size, is a different list for pruning purposes. A check made inside a detail view is bound to that detail's key. Attach and follow-up send only ids that have been seen in fetched data and not since dropped (`seen`, `bSum`), and the label sent is the one from the latest fetched model (list or detail), never the hydrated one; ids hydrated from `widgetState` that were never fetched are held back and counted as "not shown"; a hydrated id that first appears in a detail view counts as fetched. The single highlighted row is stored by id and re-located on every new model; if it is gone it is cleared. A response to an app-initiated `tools/call` is discarded when a newer app call, a full host `ui/notifications/tool-input`, a host `tool-result` that is actually rendered, or a host `ui/notifications/tool-cancelled` arrived after it was issued (`gen` counter); a host `tool-result` discarded by the cancel gate and a `tool-input-partial` do not invalidate anything, which includes requests the user started (refresh, next page, detail) that were still in flight at a cancel. A host-pushed `ui/notifications/tool-result` is discarded after a cancel until the next full `ui/notifications/tool-input` (`cx` flag); `tool-input-partial` does not reopen it.
- **How a change actually happens.** The model reads that text and may then call a normal Frihet tool. That call goes through the tool's own guard, not through the UI: on the general profile the `confirm: true` interlock installed by `applyEffectPolicy` (`src/effect-policy.ts`, wired at `applyEffectPolicy(server)` in `src/server-composition.ts`) refuses a guarded call without it, and the client attaches an `Idempotency-Key` to every mutating request (`src/client.ts`, `headers["Idempotency-Key"]`). Fresh state is each tool's own responsibility: for example `update_draft_invoice` in the OpenAI v8 candidate requires `confirm` and applies an atomic `ifStatus=draft` compare-and-set that surfaces a 409 conflict (`src/__tests__/openai-v8-105-epic.test.ts`, "update_draft_invoice enforces confirm, atomic ifStatus=draft CAS"). Nothing in the review views binds a state digest to the text they send.
- **Not wired.** [`src/action-authorization.ts`](../src/action-authorization.ts) (target/recipient/effect binding with a fresh state digest) exists and is unit-tested (`src/__tests__/action-authorization.test.ts`), but no production module imports it, so it is **not** part of the path above. Do not rely on it until a tool is wired to it.
- `mutationsExecuted: 0` is a literal reported by the builders that carry it (today, monthly billing, reconciliation), not a measured write counter. The read-only claim rests on the `READ_ONLY_ANNOTATIONS` above and on the tests that run the builders against a client that records any write (`makeReadOnlyGuardClient` in `src/__tests__/mcp-apps-surfaces.test.ts`); the internal reads of the `review_today` brief are not traced there.
