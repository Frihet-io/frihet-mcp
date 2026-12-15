# ChatGPT 1.0.4 Global Multi-Language Package (`marketplace/openai-1.0.4`)

This directory packages the **1.0.4** worldwide 17-language listing update of the Frihet ChatGPT connector while keeping `marketplace/openai/` (`1.0.2`, 33 tools) and `marketplace/openai-1.0.3/` (`1.0.3`, 37 tools) untouched:

- **Endpoint & OAuth boundary**: `https://openai-mcp.frihet.io/mcp`, issuer/resource `https://openai-mcp.frihet.io`, scopes `openid email frihet:workspace.manage`.
- **Legal controller & trademark ownership**: Frihet is the trade name owned and operated in Spain by `VICTOR BERTHELIUS PATO`, accredited on `/privacy`, `/support`, `/es/terms`, and `publication.release_notes`.
- **Global positioning & 17-language coverage**:
  1. Removes geographic restrictions (`publication.countries: []`) so ChatGPT and Codex users worldwide can discover Frihet.
  2. Sets brand identity tokens (`displayName: "Frihet"`, `shortDescription: "Invoices, expenses, CRM & ERP"`, monochrome `brandColor: "#171717"`, `brandColorDark: "#F5F5F5"`) and jurisdiction-neutral English listing copy for businesses of any size in any country.
  3. Includes native `publication.translations` entries for all 16 non-English Frihet languages (`es-ES`, `pt-BR`, `fr-FR`, `de-DE`, `it-IT`, `sv-SE`, `nb-NO`, `da-DK`, `fi-FI`, `nl-NL`, `tr-TR`, `pl-PL`, `ro-RO`, `el-GR`, `hu-HU`, `ja-JP`) plus English base metadata (`17` languages total), alongside 17-language jurisdiction-neutral guidance in all 4 skills (`frihet-workspace`, `invoices-and-quotes`, `expenses-and-vendors`, `clients-crm`).
- **Monochrome high-contrast icon tokens**: light foreground `#171717` on light surfaces and `#FAFAFA` on dark composer/directory surfaces (`assets/frihet-composer*.png`, `assets/frihet-directory-dark.png`).

Regenerate and verify deterministically:

```bash
npm run generate:openai-104-submission
npm run package:openai-104-plugin
```
