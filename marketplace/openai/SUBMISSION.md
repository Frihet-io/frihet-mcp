# OpenAI-reviewed public contract

The next independently reviewed release candidate (not yet deployed from this
source change) has this MCP contract:

- Release `1.16.6`;
- portal Identity `Business — Frihet` and Plugin Author `Frihet`, matching
  the Frihet trade name; the live website, connector privacy/support,
  reviewer release notes, terms, and JSON-LD surfaces must preserve the legal
  ownership chain to controller and operator `VICTOR BERTHELIUS PATO`;
- endpoint `https://openai-mcp.frihet.io/mcp`;
- OAuth issuer/resource `https://openai-mcp.frihet.io` and exact scopes
  `openid email frihet:workspace.manage`;
- OpenID discovery plus protected UserInfo returning only `sub`, `email`, and
  verified `email_verified: true`; the candidate does not advertise RFC 9207
  authorization-response issuer support;
- exactly 33 reviewed business operations with complete descriptions and no
  discovery meta-tools;
- 0 prompts and 0 resources;
- literal `confirm=true` enforced for all 16 business writes;
- closed input schemas and recursively closed, non-empty output schemas;
- no dedicated government-identifier, banking-identifier, precise-address,
  credential, or regulated-payload fields;
- selected client contacts and client notes can be permanently deleted after
  explicit confirmation; a clean draft quote with no delivery, response,
  attachment, or conversion evidence can also be deleted, a protected draft is
  refused, and deleting a non-draft quote cancels it;
- no direct email, legacy monthly summary, raw document retrieval, update to an existing quote, invoice
  lifecycle/credit action, client-parent deletion, expense deletion, product deletion, vendor deletion, webhook
  administration, regulated filing, payroll/HR, banking, or accommodation/POS;
- GET and HEAD `/openapi.json` and `/openapi.yaml` return 404.

The candidate may be released only through the independent OpenAI-specific
workflow, bound to one exact current `origin/main` source, the workflow and
successful CI at that source, exact configuration/assets, and an exact
dry-run/deploy bundle digest. It does not inherit authority from npm, a GitHub
Release, a tag, or the default/full Worker. The Full release is separately on
HOLD until Frihet implements and independently reviews a dedicated,
server-derived Full OAuth lifecycle authority and separate credential. This
document describes the candidate contract; it does not claim that either
deployment or the provider submission has occurred.

Ten confirmed writes can deliver full events to active endpoints previously
configured by the workspace owner. These deliveries sit outside the reviewed
MCP response schema and can include the complete underlying record, including
fields not exposed to ChatGPT. Creating an invoice or expense may also
notify eligible workspace members through in-app/Novu notifications and may
award first-use referral credits. Frihet may send invoice-creation analytics
to PostHog's analytics service only if the connected account has separately enabled analytics in Frihet. A call, meeting, or email CRM
activity can emit `client.updated`, while a task activity does not update the
parent client. Expense creation requires an explicit date and deductible choice;
the date determines its accounting/future tax-report period, but this surface
cannot mark the expense paid or file anything. If no exact vendor match exists,
vendor creation is a separate backend step, so that new vendor can remain even
if the subsequent expense write fails. Expense updates cannot change
the amount or linked supplier identity.

The exact `tools/list` descriptor is pinned in
`src/__tests__/fixtures/openai-review-descriptor.snapshot.json`. The legacy
provider form and portable plugin manifests are generated, never hand-maintained:

```bash
npm run generate:openai-submission
npm run gate:openai-review-descriptor
npm run gate:openai-submission
npm run package:openai-plugin
```

