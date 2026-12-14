# Frihet MCP Apps (`SEP-1865`) — First-Utility & Host Integration Guide

Frihet's visual MCP Apps layer (`FRIHET_MCP_APPS=1`) adds four opt-in, read-only visual review tools alongside the canonical 163 API tools without modifying the frozen Claude directory connector or OpenAI reviewer descriptor.

## 1. Visual review surfaces (`ui://frihet/*.html`)

| Tool | Resource URI | Purpose | Mutations executed |
| --- | --- | --- | --- |
| `review_today` | `ui://frihet/today-summary.html` | Operational "Today" summary separating drafts from issued activity, nominal unpaid totals, and `knownUnknowns` | `0` |
| `review_invoices` | `ui://frihet/invoice-review.html` | Invoice list/detail with currency-separated totals, overdue days, payment-link balance authority, and provenance | `0` |
| `review_reconciliation` | `ui://frihet/reconciliation-review.html` | Bank transactions and candidate match evidence (`amountDiff`, `dateDiff`, signals) with **zero auto-selection** | `0` |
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
- Authoritative state-changing operations remain routed through Frihet's verified backend tools and [`src/action-authorization.ts`](../src/action-authorization.ts) (explicit target/recipient/effect binding, fresh state digest, and idempotency keys).
