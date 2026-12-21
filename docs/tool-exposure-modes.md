# Tool exposure modes — depth served on demand

> Status: implemented. Grouped description exposure is opt-in; public
> capability metadata applies to both full profiles.
> Env flag: `FRIHET_TOOL_MODE` (`full` | `grouped`). Default `full`.

## The problem

The Frihet MCP server ships a wide surface: full ES/EU fiscal coverage plus
e-invoicing tools (VeriFactu, Facturae/FACe/KSeF; TicketBAI submission only through a TicketBAI integration the workspace already has), banking, CRM,
HR/payroll, stay/PMS and POS. That depth is the core differentiator — it's what makes an agent
able to actually run a Spanish business end to end.

But exposing every tool, with its full description and schema, in a single flat
`tools/list` is the 2026 **context-rot** problem. A large flat tool list:

- consumes a big slice of the agent's context window before any work starts;
- degrades tool *selection* (more near-duplicates to disambiguate);
- scales badly as the surface keeps growing.

The fix is not to cut the depth. The fix is to **serve depth on demand**:
progressive disclosure.

## The mechanism

`FRIHET_TOOL_MODE` selects the description/discovery strategy. It never changes
a tool's name, input schema or handler logic. Full public profiles also attach
conservative capability metadata and correct action annotations where needed.

### `full` (default)

Canonical tools and fiscal aliases keep their full bilingual descriptions and
schemas. Public descriptors also report callability and side-effect truth.

### `grouped` (opt-in)

A single interceptor (`src/tool-exposure.ts`, mirroring the
`src/openai-profile.ts` pattern) wraps `registerTool` and, for every real tool:

1. records it into an in-memory **catalog** (`name → group, title, summary,
   full description, input fields`);
2. registers it unchanged **except** its description, which collapses to one
   terse line:
   `[group] <one-sentence summary> — full schema via describe_tool('name').`

Then it adds **three discovery meta-tools** as the entry point:

| Meta-tool | Returns |
|-----------|---------|
| `list_tool_groups()` | The 11-domain map (invoicing, expenses, fiscal/compliance, banking, CRM, HR/payroll, stay/PMS, POS, intelligence, products, platform) with a one-line blurb + tool count each. |
| `search_tools(query, group?, limit?)` | Tools matching a free-text query across name/title/summary/group, with their group, summary, read-only flag and input fields. Ranked, with the exact-name match on top. |
| `describe_tool(name)` | The **full original description** and input fields for one tool, on demand. |

Discovery rules (deterministic lexical index; no embeddings, no network):

- `search_tools` indexes the full ES/EN description, accent-insensitive; each hit keeps the same compact shape.
- Any standalone three-digit number (100-999, bare or with a suffix such as `420bis`), any number after a model word (`modelo`, `model`, `mod`, `m`, `n.º`) and spelled-out numbers (`cuatrocientos veinte`) are model-id attempts. Exact ids that a tool serves are served; every other attempt is reported in `unserved` and never replaced by a neighbouring model. An attempt never drops non-fiscal matches (`factura de 300 euros` still lists invoice tools plus the note). A four-digit year is not an id. Tax regimes with no deployed tool (IGIC, IPSI, AIEM, corporate tax) get an explicit negative.
- Read-only first: `annotations.readOnlyHint` is the safety signal. A tool that changes data can lead the results only when the query's head verb (after courtesy and clitic prefixes such as `dame`, `quiero`, `anúlame`, `por favor`) is a write verb for it, or the query names it exactly. Otherwise the best read-only match leads; when no read-only tool matches, mutating matches are withheld and the answer says so. A bare noun (`devoluciones`, `recargos`) or a verb followed by a read noun (`refund status`) never unlocks one.
- Lexical search works best in English or Spanish; a zero-hit answer says to rephrase in either or to use `list_tool_groups`.
- Tools registered but not deployed (`NOT_DEPLOYED`) are hidden from search results. Add `include:unavailable` to the query to list them (marked `available: false`).
- `describe_tool` also describes the three meta-tools, and a fiscal alias that `tools/list` shows (`frihet_modelo_303_summary`) answers with its canonical tool. An unknown name, or a zero-hit search, returns close-name suggestions.
- `search_tools` with no query, no group and no explicit `limit` returns a compact orientation instead of an alphabetical slice.

The grouped remote profile serves three meta-tool descriptions plus 168 terse
business names (163 canonical operations + 5 fiscal aliases), for 171 names in
total (counts pinned by `src/__tests__/fixtures/public-capability-contract.json`). It pulls full depth only for the handful of tools it actually needs.

```
agent → list_tool_groups()          # "what domains exist?"
agent → search_tools("modelo 303")  # "find the IVA quarterly tool"
agent → describe_tool(              # "load its full schema"
          "get_modelo_303_summary")
agent → get_modelo_303_summary(...) # call the real tool, unchanged
```

## Group taxonomy

Groups are derived from the tool name via `groupForTool(name)`, which
reproduces the source-file grouping (`FILE_TO_GROUP`) exactly for all current
tools — a unit test asserts the two never drift. New tools added to an existing
tool file inherit the right group automatically.

| Group | Source files |
|-------|--------------|
| `invoicing` | invoices, quotes, recurring, deposits |
| `expenses` | expenses, vendors |
| `fiscal` | fiscal, igic, impuesto_sociedades, einvoice, audit_gl, accountingClose, onboard_vies |
| `banking` | banking, bank_rules |
| `crm` | clients, crm |
| `hr` | hr, payroll, time, team, onboarding, permissions |
| `stay` | stay |
| `pos` | pos |
| `intelligence` | intelligence, gestoria |
| `catalog` | products |
| `platform` | webhooks, portal_domain |

A few tools whose *name* prefix differs from their *domain* (e.g. e-invoicing
tools that say "invoice" but belong to fiscal/compliance) are pinned via a small
`NAME_OVERRIDES` table.

## Guarantees

- **Operation behavior is unchanged.** Names, input schemas and handlers are
  preserved. Public capability metadata and action annotation corrections are
  descriptor truth, not new backend capability.
- **Grouped mode changes description density.** The description string loaded up
  front is collapsed; real tools remain directly invocable.
- **Audited tool count stays 163.** The exposure layer lives in `src/`, not
  `src/tools/*.ts`, so `npm run audit:mcp-refs` still counts 163 canonical catalogue operations. The
  three meta-tools are discovery helpers, not ERP tools, and are added only in
  grouped mode.
- **Composes with `FRIHET_OPENAI_MODE`.** If both are set, the OpenAI allowlist
  runs first and grouped mode collapses whatever survives.

## Positioning

Lead with the capability, not the count: *full ES/EU fiscal + e-invoicing tools
(VeriFactu / Facturae; TicketBAI only through an existing integration) served on demand* — grouped mode is how that
depth stays usable inside an agent's context budget as the surface grows.

## Tests

`src/__tests__/tool-exposure.test.ts` covers mode resolution and the exposure
interceptor in isolation: full mode adds no meta-tools; grouped mode adds 3
discovery names + a 163-entry catalogue and collapses descriptions; names,
schemas and handler behavior are preserved; `groupForTool`
reproduces `FILE_TO_GROUP` for all 163 canonical operations; and each discovery tool's runtime
behavior (`list_tool_groups`, `search_tools` with group filter, `describe_tool`
including the unknown-name error path).
