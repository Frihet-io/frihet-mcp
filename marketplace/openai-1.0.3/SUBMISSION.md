# ChatGPT 1.0.3 / v7 Candidate Public Contract (`marketplace/openai-1.0.3`)

This directory packages the **1.0.3 / v7** candidate extension of the Frihet ChatGPT connector while keeping `marketplace/openai/` (`1.0.2`, 33 tools) unchanged:

- **Endpoint & OAuth boundary**: `https://openai-mcp.frihet.io/mcp`, issuer/resource `https://openai-mcp.frihet.io`, scopes `openid email frihet:workspace.manage`.
- **Legal controller & trademark ownership**: Frihet is the trade name owned and operated in Spain by `VICTOR BERTHELIUS PATO`, accredited on `/privacy`, `/support`, `/es/terms`, and `publication.release_notes`.
- **Two-track rollout structure**:
  1. **Server runtime track**: Authoritative fiscal net-total calculations (`#364`), formal `Recovery Ladder`, and SEP-1865 surfaces roll cleanly while keeping the deployed 33-tool contract backwards-compatible.
  2. **1.0.3 / v7 tool & ZIP track**: Adds 4 read-only intelligence & commercial-search tools (`get_daily_operational_brief`, `get_business_period_summary`, `search_clients`, `search_vendors`) for 37 total tools, plus `clientId`, `createClientIfMissing`, `irpfRate`, `idempotencyKey`, and closed `fiscalBreakdown` (`withholdingStatus`: `"applied" | "none" | "unknown"` — unknown IRPF never collapses to `0`), paired with the `frihet-1.0.3.zip` bundle.
- **Monochrome high-contrast icon tokens**: light foreground `#171717` on light surfaces and `#FAFAFA` on dark composer/directory surfaces (`assets/frihet-composer*.png`, `assets/frihet-directory-dark.png`).

Regenerate and verify deterministically:

```bash
npm run generate:openai-103-submission
npm run package:openai-103-plugin
```