The last command requires Python 3 (standard library only) and creates
`marketplace/openai/dist/frihet-1.0.2.zip`, with an unpacked copy in
`marketplace/openai/dist/openai-plugin/`. These outputs stay outside npm's root
`dist/` publish surface. The ZIP contains root `plugin.json`, root `mcp.json`,
the four reviewed workflow skills (`skills/frihet-workspace/SKILL.md`,
`skills/invoices-and-quotes/SKILL.md`, `skills/expenses-and-vendors/SKILL.md`,
`skills/clients-crm/SKILL.md`, with `onboardingSkill` pointing to
`./skills/frihet-workspace/SKILL.md`) and the three existing PNG assets only.
Its file order, timestamps and permissions are fixed. Its version `1.0.2`
(succeeding the initial published `1.0.1` package) is independent of the hosted
MCP release.

Submit it as a new plugin named `frihet`: **Upload new or existing plugin**,
verified identity **Business — Frihet**. Once `1.0.1` is `Published` in the
OpenAI Developer Portal, create subsequent version drafts (`1.0.2`) by opening
`Plugins > Frihet` (`1.0.1 - Published`, Developer `Frihet`, Package name
`frihet`) directly in the authenticated dashboard and clicking **`Create draft
from ZIP`**—do not target or select a plugin by copying and pasting a
transcribed `plugin_asdk_app_...` identifier string. The legacy record
`plugin_asdk_app_69b6147ce32c81918680c89bfa7c9b36` stays unpublished and is not
updated: its exported package has no MCP server, and adding an MCP server to an
existing plugin without one is not supported
(https://developers.openai.com/plugins/deploy/submission). Later updates must
keep the package name `frihet`.

The package supplies the English listing, Spanish translation, three read-only
starter prompts, five positive and three negative review cases, release notes,
Spain-only availability and the exact reviewed MCP endpoint. It omits
`demo_recording_url` until a real recording exists. Credentials and reviewer
sign-in instructions belong only in the secure dashboard form. These local
checks validate packaging; all eight cases still require actual execution in
ChatGPT web and mobile against the deployed review candidate before submission.

Format and limits: [OpenAI plugin submission](https://developers.openai.com/plugins/deploy/submission#automatically-provide-submission-and-review-information)
and [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines).

Do not infer this capability set from the full MCP catalogue. Operational
submission steps, reviewer credentials, CAPTCHA handling, provider
configuration, and test accounts are intentionally not stored here.

Before the portal action, live-smoke the dedicated privacy and support pages and
their ownership statement, then select the exact Identity and Plugin Author
above. Do not select or search for a `Business — VICTOR BERTHELIUS PATO` label:
that portal option does not exist in the verified 2026-09-04 draft. A different
Identity/author, an Individual identity, or a draft whose public owner
evidence is not yet live is not eligible for submission.

Confirm the selected identity and package-imported fields after those URLs are live:

- Identity: `Business — Frihet`;
- Plugin Author: `Frihet`;
- website: `https://www.frihet.io`;
- connector support: `https://openai-mcp.frihet.io/support`;
- privacy policy: `https://openai-mcp.frihet.io/privacy`;
- terms: `https://www.frihet.io/es/terms`;
- support email: `ayuda@frihet.io`;
- demo recording URL: a reviewer-accessible HTTPS recording of the exact live
  candidate running its submitted cases in ChatGPT Developer Mode. The link
  must not require a Frihet/OpenAI team login, an expiring invitation, MFA,
  email approval, or a private network. Validate it in a signed-out browser and
  keep customer data, credentials, tokens, and private release evidence out of
  the recording.

The portable ZIP populates ownership text, public URLs and contact metadata;
the legacy `chatgpt-app-submission.json` schema does not. A real recording URL
can be supplied through `extensions.com.openai.review.demo_recording_url` or
the dashboard when the package omits it. Neither package validation nor upload
proves that reviewer access, live behavior or required review materials are complete.

Use the checked-in 512 px PNG assets for the portal previews; do not export or
resize them during submission:

- light-mode directory/composer: `marketplace/openai/frihet-composer.png`;
- dark-mode directory: `marketplace/openai/frihet-directory-dark.png`;
- dark-mode composer: `marketplace/openai/frihet-composer-dark.png`.

All three use the same 184 px-radius Frihet mark on a transparent 512 px canvas,
so the light and dark previews have identical geometry.
