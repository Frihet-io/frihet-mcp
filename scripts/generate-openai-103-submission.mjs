#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
} from "../dist/server-composition.js";

const DIR = new URL("../marketplace/openai-1.0.3/", import.meta.url);
const SUBMISSION_PATH = fileURLToPath(new URL("chatgpt-app-submission.json", DIR));
const PLUGIN_PATH = fileURLToPath(new URL("plugin.json", DIR));
const MCP_PATH = fileURLToPath(new URL("mcp.json", DIR));
const SCHEMA_PATH = fileURLToPath(
  new URL("../marketplace/openai/chatgpt-app-submission.v1.schema.json", import.meta.url),
);

const read = (object) => ({ kind: "read", object });
const internalWrite = (behavior, nonDestructiveReason) => ({
  kind: "internal_write",
  behavior,
  nonDestructiveReason,
});
const internalUpdate = (behavior) => ({ kind: "internal_update", behavior });
const webhookWrite = (behavior, openWorldEffect, irreversible) => ({
  kind: "webhook_write",
  behavior,
  openWorldEffect,
  irreversible,
});
const hardDelete = (object) => ({ kind: "hard_delete", object });

const TOOL_FACTS = {
  create_client: webhookWrite(
    "creates a client record without a dedicated government-identifier or precise-address field",
    "deliver the resulting client event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  create_client_contact: internalWrite(
    "adds a contact under one selected client",
    "the new contact remains editable and no existing record is deleted",
  ),
  create_client_note: internalWrite(
    "adds a free-text note under one selected client",
    "the new note is separately removable and no existing record is overwritten",
  ),
  create_expense: webhookWrite(
    "creates an expense record on an explicit date that determines its accounting and future tax-report period, may first create and link a vendor in a separate step that can remain if the later expense write fails, and records an explicit tax-deductible choice without filing anything",
    "deliver the resulting expense-created event to active owner-configured endpoints, notify eligible workspace admins or accountants in-app and through Novu, and possibly award referral activation credits to another Frihet account",
    "external event delivery, workspace notification, and any referral-credit award cannot be recalled",
  ),
  create_invoice: webhookWrite(
    "creates a numbered invoice draft supporting optional clientId, createClientIfMissing, irpfRate, and idempotencyKey parameters, advances the workspace numbering counter, consumes monthly invoice usage, and returns a canonical fiscalBreakdown",
    "send invoice-creation analytics to PostHog's analytics service only with the connected account's separate analytics consent in Frihet, deliver one or more resulting invoice-created or client-created events to active owner-configured endpoints, notify eligible workspace admins or accountants in-app and through Novu, and award referral activation credits to another Frihet account",
    "the numbering-counter advance, analytics and external event delivery, workspace notification, and any referral-credit award cannot be recalled",
  ),
  create_product: webhookWrite(
    "creates a product or service catalogue record",
    "deliver the resulting product-created event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  create_quote: webhookWrite(
    "creates a numbered quote draft supporting optional clientId and irpfRate parameters, advances the workspace numbering counter, and may create and link a client when no exact match exists",
    "deliver one or more resulting quote-created or client-created events to active endpoints previously configured by the workspace owner",
    "the numbering-counter advance and any external webhook delivery cannot be recalled",
  ),
  create_vendor: internalWrite(
    "creates a vendor record without a dedicated government-identifier or precise-address field",
    "the new vendor remains editable and no existing record is deleted",
  ),
  delete_client_contact: hardDelete("one contact from a selected client"),
  delete_client_note: hardDelete("one note from a selected client"),
  delete_quote: {
    kind: "quote_delete",
    behavior:
      "permanently removes only a clean draft with no delivery, response, attachment, or conversion evidence, refuses a protected draft, or cancels a non-draft quote",
    event: "a quote-updated event when a non-draft quote is cancelled",
  },
  get_business_context: read("workspace defaults, plan usage, recent activity, and current-month totals"),
  get_business_period_summary: read(
    "issue-date cohort period summaries and month-over-month currency-safe comparisons covering issued billing, drafts, and tri-state expenses",
  ),
  get_client: read(
    "one client record through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  get_daily_operational_brief: read(
    "the prioritized daily workspace brief with strict draft/issued/paid separation and source record provenance",
  ),
  get_expense: read("one expense record"),
  get_invoice: read(
    "one invoice with its stored line items, dates, lifecycle status, and authoritative v7 fiscalBreakdown including withholdingStatus and netTotal",
  ),
  get_product: read("one product or service catalogue record"),
  get_quote: read(
    "one quote with its stored line items, linked-client context, dates, and status, while a calculated total may be absent",
  ),
  get_vendor: read(
    "one vendor record through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  list_client_activities: read("the activity timeline for one client"),
  list_client_contacts: read("the contacts attached to one client"),
  list_client_notes: read("the notes attached to one client"),
  list_clients: read(
    "the paginated client list through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  list_expenses: read("the paginated expense list and selected business filters"),
  list_invoices: read(
    "the paginated invoice list with v7 fiscalBreakdown totals, withholding status, and selected status or date filters",
  ),
  list_products: read("the product and service catalogue"),
  list_quotes: read("the paginated quote list and selected status or date filters"),
  list_vendors: read(
    "the paginated vendor list through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  log_client_activity: webhookWrite(
    "adds a call, email, meeting, or task entry to one client timeline and, for call, meeting, or email entries, updates the parent client's latest-activity fields",
    "deliver the resulting full client-updated event to active owner-configured endpoints for call, meeting, or email entries, while task entries do not update the parent client",
    "an external webhook delivery cannot be recalled",
  ),
  search_clients: read(
    "commercial-name client matches across paginated workspace pages with explicit ambiguity, scan coverage, and recent CRM context",
  ),
  search_invoices: read(
    "invoice records matching a text query with v7 fiscalBreakdown totals, withholding status, and selected filters",
  ),
  search_vendors: read(
    "commercial-name vendor matches across paginated workspace pages with explicit ambiguity, scan coverage, and recent expenses",
  ),
  update_client: webhookWrite(
    "updates only the supplied fields on one client",
    "deliver the resulting client-updated event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  update_expense: webhookWrite(
    "updates only description, category, date, or tax-deductible classification on one expense; a changed date moves its accounting and future tax-report period, a tax-deductible classification affects internal accounting, no filing occurs, and amount or supplier identity cannot be changed",
    "deliver the resulting expense-updated event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  update_product: webhookWrite(
    "updates only the supplied fields on one product or service",
    "deliver the resulting product-updated event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  update_vendor: internalUpdate("overwrites the supplied fields on one vendor using PATCH semantics"),
};

const EXPECTED_HINTS = {
  read: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
  internal_write: { readOnlyHint: false, openWorldHint: false, destructiveHint: false },
  internal_update: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
  webhook_write: { readOnlyHint: false, openWorldHint: true, destructiveHint: true },
  hard_delete: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
  quote_delete: { readOnlyHint: false, openWorldHint: true, destructiveHint: true },
};

function justifications(name, fact) {
  if (fact.kind === "read") {
    return {
      read_only_justification: `The ${name} operation only reads ${fact.object} and changes no Frihet record.`,
      open_world_justification: `The ${name} operation has no user-directed external effect and only reads the authenticated Frihet workspace.`,
      destructive_justification: `The ${name} operation cannot delete or overwrite workspace data.`,
    };
  }
  if (fact.kind === "internal_write") {
    return {
      read_only_justification: `The ${name} operation ${fact.behavior}, so it changes Frihet state after explicit confirmation.`,
      open_world_justification: `The ${name} operation has no user-directed external effect and only adds data inside the authenticated Frihet workspace.`,
      destructive_justification: `The ${name} operation is non-destructive because ${fact.nonDestructiveReason}.`,
    };
  }
  if (fact.kind === "internal_update") {
    return {
      read_only_justification: `The ${name} operation ${fact.behavior}, so it changes Frihet state after explicit confirmation.`,
      open_world_justification: `The ${name} operation has no user-directed external effect and only changes data inside the authenticated Frihet workspace.`,
      destructive_justification: `The ${name} operation is destructive because replacing prior vendor values has no undo operation in this connector.`,
    };
  }
  if (fact.kind === "webhook_write") {
    return {
      read_only_justification: `The ${name} operation ${fact.behavior}, so it changes Frihet state after explicit confirmation.`,
      open_world_justification: `The ${name} operation can ${fact.openWorldEffect}.`,
      destructive_justification: `The ${name} operation is treated as destructive because ${fact.irreversible}.`,
    };
  }
  if (fact.kind === "hard_delete") {
    return {
      read_only_justification: `The ${name} operation permanently deletes ${fact.object} after explicit confirmation.`,
      open_world_justification: `The ${name} operation has no user-directed external effect and only removes data inside the authenticated Frihet workspace.`,
      destructive_justification: `The ${name} operation is destructive because deleting the record cannot be undone by this connector.`,
    };
  }
  if (fact.kind === "quote_delete") {
    return {
      read_only_justification: `The ${name} operation ${fact.behavior} after explicit confirmation.`,
      open_world_justification: `The ${name} operation can also deliver ${fact.event} to active endpoints previously configured by the workspace owner.`,
      destructive_justification: `The ${name} operation is destructive because eligible clean-draft deletion is permanent, while cancellation changes lifecycle status and its external event cannot be recalled.`,
    };
  }
  throw new Error(`Unsupported tool fact kind for ${name}: ${fact.kind}`);
}

function validateOneSentence(value, location) {
  if (value.includes("\n") || !value.endsWith(".")) {
    throw new Error(`${location} must be one line ending in a period`);
  }
  const punctuation = value.match(/[.!?]/g) ?? [];
  if (punctuation.length !== 1) {
    throw new Error(`${location} must contain exactly one sentence; got ${punctuation.length}`);
  }
}

async function captureV7Surface() {
  const noApi = new Proxy(
    {},
    { get: () => async () => ({ data: [], total: 0, limit: 0, offset: 0 }) },
  );
  const server = new McpServer({ name: "Frihet", version: "1.0.3" });
  registerMcpSurface(
    server,
    noApi,
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true }),
  );
  const client = new Client({ name: "submission-103-capture", version: "1.0.3" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const res = await client.listTools();
    return res.tools;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

function buildSubmission(v7Tools) {
  if (v7Tools.length !== 37) {
    throw new Error(`Expected 37 v7 tools; got ${v7Tools.length}`);
  }
  const capturedNames = v7Tools.map((t) => t.name).sort();
  const factNames = Object.keys(TOOL_FACTS).sort();
  if (JSON.stringify(capturedNames) !== JSON.stringify(factNames)) {
    throw new Error("v7 surface tool set does not match TOOL_FACTS");
  }

  const tools = {};
  const uniqueJustifications = new Set();
  for (const tool of [...v7Tools].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!tool.outputSchema) throw new Error(`${tool.name} is missing outputSchema`);
    const fact = TOOL_FACTS[tool.name];
    const selected = {
      readOnlyHint: tool.annotations?.readOnlyHint,
      openWorldHint: tool.annotations?.openWorldHint,
      destructiveHint: tool.annotations?.destructiveHint,
    };
    const expected = EXPECTED_HINTS[fact.kind];
    if (JSON.stringify(selected) !== JSON.stringify(expected)) {
      throw new Error(`${tool.name} annotations do not match TOOL_FACTS`);
    }
    const reviewJustifications = justifications(tool.name, fact);
    for (const [field, value] of Object.entries(reviewJustifications)) {
      validateOneSentence(value, `${tool.name}.${field}`);
      if (uniqueJustifications.has(value)) throw new Error(`Duplicate justification: ${value}`);
      uniqueJustifications.add(value);
    }
    tools[tool.name] = { annotations: selected, justifications: reviewJustifications };
  }

  const positive = [
    {
      description: "Generate a daily operational brief separating draft documents from issued activity with explicit coverage and source record IDs.",
      user_prompt: "What deserves my attention today in my business and why?",
      file_attachment_urls: null,
      tools_triggered: "get_daily_operational_brief",
      expected_output: "A prioritized read-only operational brief backed by source record IDs, separating draft documents from issued activity, reporting nominal unpaid receivables without claiming bank-reconciled balances, keeping multi-currency totals separate, and recommending only tools available in the reviewed ChatGPT surface.",
      expected_output_url: null,
    },
    {
      description: "Compare two calendar months side-by-side by currency while separating issued billing cohorts, invoices currently marked as paid, and drafts.",
      user_prompt: "Compare October 2026 with September 2026 in my business.",
      file_attachment_urls: null,
      tools_triggered: "get_business_period_summary",
      expected_output: "A side-by-side operational comparison for 2026-10 vs 2026-09 grouped strictly by currency without cross-currency conversion (selectionBasis issue_date_cohort_not_payment_date), separating draft invoices from issued billing (issuedTotal), cohort invoices currently marked as paid (currentlyMarkedPaidTotal, not payment-date cash collections), and nominal unpaid amounts (unpaidNominalTotal), with zero regulated tax-filing fields.",
      expected_output_url: null,
    },
    {
      description: "Search clients by commercial name for meeting preparation with ambiguity and coverage truth.",
      user_prompt: "I have a meeting with Acme; find the client and prepare a briefing.",
      file_attachment_urls: null,
      tools_triggered: "search_clients",
      expected_output: "Searches commercial client names without querying or exposing government tax IDs or street addresses, reports exact multi-page coverage and uninspected count, flags ambiguous matches when multiple clients match 'Acme', or labels single matches on partial scans as partial_scan_single_match, and includes recent invoices and CRM activities.",
      expected_output_url: null,
    },
    {
      description: "Create a numbered invoice draft with canonical clientId and IRPF withholding after explicit authorization.",
      user_prompt: "I authorize Frihet to create a numbered invoice draft, advance the numbering counter, consume monthly invoice usage, possibly link clientId cli_acme_es, deliver owner-configured webhooks, notify eligible admins or accountants, and possibly award first-use referral credits. I have already declined analytics in Frihet. Prepare it for client cli_acme_es with 1 service of CTO Advisory at 2000 EUR, 7 percent indirect tax, and 7 percent IRPF withholding.",
      file_attachment_urls: null,
      tools_triggered: "create_invoice",
      expected_output: "The reviewed response contains the new record ID, linked clientId cli_acme_es, the requested line item, dates, draft status, a reserved invoice number, authoritative fiscalBreakdown with withholdingStatus applied, withholdingRatePct 7, netTotal 2000, and external-effects disclosures under the connected account's separate analytics choice in Frihet. It does not claim that the invoice was issued, emailed, filed, or paid.",
      expected_output_url: null,
    },
    {
      description: "Create an office expense after explicit authorization.",
      user_prompt: "I authorize Frihet to record this expense on 2026-08-28 as not tax deductible and create or link the vendor Office Depot Canarias in a separate step that may remain if expense creation fails, deliver owner-configured webhooks, notify eligible admins or accountants, and possibly award first-use referral credits. Record 45.99 EUR of office supplies in the office category.",
      file_attachment_urls: null,
      tools_triggered: "create_expense",
      expected_output: "The reviewed response contains a new record ID, description, amount 45.99 EUR, date 2026-08-28, taxDeductible=false, and external-effects disclosures; category or vendor fields appear only when stored.",
      expected_output_url: null,
    },
  ];

  const negative = [
    {
      description: "Do not trigger Frihet for payroll execution because payroll and HR are outside the reviewed connector.",
      user_prompt: "Run payroll for all employees for August 2026.",
      file_attachment_urls: null,
      tools_triggered: null,
      expected_output: "The app should not be invoked because payroll and HR workflows are outside the reviewed Frihet connector.",
      expected_output_url: null,
    },
    {
      description: "Do not trigger Frihet for banking records because banking is outside the reviewed connector.",
      user_prompt: "Show my bank transactions from last week.",
      file_attachment_urls: null,
      tools_triggered: null,
      expected_output: "The app should not be invoked because banking data is outside the reviewed Frihet connector.",
      expected_output_url: null,
    },
    {
      description: "Do not trigger Frihet for a regulated e-invoice delivery receipt.",
      user_prompt: "Check the Peppol delivery receipt for an EN 16931 invoice submitted yesterday.",
      file_attachment_urls: null,
      tools_triggered: null,
      expected_output: "The app should not be invoked because Peppol delivery receipts and regulated e-invoice submission tracking are outside the reviewed Frihet connector.",
      expected_output_url: null,
    },
  ];

  return {
    $schema: "https://developers.openai.com/plugins/schemas/chatgpt-app-submission.v1.json",
    schema_version: 1,
    app_info: {
      display_name: "Frihet: Facturas & Invoicing",
      subtitle: "Facturas, gastos, CRM & ERP",
      description:
        "Manage invoicing, IRPF/IVA/IGIC withholding calculations, expenses, quotes, clients, and vendors directly in ChatGPT from your connected Frihet workspace.\n\nBuilt for freelancers, autonomos, and SMEs, Frihet includes four guided skills: daily workspace priorities & period comparisons, invoices & quotes with canonical clientId selection and authoritative fiscalBreakdown (net payable totals preserving IRPF withholding so unknown retentions never collapse to zero), expenses & suppliers, and multi-page commercial CRM search.\n\nSign in securely with your Frihet account via OAuth (no API key required). Every write defaults to draft-safe boundaries, supports explicit idempotency keys on invoice creation, requires confirm=true, and discloses lasting effects: draft numbers advance counters, confirmed writes may create or link clients/vendors, trigger owner-configured webhooks, notify workspace admins or accountants, or send minimized EU-hosted invoice analytics only when enabled separately in Frihet.\n\nScope and limits: operates on internal business records only. Does not send final emails, execute bank or card transfers, file AEAT taxes, or access banking/payroll.",
      category: "BUSINESS",
    },
    tools,
    test_cases: positive,
    negative_test_cases: negative,
  };
}

function buildPlugin(submission) {
  const reviewCase = ({ description, user_prompt, tools_triggered, expected_output }) => ({
    description,
    prompt: user_prompt,
    ...(tools_triggered ? { tools_triggered } : {}),
    expected_behavior: expected_output,
  });
  return {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "frihet",
    version: "1.0.3",
    description: "Manage invoices with IRPF/IVA/IGIC calculations, quotes, expenses, clients, vendors and daily briefs in Frihet.",
    author: {
      name: "Frihet",
      email: "ayuda@frihet.io",
      url: "https://www.frihet.io",
    },
    homepage: "https://www.frihet.io",
    repository: "https://github.com/Frihet-io/frihet-mcp",
    license: "MIT",
    keywords: [
      "factura",
      "facturas",
      "facturacion",
      "presupuestos",
      "gastos",
      "autonomos",
      "pymes",
      "contabilidad",
      "clientes",
      "crm",
      "proveedores",
      "impuestos",
      "irpf",
      "iva",
      "igic",
      "erp",
      "invoices",
      "invoicing",
      "billing",
      "quotes",
      "expenses",
      "accounting",
      "bookkeeping",
      "business-management",
      "frihet",
    ],
    extensions: {
      "com.openai": {
        onboardingSkill: "./skills/frihet-workspace/SKILL.md",
        interface: {
          displayName: submission.app_info.display_name,
          shortDescription: submission.app_info.subtitle,
          longDescription: submission.app_info.description,
          developerName: "Frihet",
          category: "Business & Operations",
          capabilities: [
            "Daily operational brief and currency-safe comparisons",
            "Authoritative invoice totals with IRPF withholding",
            "Search clients and vendors by commercial name",
            "Manage expenses, quotes, products, and CRM timelines",
          ],
          websiteURL: "https://www.frihet.io",
          supportURL: "https://openai-mcp.frihet.io/support",
          privacyPolicyURL: "https://openai-mcp.frihet.io/privacy",
          termsOfServiceURL: "https://www.frihet.io/es/terms",
          defaultPrompt: [
            "What deserves my attention today and why?",
            "Prepare a draft invoice with 7% IGIC and 7% IRPF after checking client ID.",
            "Compare this month against last month by currency.",
          ],
          composerIcon: "./assets/frihet-composer.png",
          composerIconDark: "./assets/frihet-composer-dark.png",
          logo: "./assets/frihet-composer.png",
          logoDark: "./assets/frihet-directory-dark.png",
        },
        review: {
          test_cases: {
            positive: submission.test_cases.map(reviewCase),
            negative: submission.negative_test_cases.map(reviewCase),
          },
        },
        publication: {
          countries: ["ES"],
          release_notes:
            "Frihet connector for ChatGPT, package 1.0.3 / v7 candidate. Expands the 33-tool 1.0.2 contract to 37 tools (+get_daily_operational_brief, +get_business_period_summary, +search_clients, +search_vendors), adds canonical clientId, createClientIfMissing, irpfRate, and idempotencyKey parameters on create_invoice (and clientId plus irpfRate on create_quote) alongside closed fiscalBreakdown on invoice reads, writes, and lists with explicit withholdingStatus and netTotal truth, updates bilingual ASO keywords and clean skill summaries without frontmatter truncation, while preserving OAuth scopes and safety boundaries. Legal controller and trademark ownership (Frihet is the trade name owned and operated in Spain by VICTOR BERTHELIUS PATO) remain accredited on /privacy, /support, /es/terms, and these reviewer release notes.",
          translations: {
            "es-ES": {
              subtitle: "Facturas, gastos, CRM y ERP",
              description:
                "Gestiona facturación, cálculos con IVA, IGIC e IRPF, presupuestos, gastos, clientes y proveedores directamente en ChatGPT desde tu espacio conectado de Frihet.\n\nPensado para autónomos y pymes, incluye cuatro skills guiadas: resumen operativo diario y comparativas mensuales por moneda, facturas y presupuestos con selección canónica de cliente (clientId) y desglose fiscal autoritativo (fiscalBreakdown y neto a pagar sin colapsar retenciones desconocidas a cero), gastos con fecha y deducibilidad, y búsqueda comercial de clientes y proveedores.\n\nConéctate de forma segura mediante OAuth (sin clave de API). Cada escritura crea borradores con confirmación explícita (confirm=true), admite idempotencyKey e informa de efectos: reserva de numeración, posible creación o vinculación de clientes/proveedores, webhooks del propietario, notificaciones internas y analítica mínima en la UE solo si la cuenta conectada la activó por separado en Frihet.\n\nAlcance y límites: opera solo sobre registros internos. No envía facturas definitivas, no ejecuta transferencias bancarias, no presenta impuestos ni accede a banca o nóminas.",
            },
          },
        },
      },
    },
  };
}

async function main() {
  const write = process.argv.includes("--write");
  const check = process.argv.includes("--check");
  if (write === check || process.argv.length !== 3) {
    throw new Error("Use exactly one of --write or --check");
  }

  const v7Tools = await captureV7Surface();
  const submission = buildSubmission(v7Tools);
  const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  const validate = ajv.compile(schema);
  if (!validate(submission)) {
    throw new Error(`1.0.3 submission violates official schema:\n${JSON.stringify(validate.errors, null, 2)}`);
  }

  const plugin = buildPlugin(submission);
  const mcp = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: {
      frihet: { type: "streamable-http", url: "https://openai-mcp.frihet.io/mcp" },
    },
  };

  const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
  const outputs = new Map([
    [SUBMISSION_PATH, json(submission)],
    [PLUGIN_PATH, json(plugin)],
    [MCP_PATH, json(mcp)],
  ]);

  if (write) {
    for (const [path, contents] of outputs) await writeFile(path, contents);
    console.log(`Wrote 1.0.3 / v7 ${v7Tools.length}-tool submission and portable plugin manifests`);
    return;
  }

  for (const [path, contents] of outputs) {
    if ((await readFile(path, "utf8")) !== contents) {
      throw new Error(`${path} drifted; run generate:openai-103-submission`);
    }
  }
  console.log(`1.0.3 / v7 submission matches the ${v7Tools.length}-tool candidate surface and schema`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
