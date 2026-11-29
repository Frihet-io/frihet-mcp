#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  assertOpenAIReviewContract,
  buildOpenAIReviewContract,
  serializeOpenAIReviewContract,
} from "../dist/openai-review-contract.js";
import { buildOpenAIReviewOAuthContract } from "../dist/openai-review-oauth.js";
import {
  captureOpenAIReviewMcpSurfaceFromWorker,
} from "../workers/remote-mcp/scripts/capture-openai-review.mjs";

const DESCRIPTOR_PATH = fileURLToPath(
  new URL("../src/__tests__/fixtures/openai-review-descriptor.snapshot.json", import.meta.url),
);
const SUBMISSION_PATH = fileURLToPath(
  new URL("../marketplace/openai/chatgpt-app-submission.json", import.meta.url),
);
const PLUGIN_PATH = fileURLToPath(new URL("../marketplace/openai/plugin.json", import.meta.url));
const MCP_PATH = fileURLToPath(new URL("../marketplace/openai/mcp.json", import.meta.url));
const WORKER_LOCK_PATH = fileURLToPath(
  new URL("../workers/remote-mcp/package-lock.json", import.meta.url),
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

// Curated from the real handlers and their downstream ERP routes; parity with
// tools/list is enforced below so no tool can enter the submission by naming
// convention or generic inference.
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
    "creates a numbered invoice draft, advances the workspace numbering counter, consumes monthly invoice usage, and may create and link a client when no exact match exists",
    "send invoice-creation analytics to PostHog's analytics service only with the connected account's separate analytics consent in Frihet, deliver one or more resulting invoice-created or client-created events to active owner-configured endpoints, notify eligible workspace admins or accountants in-app and through Novu, and award referral activation credits to another Frihet account",
    "the numbering-counter advance, analytics and external event delivery, workspace notification, and any referral-credit award cannot be recalled",
  ),
  create_product: webhookWrite(
    "creates a product or service catalogue record",
    "deliver the resulting product-created event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  create_quote: webhookWrite(
    "creates a numbered quote draft, advances the workspace numbering counter, and may create and link a client when no exact match exists",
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
    behavior: "permanently removes only a clean draft with no delivery, response, attachment, or conversion evidence, refuses a protected draft, or cancels a non-draft quote",
    event: "a quote-updated event when a non-draft quote is cancelled",
  },
  get_business_context: read("workspace defaults, plan usage, recent activity, and current-month totals"),
  get_client: read("one client record through a reviewed DTO with no dedicated government-identifier or precise-address fields"),
  get_expense: read("one expense record"),
  get_invoice: read("one invoice with its stored line items, linked-client context, dates, and lifecycle status, while a calculated total may be absent"),
  get_product: read("one product or service catalogue record"),
  get_quote: read("one quote with its stored line items, linked-client context, dates, and status, while a calculated total may be absent"),
  get_vendor: read("one vendor record through a reviewed DTO with no dedicated government-identifier or precise-address fields"),
  list_client_activities: read("the activity timeline for one client"),
  list_client_contacts: read("the contacts attached to one client"),
  list_client_notes: read("the notes attached to one client"),
  list_clients: read("the paginated client list through a reviewed DTO with no dedicated government-identifier or precise-address fields"),
  list_expenses: read("the paginated expense list and selected business filters"),
  list_invoices: read("the paginated invoice list and selected status or date filters"),
  list_products: read("the product and service catalogue"),
  list_quotes: read("the paginated quote list and selected status or date filters"),
  list_vendors: read("the paginated vendor list through a reviewed DTO with no dedicated government-identifier or precise-address fields"),
  log_client_activity: webhookWrite(
    "adds a call, email, meeting, or task entry to one client timeline and, for call, meeting, or email entries, updates the parent client's latest-activity fields",
    "deliver the resulting full client-updated event to active owner-configured endpoints for call, meeting, or email entries, while task entries do not update the parent client",
    "an external webhook delivery cannot be recalled",
  ),
  search_invoices: read("invoice records matching a text query and selected filters"),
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
  throw new Error(`Unsupported reviewed tool fact kind for ${name}: ${fact.kind}`);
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

