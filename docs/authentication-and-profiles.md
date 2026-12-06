# Authentication and Profiles

## Authentication Methods

### 1. Workspace API Key (`FRIHET_API_KEY`)

Generate a key in Frihet under **Settings > API** ([app.frihet.io/settings/api](https://app.frihet.io/settings/api)). Keys use the `fri_` prefix and map 1:1 to a single Frihet workspace.

- **Local stdio:** pass `FRIHET_API_KEY=fri_...` in the MCP server environment.
- **Hosted Streamable HTTP (`https://mcp.frihet.io/mcp`):** pass `Authorization: Bearer fri_...`.
- **Inspect effective scopes:** call `permissions_me` to compare documented RBAC roles with your API key's actual scopes and known scope denials, or `permissions_matrix` for the RBAC role snapshot.

Never hardcode or commit `fri_` keys in repository files or prompts.

### 2. OAuth 2.1 PKCE + Dynamic Client Registration (Hosted)

The hosted endpoint (`https://mcp.frihet.io/mcp`) supports OAuth 2.1 with PKCE and Dynamic Client Registration (DCR). When connecting from an OAuth-capable MCP client:

1. Point the client to `https://mcp.frihet.io/mcp`.
2. The client discovers protected-resource metadata and registers via DCR.
3. You approve access in the Frihet browser consent flow; the Worker provisions a scoped credential bound to your session/token family.

Use OAuth 2.1 for interactive desktop/chat clients and `FRIHET_API_KEY` Bearer auth for headless agents, CI pipelines, or local stdio runs.

## Tool Exposure Modes and Profiles

| Surface / Profile | Activation | Tool Names | Resources | Prompts | Discovery Meta-Tools |
|---|---|---|---|---|---|
| **Local full (default stdio)** | `FRIHET_TOOL_MODE=full` (or unset) | `168` (`163` canonical + `5` fiscal aliases) | `11` (`7` static + `4` live) | `10` | No |
| **Local grouped** | `FRIHET_TOOL_MODE=grouped` | `171` (`168` + `3` discovery) | `11` | `10` | `list_tool_groups`, `search_tools`, `describe_tool` |
| **Hosted grouped (default remote)** | `https://mcp.frihet.io/mcp` | `171` (`168` + `3` discovery) | `7` static | `10` | `list_tool_groups`, `search_tools`, `describe_tool` |
| **OpenAI reviewed** | `FRIHET_OPENAI_MODE=true` | `33` (`17` reads, `16` writes) | `0` | `0` | No |
| **Claude reviewed** | `FRIHET_CLAUDE_MODE=true` | Curated allowlist | `1` static (`currencies`) | `1` (`monthly-close`) | With `FRIHET_TOOL_MODE=grouped` |
| **Google / Muse reviewed** | `FRIHET_GOOGLE_MODE=true` / `FRIHET_MUSE_MODE=true` | `18` | `0` | `0` | Optional grouped |

The `5` fiscal aliases (`frihet_modelo_303_summary`, `frihet_modelo_130_summary`, `frihet_modelo_390_summary`, `frihet_modelo_180_summary`, `frihet_modelo_347_summary`) map directly to their `get_modelo_*_summary` handlers with identical schemas and behavior.

## Progressive Disclosure (`FRIHET_TOOL_MODE=grouped`)

In grouped mode (active by default on `https://mcp.frihet.io/mcp`), tool descriptions collapse to a compact one-line summary so clients do not load 171 full JSON schemas upfront. Use the three discovery tools in sequence:

1. `list_tool_groups` — list domain groups and operation counts.
2. `search_tools` — search tools by keyword, domain, or intent.
3. `describe_tool` — fetch the full description, input fields, and annotations for a specific tool before calling it.

## Output Privacy & Tax/Bank Redaction Boundary

Every server profile (including default local stdio and hosted full/grouped) enforces the shared output redaction policy (`src/redaction.ts`):

- **Removed fields:** government tax identifiers (`taxId`, `clientTaxId`, `nif`, `cif`, `nie`, `dni`, `vatNumber`, `vatId`, `idDocument`, `nationalId`, `ssn`, `socialSecurityNumber`), signing secrets (`secret`, `apiKeySecret`), and auth credentials (`apiKey`, `accessToken`, `refreshToken`, `password`, `otp`).
- **Masked bank identifiers:** `iban`, `accountNumber`, and `bankAccount` keep only the last 4 alphanumeric characters (for example `****1332`), preserving schema validity while hiding account numbers.
- **Free-text & JSON scrubbing:** copies of withheld identifiers appearing in `notes`, `description`, embedded JSON strings, or text blocks are scrubbed—including case-folded variants, separator-formatted copies (spaces, hyphens, dots), tax IDs with/without 2-letter ISO country prefixes (`ESB99887766` ↔ `B-99.887.766`), and IBANs with/without country + 2-digit check prefixes.
- **E-invoice XML/PDF scope exception:** `get_invoice_einvoice` and `einvoice_export` (exposed only on unreviewed profiles and excluded from OpenAI, Claude, Google, and Muse reviewed profiles) preserve seller/buyer tax IDs and IBANs inside the returned XML or Factur-X artifact because legal e-invoice interchange requires them.
- **Reviewed profiles:** Claude, OpenAI, Google, and Muse modes apply additional profile allowlists, draft-only guards, or strict confirmation rules on top of the shared boundary.