async function resolvedOAuthProviderVersion() {
  const lock = JSON.parse(await readFile(WORKER_LOCK_PATH, "utf8"));
  const version = lock.packages?.["node_modules/@cloudflare/workers-oauth-provider"]?.version;
  if (typeof version !== "string" || !version) {
    throw new Error("Cannot resolve the Worker OAuth provider version");
  }
  return version;
}

async function captureCurrentContract() {
  const surface = await captureOpenAIReviewMcpSurfaceFromWorker();
  return buildOpenAIReviewContract(surface, {
    providerPackageVersion: await resolvedOAuthProviderVersion(),
    ...buildOpenAIReviewOAuthContract(),
  });
}

function buildSubmission(contract) {
  const descriptorNames = contract.tools.map(({ name }) => name).sort();
  const factNames = Object.keys(TOOL_FACTS).sort();
  if (JSON.stringify(descriptorNames) !== JSON.stringify(factNames)) {
    const missing = descriptorNames.filter((name) => !factNames.includes(name));
    const stale = factNames.filter((name) => !descriptorNames.includes(name));
    throw new Error(`Curated submission facts drifted; missing=${missing.join(",")}; stale=${stale.join(",")}`);
  }

  const tools = {};
  const uniqueJustifications = new Set();
  for (const tool of [...contract.tools].sort((left, right) => left.name.localeCompare(right.name))) {
    if (!tool.outputSchema) throw new Error(`${tool.name} has no outputSchema`);
    const fact = TOOL_FACTS[tool.name];
    const annotations = tool.annotations;
    const selected = {
      readOnlyHint: annotations?.readOnlyHint,
      openWorldHint: annotations?.openWorldHint,
      destructiveHint: annotations?.destructiveHint,
    };
    const expected = EXPECTED_HINTS[fact.kind];
    if (JSON.stringify(selected) !== JSON.stringify(expected)) {
      throw new Error(`${tool.name} annotations do not match the reviewed implementation facts`);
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
      description: "Read the seeded workspace context while verifying the reviewed redaction boundary.",
      user_prompt: "Give me my current Frihet business context overview.",
      file_attachment_urls: null,
      tools_triggered: "get_business_context",
      expected_output: "A concise workspace summary with business defaults, plan, recent activity, and current-month totals through a reviewed DTO with no dedicated government-identifier, precise-address, credential, or internal-telemetry fields.",
      expected_output_url: null,
    },
    {
      description: "List seeded invoice drafts without requesting a write.",
      user_prompt: "Show me my draft invoices.",
      file_attachment_urls: null,
      tools_triggered: "list_invoices",
      expected_output: "A summary list of draft invoices containing only record ID, invoice number, client name, issue and due dates, status, and stored total when present; line items, notes, contact details, dedicated government identifiers, and precise addresses are omitted.",
      expected_output_url: null,
    },
    {
      description: "Create a numbered invoice draft after explicit authorization without using a stored client identifier.",
      user_prompt: "I authorize Frihet to create a numbered invoice draft, advance the numbering counter, consume monthly invoice usage, possibly create or link the client, deliver owner-configured webhooks, notify eligible admins or accountants, and possibly award first-use referral credits. I have already declined analytics in Frihet. Prepare it for Acme SL with 5 hours of consulting at 100 EUR per hour and a 21 percent tax rate.",
      file_attachment_urls: null,
      tools_triggered: "create_invoice",
      expected_output: "The reviewed response contains the new record ID, linked client ID and name, the requested line item, issue and due dates, draft status, a reserved invoice number, and external-effects disclosures. It clearly notes that the numbering counter advanced, monthly invoice usage increased, Frihet may have created and linked the client, a declined choice suppresses the PostHog event under the connected account's separate analytics choice in Frihet, owner-configured webhooks may receive resulting business events, eligible admins or accountants may receive Frihet and Novu notifications, and first-use referral credits may be awarded. It does not claim that the invoice was issued, emailed, filed, or paid.",
      expected_output_url: null,
    },
    {
      description: "Create an office expense after explicit authorization.",
      user_prompt: "I authorize Frihet to record this expense on 2026-08-28 as not tax deductible and create or link the vendor Office Depot Canarias in a separate step that may remain if expense creation fails, deliver owner-configured webhooks, notify eligible admins or accountants, and possibly award first-use referral credits. Record 45.99 EUR of office supplies in the office category.",
      file_attachment_urls: null,
      tools_triggered: "create_expense",
      expected_output: "The reviewed response contains a new record ID, description, amount 45.99 EUR, date 2026-08-28, taxDeductible=false, and external-effects disclosures; category or vendor fields appear only when stored. It clearly notes that the date selects the accounting and future tax-report period, a separately created vendor may remain after a later expense failure, owner-configured webhooks may receive resulting business events, eligible admins or accountants may receive Frihet and Novu notifications, and first-use referral credits may be awarded.",
      expected_output_url: null,
    },
    {
      description: "List seeded catalogue items without requesting a write.",
      user_prompt: "Show me my active products and services.",
      file_attachment_urls: null,
      tools_triggered: "list_products",
      expected_output: "A paginated list selected by the active-record filter. Every returned catalogue record contains its ID, name, and unit price; stored tax-rate and active-flag fields may also appear.",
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
  if (positive.length !== 5 || negative.length !== 3) {
    throw new Error("Submission must contain exactly five positive and three negative tests");
  }

  return {
    $schema: "https://developers.openai.com/plugins/schemas/chatgpt-app-submission.v1.json",
    schema_version: 1,
    app_info: {
      display_name: "Frihet",
      subtitle: "Invoices, expenses and clients",
      description:
        "Run everyday business workflows from ChatGPT with your connected Frihet workspace. Built for freelancers and growing companies, Frihet includes four guided skills—workspace & catalogue overview, invoices & quotes, expenses & vendors, and client CRM—so you can review monthly activity and active products, search invoices, prepare numbered invoice and quote drafts, record dated expenses with explicit tax-deductibility, and keep vendors and client contacts, notes, and activities up to date.\n\nSign in securely with your existing Frihet account via OAuth (no API key required). Every write requires explicit confirmation and discloses its workspace or external effects: creating a draft reserves a document number and advances the numbering counter (invoice drafts also consume monthly invoice usage), and confirmed writes may create or link clients or vendors, trigger owner-configured webhooks, notify workspace members, or award referral credits. Frihet may send invoice-creation analytics to PostHog when the connected account has separately enabled analytics in Frihet.\n\nScope and limits: this connector works with internal records and stored payment status or payment dates only. It does not process payments, issue or email final invoices, file taxes, access banking or payroll/HR, retrieve raw documents, administer webhooks, or generate regulated exports.",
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
    version: "1.0.2",
    description: "Manage invoices, quotes, expenses, clients and catalogue items in your connected Frihet workspace.",
    author: {
      name: "Frihet",
      email: "ayuda@frihet.io",
      url: "https://www.frihet.io",
    },
    homepage: "https://www.frihet.io",
    repository: "https://github.com/Frihet-io/frihet-mcp",
    license: "MIT",
    keywords: ["invoices", "expenses", "clients", "business-management", "frihet"],
    extensions: {
      "com.openai": {
        onboardingSkill: "./skills/frihet-workspace/SKILL.md",
        interface: {
          displayName: submission.app_info.display_name,
          shortDescription: submission.app_info.subtitle,
          longDescription: submission.app_info.description,
          developerName: "Frihet",
          category: "Business & Operations",
          capabilities: ["Find business records", "Prepare invoice and quote drafts", "Manage expenses and client records"],
          websiteURL: "https://www.frihet.io",
          supportURL: "https://openai-mcp.frihet.io/support",
          privacyPolicyURL: "https://openai-mcp.frihet.io/privacy",
          termsOfServiceURL: "https://www.frihet.io/es/terms",
          defaultPrompt: [
            "Give me an overview of my business this month.",
            "Show me my draft invoices.",
            "Show me my active products and services.",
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
          release_notes: "Frihet connector for ChatGPT, package 1.0.2. Adds four guided workflow skills (frihet-workspace, invoices-and-quotes, expenses-and-vendors, clients-crm), declares onboardingSkill (./skills/frihet-workspace/SKILL.md) for post-install workspace orientation, and refines the user-facing English and Spanish About descriptions while preserving the exact 33-tool reviewed MCP contract, OAuth scopes, and safety boundaries from 1.0.1. Legal controller and trademark ownership (Frihet is the trade name owned and operated in Spain by VICTOR BERTHELIUS PATO) remain accredited on the live /privacy, /support, and /es/terms surfaces and in these reviewer release notes.",
          translations: {
            "es-ES": {
              subtitle: "Facturas, gastos y clientes",
              description: "Ejecuta los flujos diarios de tu negocio desde ChatGPT con tu espacio de trabajo conectado de Frihet. Diseñado para autónomos y empresas en crecimiento, Frihet incluye cuatro skills guiadas —orientación del espacio y catálogo, facturas y presupuestos, gastos y proveedores, y CRM de clientes— para consultar el resumen mensual y productos activos, buscar facturas, preparar borradores numerados de facturas y presupuestos, registrar gastos con fecha y deducibilidad explícitas, y mantener al día proveedores y contactos, notas y actividades de clientes.\n\nInicia sesión de forma segura con tu cuenta de Frihet mediante OAuth (sin clave de API). Cada escritura requiere confirmación explícita e informa de sus efectos: crear un borrador reserva numeración y avanza el contador (los borradores de factura también consumen uso mensual), y los cambios confirmados pueden crear o vincular clientes o proveedores, disparar webhooks configurados por el propietario, notificar a miembros del espacio o conceder créditos por recomendación. Frihet puede enviar a PostHog un evento de creación de factura si la cuenta conectada ha aceptado por separado la analítica en Frihet.\n\nAlcance y límites: este conector opera únicamente sobre registros internos y estados o fechas de pago almacenados. No procesa pagos, no emite ni envía facturas definitivas por correo, no presenta impuestos, ni accede a banca, nóminas/RR. HH., documentos originales, administración de webhooks o exportaciones reguladas.",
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

  const actual = await captureCurrentContract();
  assertOpenAIReviewContract(actual, actual);
  const descriptorText = serializeOpenAIReviewContract(actual);
  const submission = buildSubmission(actual);
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  const outputs = new Map([
    [DESCRIPTOR_PATH, descriptorText],
    [SUBMISSION_PATH, json(submission)],
    [PLUGIN_PATH, json(buildPlugin(submission))],
    [MCP_PATH, json({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        frihet: { type: "streamable-http", url: actual.oauth.protectedResourceMcp.resource },
      },
    })],
  ]);

  if (write) {
    for (const [path, contents] of outputs) await writeFile(path, contents);
    console.log(`Wrote reviewed descriptor, ${actual.tools.length}-tool submission and portable plugin manifests`);
    return;
  }

  const expected = JSON.parse(await readFile(DESCRIPTOR_PATH, "utf8"));
  assertOpenAIReviewContract(actual, expected);
  for (const [path, contents] of outputs) {
    if (await readFile(path, "utf8") !== contents) {
      throw new Error(`${path} drifted; run generate:openai-submission`);
    }
  }
  console.log(`OpenAI submission matches the reviewed ${actual.tools.length}-tool contract`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
